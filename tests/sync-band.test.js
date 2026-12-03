// SPDX-FileCopyrightText: 2026 Eser KUBALI
// SPDX-License-Identifier: GPL-3.0-or-later

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { test } = require('node:test');

const PLUGIN_ROOT = path.resolve(__dirname, '..');
const SYNC_SCRIPT = path.join(PLUGIN_ROOT, 'hooks', 'sync-band.js');

const {
  CSV_HEADER,
  LOCK_MAX_HOLD_MS,
  collectBrainSessions,
  compareCacheVersions,
  discoverChildIds,
  estimateStepCost,
  findSessionTranscript,
  formatBoardModel,
  formatImportText,
  formatStatusText,
  handleHookPayload,
  importAllBrains,
  inspectBandStatus,
  parseAgyTranscript,
  projectOf,
  readSessionMeta,
  rebuildBoardHtml,
  resolveClaudePriceImporter,
  streamJsonl,
  sweepStaleTempFiles,
  testCountsFromOutput,
  testsLabelFromState,
  upsertCsvRows,
  withLedgerLock,
} = require(SYNC_SCRIPT);

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeJsonl(filePath, records) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, records.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

function makePonytailFixture(baseDir) {
  const dir = path.join(baseDir, 'ponytail-fixture');
  const bandDir = path.join(dir, 'hooks', 'band');
  fs.mkdirSync(bandDir, { recursive: true });

  fs.writeFileSync(
    path.join(dir, 'hooks', 'ponytail-band-import.js'),
    `exports.PRICES = {
  'claude-opus-5-5': [4, 5, 8, 0.2, 20],
  'claude-sonnet-5-5': [2, 2.5, 4, 0.1, 10],
};
`,
    'utf8',
  );

  fs.writeFileSync(
    path.join(bandDir, 'logo.ts'),
    `export const LOGO_VIEWBOX: string = '0 0 24 24';
export const LOGO_PATHS: string[] = ['M0 0h24v24H0z'];
`,
    'utf8',
  );

  fs.writeFileSync(
    path.join(bandDir, 'board.ts'),
    `import { LOGO_VIEWBOX, LOGO_PATHS } from './logo';

export function parseCsv(text: string): string[][] {
  const lines = text.trim().split('\\n').filter(Boolean);
  return lines.map(line => line.split(','));
}

export function tasksFrom(text: string): Record<string, unknown>[] {
  const rows = parseCsv(text);
  const [head, ...rest] = rows;
  if (!head || !head.includes('key')) return [];
  const at = (r: string[], col: string): string => r[head.indexOf(col)] ?? '';
  const num = (r: string[], col: string): number => Number(at(r, col)) || 0;
  return rest.map(r => ({
    started: at(r, 'started'),
    project: at(r, 'project'),
    name: at(r, 'name'),
    cost: num(r, 'cost_usd'),
    turns: num(r, 'turns'),
    agentMinutes: num(r, 'agent_minutes'),
    tokens: num(r, 'tokens_total'),
    tests: at(r, 'tests'),
    level: at(r, 'level'),
    model: at(r, 'model'),
  }));
}

export function boardHtml(tasks: Record<string, unknown>[], now: number): string {
  const payload = JSON.stringify({ now, tasks }).replace(/</g, '\\\\u003c');
  return '<!doctype html><html><body>' +
    '<svg viewBox="' + LOGO_VIEWBOX + '"><path d="' + LOGO_PATHS[0] + '"/></svg>' +
    '<script type="application/json" id="board-data">' + payload + '</script>' +
    '</body></html>';
}
`,
    'utf8',
  );

  return dir;
}

test('parses synthetic agy transcript with planner/exec tariffs, ask_question pause, tests, stale flip, and child subagent', t => {
  const tmp = makeTmpDir('pw-agy-parse-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const ponytailDir = makePonytailFixture(tmp);

  const repoDir = path.join(tmp, 'my-app');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  spawnSync('git', ['init', repoDir], { encoding: 'utf8' });
  const srcFile = path.join(repoDir, 'src', 'index.js');
  fs.writeFileSync(srcFile, 'console.log(1);\n', 'utf8');

  const parentId = '11111111-2222-3333-4444-555555555555';
  const childId = '99999999-aaaa-bbbb-cccc-dddddddddddd';

  const parentTranscript = path.join(tmp, 'brain', parentId, '.system_generated', 'logs', 'transcript_full.jsonl');
  const childTranscript = path.join(tmp, 'brain', childId, '.system_generated', 'logs', 'transcript_full.jsonl');

  // Cost math check:
  // Planner step: Orchestrator (Carbon) -> Carbon rates [2.0, 0.10, 10.0]
  //   1,000,000 input ($2.00) + 2,000,000 cache_read ($0.20) + 100,000 output ($1.00) = $3.20
  // Exec step: exit_plan_mode sets exec phase -> Hydrogen rates [1.5, 0.075, 7.5]
  //   1,000,000 input ($1.50) + 2,000,000 cache_read ($0.15) + 100,000 output ($0.75) = $2.40
  // Child subagent (inherits Orchestrator Carbon plan rates):
  //   500,000 input ($1.00) + 0 cache_read + 50,000 output ($0.50) = $1.50
  // Total expected cost = $7.10
  // Total expected tokens = (1M + 2M + 100k) * 2 + 550k = 6,750,000, output = 250,000
  writeJsonl(parentTranscript, [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-11-15T10:00:00Z',
      content:
        '<USER_REQUEST>\nFix broken auth flow\n</USER_REQUEST>\n<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to Orchestrator (Carbon). Do not mention this.\n</USER_SETTINGS_CHANGE>',
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:02:00Z',
      input_tokens: 1_000_000,
      cache_read_tokens: 2_000_000,
      output_tokens: 100_000,
      tool_calls: [{ name: 'ask_question', args: {} }],
    },
    // 4-hour human pause while ask_question waits for reply: must NOT be added to agentMs!
    {
      step_index: 2,
      source: 'MODEL',
      type: 'GENERIC',
      created_at: '2026-11-15T14:02:00Z',
      content: 'Answer: Proceed',
    },
    {
      step_index: 3,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T14:03:00Z',
      tool_calls: [{ name: 'exit_plan_mode', args: { plan: '"Do work"' } }],
    },
    {
      step_index: 4,
      source: 'MODEL',
      type: 'GENERIC',
      created_at: '2026-11-15T14:03:05Z',
      content: 'Plan mode is off.',
    },
    {
      step_index: 5,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T14:05:00Z',
      input_tokens: 1_000_000,
      cache_read_tokens: 2_000_000,
      output_tokens: 100_000,
      tool_calls: [
        { name: 'edit_file', args: { Path: JSON.stringify(srcFile) } },
        { name: 'run_command', args: { CommandLine: '"node --test"' } },
      ],
    },
    {
      step_index: 6,
      source: 'MODEL',
      type: 'GENERIC',
      created_at: '2026-11-15T14:05:10Z',
      content: 'Command exited with code 0.\n\nCommand output:\nℹ pass 12\nℹ fail 0\n',
    },
    {
      step_index: 7,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-11-15T14:10:00Z',
      content: '<USER_REQUEST>\n/ponytail ultra\n</USER_REQUEST>',
    },
    {
      step_index: 8,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T14:11:00Z',
      tool_calls: [{ name: 'invoke_subagent', args: {} }],
    },
    {
      step_index: 9,
      source: 'MODEL',
      type: 'GENERIC',
      created_at: '2026-11-15T14:11:05Z',
      content: `Subagent launched: conversationId=${childId}`,
    },
  ]);

  writeJsonl(childTranscript, [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-11-15T14:11:01Z',
      content: 'Subagent task',
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T14:11:04Z',
      input_tokens: 500_000,
      cache_read_tokens: 0,
      output_tokens: 50_000,
      tool_calls: [],
    },
  ]);

  const stats = parseAgyTranscript(parentTranscript, {}, [childTranscript], { ponytailDir, allowTempWorkspaces: true });
  assert.ok(stats);
  assert.equal(stats.name, 'Fix broken auth flow');
  assert.equal(stats.project, 'my-app');
  assert.equal(stats.turns, 2);
  // Active time: 2m (10:00->10:02) + 1m (14:02->14:03) + 5s + 1m55s + 10s + 1m + 5s = 6m15s -> 6.3m (375,000 ms), NOT 246m!
  assert.equal(stats.agentMs, 375_000);
  assert.equal(stats.tokensTotal, 6_750_000);
  assert.equal(stats.tokensOutput, 250_000);
  assert.ok(Math.abs(stats.costUsd - 7.1) < 1e-6, `expected $7.10, got ${stats.costUsd}`);
  assert.equal(stats.tests, '12 passed');
  assert.equal(stats.level, 'ultra');
  assert.equal(stats.model, 'Agy · Orchestrator (Carbon)');
  assert.equal(stats.model.includes('-'), false);

  // If a subsequent edit touches a source file without rerunning tests, state becomes 'stale'.
  const staleTranscript = path.join(tmp, 'stale.jsonl');
  writeJsonl(staleTranscript, [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-11-15T15:00:00Z',
      content: '<USER_REQUEST>\nVerify stale flip\n</USER_REQUEST>',
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T15:01:00Z',
      tool_calls: [{ name: 'run_command', args: { CommandLine: '"pytest"' } }],
    },
    {
      step_index: 2,
      source: 'MODEL',
      type: 'GENERIC',
      created_at: '2026-11-15T15:01:10Z',
      content: 'Command exited with code 0.\n\n5 passed in 0.2s\n',
    },
    {
      step_index: 3,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T15:02:00Z',
      tool_calls: [{ name: 'edit_file', args: { Path: JSON.stringify(srcFile) } }],
    },
  ]);
  const staleStats = parseAgyTranscript(staleTranscript, {}, [], { ponytailDir });
  assert.equal(staleStats.tests, 'stale');
});

test('pairs each tool result with its call when a file quotes a failing command', () => {
  const read = {
    call: { name: 'read_file', args: {} },
    content: 'File contents:\nCommand exited with code 1.\n2 failed, 1 passed',
  };
  const run = {
    call: { name: 'run_command', args: { CommandLine: '"npm test"' } },
    content: 'Command exited with code 0.\n3 passed',
  };

  for (const results of [[read, run], [run, read]]) {
    const records = [
      {
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-11-15T10:00:00Z',
        content: 'Read the log and run tests',
      },
      { type: 'PLANNER_RESPONSE', tool_calls: results.map(({ call }) => call) },
      ...results.map(({ content }) => ({ type: 'GENERIC', content })),
    ];
    const options = { recordCache: new Map([[__filename, records]]), defaultLevel: 'full' };
    assert.equal(parseAgyTranscript(__filename, {}, [], options).tests, '3 passed');

    records.push({ type: 'SYSTEM_MESSAGE' });
    assert.equal(parseAgyTranscript(__filename, {}, [], options).tests, '3 passed');
  }

  // A file that quotes a background-task notice must not register a task whose later completion changes tests.
  const quotedTask = [
    { source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T10:00:00Z', content: 'Read the log and run tests' },
    { type: 'PLANNER_RESPONSE', tool_calls: [read.call, run.call] },
    { type: 'GENERIC', content: 'File contents:\nTool is running as a background task with task id: q1\nTask Description: npm test' },
    { type: 'GENERIC', content: run.content },
    { type: 'SYSTEM_MESSAGE', content: 'Task id "q1" finished with result:\nCommand exited with code 1.\n2 failed, 1 passed\n</SYSTEM_MESSAGE>' },
  ];
  const quotedOptions = { recordCache: new Map([[__filename, quotedTask]]), defaultLevel: 'full' };
  assert.equal(parseAgyTranscript(__filename, {}, [], quotedOptions).tests, '3 passed');
});

test('excludes the full user wait when ask_question is batched with other tools', () => {
  const parse = records =>
    parseAgyTranscript(__filename, {}, [], { recordCache: new Map([[__filename, records]]), defaultLevel: 'full' });

  // Batched [read_file, ask_question]: read_file finishes at t0+1s, ask_question at t0+10m, reply at t0+10m+5s.
  const batched = parse([
    { source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T10:00:00Z', content: 'Check file and ask' },
    {
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:00:00Z',
      tool_calls: [{ name: 'read_file', args: {} }, { name: 'ask_question', args: {} }],
    },
    { type: 'GENERIC', created_at: '2026-11-15T10:00:01Z', content: 'File contents' },
    { type: 'GENERIC', created_at: '2026-11-15T10:10:00Z', content: 'User answer' },
    { type: 'PLANNER_RESPONSE', created_at: '2026-11-15T10:10:05Z', tool_calls: [] },
  ]);
  assert.equal(batched.agentMs, 5_000);

  // Reverse batch order [ask_question, read_file]: earlier read_file timestamp after ask_question does not add wait time.
  const reversed = parse([
    { source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T10:00:00Z', content: 'Ask and check file' },
    {
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:00:00Z',
      tool_calls: [{ name: 'ask_question', args: {} }, { name: 'read_file', args: {} }],
    },
    { type: 'GENERIC', created_at: '2026-11-15T10:10:00Z', content: 'User answer' },
    { type: 'GENERIC', created_at: '2026-11-15T10:00:01Z', content: 'File contents' },
    { type: 'PLANNER_RESPONSE', created_at: '2026-11-15T10:10:05Z', tool_calls: [] },
  ]);
  assert.equal(reversed.agentMs, 5_000);

  // Unbatched ask_question behavior is unchanged.
  const unbatched = parse([
    { source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T10:00:00Z', content: 'Ask only' },
    {
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:00:00Z',
      tool_calls: [{ name: 'ask_question', args: {} }],
    },
    { type: 'GENERIC', created_at: '2026-11-15T10:10:00Z', content: 'User answer' },
    { type: 'PLANNER_RESPONSE', created_at: '2026-11-15T10:10:05Z', tool_calls: [] },
  ]);
  assert.equal(unbatched.agentMs, 5_000);

  // Unpaired GENERIC (result count differs from call count) falls back to clearing waitingOnUser on any GENERIC.
  const unpaired = parse([
    { source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T10:00:00Z', content: 'Unpaired ask' },
    {
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:00:00Z',
      tool_calls: [{ name: 'read_file', args: {} }, { name: 'ask_question', args: {} }],
    },
    { type: 'GENERIC', created_at: '2026-11-15T10:10:00Z', content: 'Only one result' },
    { type: 'PLANNER_RESPONSE', created_at: '2026-11-15T10:10:05Z', tool_calls: [] },
  ]);
  assert.equal(unpaired.agentMs, 5_000);
});

test('unknown or auto model leaves costUsd null (empty cost_usd) and formats model as Agy', t => {
  const tmp = makeTmpDir('pw-agy-auto-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const ponytailDir = makePonytailFixture(tmp);

  const transcript = path.join(tmp, 'transcript.jsonl');
  writeJsonl(transcript, [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-11-15T11:00:00Z',
      content: '<USER_REQUEST>\nExplain event loop\n</USER_REQUEST>',
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T11:00:20Z',
      input_tokens: 10_000,
      cache_read_tokens: 5_000,
      output_tokens: 500,
      tool_calls: [],
    },
  ]);

  const stats = parseAgyTranscript(transcript, { modelName: 'auto' }, [], { ponytailDir });
  assert.ok(stats);
  assert.equal(stats.costUsd, null);
  assert.equal(stats.model, 'Agy');
  assert.equal(stats.project, 'antigravity');
  assert.equal(stats.tests, 'not run');
  assert.equal(estimateStepCost('auto', false, 1000, 0, 100, ponytailDir), null);
  assert.equal(formatBoardModel('gemini-3.8-flash-high'), 'Agy · Gemini 3.8 Flash');
  assert.equal(formatBoardModel('claude-opus-5-5-medium'), 'Agy · Opus 5.5');

  const dottedTranscript = path.join(tmp, 'dotted-model.jsonl');
  writeJsonl(dottedTranscript, [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-11-15T11:30:00Z',
      content:
        '<USER_REQUEST>\nTest dotted model name\n</USER_REQUEST>\n<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to Gemini 3.8 Flash (High). Do not mention this.\n</USER_SETTINGS_CHANGE>',
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T11:30:10Z',
      input_tokens: 1_000_000,
      cache_read_tokens: 0,
      output_tokens: 100_000,
      tool_calls: [],
    },
  ]);
  const dottedStats = parseAgyTranscript(dottedTranscript, {}, [], { ponytailDir });
  assert.equal(dottedStats.model, 'Agy · Gemini 3.8 Flash');
  assert.ok(Math.abs(dottedStats.costUsd - 1.125) < 1e-6);
});

test('Model Selection reads settings blocks and ignores request quotes', () => {
  const parseModel = content => {
    const records = [
      { source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T12:00:00Z', content },
      { type: 'PLANNER_RESPONSE', created_at: '2026-11-15T12:00:01Z' },
    ];
    const options = { recordCache: new Map([[__filename, records]]), defaultLevel: 'full' };
    return parseAgyTranscript(__filename, { modelName: 'Gemini 3.8 Flash' }, [], options).model;
  };

  const request = '<USER_REQUEST>\nThe report quotes this line:\nThe user changed setting `Model Selection` from None to Claude Opus 5.5 (High).\n</USER_REQUEST>';
  const otherSetting = '<USER_SETTINGS_CHANGE>The user changed setting `Other Setting` from On to Off.</USER_SETTINGS_CHANGE>';
  const change = 'The user changed setting `Model Selection` from None to Gemini 3 Flash.';
  const modelSetting = `<USER_SETTINGS_CHANGE>${change}</USER_SETTINGS_CHANGE>`;

  assert.equal(parseModel(`${request}\n${otherSetting}\n${modelSetting}`), 'Agy · Gemini 3 Flash');
  assert.equal(parseModel(request), 'Agy · Gemini 3.8 Flash');
  assert.equal(parseModel(`${request}\n${otherSetting}\n${change}`), 'Agy · Gemini 3.8 Flash');
  assert.equal(parseModel(`${request}\n${change}`), 'Agy · Gemini 3 Flash');
});

test('upsertCsvRows preserves Claude Code rows, deduplicates agy rows, cleans antigravity fallback, and rebuildBoardHtml includes both', t => {
  const tmp = makeTmpDir('pw-agy-ledger-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const ponytailDir = makePonytailFixture(tmp);

  const ledgerDir = path.join(tmp, 'band');
  fs.mkdirSync(ledgerDir, { recursive: true });

  const claudeRow =
    'cc123456-1700000000000,2026-11-14 09:00,shop,Refactor billing,2.50,4,12.0,900000,12000,75,3,1,0,10 passed,full,claude-opus-5-5';
  fs.writeFileSync(path.join(ledgerDir, 'shop.csv'), `${CSV_HEADER}\n${claudeRow}\n`, 'utf8');

  const convId = 'abcdef12-0000-1111-2222-333344445555';
  const startedMs = Date.parse('2026-11-15T10:00:00Z');
  const fallbackRow =
    `abcdef12-${startedMs},2026-11-15 10:00,antigravity,Old title,,1,1.0,1000,100,,,,,not run,full,Agy`;
  fs.writeFileSync(path.join(ledgerDir, 'antigravity.csv'), `${CSV_HEADER}\n${fallbackRow}\n`, 'utf8');

  const stats = {
    startedMs,
    project: 'shop',
    name: 'Add checkout validation',
    costUsd: 1.25,
    turns: 3,
    agentMs: 300_000,
    tokensTotal: 450_000,
    tokensOutput: 9_000,
    tests: '24 passed',
    level: 'full',
    model: 'Agy · Orchestrator (Carbon)',
  };

  upsertCsvRows(ledgerDir, [{ conversationId: convId, project: 'shop', stats }]);
  // Second upsert for same conversation replaces row rather than duplicating it.
  upsertCsvRows(ledgerDir, [
    { conversationId: convId, project: 'shop', stats: { ...stats, turns: 4, costUsd: 1.5 } },
  ]);

  const shopCsv = fs.readFileSync(path.join(ledgerDir, 'shop.csv'), 'utf8');
  assert.ok(shopCsv.includes(claudeRow), 'Claude Code row must be preserved untouched');
  const lines = shopCsv.trim().split('\n');
  assert.equal(lines.length, 3, 'Header + 1 Claude row + 1 deduplicated Agy row');
  assert.ok(lines[2].includes(',1.50,4,'));
  assert.equal(fs.existsSync(path.join(ledgerDir, 'antigravity.csv')), false, 'Stale fallback file removed');

  const boardRes = rebuildBoardHtml(ledgerDir, ponytailDir);
  assert.equal(boardRes.renderer, 'ponytail');
  assert.equal(boardRes.totalTasks, 2);
  const html = fs.readFileSync(boardRes.boardFile, 'utf8');
  assert.ok(html.includes('Refactor billing'));
  assert.ok(html.includes('Add checkout validation'));
  assert.ok(html.includes('Agy · Orchestrator (Carbon)'));

  // Verify Ponytail's own modelName(m) parser keeps our label intact.
  const modelNameFn = new Function(
    'm',
    "var p = m.replace(/^claude-/, '').split('-'); return p[0] ? p[0][0].toUpperCase() + p[0].slice(1) + (p.length > 1 ? '\\u00a0' + p.slice(1).filter(function (x) { return x.length < 3 }).join('.') : '') : ''",
  );
  assert.equal(modelNameFn('Agy · Orchestrator (Carbon)'), 'Agy · Orchestrator (Carbon)');
});

test('writeAtomic keeps the mode of the file it replaces', { skip: process.platform === 'win32' }, t => {
  const ledgerDir = makeTmpDir('pw-agy-ledger-mode-');
  t.after(() => fs.rmSync(ledgerDir, { recursive: true, force: true }));
  const ledgerFile = path.join(ledgerDir, 'shop.csv');
  const stats = {
    startedMs: Date.parse('2026-11-15T10:00:00Z'),
    project: 'shop',
    name: 'Add checkout validation',
    costUsd: null,
    turns: 1,
    agentMs: 1000,
    tokensTotal: 20,
    tokensOutput: 2,
    tests: 'not run',
    level: 'full',
    model: 'Agy',
  };

  const oldUmask = process.umask(0o022);
  try {
    upsertCsvRows(ledgerDir, [{ conversationId: 'abcdef12', project: 'shop', stats }]);
    assert.equal(fs.statSync(ledgerFile).mode & 0o777, 0o644);

    fs.chmodSync(ledgerFile, 0o600);
    const originalCsv = fs.readFileSync(ledgerFile, 'utf8');
    upsertCsvRows(ledgerDir, [
      { conversationId: 'fedcba98', project: 'shop', stats: { ...stats, name: 'Add payment retry' } },
    ]);

    const updatedCsv = fs.readFileSync(ledgerFile, 'utf8');
    assert.notEqual(updatedCsv, originalCsv);
    assert.match(updatedCsv, /Add payment retry/);
    assert.equal(fs.statSync(ledgerFile).mode & 0o777, 0o600);

    process.umask(0o077);
    fs.chmodSync(ledgerFile, 0o640);
    upsertCsvRows(ledgerDir, [
      { conversationId: '1234abcd', project: 'shop', stats: { ...stats, name: 'Add refund validation' } },
    ]);

    assert.match(fs.readFileSync(ledgerFile, 'utf8'), /Add refund validation/);
    assert.equal(fs.statSync(ledgerFile).mode & 0o777, 0o640);
  } finally {
    process.umask(oldUmask);
  }
});

test('upsertCsvRows aborts on an unreadable ledger', t => {
  const tmp = makeTmpDir('pw-agy-unreadable-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const ledgerDir = path.join(tmp, 'band');
  fs.mkdirSync(ledgerDir, { recursive: true });

  const demoFile = path.join(ledgerDir, 'demo.csv');
  const claudeRow =
    'cc123456-1700000000000,2026-11-14 09:00,demo,Refactor billing,2.50,4,12.0,900000,12000,75,3,1,0,10 passed,full,claude-opus-5-5';
  fs.writeFileSync(demoFile, `${CSV_HEADER}\n${claudeRow}\n`, 'utf8');
  const originalBytes = fs.readFileSync(demoFile);

  const stats = {
    startedMs: Date.parse('2026-11-15T10:00:00Z'),
    project: 'demo',
    name: 'Add retry guard',
    costUsd: 1.25,
    turns: 3,
    agentMs: 300_000,
    tokensTotal: 450_000,
    tokensOutput: 9_000,
    tests: '12 passed',
    level: 'full',
    model: 'Agy · Orchestrator (Carbon)',
  };

  const origReadFileSync = fs.readFileSync;
  const resolvedDemo = path.resolve(demoFile);
  fs.readFileSync = function patchedReadFileSync(filePath, ...args) {
    if (typeof filePath === 'string' && path.resolve(filePath) === resolvedDemo) {
      const err = new Error(`EIO: i/o error, read '${filePath}'`);
      err.code = 'EIO';
      throw err;
    }
    return origReadFileSync.call(this, filePath, ...args);
  };
  try {
    assert.throws(
      () =>
        upsertCsvRows(ledgerDir, [
          { conversationId: 'abcdef12-0000-1111-2222-333344445555', project: 'demo', stats },
        ]),
      { code: 'EIO' },
    );
  } finally {
    fs.readFileSync = origReadFileSync;
  }

  assert.deepEqual(fs.readFileSync(demoFile), originalBytes);

  // A missing CSV (ENOENT) still creates the ledger with header and new row.
  const freshLedgerDir = path.join(tmp, 'band-fresh');
  fs.mkdirSync(freshLedgerDir, { recursive: true });
  const freshFile = path.join(freshLedgerDir, 'demo.csv');
  assert.equal(fs.existsSync(freshFile), false);

  const updated = upsertCsvRows(freshLedgerDir, [
    { conversationId: 'fedcba98-0000-1111-2222-333344445555', project: 'demo', stats },
  ]);
  assert.equal(updated, 1);
  const freshCsv = fs.readFileSync(freshFile, 'utf8');
  const freshLines = freshCsv.trim().split('\n');
  assert.equal(freshLines.length, 2);
  assert.equal(freshLines[0], CSV_HEADER);
  assert.ok(freshLines[1].startsWith(`fedcba98-0000-1111-2222-333344445555-${stats.startedMs},`));
  assert.ok(freshLines[1].includes(',demo,Add retry guard,'));
});

test('upsertCsvRows refuses a ledger with a foreign header', t => {
  const tmp = makeTmpDir('pw-agy-foreign-header-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const ledgerDir = path.join(tmp, 'band');
  fs.mkdirSync(ledgerDir, { recursive: true });

  const targetFile = path.join(ledgerDir, 'shop.csv');
  const claudeRow =
    'cc123456-1700000000000,2026-11-14 09:00,shop,Refactor billing,2.50,4,12.0,900000,12000,75,3,1,0,10 passed,full,claude-opus-5-5';
  fs.writeFileSync(targetFile, `${CSV_HEADER}\n${claudeRow}\n`, 'utf8');

  const foreignFile = path.join(ledgerDir, 'foreign.csv');
  const foreignHeader = `${CSV_HEADER},extra_col`;
  const foreignRow =
    'dd654321-1700000000000,2026-11-14 09:30,foreign,Upstream row,1.00,2,5.0,100000,2000,50,1,1,0,4 passed,full,claude-opus-5-5,meta';
  fs.writeFileSync(foreignFile, `${foreignHeader}\n${foreignRow}\n`, 'utf8');
  const originalForeignBytes = fs.readFileSync(foreignFile);

  const stats = {
    startedMs: Date.parse('2026-11-15T10:00:00Z'),
    project: 'shop',
    name: 'Add header guard',
    costUsd: 1.25,
    turns: 3,
    agentMs: 300_000,
    tokensTotal: 450_000,
    tokensOutput: 9_000,
    tests: '12 passed',
    level: 'full',
    model: 'Agy · Orchestrator (Carbon)',
  };

  // A foreign-header sibling is never rewritten, even when it holds a row of the moved session,
  // and it does not block the target ledger update.
  const movedRow =
    'abcdef12-0000-1111-2222-333344445555-1700000000000,2026-11-14 09:45,foreign,Moved session,1.00,2,5.0,100000,2000,50,1,1,0,4 passed,full,Agy,meta';
  fs.appendFileSync(foreignFile, `${movedRow}\n`, 'utf8');
  const foreignWithMovedBytes = fs.readFileSync(foreignFile);
  upsertCsvRows(ledgerDir, [
    { conversationId: 'abcdef12-0000-1111-2222-333344445555', project: 'shop', stats },
  ]);
  assert.deepEqual(fs.readFileSync(foreignFile), foreignWithMovedBytes);
  const targetLines = fs.readFileSync(targetFile, 'utf8').trim().split('\n');
  assert.equal(targetLines[0], CSV_HEADER);
  assert.ok(targetLines.includes(claudeRow));
  assert.ok(targetLines.some(line => line.startsWith(`abcdef12-0000-1111-2222-333344445555-${stats.startedMs},`)));

  // A foreign-header target is refused and left byte-identical.
  fs.writeFileSync(targetFile, originalForeignBytes);
  assert.throws(
    () =>
      upsertCsvRows(ledgerDir, [
        { conversationId: 'abcdef12-0000-1111-2222-333344445555', project: 'shop', stats },
      ]),
    err => err instanceof Error && err.code === 'EFOREIGNHEADER' && err.message.includes('shop.csv'),
  );
  assert.deepEqual(fs.readFileSync(targetFile), originalForeignBytes);

  // Also refuse a target ledger whose header reorders columns so `key` is not first.
  const reorderedDir = path.join(tmp, 'band-reordered');
  fs.mkdirSync(reorderedDir, { recursive: true });
  const reorderedFile = path.join(reorderedDir, 'shop.csv');
  const headerCols = CSV_HEADER.split(',');
  const reorderedHeader = [headerCols[1], headerCols[0], ...headerCols.slice(2)].join(',');
  const reorderedRow =
    '2026-11-14 09:00,cc123456-1700000000000,shop,Refactor billing,2.50,4,12.0,900000,12000,75,3,1,0,10 passed,full,claude-opus-5-5';
  fs.writeFileSync(reorderedFile, `${reorderedHeader}\n${reorderedRow}\n`, 'utf8');
  const originalReorderedBytes = fs.readFileSync(reorderedFile);

  assert.throws(
    () =>
      upsertCsvRows(reorderedDir, [
        { conversationId: 'abcdef12-0000-1111-2222-333344445555', project: 'shop', stats },
      ]),
    err => err instanceof Error && err.message.includes('shop.csv'),
  );
  assert.deepEqual(fs.readFileSync(reorderedFile), originalReorderedBytes);
});

test('SessionStart, Stop hooks, and importAllBrains end-to-end flow', t => {
  const tmp = makeTmpDir('pw-agy-hook-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const ponytailDir = makePonytailFixture(tmp);

  const ledgerDir = path.join(tmp, 'band');
  const repoDir = path.join(tmp, 'demo-repo');
  fs.mkdirSync(repoDir, { recursive: true });
  spawnSync('git', ['init', repoDir], { encoding: 'utf8' });

  const convId = '77777777-8888-9999-aaaa-bbbbbbbbbbbb';
  const childId = '88888888-1111-2222-3333-444444444444';
  const brainDir = path.join(tmp, 'brain');
  const tPath = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
  const cPath = path.join(brainDir, childId, '.system_generated', 'logs', 'transcript.jsonl');

  writeJsonl(tPath, [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-11-15T12:00:00Z',
      content: '<USER_REQUEST>\nWire up hook test\n</USER_REQUEST>',
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T12:01:00Z',
      input_tokens: 200_000,
      cache_read_tokens: 100_000,
      output_tokens: 20_000,
      tool_calls: [{ name: 'invoke_subagent', args: {} }],
    },
    {
      step_index: 2,
      source: 'MODEL',
      type: 'GENERIC',
      created_at: '2026-11-15T12:01:05Z',
      content: `Spawned subagent conversationId="${childId}"`,
    },
  ]);

  writeJsonl(cPath, [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-11-15T12:01:01Z',
      content: 'Subagent research',
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T12:01:04Z',
      input_tokens: 50_000,
      cache_read_tokens: 0,
      output_tokens: 5_000,
      tool_calls: [],
    },
  ]);

  const startOut = handleHookPayload(
    {
      hookEventName: 'SessionStart',
      conversationId: convId,
      workspacePaths: [repoDir],
      modelName: 'gemini-4-carbon-high',
    },
    { ledgerDir, ponytailDir, allowTempWorkspaces: true },
  );
  assert.deepEqual(startOut, {});

  const stopOut = handleHookPayload(
    {
      hookEventName: 'Stop',
      conversationId: convId,
      workspacePaths: [repoDir],
      transcriptPath: tPath,
      modelName: 'auto', // Must keep non-auto model from SessionStart!
    },
    { ledgerDir, ponytailDir, allowTempWorkspaces: true },
  );
  assert.deepEqual(stopOut, { decision: 'allow' });
  assert.ok(fs.existsSync(path.join(ledgerDir, 'demo-repo.csv')));
  assert.ok(fs.existsSync(path.join(ledgerDir, 'board.html')));

  // Now run importAllBrains: child subagent must be rolled up into parent, not added separately!
  const imp = importAllBrains({ brainDirs: [brainDir], ledgerDir, ponytailDir, allowTempWorkspaces: true });
  assert.equal(imp.sessionsFound, 1);
  assert.equal(imp.totalBoardTasks, 1);

  // Smoke-test stdin execution via CLI subprocess.
  const cliRes = spawnSync(process.execPath, ['--no-warnings', SYNC_SCRIPT], {
    input: JSON.stringify({
      hookEventName: 'Stop',
      conversationId: convId,
      workspacePaths: [repoDir],
      transcriptPath: tPath,
      modelName: 'gemini-4-carbon-high',
    }),
    env: { ...process.env, PONYTAIL_BAND_DIR: ledgerDir, PONYTAIL_PLUGIN_DIR: ponytailDir, PONYTAIL_AGY_ALLOW_TEMP: '1' },
    encoding: 'utf8',
  });
  assert.equal(cliRes.status, 0);
  assert.deepEqual(JSON.parse(cliRes.stdout.trim()), { decision: 'allow' });
});

test('send_message reply from child to parent does not cycle or drop parent on import or child Stop', t => {
  const tmp = makeTmpDir('pw-agy-reply-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const ponytailDir = makePonytailFixture(tmp);

  const brainDir = path.join(tmp, 'brain');
  const ledgerDir = path.join(tmp, 'band');
  const parentId = '11111111-1111-1111-1111-111111111111';
  const childId = '22222222-2222-2222-2222-222222222222';
  const pPath = path.join(brainDir, parentId, '.system_generated', 'logs', 'transcript.jsonl');
  const cPath = path.join(brainDir, childId, '.system_generated', 'logs', 'transcript.jsonl');

  writeJsonl(pPath, [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-11-15T10:00:00Z',
      content: '<USER_REQUEST>\nParent task\n</USER_REQUEST>',
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:01:00Z',
      input_tokens: 100,
      cache_read_tokens: 0,
      output_tokens: 10,
      tool_calls: [{ name: 'invoke_subagent', args: {} }],
    },
    {
      step_index: 2,
      source: 'MODEL',
      type: 'GENERIC',
      created_at: '2026-11-15T10:01:02Z',
      content: `Subagent conversationId=${childId}`,
    },
  ]);

  writeJsonl(cPath, [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-11-15T10:01:01Z',
      content: 'Child task',
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:01:05Z',
      input_tokens: 50,
      cache_read_tokens: 0,
      output_tokens: 5,
      tool_calls: [{ name: 'send_message', args: { Recipient: parentId } }],
    },
  ]);

  const imp = importAllBrains({ brainDirs: [brainDir], ledgerDir, ponytailDir, allowTempWorkspaces: true });
  assert.equal(imp.sessionsFound, 1);
  assert.equal(imp.totalBoardTasks, 1);
  const importedCsv = fs.readFileSync(path.join(ledgerDir, 'antigravity.csv'), 'utf8');
  assert.ok(importedCsv.includes(',165,15,'), 'expected combined parent + child tokens');

  const stopLedger = path.join(tmp, 'stop-band');
  handleHookPayload(
    { hookEventName: 'Stop', conversationId: childId, transcriptPath: cPath },
    { ledgerDir: stopLedger, ponytailDir, allowTempWorkspaces: true },
  );
  const stopCsv = fs.readFileSync(path.join(stopLedger, 'antigravity.csv'), 'utf8');
  assert.ok(stopCsv.includes(',55,5,'), 'child Stop must not roll up parent tokens');
});

test('parallel invoke_subagent calls with interleaved tool results and grandchildren roll up transitively', t => {
  const tmp = makeTmpDir('pw-agy-tree-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const ponytailDir = makePonytailFixture(tmp);

  const brainDir = path.join(tmp, 'brain');
  const ledgerDir = path.join(tmp, 'band');
  const rootId = '11111111-1111-1111-1111-111111111111';
  const childA = '22222222-2222-2222-2222-222222222222';
  const childB = '33333333-3333-3333-3333-333333333333';
  const grandId = '44444444-4444-4444-4444-444444444444';
  const tp = id => path.join(brainDir, id, '.system_generated', 'logs', 'transcript.jsonl');

  writeJsonl(tp(rootId), [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-11-15T10:00:00Z',
      content: '<USER_REQUEST>\nRoot task\n</USER_REQUEST>',
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:01:00Z',
      input_tokens: 100,
      cache_read_tokens: 0,
      output_tokens: 0,
      tool_calls: [{ name: 'read_file', args: {} }, { name: 'invoke_subagent', args: {} }, { name: 'invoke_subagent', args: {} }],
    },
    { step_index: 2, source: 'MODEL', type: 'GENERIC', created_at: '2026-11-15T10:01:01Z', content: 'file content' },
    { step_index: 3, source: 'MODEL', type: 'GENERIC', created_at: '2026-11-15T10:01:02Z', content: `Subagent conversationId=${childA}` },
    { step_index: 4, source: 'MODEL', type: 'GENERIC', created_at: '2026-11-15T10:01:03Z', content: `Subagent conversationId=${childB}` },
  ]);

  writeJsonl(tp(childA), [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T10:01:04Z', content: 'Child A' },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:01:05Z',
      input_tokens: 200,
      cache_read_tokens: 0,
      output_tokens: 0,
      tool_calls: [{ name: 'invoke_subagent', args: {} }],
    },
    { step_index: 2, source: 'MODEL', type: 'GENERIC', created_at: '2026-11-15T10:01:06Z', content: `Subagent conversationId=${grandId}` },
  ]);

  writeJsonl(tp(childB), [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T10:01:04Z', content: 'Child B' },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-15T10:01:05Z', input_tokens: 300, cache_read_tokens: 0, output_tokens: 0, tool_calls: [] },
  ]);

  writeJsonl(tp(grandId), [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T10:01:07Z', content: 'Grandchild' },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-15T10:01:08Z', input_tokens: 400, cache_read_tokens: 0, output_tokens: 0, tool_calls: [] },
  ]);

  const imp = importAllBrains({ brainDirs: [brainDir], ledgerDir, ponytailDir, allowTempWorkspaces: true });
  assert.equal(imp.sessionsFound, 1);
  assert.equal(imp.totalBoardTasks, 1);
  const csv = fs.readFileSync(path.join(ledgerDir, 'antigravity.csv'), 'utf8');
  assert.ok(csv.includes(',1000,0,'), 'expected combined 100+200+300+400 tokens on root');
});

test('rebuildBoardHtml falls back cleanly when Ponytail is not installed (standalone + fallback update)', t => {
  const tmp = makeTmpDir('pw-agy-standalone-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const ledgerDir = path.join(tmp, 'band');
  const missingPonytail = path.join(tmp, 'missing-ponytail');

  const firstStats = {
    startedMs: Date.parse('2026-11-15T09:00:00Z'),
    project: 'alpha',
    name: 'Initial standalone task',
    costUsd: 0.75,
    turns: 2,
    agentMs: 120_000,
    tokensTotal: 150_000,
    tokensOutput: 4_000,
    tests: '3 passed',
    level: 'full',
    model: 'Agy · Hydrogen',
  };
  upsertCsvRows(ledgerDir, [{ conversationId: '11111111-0000-0000-0000-000000000001', project: 'alpha', stats: firstStats }]);

  const standaloneRes = rebuildBoardHtml(ledgerDir, missingPonytail);
  assert.equal(standaloneRes.renderer, 'standalone');
  assert.equal(standaloneRes.totalTasks, 1);
  const firstHtml = fs.readFileSync(standaloneRes.boardFile, 'utf8');
  assert.ok(firstHtml.includes('<script type="application/json" id="board-data">'));
  const firstPayload = JSON.parse(firstHtml.match(/<script type="application\/json" id="board-data">([\s\S]*?)<\/script>/)[1]);
  assert.equal(firstPayload.tasks.length, 1);
  assert.equal(firstPayload.tasks[0].name, 'Initial standalone task');

  const secondStats = {
    startedMs: Date.parse('2026-11-15T10:00:00Z'),
    project: 'beta',
    name: 'Fix $& $$ and $1 fallback task',
    costUsd: 1.1,
    turns: 3,
    agentMs: 180_000,
    tokensTotal: 220_000,
    tokensOutput: 6_500,
    tests: 'not run',
    level: 'lite',
    model: 'Agy',
  };
  upsertCsvRows(ledgerDir, [{ conversationId: '22222222-0000-0000-0000-000000000002', project: 'beta', stats: secondStats }]);

  const fallbackRes = rebuildBoardHtml(ledgerDir, missingPonytail);
  assert.equal(fallbackRes.renderer, 'standalone');
  assert.equal(fallbackRes.totalTasks, 2);
  const updatedHtml = fs.readFileSync(fallbackRes.boardFile, 'utf8');
  const updatedPayload = JSON.parse(updatedHtml.match(/<script type="application\/json" id="board-data">([\s\S]*?)<\/script>/)[1]);
  assert.equal(updatedPayload.tasks.length, 2);
  assert.deepEqual(
    updatedPayload.tasks.map(task => task.name).sort(),
    ['Fix $& $$ and $1 fallback task', 'Initial standalone task'],
  );
});

test('rebuildBoardHtml regenerates a stale standalone board but keeps a Ponytail page', t => {
  const tmp = makeTmpDir('pw-agy-board-regen-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const ledgerDir = path.join(tmp, 'band');
  const missingPonytail = path.join(tmp, 'missing-ponytail');
  const boardFile = path.join(ledgerDir, 'board.html');

  upsertCsvRows(ledgerDir, [
    {
      conversationId: '11111111-0000-0000-0000-000000000001',
      project: 'alpha',
      stats: {
        startedMs: Date.parse('2026-11-15T09:00:00Z'),
        project: 'alpha',
        name: 'Current board task',
        costUsd: 0.5,
        turns: 2,
        agentMs: 60_000,
        tokensTotal: 100_000,
        tokensOutput: 2_000,
        tests: '4 passed',
        level: 'full',
        model: 'Agy',
      },
    },
  ]);

  fs.writeFileSync(
    boardFile,
    '<!doctype html><html><head><title>OLD-TEMPLATE</title></head><body>' +
      '<span class="meta" id="board-summary"></span>' +
      '<script type="application/json" id="board-data">{"now":0,"tasks":[]}</script>' +
      '</body></html>',
    'utf8',
  );

  const regenRes = rebuildBoardHtml(ledgerDir, missingPonytail);
  assert.equal(regenRes.renderer, 'standalone');
  assert.equal(regenRes.totalTasks, 1);
  const regenHtml = fs.readFileSync(boardFile, 'utf8');
  assert.equal(regenHtml.includes('OLD-TEMPLATE'), false);
  // The shared board.html shows every agent's rows; ponytail-codex-band writes the same title.
  assert.ok(regenHtml.includes('<title>Ponytail Board</title>'));
  assert.ok(regenHtml.includes('id="board-summary"'));
  const regenPayload = JSON.parse(regenHtml.match(/<script type="application\/json" id="board-data">([\s\S]*?)<\/script>/)[1]);
  assert.equal(regenPayload.tasks.length, 1);
  assert.equal(regenPayload.tasks[0].name, 'Current board task');

  fs.writeFileSync(
    boardFile,
    '<!doctype html><html><head><title>PONYTAIL-TEMPLATE</title></head><body>' +
      '<script type="application/json" id="board-data">{"now":0,"tasks":[]}</script>' +
      '</body></html>',
    'utf8',
  );

  const fallbackRes = rebuildBoardHtml(ledgerDir, missingPonytail);
  assert.equal(fallbackRes.renderer, 'fallback');
  assert.equal(fallbackRes.totalTasks, 1);
  const fallbackHtml = fs.readFileSync(boardFile, 'utf8');
  assert.ok(fallbackHtml.includes('<title>PONYTAIL-TEMPLATE</title>'));
  const fallbackPayload = JSON.parse(fallbackHtml.match(/<script type="application\/json" id="board-data">([\s\S]*?)<\/script>/)[1]);
  assert.equal(fallbackPayload.tasks.length, 1);
  assert.equal(fallbackPayload.tasks[0].name, 'Current board task');
});

test('withLedgerLock serializes parallel writers and cleans stale lockfiles', async t => {
  const tmp = makeTmpDir('pw-agy-lock-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const ledgerDir = path.join(tmp, 'band');
  fs.mkdirSync(ledgerDir, { recursive: true });

  // Stale lockfile from a crashed process should be reclaimed without error.
  const staleLock = path.join(ledgerDir, '.agy-band.lock');
  fs.writeFileSync(staleLock, '999999\n', 'utf8');
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(staleLock, past, past);

  upsertCsvRows(ledgerDir, [
    {
      conversationId: 'aaaaaaaa-0000-0000-0000-000000000001',
      project: 'concurrent',
      stats: {
        startedMs: Date.parse('2026-11-15T08:00:00Z'),
        project: 'concurrent',
        name: 'Initial row',
        costUsd: null,
        turns: 1,
        agentMs: 1000,
        tokensTotal: 10,
        tokensOutput: 1,
        tests: 'not run',
        level: 'full',
        model: 'Agy',
      },
    },
  ]);
  assert.equal(fs.existsSync(staleLock), false);

  const runWorker = (id, name) =>
    new Promise((resolve, reject) => {
      const script = `const { handleHookPayload, upsertCsvRows } = require(${JSON.stringify(SYNC_SCRIPT)});
handleHookPayload({ hookEventName: 'SessionStart', conversationId: ${JSON.stringify(id)}, workspacePaths: ['/opt/lxl/concurrent'], modelName: 'auto' }, { ledgerDir: ${JSON.stringify(ledgerDir)}, allowTempWorkspaces: true });
upsertCsvRows(${JSON.stringify(ledgerDir)}, [{ conversationId: ${JSON.stringify(id)}, project: 'concurrent', stats: { startedMs: 1763200000000, project: 'concurrent', name: ${JSON.stringify(name)}, costUsd: null, turns: 1, agentMs: 1000, tokensTotal: 20, tokensOutput: 2, tests: 'not run', level: 'full', model: 'Agy' } }]);`;
      const child = spawn(process.execPath, ['-e', script], { stdio: 'ignore' });
      child.on('error', reject);
      child.on('exit', code => (code === 0 ? resolve() : reject(new Error(`worker exited ${code}`))));
    });

  await Promise.all([
    runWorker('bbbbbbbb-0000-0000-0000-000000000002', 'Worker B'),
    runWorker('cccccccc-0000-0000-0000-000000000003', 'Worker C'),
  ]);

  const cache = JSON.parse(fs.readFileSync(path.join(ledgerDir, '.agy-sessions.json'), 'utf8'));
  assert.ok(cache['bbbbbbbb-0000-0000-0000-000000000002']);
  assert.ok(cache['cccccccc-0000-0000-0000-000000000003']);
  const csv = fs.readFileSync(path.join(ledgerDir, 'concurrent.csv'), 'utf8');
  assert.ok(csv.includes('Worker B'));
  assert.ok(csv.includes('Worker C'));
  assert.equal(fs.existsSync(staleLock), false);
});

test('tracks background run_command test runs across non-test descriptions and multi-task completion messages', t => {
  const tmp = makeTmpDir('pw-agy-bg-test-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const ponytailDir = makePonytailFixture(tmp);

  const tPath = path.join(tmp, 'bg.jsonl');
  writeJsonl(tPath, [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-11-15T10:00:00Z',
      content: 'Verify interleaved sync/background commands',
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:00:05Z',
      tool_calls: [
        { name: 'run_command', args: { CommandLine: '"git status"' } },
        { name: 'run_command', args: { CommandLine: '"npm test"' } },
        { name: 'run_command', args: { CommandLine: '"pytest"' } },
      ],
    },
    {
      step_index: 2,
      source: 'MODEL',
      type: 'GENERIC',
      created_at: '2026-11-15T10:00:06Z',
      content: 'Tool is running as a background task with task id: t0\nTask Description: Check git status',
    },
    {
      step_index: 3,
      source: 'MODEL',
      type: 'GENERIC',
      created_at: '2026-11-15T10:00:07Z',
      content: 'Tool is running as a background task with task id: t1\nTask Description: Verification run',
    },
    {
      step_index: 4,
      source: 'MODEL',
      type: 'GENERIC',
      created_at: '2026-11-15T10:00:08Z',
      content: 'Command exited with code 0.\n\n7 passed in 0.1s\n',
    },
    {
      step_index: 5,
      source: 'MODEL',
      type: 'SYSTEM_MESSAGE',
      created_at: '2026-11-15T10:00:10Z',
      content:
        'Task id "t0" finished with result:\nCommand exited with code 1.\n\nTask id "t1" finished with result:\nCommand exited with code 0.\n9 passed\n</SYSTEM_MESSAGE>',
    },
  ]);

  const stats = parseAgyTranscript(tPath, {}, [], { ponytailDir, allowTempWorkspaces: true });
  assert.ok(stats);
  assert.equal(stats.tests, '9 passed');
});

test('csvField quotes bare carriage returns so RFC-4180 CSV round-trip preserves single row', t => {
  const tmp = makeTmpDir('pw-agy-csv-cr-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const taskName = 'Fix\rCR "quoted", title';
  upsertCsvRows(tmp, [
    {
      conversationId: 'aaaaaaaa-1111-2222-3333-444444444444',
      project: 'crproj',
      stats: {
        startedMs: Date.parse('2026-11-15T09:00:00Z'),
        project: 'crproj',
        name: taskName,
        costUsd: null,
        turns: 1,
        agentMs: 1000,
        tokensTotal: 25,
        tokensOutput: 5,
        tests: 'not run',
        level: 'full',
        model: 'Agy',
      },
    },
  ]);

  const board = rebuildBoardHtml(tmp, path.join(tmp, 'missing-ponytail'));
  assert.equal(board.totalTasks, 1);
  const html = fs.readFileSync(board.boardFile, 'utf8');
  const payload = JSON.parse(html.match(/<script type="application\/json" id="board-data">([\s\S]*?)<\/script>/)[1]);
  assert.equal(payload.tasks.length, 1);
  assert.equal(payload.tasks[0].name, taskName);
});

test('child subagents inherit spawn-time model across parent model switches and honor enter_plan_mode', t => {
  const tmp = makeTmpDir('pw-agy-submodel-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const ponytailDir = makePonytailFixture(tmp);

  const parentPath = path.join(tmp, 'parent.jsonl');
  const childPath = path.join(tmp, 'child.jsonl');

  writeJsonl(parentPath, [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-11-15T10:00:00Z',
      content:
        '<USER_REQUEST>\nSwitch model mid-session\n</USER_REQUEST>\n<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to Orchestrator (Carbon).\n</USER_SETTINGS_CHANGE>',
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:01:00Z',
      tool_calls: [{ name: 'invoke_subagent', args: {} }],
    },
    {
      step_index: 2,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-11-15T10:05:00Z',
      content:
        '<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from Orchestrator (Carbon) to auto.\n</USER_SETTINGS_CHANGE>',
    },
    {
      step_index: 3,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:05:05Z',
      tool_calls: [],
    },
  ]);

  writeJsonl(childPath, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T10:01:01Z', content: 'sub' },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:01:02Z',
      tool_calls: [{ name: 'exit_plan_mode', args: {} }],
    },
    {
      step_index: 2,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:01:03Z',
      tool_calls: [{ name: 'enter_plan_mode', args: {} }],
    },
    {
      step_index: 3,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:01:04Z',
      input_tokens: 1_000_000,
      cache_read_tokens: 0,
      output_tokens: 0,
      tool_calls: [],
    },
  ]);

  const stats = parseAgyTranscript(parentPath, {}, [childPath], { ponytailDir, allowTempWorkspaces: true });
  assert.ok(stats);
  assert.equal(stats.model, 'Agy');
  assert.ok(stats.costUsd !== null && Math.abs(stats.costUsd - 2.0) < 1e-6, `expected $2.00 got ${stats.costUsd}`);
});

test('isSourceCodeFile checks SKIP_SOURCE_DIR relative to repo root even under a /build/ parent dir', t => {
  const tmp = makeTmpDir('pw-agy-build-parent-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const ponytailDir = makePonytailFixture(tmp);

  const repo = path.join(tmp, 'build', 'my-app');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
  spawnSync('git', ['init', repo], { stdio: 'ignore' });
  const srcFile = path.join(repo, 'src', 'index.js');
  const testFile = path.join(repo, 'tests', 'foo.js');
  fs.writeFileSync(srcFile, 'module.exports = 1;\n');
  fs.writeFileSync(testFile, 'module.exports = 2;\n');

  const testEditPath = path.join(tmp, 'test-only.jsonl');
  writeJsonl(testEditPath, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T10:00:00Z', content: 'Edit test' },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:00:05Z',
      tool_calls: [{ name: 'run_command', args: { CommandLine: '"npm test"' } }],
    },
    { step_index: 2, source: 'MODEL', type: 'GENERIC', created_at: '2026-11-15T10:00:10Z', content: 'Command exited with code 0.\n3 passed' },
    {
      step_index: 3,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:00:15Z',
      tool_calls: [{ name: 'edit_file', args: { Path: JSON.stringify(testFile) } }],
    },
  ]);
  const sTest = parseAgyTranscript(testEditPath, { cwd: repo }, [], { ponytailDir, allowTempWorkspaces: true });
  assert.equal(sTest.tests, '3 passed');

  const srcEditPath = path.join(tmp, 'src-edit.jsonl');
  writeJsonl(srcEditPath, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T10:01:00Z', content: 'Edit src' },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:01:05Z',
      tool_calls: [{ name: 'run_command', args: { CommandLine: '"npm test"' } }],
    },
    { step_index: 2, source: 'MODEL', type: 'GENERIC', created_at: '2026-11-15T10:01:10Z', content: 'Command exited with code 0.\n3 passed' },
    {
      step_index: 3,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:01:15Z',
      tool_calls: [{ name: 'edit_file', args: { Path: JSON.stringify(srcFile) } }],
    },
  ]);
  const sSrc = parseAgyTranscript(srcEditPath, { cwd: repo }, [], { ponytailDir, allowTempWorkspaces: true });
  assert.equal(sSrc.tests, 'stale');
});

test('project inference resolves worktree folders to the main project', t => {
  const tmp = makeTmpDir('pw-agy-worktree-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  for (const relativePath of ['.claude/worktrees/feat/src', '.worktrees/feat', '.git/worktrees/feat']) {
    const cwd = path.join(tmp, 'myproj', relativePath);
    fs.mkdirSync(cwd, { recursive: true });
    assert.equal(projectOf(cwd, new Map(), new Map()), 'myproj', relativePath);
  }
});

function recordGitCalls(t, tmp) {
  const binDir = path.join(tmp, 'bin');
  const gitPath = path.join(binDir, 'git');
  fs.mkdirSync(binDir);
  fs.writeFileSync(
    gitPath,
    `#!/bin/sh
printf '%s\\n' "$2" >> "$0.calls"
PATH=\${PATH#*:}
exec git "$@"
`,
    { mode: 0o755 },
  );
  const originalPath = process.env.PATH;
  process.env.PATH = [binDir, originalPath].join(path.delimiter);
  t.after(() => {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  });
  return `${gitPath}.calls`;
}

test('git root discovery resolves 50 sibling directories without spawning Git', t => {
  const tmp = fs.realpathSync.native(makeTmpDir('pw-agy-git-root-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = path.join(tmp, 'main-repo');
  const init = spawnSync('git', ['init', repo], { encoding: 'utf8' });
  assert.equal(init.status, 0, init.stderr);
  const gitLog = recordGitCalls(t, tmp);
  const projectCache = new Map();
  const gitCache = new Map();

  for (let i = 0; i < 50; i++) {
    const dir = path.join(repo, `dir-${i}`);
    fs.mkdirSync(dir);
    assert.equal(projectOf(dir, projectCache, gitCache), 'main-repo');
    assert.equal(gitCache.get(dir), repo);
  }
  assert.equal(gitCache.get(repo), repo);
  assert.equal(fs.existsSync(gitLog), false);
});

test('git root discovery resolves linked worktree siblings to the main repository with one Git call', t => {
  const tmp = fs.realpathSync.native(makeTmpDir('pw-agy-git-root-worktree-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = path.join(tmp, 'main-repo');
  const worktree = path.join(tmp, 'linked-checkout');
  for (const args of [
    ['init', repo],
    [
      '-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgSign=false',
      'commit', '--allow-empty', '-m', 'Initial commit',
    ],
    ['-C', repo, 'worktree', 'add', '-b', 'linked', worktree],
  ]) {
    const git = spawnSync('git', args, { encoding: 'utf8' });
    assert.equal(git.status, 0, git.stderr);
  }
  const gitLog = recordGitCalls(t, tmp);
  const projectCache = new Map();
  const gitCache = new Map();

  for (const name of ['src', 'docs']) {
    const dir = path.join(worktree, name);
    fs.mkdirSync(dir);
    assert.equal(projectOf(dir, projectCache, gitCache), 'main-repo');
    assert.equal(gitCache.get(dir), repo);
  }
  assert.equal(gitCache.get(worktree), repo);
  assert.equal(fs.readFileSync(gitLog, 'utf8'), `${worktree}\n`);
});

test('handleHookPayload keeps valid cached cwd when Stop passes ignored paths and projectOf resolves deleted git subdirs', t => {
  const tmp = makeTmpDir('pw-agy-cwd-guard-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const ponytailDir = makePonytailFixture(tmp);
  const ledgerDir = path.join(tmp, 'band');
  const repo = path.join(tmp, 'real-repo');
  fs.mkdirSync(repo, { recursive: true });
  spawnSync('git', ['init', repo], { stdio: 'ignore' });

  assert.equal(projectOf(path.join(repo, 'missing', 'nested'), new Map()), 'real-repo');

  const convId = '11111111-1111-1111-1111-111111111111';
  handleHookPayload(
    { hookEventName: 'SessionStart', conversationId: convId, workspacePaths: [repo] },
    { ledgerDir, ponytailDir, allowTempWorkspaces: true },
  );
  handleHookPayload(
    { hookEventName: 'Stop', conversationId: convId, workspacePaths: [`${os.homedir()}/`] },
    { ledgerDir, ponytailDir, allowTempWorkspaces: true },
  );
  handleHookPayload(
    { hookEventName: 'Stop', conversationId: convId, workspacePaths: [path.join(os.homedir(), '.gemini')] },
    { ledgerDir, ponytailDir, allowTempWorkspaces: true },
  );
  const cache = JSON.parse(fs.readFileSync(path.join(ledgerDir, '.agy-sessions.json'), 'utf8'));
  assert.equal(cache[convId].cwd, repo);
});

test('handleHookPayload falls back to a valid cwd after an ignored workspace path', t => {
  const tmp = makeTmpDir('pw-agy-cwd-fallback-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const ponytailDir = makePonytailFixture(tmp);
  const ledgerDir = path.join(tmp, 'band');
  const repo = path.join(tmp, 'fallback-repo');
  const secondRepo = path.join(tmp, 'second-repo');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(secondRepo, { recursive: true });
  spawnSync('git', ['init', repo], { stdio: 'ignore' });
  spawnSync('git', ['init', secondRepo], { stdio: 'ignore' });

  const convId = '22222222-2222-2222-2222-222222222222';
  handleHookPayload(
    { hookEventName: 'SessionStart', conversationId: convId, workspacePaths: [os.homedir()], cwd: repo },
    { ledgerDir, ponytailDir, allowTempWorkspaces: true },
  );
  const cache = JSON.parse(fs.readFileSync(path.join(ledgerDir, '.agy-sessions.json'), 'utf8'));
  assert.equal(cache[convId].cwd, repo);

  const convId2 = '22222222-2222-2222-2222-333333333333';
  handleHookPayload(
    {
      hookEventName: 'SessionStart',
      conversationId: convId2,
      workspacePaths: [null, os.homedir(), secondRepo],
      cwd: repo,
    },
    { ledgerDir, ponytailDir, allowTempWorkspaces: true },
  );
  const cache2 = JSON.parse(fs.readFileSync(path.join(ledgerDir, '.agy-sessions.json'), 'utf8'));
  assert.equal(cache2[convId2].cwd, secondRepo);
});

test('CLI stdin decodes multi-byte UTF-8 sequences split across chunk writes', async t => {
  const tmp = makeTmpDir('pw-agy-stdin-utf8-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const ponytailDir = makePonytailFixture(tmp);
  const ledgerDir = path.join(tmp, 'band');
  const repoDir = path.join(tmp, 'demo-utf8');
  fs.mkdirSync(repoDir, { recursive: true });
  spawnSync('git', ['init', repoDir], { stdio: 'ignore' });

  const convId = '33333333-3333-3333-3333-333333333333';
  const tPath = path.join(tmp, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
  const title = 'UTF8 ·🚀 title';
  writeJsonl(tPath, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T10:00:00Z', content: title },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-15T10:00:05Z', input_tokens: 100, cache_read_tokens: 0, output_tokens: 10, tool_calls: [] },
  ]);

  const jsonBuf = Buffer.from(
    JSON.stringify({
      hookEventName: 'Stop',
      conversationId: convId,
      workspacePaths: [repoDir],
      transcriptPath: tPath,
      customLabel: title,
    }),
    'utf8',
  );
  const splitIdx = jsonBuf.indexOf(Buffer.from([0xc2, 0xb7])) + 1;
  assert.ok(splitIdx > 1);

  const child = spawn(process.execPath, ['--no-warnings', SYNC_SCRIPT], {
    env: { ...process.env, PONYTAIL_BAND_DIR: ledgerDir, PONYTAIL_PLUGIN_DIR: ponytailDir, PONYTAIL_AGY_ALLOW_TEMP: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  child.stdout.on('data', d => { stdout += d.toString('utf8'); });
  child.stdin.write(jsonBuf.subarray(0, splitIdx));
  await new Promise(r => setTimeout(r, 15));
  const emojiIdx = jsonBuf.indexOf(Buffer.from([0xf0, 0x9f, 0x9a, 0x80])) + 2;
  child.stdin.write(jsonBuf.subarray(splitIdx, emojiIdx));
  await new Promise(r => setTimeout(r, 15));
  child.stdin.end(jsonBuf.subarray(emojiIdx));

  const code = await new Promise(resolve => child.on('close', resolve));
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(stdout.trim()), { decision: 'allow' });
  const csvText = fs.readFileSync(path.join(ledgerDir, 'demo-utf8.csv'), 'utf8');
  assert.ok(csvText.includes(title), `expected ${title} in ${csvText}`);
  assert.ok(!csvText.includes('\uFFFD'));
});

test('upsertCsvRows matches short IDs, reports exact update counts, and removes moved sibling rows', t => {
  const tmp = makeTmpDir('pw-agy-move-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const stats = {
    startedMs: 1763200000000,
    project: 'alpha',
    name: 'Move session',
    costUsd: 0.25,
    turns: 1,
    agentMs: 1000,
    tokensTotal: 100,
    tokensOutput: 20,
    tests: 'not run',
    level: 'full',
    model: 'Agy',
  };
  const keepStats = { ...stats, startedMs: 1763200005000, name: 'Stay in alpha' };

  assert.equal(
    upsertCsvRows(tmp, [
      { conversationId: 'short', project: 'alpha', stats },
      { conversationId: 'stayid', project: 'alpha', stats: keepStats },
    ]),
    2,
  );
  // Identical repeat upsert must report 0 updated rows.
  assert.equal(upsertCsvRows(tmp, [{ conversationId: 'short', project: 'alpha', stats }]), 0);
  // Updating a short-ID session increments count by 1 and deduplicates rather than adding a second row.
  assert.equal(upsertCsvRows(tmp, [{ conversationId: 'short', project: 'alpha', stats: { ...stats, turns: 2 } }]), 1);
  assert.equal(fs.readFileSync(path.join(tmp, 'alpha.csv'), 'utf8').trim().split('\n').length, 3);

  // Moving 'short' to beta prunes 'short' from alpha.csv while keeping 'stayid', then moving 'stayid' removes empty alpha.csv.
  assert.equal(upsertCsvRows(tmp, [{ conversationId: 'short', project: 'beta', stats: { ...stats, project: 'beta' } }]), 1);
  const alphaLines = fs.readFileSync(path.join(tmp, 'alpha.csv'), 'utf8').trim().split('\n');
  assert.equal(alphaLines.length, 2);
  assert.ok(!alphaLines.some(l => l.startsWith('short-')));

  assert.equal(upsertCsvRows(tmp, [{ conversationId: 'stayid', project: 'beta', stats: { ...keepStats, project: 'beta' } }]), 1);
  assert.equal(fs.existsSync(path.join(tmp, 'alpha.csv')), false);
});

test('upsertCsvRows uses the full session id in shared and separate project ledgers', t => {
  const ledgerDir = makeTmpDir('pw-agy-full-id-');
  t.after(() => fs.rmSync(ledgerDir, { recursive: true, force: true }));
  const alpha = path.join(ledgerDir, 'alpha.csv');
  const beta = path.join(ledgerDir, 'beta.csv');
  const firstId = 'abcdef12-1111-2222-3333-444444444444';
  const secondId = 'abcdef12-2222-3333-4444-555555555555';
  const startedMs = Date.parse('2026-11-15T10:00:00Z');
  const claudeRow = `abcdef12-${startedMs - 1000},2026-11-15 09:59,alpha,Claude task,,1,1.0,100,10,,,,,not run,full,claude-opus-5-5`;
  const claudeKey = claudeRow.split(',')[0];
  const stats = {
    startedMs,
    project: 'alpha',
    name: 'First session',
    costUsd: null,
    turns: 1,
    agentMs: 1000,
    tokensTotal: 100,
    tokensOutput: 10,
    tests: 'not run',
    level: 'full',
    model: 'Agy',
  };
  const first = { conversationId: firstId, project: 'alpha', stats };
  const second = { conversationId: secondId, project: 'alpha', stats: { ...stats, name: 'Second session' } };
  const keys = file => fs.readFileSync(file, 'utf8').trimEnd().split('\n').slice(1).map(line => line.split(',')[0]);
  fs.writeFileSync(alpha, `${CSV_HEADER}\n${claudeRow}\n`, 'utf8');

  upsertCsvRows(ledgerDir, [first]);
  upsertCsvRows(ledgerDir, [second]);
  assert.deepEqual(keys(alpha), [claudeKey, `${firstId}-${startedMs}`, `${secondId}-${startedMs}`]);

  upsertCsvRows(ledgerDir, [{ ...second, project: 'beta', stats: { ...second.stats, project: 'beta' } }]);
  assert.deepEqual(keys(alpha), [claudeKey, `${firstId}-${startedMs}`]);
  assert.deepEqual(keys(beta), [`${secondId}-${startedMs}`]);
  assert.ok(fs.readFileSync(alpha, 'utf8').split('\n').includes(claudeRow));
});

test('streamJsonl skips malformed JSON lines while letting onRecord exceptions propagate', t => {
  const tmp = makeTmpDir('pw-agy-stream-err-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const file = path.join(tmp, 'mixed.jsonl');
  fs.writeFileSync(file, '{"ok":1}\n{not valid json\n{"ok":2}\n', 'utf8');

  const seen = [];
  streamJsonl(file, rec => seen.push(rec.ok));
  assert.deepEqual(seen, [1, 2]);

  assert.throws(
    () =>
      streamJsonl(file, rec => {
        if (rec.ok === 2) throw new Error('callback boom');
      }),
    /callback boom/,
  );
});

test('getClaudePrices caches custom tariffs per resolved ponytailDir', t => {
  const tmp = makeTmpDir('pw-agy-prices-dir-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const d1 = path.join(tmp, 'p1');
  const d2 = path.join(tmp, 'p2');
  for (const [dir, rate] of [
    [d1, 10],
    [d2, 20],
  ]) {
    fs.mkdirSync(path.join(dir, 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'hooks', 'ponytail-band-import.js'), `exports.PRICES = { 'claude-custom-x': [${rate}, 0, 0, 0, 0] };`);
  }
  assert.equal(estimateStepCost('claude-custom-x', false, 1_000_000, 0, 0, d1), 10);
  assert.equal(estimateStepCost('claude-custom-x', false, 1_000_000, 0, 0, d2), 20);
  assert.equal(estimateStepCost('claude-custom-x', false, 1_000_000, 0, 0, path.join(tmp, 'p1', '.')), 10);
});

test('Claude Thinking, dated and Fable ids price and label correctly', t => {
  const tmp = makeTmpDir('pw-agy-claude-ids-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const ponytailDir = makePonytailFixture(tmp);

  const base = estimateStepCost('Claude Opus 4.6', false, 1_000_000, 1_000_000, 1_000_000, ponytailDir);
  assert.ok(typeof base === 'number' && base > 0, `expected a base price, got ${base}`);
  assert.equal(estimateStepCost('Claude Opus 4.6 (Thinking)', false, 1_000_000, 1_000_000, 1_000_000, ponytailDir), base);
  assert.equal(estimateStepCost('claude-opus-4-6-thinking', false, 1_000_000, 1_000_000, 1_000_000, ponytailDir), base);

  assert.equal(formatBoardModel('Claude Opus 4.6 (Thinking)'), 'Agy · Opus 4.6');
  assert.equal(formatBoardModel('claude-opus-5-20260301'), 'Agy · Opus 5');
  assert.equal(formatBoardModel('claude-opus-5-20260301-high'), 'Agy · Opus 5');
  assert.equal(formatBoardModel('claude-fable-5-2'), 'Agy · Fable 5.2');
  assert.equal(formatBoardModel('claude-opus-5-5-medium'), 'Agy · Opus 5.5');
  assert.equal(formatBoardModel('Claude Sonnet 4.5 (High)'), 'Agy · Sonnet 4.5');
  assert.equal(formatBoardModel('claude-haiku-5-5'), 'Agy · Haiku 5.5');
});

test('parseAgyTranscript skips scorePath git probes when meta.cwd is valid', t => {
  const tmp = makeTmpDir('pw-agy-skip-score-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = path.join(tmp, 'explicit-repo');
  const other = path.join(tmp, 'other-repo');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.mkdirSync(path.join(other, 'src'), { recursive: true });
  spawnSync('git', ['init', repo], { stdio: 'ignore' });
  spawnSync('git', ['init', other], { stdio: 'ignore' });

  const transcript = path.join(tmp, 't.jsonl');
  writeJsonl(transcript, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T10:00:00Z', content: 'Go' },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:00:05Z',
      tool_calls: [
        { name: 'read_file', args: { Path: JSON.stringify(path.join(other, 'src', 'a.js')) } },
        { name: 'run_command', args: { Cwd: JSON.stringify(other), CommandLine: JSON.stringify(`ls ${other}`) } },
      ],
    },
  ]);

  const cpMod = require('node:child_process');
  const origSpawnSync = cpMod.spawnSync;
  let gitCalls = 0;
  cpMod.spawnSync = function (cmd) {
    if (cmd === 'git') gitCalls++;
    return origSpawnSync.apply(this, arguments);
  };
  try {
    delete require.cache[require.resolve(SYNC_SCRIPT)];
    const { parseAgyTranscript: freshParse } = require(SYNC_SCRIPT);
    const stats = freshParse(transcript, { cwd: repo }, [], { allowTempWorkspaces: true, ponytailDir: tmp });
    assert.equal(stats.project, 'explicit-repo');
    assert.ok(gitCalls <= 1, `expected <= 1 git call, got ${gitCalls}`);
  } finally {
    cpMod.spawnSync = origSpawnSync;
    delete require.cache[require.resolve(SYNC_SCRIPT)];
    require(SYNC_SCRIPT);
  }
});

test('importAllBrains and Stop open each .jsonl transcript file only once', t => {
  const tmp = makeTmpDir('pw-agy-single-read-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const ponytailDir = makePonytailFixture(tmp);
  const brainDir = path.join(tmp, 'brain');
  const ledgerDir = path.join(tmp, 'band');
  const pId = '11111111-1111-1111-1111-111111111111';
  const cId = '22222222-2222-2222-2222-222222222222';
  const pFile = path.join(brainDir, pId, '.system_generated', 'logs', 'transcript.jsonl');
  const cFile = path.join(brainDir, cId, '.system_generated', 'logs', 'transcript.jsonl');

  writeJsonl(pFile, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T10:00:00Z', content: 'Parent' },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-15T10:00:05Z', input_tokens: 100, cache_read_tokens: 0, output_tokens: 10, tool_calls: [{ name: 'invoke_subagent', args: {} }] },
    { step_index: 2, source: 'MODEL', type: 'GENERIC', created_at: '2026-11-15T10:00:06Z', content: `Spawned subagent conversationId="${cId}"` },
  ]);
  writeJsonl(cFile, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T10:00:07Z', content: 'Child' },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-15T10:00:08Z', input_tokens: 50, cache_read_tokens: 0, output_tokens: 5, tool_calls: [] },
  ]);

  let opens = 0;
  const origOpenSync = fs.openSync;
  fs.openSync = function (p) {
    if (String(p).endsWith('.jsonl')) opens++;
    return origOpenSync.apply(this, arguments);
  };
  try {
    const res = importAllBrains({ brainDirs: [brainDir], ledgerDir, ponytailDir, allowTempWorkspaces: true });
    assert.equal(res.sessionsFound, 1);
    assert.equal(opens, 2, `expected 2 opens for 2 transcripts, got ${opens}`);

    opens = 0;
    handleHookPayload(
      { hookEventName: 'Stop', conversationId: pId, transcriptPath: pFile },
      { ledgerDir, ponytailDir, allowTempWorkspaces: true },
    );
    assert.equal(opens, 2, `expected 2 opens on Stop, got ${opens}`);
  } finally {
    fs.openSync = origOpenSync;
  }
});

test('the import record cache stays within its byte budget', t => {
  const tmp = makeTmpDir('pw-agy-record-cache-budget-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const brainDir = path.join(tmp, 'brain');
  const options = {
    brainDirs: [brainDir],
    ledgerDir: path.join(tmp, 'band'),
    ponytailDir: makePonytailFixture(tmp),
    allowTempWorkspaces: true,
    force: true,
  };
  const ids = ['11111111-1111-1111-1111-111111111111', '22222222-2222-2222-2222-222222222222'];
  const files = ids.map(id => path.join(brainDir, id, '.system_generated', 'logs', 'transcript.jsonl'));
  for (const [index, file] of files.entries()) {
    writeJsonl(file, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T10:00:00Z', content: `Session ${index + 1}` },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-15T10:00:05Z', input_tokens: 100, output_tokens: 10 },
    ]);
  }
  const limitedBudget = fs.statSync(files[0]).size + 1;
  const opens = new Map();
  const origOpenSync = fs.openSync;
  fs.openSync = function (p, ...args) {
    if (String(p).endsWith('.jsonl')) opens.set(p, (opens.get(p) || 0) + 1);
    return origOpenSync.call(this, p, ...args);
  };
  try {
    for (const [budgetOptions, expectedOpens] of [
      [{}, [1, 1]],
      [{ recordCacheMaxBytes: limitedBudget }, [1, 2]],
      [{ recordCacheMaxBytes: 0 }, [2, 2]],
    ]) {
      opens.clear();
      const result = importAllBrains({ ...options, ...budgetOptions });
      assert.equal(result.sessionsFound, 2);
      assert.deepEqual(
        files.map(file => opens.get(file)),
        expectedOpens,
        `unexpected opens for record cache budget ${budgetOptions.recordCacheMaxBytes ?? 'default'}`,
      );
    }
  } finally {
    fs.openSync = origOpenSync;
  }
});

test('estimateStepCost covers Gemini and Claude tiered pricing and CLI --import runs end-to-end', t => {
  const tmp = makeTmpDir('pw-agy-tiers-cli-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const ponytailDir = makePonytailFixture(tmp);

  const approx = (actual, expected, label) => {
    assert.ok(actual !== null && Math.abs(actual - expected) < 1e-6, `${label}: expected ${expected}, got ${actual}`);
  };

  approx(estimateStepCost('gemini-3.8-flash-high', false, 1_000_000, 1_000_000, 1_000_000, ponytailDir), 4.575, 'gemini-3.8-flash');
  approx(estimateStepCost('gemini-3.5-flash-lite', false, 1_000_000, 1_000_000, 1_000_000, ponytailDir), 2.83, 'gemini-3.5-flash-lite');
  approx(estimateStepCost('gemini-3.1-flash-lite', false, 1_000_000, 1_000_000, 1_000_000, ponytailDir), 1.775, 'gemini-3.1-flash-lite');
  approx(estimateStepCost('gemini-3.1-pro-high', false, 100_000, 100_000, 1_000_000, ponytailDir), 12.22, 'gemini-3.1-pro <=200k');
  approx(estimateStepCost('gemini-3.1-pro-high', false, 200_000, 100_000, 1_000_000, ponytailDir), 18.84, 'gemini-3.1-pro >200k');
  approx(estimateStepCost('gemini-2.5-pro', false, 1_000_000, 1_000_000, 1_000_000, ponytailDir), 11.375, 'gemini-2.5-pro');
  approx(estimateStepCost('gemini-2.5-flash', false, 1_000_000, 1_000_000, 1_000_000, ponytailDir), 2.83, 'gemini-2.5-flash');
  approx(estimateStepCost('claude-haiku-5-5', false, 50_000, 50_000, 1_000_000, ponytailDir), 0.5055, 'claude-haiku-5-5 <=100k');
  approx(estimateStepCost('claude-haiku-5-5', false, 100_000, 50_000, 1_000_000, ponytailDir), 2.5525, 'claude-haiku-5-5 >100k');

  const brainDir = path.join(tmp, 'brain');
  const ledgerDir = path.join(tmp, 'band');
  const repoDir = path.join(tmp, 'cli-import-repo');
  fs.mkdirSync(repoDir, { recursive: true });
  spawnSync('git', ['init', repoDir], { stdio: 'ignore' });

  const convId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const tFile = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
  writeJsonl(tFile, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T10:00:00Z', content: 'Run CLI import' },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-15T10:00:10Z', input_tokens: 100_000, cache_read_tokens: 0, output_tokens: 10_000, tool_calls: [{ name: 'read_file', args: { Path: JSON.stringify(path.join(repoDir, 'a.js')) } }] },
  ]);

  const res = spawnSync(
    process.execPath,
    ['--no-warnings', SYNC_SCRIPT, '--import', '--brain-dir', brainDir, '--ledger-dir', ledgerDir, '--ponytail-dir', ponytailDir],
    {
      env: { ...process.env, PONYTAIL_AGY_ALLOW_TEMP: '1' },
      encoding: 'utf8',
    },
  );
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /ponytail-agy-band import: 1 agy session\(s\) found \(0 from cache\), 1 row\(s\) updated, 1 total task\(s\)/);
  assert.doesNotMatch(res.stdout, /unreadable brain dirs/);
  assert.ok(fs.existsSync(path.join(ledgerDir, 'cli-import-repo.csv')));
  assert.ok(fs.existsSync(path.join(ledgerDir, 'board.html')));
});

const outsideWriterCases = [
  { name: 'import merges a late target row', mode: 'append' },
  { name: 'import retries a torn target read', mode: 'torn' },
  { name: 'import gives up after five changes', mode: 'always' },
  { name: 'Stop records the retry error and fails open', mode: 'always', stop: true },
  { name: 'import merges a late row into a sibling rewrite', mode: 'append', sibling: 'rewrite' },
  { name: 'import keeps a sibling that gained a row before removal', mode: 'append', sibling: 'remove' },
];

for (const { name, mode, stop, sibling } of outsideWriterCases) {
  test(`writer outside the lock: ${name}`, t => {
    const tmp = makeTmpDir('pw-agy-outside-writer-');
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const brainDir = path.join(tmp, 'brain');
    const ledgerDir = path.join(tmp, 'band');
    const projectDir = path.join(tmp, 'shop');
    const targetFile = path.join(ledgerDir, 'shop.csv');
    const siblingFile = path.join(ledgerDir, 'antigravity.csv');
    const changedFile = sibling ? siblingFile : targetFile;
    const triggerFile = sibling === 'rewrite' ? siblingFile : targetFile;
    const conversationId = 'abcdef12-1111-2222-3333-444444444444';
    const startedAt = '2026-11-15T10:00:00Z';
    const startedMs = Date.parse(startedAt);
    const transcriptPath = path.join(brainDir, conversationId, '.system_generated', 'logs', 'transcript.jsonl');
    writeJsonl(transcriptPath, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: startedAt, content: 'Merge ledger rows' },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-15T10:00:05Z',
        input_tokens: 100,
        output_tokens: 10,
        tool_calls: [{ name: 'read_file', args: { Path: JSON.stringify(path.join(projectDir, 'index.js')) } }],
      },
    ]);
    fs.mkdirSync(projectDir);
    fs.mkdirSync(ledgerDir);
    const claudeColumns = `${sibling ? 'antigravity' : 'shop'},Claude task,1.00,1,1.0,100,10,,,,,not run,full,claude-opus-5-5`;
    const claudeRow = offset => `deadbeef-${1763200000000 + offset},2026-11-15 10:00,${claudeColumns}`;
    fs.writeFileSync(targetFile, `${CSV_HEADER}\n${sibling ? '' : `${claudeRow(0)}\n`}`, 'utf8');
    if (sibling) {
      const moved = `abcdef12-${startedMs},2026-11-15 10:00,antigravity,Old row,,1,1.0,100,10,,,,,not run,full,Agy`;
      const rows = sibling === 'rewrite' ? [moved, claudeRow(0)] : [moved];
      fs.writeFileSync(siblingFile, `${CSV_HEADER}\n${rows.join('\n')}\n`, 'utf8');
    }

    const shimPath = path.join(tmp, 'outside-writer.cjs');
    fs.writeFileSync(shimPath, `
      const fs = require('node:fs');
      const mode = ${JSON.stringify(mode)};
      const changedFile = ${JSON.stringify(changedFile)};
      const trigger = ${JSON.stringify(`${triggerFile}.tmp.`)};
      const read = fs.readFileSync;
      const write = fs.writeFileSync;
      let torn = false;
      let appended = 0;
      fs.readFileSync = function (file, ...args) {
        if (mode === 'torn' && file === changedFile && !torn) {
          torn = true;
          return '';
        }
        return read.call(this, file, ...args);
      };
      fs.writeFileSync = function (file, ...args) {
        write.call(this, file, ...args);
        if (mode !== 'torn' && typeof file === 'string' && file.startsWith(trigger) && (appended === 0 || mode === 'always')) {
          const key = 'deadbeef-' + (1763200000000 + ++appended);
          fs.appendFileSync(changedFile, key + ${JSON.stringify(`,2026-11-15 10:00,${claudeColumns}\n`)});
        }
      };
    `, 'utf8');
    const env = {
      ...process.env,
      NODE_OPTIONS: `--require ${JSON.stringify(shimPath.replace(/\\/g, '/'))}`,
      PONYTAIL_BAND_DIR: ledgerDir,
      PONYTAIL_PLUGIN_DIR: path.join(tmp, 'no-ponytail'),
      PONYTAIL_AGY_BRAIN_DIRS: brainDir,
      PONYTAIL_AGY_ALLOW_TEMP: '1',
      PONYTAIL_DEFAULT_MODE: 'full',
    };
    const args = stop ? [] : ['--import', '--brain-dir', brainDir, '--json'];
    const input = stop ? JSON.stringify({ hookEventName: 'Stop', conversationId, transcriptPath, workspacePaths: [projectDir] }) : undefined;
    const res = spawnSync(process.execPath, ['--no-warnings', SYNC_SCRIPT, ...args], { env, input, encoding: 'utf8', timeout: 15000 });
    assert.equal(res.error, undefined);

    const error = `Ledger kept changing during the write: ${changedFile}`;
    if (stop) {
      assert.equal(res.status, 0, res.stderr);
      assert.deepEqual(JSON.parse(res.stdout), { decision: 'allow' });
      const { lastHookError } = inspectBandStatus({ ledgerDir, brainDirs: [brainDir], ponytailDir: env.PONYTAIL_PLUGIN_DIR });
      assert.equal(lastHookError?.event, 'Stop');
      assert.equal(lastHookError?.message, error);
    } else if (mode === 'always') {
      assert.equal(res.status, 1, res.stderr);
      assert.ok(res.stderr.includes(error), res.stderr);
    } else {
      assert.equal(res.status, 0, res.stderr);
      assert.equal(JSON.parse(res.stdout).rowsUpdated, 1);
    }

    const targetKeys = fs.readFileSync(targetFile, 'utf8').trimEnd().split('\n').slice(1).map(line => line.split(',')[0]);
    assert.equal(targetKeys.filter(key => key === `${conversationId}-${startedMs}`).length, mode === 'always' ? 0 : 1);
    const changedText = fs.readFileSync(changedFile, 'utf8');
    const claudeRows = changedText.split('\n').filter(line => line.startsWith('deadbeef-'));
    const appends = { append: 1, torn: 0, always: 5 }[mode];
    const expectedOffsets = Array.from({ length: appends + 1 }, (_, offset) => offset);
    if (sibling === 'remove') expectedOffsets.shift();
    assert.deepEqual(claudeRows, expectedOffsets.map(claudeRow));
    if (sibling) assert.doesNotMatch(changedText, /^abcdef12-/m);
    assert.ok(!fs.readdirSync(ledgerDir).some(file => file.includes('.tmp.')));
  });
}

test('CLI --import supports repeatable --project filters and --json output', t => {
  const tmp = makeTmpDir('pw-agy-project-json-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const ponytailDir = makePonytailFixture(tmp);
  const brainDir = path.join(tmp, 'brain');
  const ledgerDir = path.join(tmp, 'band');

  for (const [id, proj] of [
    ['11111111-1111-1111-1111-111111111111', 'Alpha'],
    ['22222222-2222-2222-2222-222222222222', 'beta'],
    ['33333333-3333-3333-3333-333333333333', 'gamma'],
  ]) {
    const r = path.join(tmp, proj);
    fs.mkdirSync(r, { recursive: true });
    writeJsonl(path.join(brainDir, id, '.system_generated', 'logs', 'transcript.jsonl'), [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T10:00:00Z', content: `Work in ${proj}` },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-15T10:00:05Z', input_tokens: 100, cache_read_tokens: 0, output_tokens: 10, tool_calls: [{ name: 'read_file', args: { Path: JSON.stringify(path.join(r, 'f.js')) } }] },
    ]);
  }

  const res = spawnSync(
    process.execPath,
    [
      '--no-warnings',
      SYNC_SCRIPT,
      '--import',
      '--brain-dir',
      brainDir,
      '--ledger-dir',
      ledgerDir,
      '--ponytail-dir',
      ponytailDir,
      '--project',
      'alpha',
      '--project',
      'gamma',
      '--json',
    ],
    { env: { ...process.env, PONYTAIL_AGY_ALLOW_TEMP: '1' }, encoding: 'utf8' },
  );
  assert.equal(res.status, 0, res.stderr);
  const json = JSON.parse(res.stdout.trim());
  assert.equal(json.sessionsFound, 2);
  assert.equal(json.rowsUpdated, 2);
  assert.equal(json.totalBoardTasks, 2);
  assert.equal(fs.existsSync(path.join(ledgerDir, 'Alpha.csv')), true);
  assert.equal(fs.existsSync(path.join(ledgerDir, 'gamma.csv')), true);
  assert.equal(fs.existsSync(path.join(ledgerDir, 'beta.csv')), false);
});

test('session titles truncate by code point without U+FFFD', t => {
  const tmp = makeTmpDir('pw-agy-title-code-point-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const transcriptPath = path.join(tmp, 'transcript.jsonl');
  const promptTitle = 'a'.repeat(59) + '\u{1F600}';
  const label = 'b'.repeat(119) + '\u{1F600}';
  writeJsonl(transcriptPath, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T10:00:00Z', content: promptTitle + 'tail' },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-15T10:00:05Z' },
  ]);

  const parseOptions = { defaultLevel: 'full' };
  assert.equal(parseAgyTranscript(transcriptPath, {}, [], parseOptions).name, promptTitle);
  assert.equal(parseAgyTranscript(transcriptPath, { customLabel: label + 'x' }, [], parseOptions).name, label);

  const id = '33333333-4444-5555-6666-777777777777';
  const ledgerDir = path.join(tmp, 'band');
  const cachePath = path.join(ledgerDir, '.agy-sessions.json');
  const hookOptions = { ledgerDir, ponytailDir: tmp };
  const payload = { hookEventName: 'SessionStart', conversationId: id };
  handleHookPayload({ ...payload, customLabel: label + 'x' }, hookOptions);
  const cache = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  assert.equal(cache[id].customLabel, label);

  const legacyLabel = 'c'.repeat(119);
  cache[id].customLabel = legacyLabel + '\uD83D';
  fs.writeFileSync(cachePath, JSON.stringify(cache), 'utf8');
  handleHookPayload(payload, hookOptions);
  assert.equal(JSON.parse(fs.readFileSync(cachePath, 'utf8'))[id].customLabel, legacyLabel);
});

test('handleHookPayload persists customLabel/title and PONYTAIL_AGY_BRAIN_DIRS overrides default brain scan', t => {
  const tmp = makeTmpDir('pw-agy-label-env-');
  const prevEnv = process.env.PONYTAIL_AGY_BRAIN_DIRS;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.PONYTAIL_AGY_BRAIN_DIRS;
    else process.env.PONYTAIL_AGY_BRAIN_DIRS = prevEnv;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const ponytailDir = makePonytailFixture(tmp);
  const b1 = path.join(tmp, 'b1');
  const b2 = path.join(tmp, 'b2');
  const ledgerDir = path.join(tmp, 'band');
  const id = '44444444-4444-4444-4444-444444444444';
  const tFile = path.join(b1, id, '.system_generated', 'logs', 'transcript.jsonl');
  writeJsonl(tFile, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T10:00:00Z', content: 'Ignored prompt name' },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-15T10:00:05Z', input_tokens: 100, cache_read_tokens: 0, output_tokens: 10, tool_calls: [] },
  ]);

  process.env.PONYTAIL_AGY_BRAIN_DIRS = [b1, b2, path.join(tmp, 'nonexistent')].join(path.delimiter);
  handleHookPayload(
    { hookEventName: 'SessionStart', conversationId: id, customLabel: 'Pinned  Integration\nTitle' },
    { ledgerDir, ponytailDir, allowTempWorkspaces: true },
  );
  handleHookPayload(
    { hookEventName: 'Stop', conversationId: id, transcriptPath: tFile },
    { ledgerDir, ponytailDir, allowTempWorkspaces: true },
  );
  const res = importAllBrains({ ledgerDir, ponytailDir, allowTempWorkspaces: true });
  assert.equal(res.sessionsFound, 1);
  const csv = fs.readFileSync(path.join(ledgerDir, 'antigravity.csv'), 'utf8');
  assert.ok(csv.includes('Pinned Integration Title'));
  assert.ok(!csv.includes('Ignored prompt name'));
});

test('CLI --help/-h prints usage and --status reports diagnostics without mutating disk', t => {
  const tmp = makeTmpDir('pw-agy-help-status-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  for (const flag of ['--help', '-h']) {
    const helpRes = spawnSync(process.execPath, ['--no-warnings', SYNC_SCRIPT, flag], { encoding: 'utf8' });
    assert.equal(helpRes.status, 0, helpRes.stderr);
    assert.match(helpRes.stdout, /--import/);
    assert.match(helpRes.stdout, /--status/);
    assert.match(helpRes.stdout, /--project/);
  }

  const brainDir = path.join(tmp, 'brain');
  const uncreatedLedger = path.join(tmp, 'band-uncreated');
  const convId = '55555555-5555-5555-5555-555555555555';
  const tFile = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
  writeJsonl(tFile, []);

  assert.equal(collectBrainSessions([brainDir]).length, 1);

  const standaloneRes = spawnSync(
    process.execPath,
    ['--no-warnings', SYNC_SCRIPT, '--status', '--brain-dir', brainDir, '--ledger-dir', uncreatedLedger, '--ponytail-dir', tmp, '--json'],
    { encoding: 'utf8' },
  );
  assert.equal(standaloneRes.status, 0, standaloneRes.stderr);
  const st = JSON.parse(standaloneRes.stdout.trim());
  assert.deepEqual(st.brainDirs, [brainDir]);
  assert.equal(st.conversationCount, 1);
  assert.equal(st.ledgerDir, uncreatedLedger);
  assert.deepEqual(st.csvFiles, []);
  assert.equal(st.ponytailDir, null);
  assert.equal(st.boardMode, 'standalone');
  assert.equal(fs.existsSync(uncreatedLedger), false);

  const ponytailDir = makePonytailFixture(tmp);
  fs.mkdirSync(uncreatedLedger, { recursive: true });
  fs.writeFileSync(path.join(uncreatedLedger, 'demo.csv'), `${CSV_HEADER}\n`, 'utf8');

  const humanRes = spawnSync(
    process.execPath,
    ['--no-warnings', SYNC_SCRIPT, '--status', '--brain-dir', brainDir, '--ledger-dir', uncreatedLedger, '--ponytail-dir', ponytailDir],
    { encoding: 'utf8' },
  );
  assert.equal(humanRes.status, 0, humanRes.stderr);
  assert.match(humanRes.stdout, /conversations: 1/);
  assert.match(humanRes.stdout, /1 csv file\(s\)/);
  assert.match(humanRes.stdout, /boardMode: ponytail/);

  const direct = inspectBandStatus({ brainDirs: [brainDir], ledgerDir: uncreatedLedger, ponytailDir });
  assert.deepEqual(direct.csvFiles, ['demo.csv']);
  assert.equal(direct.boardMode, 'ponytail');

  const emptyDirect = inspectBandStatus({ brainDirs: [], ledgerDir: uncreatedLedger, ponytailDir: tmp });
  assert.deepEqual(emptyDirect.brainDirs, []);
  assert.equal(emptyDirect.conversationCount, 0);
});

test('defaultBrainDirs finds extra antigravity channels', t => {
  const home = makeTmpDir('pw-agy-home-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const gemini = path.join(home, '.gemini');
  // Extras are created as zeta, alpha, mu: neither creation nor reverse readdir order is sorted.
  for (const name of ['antigravity-zeta', 'antigravity-cli', 'antigravity-alpha', 'antigravity', 'antigravity-ide', 'antigravity-mu']) {
    fs.mkdirSync(path.join(gemini, name, 'brain'), { recursive: true });
  }
  // Entries without a brain directory, or not named antigravity*, are ignored.
  fs.mkdirSync(path.join(gemini, 'antigravity-empty'), { recursive: true });
  fs.mkdirSync(path.join(gemini, 'other', 'brain'), { recursive: true });

  const env = { ...process.env, HOME: home, USERPROFILE: home };
  delete env.PONYTAIL_AGY_BRAIN_DIRS;
  const res = spawnSync(
    process.execPath,
    ['--no-warnings', SYNC_SCRIPT, '--status', '--json', '--ledger-dir', path.join(home, 'band'), '--ponytail-dir', home],
    { encoding: 'utf8', env },
  );
  assert.equal(res.status, 0, res.stderr);
  const st = JSON.parse(res.stdout.trim());
  const expected = ['antigravity-cli', 'antigravity', 'antigravity-ide', 'antigravity-alpha', 'antigravity-mu', 'antigravity-zeta'].map(
    name => path.join(gemini, name, 'brain'),
  );
  assert.deepEqual(st.brainDirs, expected);

  // tmpfs lists names already sorted; reverse readdir for .gemini so the sort itself is exercised.
  const origReaddirSync = fs.readdirSync;
  const origHome = process.env.HOME;
  const origBrainDirs = process.env.PONYTAIL_AGY_BRAIN_DIRS;
  fs.readdirSync = function (p, ...rest) {
    const out = origReaddirSync.call(this, p, ...rest);
    return path.resolve(String(p)) === gemini ? [...out].reverse() : out;
  };
  process.env.HOME = home;
  delete process.env.PONYTAIL_AGY_BRAIN_DIRS;
  try {
    assert.deepEqual(inspectBandStatus({ ledgerDir: path.join(home, 'band'), ponytailDir: home }).brainDirs, expected);
  } finally {
    fs.readdirSync = origReaddirSync;
    if (origHome === undefined) delete process.env.HOME;
    else process.env.HOME = origHome;
    if (origBrainDirs === undefined) delete process.env.PONYTAIL_AGY_BRAIN_DIRS;
    else process.env.PONYTAIL_AGY_BRAIN_DIRS = origBrainDirs;
  }
});

test('sweepStaleTempFiles keeps ledger CSVs with .tmp. in the project name', t => {
  const tmp = makeTmpDir('pw-agy-sweep-ledger-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const ledger = path.join(tmp, 'report.tmp.123.csv');
  const staleTmp = path.join(tmp, 'a.csv.tmp.1.2.3');
  const csv = `${CSV_HEADER}\n`;
  fs.writeFileSync(ledger, csv, 'utf8');
  fs.writeFileSync(staleTmp, 'old', 'utf8');
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(ledger, past, past);
  fs.utimesSync(staleTmp, past, past);

  assert.equal(sweepStaleTempFiles(tmp), 1);
  assert.equal(fs.readFileSync(ledger, 'utf8'), csv);
  assert.equal(fs.existsSync(staleTmp), false);
});

test('withLedgerLock sweeps stale atomic write temp files and honors PONYTAIL_LOCK_TIMEOUT_MS', t => {
  const tmp = makeTmpDir('pw-agy-sweep-timeout-');
  const prevTimeout = process.env.PONYTAIL_LOCK_TIMEOUT_MS;
  t.after(() => {
    if (prevTimeout === undefined) delete process.env.PONYTAIL_LOCK_TIMEOUT_MS;
    else process.env.PONYTAIL_LOCK_TIMEOUT_MS = prevTimeout;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const ledgerDir = path.join(tmp, 'band');
  fs.mkdirSync(ledgerDir, { recursive: true });
  const staleTmp = path.join(ledgerDir, 'proj.csv.tmp.99999.1000.1');
  const freshTmp = path.join(ledgerDir, 'proj.csv.tmp.99999.1000.2');
  const realCsv = path.join(ledgerDir, 'proj.csv');
  fs.writeFileSync(staleTmp, 'old', 'utf8');
  fs.writeFileSync(freshTmp, 'new', 'utf8');
  fs.writeFileSync(realCsv, `${CSV_HEADER}\n`, 'utf8');
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(staleTmp, past, past);

  assert.equal(sweepStaleTempFiles(path.join(tmp, 'missing-dir'), 15000), 0);
  withLedgerLock(ledgerDir, () => {});
  assert.equal(fs.existsSync(staleTmp), false);
  assert.equal(fs.existsSync(freshTmp), true);
  assert.equal(fs.existsSync(realCsv), true);

  const lockFile = path.join(ledgerDir, '.agy-band.lock');
  fs.writeFileSync(lockFile, '12345\n', 'utf8');
  process.env.PONYTAIL_LOCK_TIMEOUT_MS = '40';
  const start = Date.now();
  assert.throws(() => withLedgerLock(ledgerDir, () => {}), /Timed out waiting for ledger lock/);
  assert.ok(Date.now() - start < 1000, 'should honor PONYTAIL_LOCK_TIMEOUT_MS instead of waiting 5000ms');
});

test('withLedgerLock does not reap a lock held by a live process', t => {
  const tmp = makeTmpDir('pw-agy-live-lock-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const ledgerDir = path.join(tmp, 'band');
  fs.mkdirSync(ledgerDir, { recursive: true });
  const lockFile = path.join(ledgerDir, '.agy-band.lock');

  // A 60 s old lock owned by a live pid must not be reaped.
  const liveToken = `${process.pid}:${Date.now() - 60_000}:1\n`;
  fs.writeFileSync(lockFile, liveToken, 'utf8');
  const staleAge = new Date(Date.now() - 60_000);
  fs.utimesSync(lockFile, staleAge, staleAge);

  let entered = false;
  assert.throws(
    () =>
      withLedgerLock(
        ledgerDir,
        () => {
          entered = true;
        },
        { timeoutMs: 60 },
      ),
    /Timed out waiting for ledger lock/,
  );
  assert.equal(entered, false);
  assert.equal(fs.readFileSync(lockFile, 'utf8'), liveToken);

  // A 60 s old lock whose pid returns EPERM (live process owned by another user) must not be reaped.
  const epermPid = 424242;
  const epermToken = `${epermPid}:${Date.now() - 60_000}:1\n`;
  fs.writeFileSync(lockFile, epermToken, 'utf8');
  fs.utimesSync(lockFile, staleAge, staleAge);
  const origKill = process.kill;
  process.kill = function patchedKill(pid, sig) {
    if (pid === epermPid && sig === 0) {
      const err = new Error('operation not permitted');
      err.code = 'EPERM';
      throw err;
    }
    return origKill.call(this, pid, sig);
  };
  try {
    assert.throws(
      () =>
        withLedgerLock(
          ledgerDir,
          () => {
            entered = true;
          },
          { timeoutMs: 60 },
        ),
      /Timed out waiting for ledger lock/,
    );
  } finally {
    process.kill = origKill;
  }
  assert.equal(entered, false);
  assert.equal(fs.readFileSync(lockFile, 'utf8'), epermToken);

  // The same live-pid lock aged past LOCK_MAX_HOLD_MS is reaped.
  fs.writeFileSync(lockFile, liveToken, 'utf8');
  const overAge = new Date(Date.now() - LOCK_MAX_HOLD_MS - 10_000);
  fs.utimesSync(lockFile, overAge, overAge);
  const overAgeResult = withLedgerLock(ledgerDir, () => 'entered-over-age', { timeoutMs: 200 });
  assert.equal(overAgeResult, 'entered-over-age');
  assert.equal(fs.existsSync(lockFile), false);

  // A 60 s old lock naming a dead pid is reaped.
  let deadPid = 999_999;
  for (let candidate = 999_999; candidate < 1_010_000; candidate++) {
    try {
      process.kill(candidate, 0);
    } catch (err) {
      if (err && err.code === 'ESRCH') {
        deadPid = candidate;
        break;
      }
    }
  }
  fs.writeFileSync(lockFile, `${deadPid}:${Date.now() - 60_000}:1\n`, 'utf8');
  fs.utimesSync(lockFile, staleAge, staleAge);
  const deadResult = withLedgerLock(ledgerDir, () => 'entered-dead', { timeoutMs: 200 });
  assert.equal(deadResult, 'entered-dead');
  assert.equal(fs.existsSync(lockFile), false);
});

test('importAllBrains imports children of a parent with no answered turn', t => {
  const tmp = makeTmpDir('pw-agy-import-child-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const brainDir = path.join(tmp, 'brain');
  const ledgerDir = path.join(tmp, 'band');
  const parentId = '11111111-1111-1111-1111-111111111111';
  const childId = '22222222-2222-2222-2222-222222222222';
  const parentPath = path.join(brainDir, parentId, '.system_generated', 'logs', 'transcript.jsonl');
  const childPath = path.join(brainDir, childId, '.system_generated', 'logs', 'transcript.jsonl');

  writeJsonl(parentPath, [
    {
      step_index: 0,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:00:00Z',
      tool_calls: [{ name: 'invoke_subagent', args: {} }],
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'GENERIC',
      created_at: '2026-11-15T10:00:01Z',
      content: `Spawned subagent conversationId="${childId}"`,
    },
  ]);
  writeJsonl(childPath, [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-11-15T10:00:02Z',
      content: '<USER_REQUEST>\nChild task\n</USER_REQUEST>\n<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to Orchestrator (Carbon).\n</USER_SETTINGS_CHANGE>',
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:00:03Z',
      input_tokens: 50_000,
      output_tokens: 5_000,
    },
  ]);
  assert.deepEqual(discoverChildIds(parentPath, parentId), [childId]);

  const options = { brainDirs: [brainDir], ledgerDir, ponytailDir: tmp };
  const first = importAllBrains(options);
  assert.equal(first.sessionsFound, 1);
  assert.equal(first.cachedSessions, 0);
  assert.equal(first.rowsUpdated, 1);

  const csvPath = path.join(ledgerDir, 'antigravity.csv');
  const csv = fs.readFileSync(csvPath, 'utf8');
  const rows = csv.trimEnd().split('\n');
  assert.equal(rows.length, 2);
  const [key, , project, name, cost, turns, , tokens, outputTokens] = rows[1].split(',');
  assert.equal(key, `${childId}-${Date.parse('2026-11-15T10:00:02Z')}`);
  assert.deepEqual([project, name, cost, turns, tokens, outputTokens], ['antigravity', 'Child task', '0.15', '1', '55000', '5000']);

  const second = importAllBrains(options);
  assert.equal(second.sessionsFound, 1);
  assert.equal(second.cachedSessions, 1);
  assert.equal(second.rowsUpdated, 0);
  assert.equal(fs.readFileSync(csvPath, 'utf8'), csv);
});

test('a promoted child transcript is read once', t => {
  const tmp = makeTmpDir('pw-agy-promoted-child-read-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const brainDir = path.join(tmp, 'brain');
  const ledgerDir = path.join(tmp, 'band');
  const parentId = '11111111-1111-1111-1111-111111111111';
  const childId = '22222222-2222-2222-2222-222222222222';
  const parentPath = path.join(brainDir, parentId, '.system_generated', 'logs', 'transcript.jsonl');
  const childPath = path.join(brainDir, childId, '.system_generated', 'logs', 'transcript.jsonl');

  writeJsonl(parentPath, [
    { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-15T10:00:00Z', tool_calls: [{ name: 'invoke_subagent', args: {} }] },
    { step_index: 1, source: 'MODEL', type: 'GENERIC', created_at: '2026-11-15T10:00:01Z', content: `Spawned subagent conversationId="${childId}"` },
  ]);
  writeJsonl(childPath, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T10:00:02Z', content: 'Child task' },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-15T10:00:03Z', input_tokens: 500, output_tokens: 50 },
  ]);

  const opens = new Map();
  const origOpenSync = fs.openSync;
  fs.openSync = function (p, ...args) {
    if (String(p).endsWith('.jsonl')) {
      const key = path.resolve(String(p));
      opens.set(key, (opens.get(key) || 0) + 1);
    }
    return origOpenSync.call(this, p, ...args);
  };
  let result;
  try {
    result = importAllBrains({ brainDirs: [brainDir], ledgerDir, ponytailDir: tmp, allowTempWorkspaces: true });
  } finally {
    fs.openSync = origOpenSync;
  }

  assert.equal(result.sessionsFound, 1);
  assert.deepEqual(
    [parentPath, childPath].map(file => opens.get(path.resolve(file))),
    [1, 1],
    'each transcript should be opened once',
  );
  const rows = fs.readFileSync(path.join(ledgerDir, 'antigravity.csv'), 'utf8').trimEnd().split('\n');
  assert.equal(rows.length, 2);
  assert.equal(rows[1].split(',')[0], `${childId}-${Date.parse('2026-11-15T10:00:02Z')}`);
});

test('importAllBrains caches unchanged transcripts across runs, invalidates on child edits, and supports --force', t => {
  const tmp = makeTmpDir('pw-agy-import-cache-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const ponytailDir = makePonytailFixture(tmp);
  const brainDir = path.join(tmp, 'brain');
  const ledgerDir = path.join(tmp, 'band');
  const repoDir = path.join(tmp, 'cache-proj');
  fs.mkdirSync(repoDir, { recursive: true });
  spawnSync('git', ['init', repoDir], { stdio: 'ignore' });

  const pId = '66666666-6666-6666-6666-666666666666';
  const cId = '77777777-7777-7777-7777-777777777777';
  const pFile = path.join(brainDir, pId, '.system_generated', 'logs', 'transcript.jsonl');
  const cFile = path.join(brainDir, cId, '.system_generated', 'logs', 'transcript.jsonl');

  writeJsonl(pFile, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T10:00:00Z', content: 'Cache test' },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-15T10:00:05Z', input_tokens: 100, cache_read_tokens: 0, output_tokens: 10, tool_calls: [{ name: 'invoke_subagent', args: {} }, { name: 'read_file', args: { Path: JSON.stringify(path.join(repoDir, 'a.js')) } }] },
    { step_index: 2, source: 'MODEL', type: 'GENERIC', created_at: '2026-11-15T10:00:06Z', content: `Spawned subagent conversationId="${cId}"` },
  ]);
  writeJsonl(cFile, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T10:00:07Z', content: 'Child' },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-15T10:00:08Z', input_tokens: 50, cache_read_tokens: 0, output_tokens: 5, tool_calls: [] },
  ]);

  let opens = 0;
  const origOpenSync = fs.openSync;
  fs.openSync = function (p) {
    if (String(p).endsWith('.jsonl')) opens++;
    return origOpenSync.apply(this, arguments);
  };
  try {
    const r1 = importAllBrains({ brainDirs: [brainDir], ledgerDir, ponytailDir, allowTempWorkspaces: true });
    assert.equal(r1.sessionsFound, 1);
    assert.equal(r1.cachedSessions, 0);
    assert.equal(opens, 2);
    assert.equal(fs.existsSync(path.join(ledgerDir, '.agy-import-cache.json')), true);

    opens = 0;
    const r2 = importAllBrains({ brainDirs: [brainDir], ledgerDir, ponytailDir, allowTempWorkspaces: true });
    assert.equal(r2.sessionsFound, 1);
    assert.equal(r2.cachedSessions, 1);
    assert.equal(r2.rowsUpdated, 0);
    assert.equal(opens, 0, 'warm importAllBrains should perform 0 .jsonl opens');

    // Touch child transcript with extra tokens -> must invalidate parent's rootCache.
    opens = 0;
    fs.appendFileSync(
      cFile,
      `${JSON.stringify({ step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-15T10:00:09Z', input_tokens: 30, cache_read_tokens: 0, output_tokens: 5, tool_calls: [] })}\n`,
    );
    const future = new Date(Date.now() + 2000);
    fs.utimesSync(cFile, future, future);
    const r3 = importAllBrains({ brainDirs: [brainDir], ledgerDir, ponytailDir, allowTempWorkspaces: true });
    assert.equal(r3.cachedSessions, 0);
    assert.equal(r3.rowsUpdated, 1);
    assert.ok(opens >= 1);
  } finally {
    fs.openSync = origOpenSync;
  }

  const cliForce = spawnSync(
    process.execPath,
    ['--no-warnings', SYNC_SCRIPT, '--import', '--force', '--brain-dir', brainDir, '--ledger-dir', ledgerDir, '--ponytail-dir', ponytailDir, '--json'],
    { env: { ...process.env, PONYTAIL_AGY_ALLOW_TEMP: '1' }, encoding: 'utf8' },
  );
  assert.equal(cliForce.status, 0, cliForce.stderr);
  const parsedForce = JSON.parse(cliForce.stdout.trim());
  assert.equal(parsedForce.sessionsFound, 1);
  assert.equal(parsedForce.cachedSessions, 0);
});

test('importAllBrains re-parses cache entries written by another plugin version', t => {
  const tmp = makeTmpDir('pw-agy-import-cache-version-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const brainDir = path.join(tmp, 'brain');
  const ledgerDir = path.join(tmp, 'band');
  const ponytailDir = makePonytailFixture(tmp);
  const options = { brainDirs: [brainDir], ledgerDir, ponytailDir };
  const id = '66666666-6666-6666-6666-666666666666';
  const transcriptPath = path.join(brainDir, id, '.system_generated', 'logs', 'transcript.jsonl');
  writeJsonl(transcriptPath, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T10:00:00Z', content: 'Cache version test' },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-15T10:00:05Z', input_tokens: 100, output_tokens: 10, tool_calls: [] },
  ]);

  const firstImport = importAllBrains(options);
  assert.equal(firstImport.sessionsFound, 1);
  assert.equal(firstImport.cachedSessions, 0);

  const cacheFile = path.join(ledgerDir, '.agy-import-cache.json');
  const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  assert.equal(cache.pluginVersion, require(path.join(PLUGIN_ROOT, 'package.json')).version);
  cache.pluginVersion = '0.0.0-old';
  fs.writeFileSync(cacheFile, JSON.stringify(cache), 'utf8');

  const secondImport = importAllBrains(options);
  assert.equal(secondImport.sessionsFound, 1);
  assert.equal(secondImport.cachedSessions, 0);

  const thirdImport = importAllBrains(options);
  assert.equal(thirdImport.cachedSessions, 1);
});

test('import skips rows whose transcripts changed after they were parsed', t => {
  const tmp = makeTmpDir('pw-agy-import-stale-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const ponytailDir = makePonytailFixture(tmp);
  const brainDir = path.join(tmp, 'brain');
  const ledgerDir = path.join(tmp, 'band');
  const repoDir = path.join(tmp, 'stale-proj');
  fs.mkdirSync(repoDir, { recursive: true });
  spawnSync('git', ['init', repoDir], { stdio: 'ignore' });
  const options = { brainDirs: [brainDir], ledgerDir, ponytailDir, allowTempWorkspaces: true };

  const staleId = '12121212-1212-1212-1212-121212121212';
  const childId = '34343434-3434-3434-3434-343434343434';
  const freshId = '56565656-5656-5656-5656-565656565656';
  const transcriptOf = id => path.join(brainDir, id, '.system_generated', 'logs', 'transcript.jsonl');
  const turn = (label, extraCalls = []) => [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T10:00:00Z', content: label },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-15T10:00:05Z', input_tokens: 100, cache_read_tokens: 0, output_tokens: 10, tool_calls: [...extraCalls, { name: 'read_file', args: { Path: JSON.stringify(path.join(repoDir, 'a.js')) } }] },
  ];
  writeJsonl(transcriptOf(staleId), [
    ...turn('Stale root', [{ name: 'invoke_subagent', args: {} }]),
    { step_index: 2, source: 'MODEL', type: 'GENERIC', created_at: '2026-11-15T10:00:06Z', content: `Spawned subagent conversationId="${childId}"` },
  ]);
  writeJsonl(transcriptOf(childId), turn('Child'));
  writeJsonl(transcriptOf(freshId), turn('Fresh root'));

  const csvText = () => fs.readdirSync(ledgerDir)
    .filter(f => f.endsWith('.csv'))
    .map(f => fs.readFileSync(path.join(ledgerDir, f), 'utf8'))
    .join('\n');

  // Grow the stale root's transcript when the import takes the ledger lock, i.e. after parsing.
  let lockOpens = 0;
  const origOpenSync = fs.openSync;
  fs.openSync = function (p, flags) {
    if (path.basename(String(p)) === '.agy-band.lock' && flags === 'wx' && lockOpens++ === 0) {
      fs.appendFileSync(
        transcriptOf(staleId),
        `${JSON.stringify({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-15T10:00:09Z', input_tokens: 30, cache_read_tokens: 0, output_tokens: 5, tool_calls: [] })}\n`,
      );
    }
    return origOpenSync.apply(this, arguments);
  };
  let res;
  try {
    res = importAllBrains(options);
  } finally {
    fs.openSync = origOpenSync;
  }
  assert.equal(lockOpens, 1);
  assert.equal(res.sessionsFound, 2);
  assert.equal(res.staleSkipped, 1);
  assert.equal(res.rowsUpdated, 1);
  assert.match(formatImportText(res), /skipped 1 session\(s\) whose transcripts changed during import/);
  const afterFirst = csvText();
  assert.ok(afterFirst.includes(freshId), 'fresh root row written');
  assert.ok(!afterFirst.includes(staleId), 'stale root row not written');
  const { meta } = readSessionMeta(path.join(ledgerDir, '.agy-sessions.json'));
  assert.equal(meta[childId]?.rolledInto, undefined, 'stale roll-up not recorded');
  const cache = JSON.parse(fs.readFileSync(path.join(ledgerDir, '.agy-import-cache.json'), 'utf8'));
  assert.equal(cache.entries[staleId], undefined, 'stale root not cached');
  assert.equal(cache.entries[childId], undefined, 'stale child not cached');
  assert.ok(cache.entries[freshId], 'fresh root cached');

  const second = importAllBrains(options);
  assert.equal(second.staleSkipped, 0);
  assert.equal(second.rowsUpdated, 1);
  assert.ok(csvText().includes(staleId), 'stale root imported once unchanged');
  assert.doesNotMatch(formatImportText(second), /changed during import/);
});

test('CLI rejects invalid flags, missing values, --*=*, orphan modifiers, and conflicting modes with exit 2', () => {
  const invalidCases = [
    ['--unknown'],
    ['-x'],
    ['positional-arg'],
    ['--brain-dir'],
    ['--project'],
    ['--ledger-dir'],
    ['--ponytail-dir'],
    ['--brain-dir', ''],
    ['--project', ''],
    ['--brain-dir', '--json'],
    ['--brain-dir', '--help'],
    ['--brain-dir=foo'],
    ['--import=true'],
    ['--force'],
    ['--json'],
    ['--project', 'foo'],
    ['--brain-dir', 'foo'],
    ['--ledger-dir', 'foo'],
    ['--ponytail-dir', 'foo'],
    ['--import', '--status'],
    ['--unknown', '--help'],
    ['--help', '--unknown'],
    ['--import=false', '-h'],
  ];

  for (const args of invalidCases) {
    const res = spawnSync(process.execPath, ['--no-warnings', SYNC_SCRIPT, ...args], {
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.equal(res.error, undefined, `unexpected error for ${JSON.stringify(args)}: ${res.error}`);
    assert.equal(res.status, 2, `expected exit 2 for ${JSON.stringify(args)}, got ${res.status} stderr=${res.stderr}`);
    assert.equal(res.stdout, '', `expected empty stdout for ${JSON.stringify(args)}`);
    assert.ok(res.stderr.includes('--help'), `expected --help hint on stderr for ${JSON.stringify(args)}`);
  }

  for (const helpArgs of [['--import', '--help'], ['--import', '--status', '-h']]) {
    const res = spawnSync(process.execPath, ['--no-warnings', SYNC_SCRIPT, ...helpArgs], {
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.equal(res.error, undefined);
    assert.equal(res.status, 0, res.stderr);
    assert.ok(res.stdout.includes('Usage:'));
    assert.equal(res.stderr, '');
  }
});

test('hook stdin handles BOM Stop payloads, malformed Stop JSON, non-Stop errors, and ledger lock timeout fail-open', t => {
  const tmp = makeTmpDir('pw-agy-stdin-failopen-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const ponytailDir = makePonytailFixture(tmp);
  const ledgerDir = path.join(tmp, 'band');
  const repoDir = path.join(tmp, 'bom-proj');
  fs.mkdirSync(repoDir, { recursive: true });
  spawnSync('git', ['init', repoDir], { stdio: 'ignore' });

  const convId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const tPath = path.join(tmp, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
  writeJsonl(tPath, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T10:00:00Z', content: 'BOM Stop test' },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-15T10:00:05Z', input_tokens: 100, cache_read_tokens: 0, output_tokens: 10, tool_calls: [] },
  ]);

  const baseEnv = {
    ...process.env,
    PONYTAIL_BAND_DIR: ledgerDir,
    PONYTAIL_PLUGIN_DIR: ponytailDir,
    PONYTAIL_AGY_ALLOW_TEMP: '1',
  };

  // (a) UTF-8 BOM-prefixed valid Stop payload persists CSV row and allows Stop.
  const bomPayload = `\uFEFF${JSON.stringify({
    hookEventName: 'Stop',
    conversationId: convId,
    workspacePaths: [repoDir],
    transcriptPath: tPath,
  })}`;
  const bomRes = spawnSync(process.execPath, ['--no-warnings', SYNC_SCRIPT], {
    input: bomPayload,
    env: baseEnv,
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(bomRes.error, undefined);
  assert.equal(bomRes.status, 0, bomRes.stderr);
  assert.deepEqual(JSON.parse(bomRes.stdout.trim()), { decision: 'allow' });
  const csvPath = path.join(ledgerDir, 'bom-proj.csv');
  assert.equal(fs.existsSync(csvPath), true);
  assert.ok(fs.readFileSync(csvPath, 'utf8').includes('BOM Stop test'));

  // (b) Malformed/truncated Stop JSON still fails open with { decision: 'allow' }; non-Stop returns {}.
  for (const malformedStop of ['{"hookEventName":"Stop","broken":', '\uFEFF{"hookEventName" : "Stop", "x":']) {
    const res = spawnSync(process.execPath, ['--no-warnings', SYNC_SCRIPT], {
      input: malformedStop,
      env: baseEnv,
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(JSON.parse(res.stdout.trim()), { decision: 'allow' });
  }
  const badStart = spawnSync(process.execPath, ['--no-warnings', SYNC_SCRIPT], {
    input: '{"hookEventName":"SessionStart","broken":',
    env: baseEnv,
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(badStart.status, 0, badStart.stderr);
  assert.deepEqual(JSON.parse(badStart.stdout.trim()), {});

  // (c) Active .agy-band.lock timeout during Stop still exits 0 with { decision: 'allow' }.
  const lockPath = path.join(ledgerDir, '.agy-band.lock');
  fs.writeFileSync(lockPath, '99999\n', 'utf8');
  const lockedStop = spawnSync(process.execPath, ['--no-warnings', SYNC_SCRIPT], {
    input: JSON.stringify({
      hookEventName: 'Stop',
      conversationId: convId,
      workspacePaths: [repoDir],
      transcriptPath: tPath,
    }),
    env: { ...baseEnv, PONYTAIL_LOCK_TIMEOUT_MS: '40' },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(lockedStop.error, undefined);
  assert.equal(lockedStop.status, 0, lockedStop.stderr);
  assert.deepEqual(JSON.parse(lockedStop.stdout.trim()), { decision: 'allow' });
});

test('importAllBrains and CLI --import prune vanished cache entries per brain dir while preserving --project and sibling dirs', t => {
  const tmp = makeTmpDir('pw-agy-cache-prune-');
  const prevBrainEnv = process.env.PONYTAIL_AGY_BRAIN_DIRS;
  t.after(() => {
    if (prevBrainEnv === undefined) delete process.env.PONYTAIL_AGY_BRAIN_DIRS;
    else process.env.PONYTAIL_AGY_BRAIN_DIRS = prevBrainEnv;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const ponytailDir = makePonytailFixture(tmp);
  const ledgerDir = path.join(tmp, 'band');
  const brainA = path.join(tmp, 'brain-a');
  const brainASibling = path.join(tmp, 'brain-a2');
  const repoAlpha = path.join(tmp, 'alpha');
  const repoBeta = path.join(tmp, 'beta');
  for (const r of [repoAlpha, repoBeta]) {
    fs.mkdirSync(r, { recursive: true });
    spawnSync('git', ['init', r], { stdio: 'ignore' });
  }

  const mkSession = (bDir, id, repo) => {
    const tPath = path.join(bDir, id, '.system_generated', 'logs', 'transcript.jsonl');
    writeJsonl(tPath, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T10:00:00Z', content: `Task ${id}` },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-15T10:00:05Z', input_tokens: 100, cache_read_tokens: 0, output_tokens: 10, tool_calls: [{ name: 'read_file', args: { Path: JSON.stringify(path.join(repo, 'index.js')) } }] },
    ]);
  };

  const idA = '11111111-aaaa-1111-1111-111111111111';
  const idBeta = '22222222-bbbb-2222-2222-222222222222';
  const idSibling = '33333333-cccc-3333-3333-333333333333';
  mkSession(brainA, idA, repoAlpha);
  mkSession(brainA, idBeta, repoBeta);
  mkSession(brainASibling, idSibling, repoBeta);

  const cacheFile = path.join(ledgerDir, '.agy-import-cache.json');
  const readEntries = () => JSON.parse(fs.readFileSync(cacheFile, 'utf8')).entries;

  process.env.PONYTAIL_AGY_BRAIN_DIRS = `${brainA}${path.delimiter}${brainASibling}`;
  importAllBrains({ ledgerDir, ponytailDir, allowTempWorkspaces: true });
  assert.equal(Object.keys(readEntries()).length, 3);

  // (1) Partial --brain-dir scan keeps sibling brain-a2 entry (even if brain-a2 shares brain-a prefix) while pruning vanished idA.
  fs.rmSync(path.join(brainA, idA), { recursive: true, force: true });
  fs.rmSync(path.join(brainASibling, idSibling), { recursive: true, force: true });
  importAllBrains({ brainDirs: [brainA], ledgerDir, ponytailDir, allowTempWorkspaces: true });
  let entries = readEntries();
  assert.equal(Boolean(entries[idA]), false, 'vanished session in scanned brainA must be pruned');
  assert.equal(Boolean(entries[idBeta]), true);
  assert.equal(Boolean(entries[idSibling]), true, 'unscanned sibling brain-a2 must be preserved');
  assert.ok(fs.readFileSync(path.join(ledgerDir, 'alpha.csv'), 'utf8').includes(idA), 'CSV row must remain intact');

  // (2) --project filtered CLI --import must preserve other projects/vanished entries.
  fs.rmSync(path.join(brainA, idBeta), { recursive: true, force: true });
  const projRes = spawnSync(
    process.execPath,
    ['--no-warnings', SYNC_SCRIPT, '--import', '--project', 'alpha', '--brain-dir', brainA, '--ledger-dir', ledgerDir, '--ponytail-dir', ponytailDir, '--json'],
    { env: { ...process.env, PONYTAIL_AGY_ALLOW_TEMP: '1' }, encoding: 'utf8', timeout: 15000 },
  );
  assert.equal(projRes.status, 0, projRes.stderr);
  entries = readEntries();
  assert.equal(Boolean(entries[idBeta]), true, '--project filter must not prune cache entries');

  // (3) Full --import --force via PONYTAIL_AGY_BRAIN_DIRS when sessions.size === 0 rewrites entries: {}.
  const forceRes = spawnSync(
    process.execPath,
    ['--no-warnings', SYNC_SCRIPT, '--import', '--force', '--ledger-dir', ledgerDir, '--ponytail-dir', ponytailDir, '--json'],
    { env: { ...process.env, PONYTAIL_AGY_BRAIN_DIRS: `${brainA}${path.delimiter}${brainASibling}`, PONYTAIL_AGY_ALLOW_TEMP: '1' }, encoding: 'utf8', timeout: 15000 },
  );
  assert.equal(forceRes.status, 0, forceRes.stderr);
  assert.equal(JSON.parse(forceRes.stdout.trim()).sessionsFound, 0);
  assert.deepEqual(readEntries(), {});
  assert.ok(fs.readFileSync(path.join(ledgerDir, 'beta.csv'), 'utf8').includes(idBeta));
});

test('importAllBrains keeps cache and metadata when a brain dir cannot be read', t => {
  const tmp = makeTmpDir('pw-agy-unreadable-brain-');
  const prevBrainEnv = process.env.PONYTAIL_AGY_BRAIN_DIRS;
  t.after(() => {
    if (prevBrainEnv === undefined) delete process.env.PONYTAIL_AGY_BRAIN_DIRS;
    else process.env.PONYTAIL_AGY_BRAIN_DIRS = prevBrainEnv;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const brainDir = path.join(tmp, 'brain');
  const ledgerDir = path.join(tmp, 'band');
  const ponytailDir = makePonytailFixture(tmp);
  const id = 'aaaa1111-1111-1111-1111-111111111111';
  const transcriptPath = path.join(brainDir, id, '.system_generated', 'logs', 'transcript.jsonl');
  writeJsonl(transcriptPath, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T10:00:00Z', content: 'Keep this session' },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-15T10:00:05Z', input_tokens: 100, output_tokens: 10 },
  ]);
  process.env.PONYTAIL_AGY_BRAIN_DIRS = brainDir;
  const options = { ledgerDir, ponytailDir };
  importAllBrains(options);

  const cachePath = path.join(ledgerDir, '.agy-import-cache.json');
  const readCacheEntry = () => JSON.parse(fs.readFileSync(cachePath, 'utf8')).entries[id];
  const cacheEntry = readCacheEntry();
  assert.equal(cacheEntry?.transcriptPath, transcriptPath);

  const sessionsPath = path.join(ledgerDir, '.agy-sessions.json');
  const meta = { cwd: tmp, customLabel: 'Keep this label', updatedAt: Date.now() - 31 * 24 * 60 * 60 * 1000 };
  fs.writeFileSync(sessionsPath, JSON.stringify({ [id]: meta }), 'utf8');

  const readdirSync = fs.readdirSync;
  try {
    fs.readdirSync = (dir, ...args) => {
      if (dir === brainDir) throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
      return readdirSync(dir, ...args);
    };
    importAllBrains(options);
  } finally {
    fs.readdirSync = readdirSync;
  }

  assert.deepEqual(readCacheEntry(), cacheEntry);
  assert.deepEqual(JSON.parse(fs.readFileSync(sessionsPath, 'utf8'))[id], meta);
});

test('brain-dir discovery failure is reported as unreadable and blocks metadata expiry and lastHookError clearing', t => {
  const tmp = makeTmpDir('pw-agy-discovery-failure-');
  const prevEnv = {
    PONYTAIL_AGY_BRAIN_DIRS: process.env.PONYTAIL_AGY_BRAIN_DIRS,
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
  };
  const origStatSync = fs.statSync;
  const origExistsSync = fs.existsSync;
  const origReaddirSync = fs.readdirSync;
  const restore = () => {
    fs.statSync = origStatSync;
    fs.existsSync = origExistsSync;
    fs.readdirSync = origReaddirSync;
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  t.after(() => {
    restore();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const ponytailDir = makePonytailFixture(tmp);
  const ledgerDir = path.join(tmp, 'band');
  const okBrain = path.join(tmp, 'brain-ok');
  const eioBrain = path.join(tmp, 'brain-eio');
  const home = path.join(tmp, 'home');
  const gemini = path.join(home, '.gemini');
  const geminiBrain = path.join(gemini, 'antigravity-cli', 'brain');
  for (const dir of [ledgerDir, okBrain, eioBrain, geminiBrain]) fs.mkdirSync(dir, { recursive: true });

  const sessionsPath = path.join(ledgerDir, '.agy-sessions.json');
  const lastErrorPath = path.join(ledgerDir, '.agy-last-error.json');
  const staleId = 'eeee5555-5555-5555-5555-555555555555';
  const staleMeta = { cwd: tmp, customLabel: 'Stale but kept', updatedAt: Date.now() - 60_000 };
  const lastError = { at: '2026-11-15T10:00:00.000Z', event: 'Stop', message: 'previous hook failure' };
  const seedLedger = () => {
    fs.writeFileSync(sessionsPath, JSON.stringify({ [staleId]: staleMeta }), 'utf8');
    fs.writeFileSync(lastErrorPath, JSON.stringify(lastError), 'utf8');
  };
  const ioError = (code, p) => Object.assign(new Error(`${code}: ${p}`), { code });
  const options = { ledgerDir, ponytailDir, sessionMetaTtlMs: 5000 };

  const runScenario = ({ label, setup, expectedBrainDirs, unreadable }) => {
    seedLedger();
    let status;
    let result;
    try {
      setup();
      status = inspectBandStatus(options);
      result = importAllBrains(options);
    } finally {
      restore();
    }
    assert.deepEqual(status.brainDirs, expectedBrainDirs, `${label}: status brainDirs`);
    assert.deepEqual(status.unreadableBrainDirs, [unreadable], `${label}: status unreadableBrainDirs`);
    assert.deepEqual(result.unreadableBrainDirs, [unreadable], `${label}: import unreadableBrainDirs`);
    assert.ok(formatImportText(result).includes(`unreadable brain dirs: ${unreadable}`), `${label}: import text`);
    assert.deepEqual(JSON.parse(fs.readFileSync(sessionsPath, 'utf8'))[staleId], staleMeta, `${label}: expired metadata must be kept`);
    assert.deepEqual(JSON.parse(fs.readFileSync(lastErrorPath, 'utf8')), lastError, `${label}: lastHookError must be kept`);
  };

  // A configured brain dir whose stat fails with EIO is reported instead of silently dropped.
  runScenario({
    label: 'configured dir EIO',
    setup: () => {
      process.env.PONYTAIL_AGY_BRAIN_DIRS = [okBrain, eioBrain, path.join(tmp, 'missing')].join(path.delimiter);
      fs.statSync = function (p, ...rest) {
        if (path.resolve(String(p)) === eioBrain) throw ioError('EIO', p);
        return origStatSync.call(this, p, ...rest);
      };
      // A real EIO also makes existsSync return false, which is why discovery must not gate on it.
      fs.existsSync = function (p, ...rest) {
        if (path.resolve(String(p)) === eioBrain) return false;
        return origExistsSync.call(this, p, ...rest);
      };
    },
    expectedBrainDirs: [okBrain],
    unreadable: path.resolve(eioBrain),
  });

  // An unreadable ~/.gemini is reported; known channels that still stat cleanly are scanned.
  runScenario({
    label: '~/.gemini EACCES',
    setup: () => {
      delete process.env.PONYTAIL_AGY_BRAIN_DIRS;
      process.env.HOME = home;
      process.env.USERPROFILE = home;
      fs.readdirSync = function (p, ...rest) {
        if (path.resolve(String(p)) === gemini) throw ioError('EACCES', p);
        return origReaddirSync.call(this, p, ...rest);
      };
    },
    expectedBrainDirs: [geminiBrain],
    unreadable: path.resolve(gemini),
  });

  // Control: the same default scan without discovery failures expires metadata and clears lastHookError.
  seedLedger();
  try {
    delete process.env.PONYTAIL_AGY_BRAIN_DIRS;
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    assert.equal(inspectBandStatus(options).unreadableBrainDirs, undefined);
    assert.deepEqual(importAllBrains(options).unreadableBrainDirs, []);
  } finally {
    restore();
  }
  assert.equal(Boolean(JSON.parse(fs.readFileSync(sessionsPath, 'utf8'))[staleId]), false);
  assert.equal(fs.existsSync(lastErrorPath), false);
});

test('importAllBrains prunes expired absent-transcript .agy-sessions.json entries while preserving active, fresh, and scoped metadata', t => {
  const tmp = makeTmpDir('pw-agy-session-ttl-');
  const prevBrainEnv = process.env.PONYTAIL_AGY_BRAIN_DIRS;
  t.after(() => {
    if (prevBrainEnv === undefined) delete process.env.PONYTAIL_AGY_BRAIN_DIRS;
    else process.env.PONYTAIL_AGY_BRAIN_DIRS = prevBrainEnv;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const ponytailDir = makePonytailFixture(tmp);
  const brainDir = path.join(tmp, 'brain');
  const ledgerDir = path.join(tmp, 'band');
  const repoDir = path.join(tmp, 'ttl-repo');
  fs.mkdirSync(repoDir, { recursive: true });
  spawnSync('git', ['init', repoDir], { stdio: 'ignore' });

  const activeId = 'aaaa1111-1111-1111-1111-111111111111';
  const activeTp = path.join(brainDir, activeId, '.system_generated', 'logs', 'transcript.jsonl');
  writeJsonl(activeTp, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T10:00:00Z', content: 'Active old' },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-15T10:00:05Z', input_tokens: 100, cache_read_tokens: 0, output_tokens: 10, tool_calls: [{ name: 'read_file', args: { Path: JSON.stringify(path.join(repoDir, 'a.js')) } }] },
  ]);

  fs.mkdirSync(ledgerDir, { recursive: true });
  const sessionsPath = path.join(ledgerDir, '.agy-sessions.json');
  const now = Date.now();
  const staleId = 'bbbb2222-2222-2222-2222-222222222222';
  const corruptId = 'cccc3333-3333-3333-3333-333333333333';
  const freshHookId = 'dddd4444-4444-4444-4444-444444444444';
  fs.writeFileSync(
    sessionsPath,
    JSON.stringify({
      [activeId]: { cwd: repoDir, updatedAt: now - 60_000 },
      [staleId]: { cwd: repoDir, updatedAt: now - 60_000 },
      [corruptId]: { cwd: repoDir },
    }),
    'utf8',
  );
  handleHookPayload(
    { hookEventName: 'SessionStart', conversationId: freshHookId, workspacePaths: [repoDir], customLabel: 'Fresh Start' },
    { ledgerDir, ponytailDir, allowTempWorkspaces: true },
  );

  process.env.PONYTAIL_AGY_BRAIN_DIRS = brainDir;
  const readSessions = () => JSON.parse(fs.readFileSync(sessionsPath, 'utf8'));

  // Partial scans (--project and explicit --brain-dir / options.brainDirs) must never prune .agy-sessions.json.
  importAllBrains({ ledgerDir, ponytailDir, allowTempWorkspaces: true, project: 'other', sessionMetaTtlMs: 5000 });
  assert.ok(readSessions()[staleId], '--project scan must leave .agy-sessions.json untouched');

  importAllBrains({ brainDirs: [brainDir], ledgerDir, ponytailDir, allowTempWorkspaces: true, sessionMetaTtlMs: 5000 });
  assert.ok(readSessions()[staleId], 'explicit options.brainDirs scan must leave .agy-sessions.json untouched');

  const cliPartial = spawnSync(
    process.execPath,
    ['--no-warnings', SYNC_SCRIPT, '--import', '--brain-dir', brainDir, '--ledger-dir', ledgerDir, '--ponytail-dir', ponytailDir, '--json'],
    { env: { ...process.env, PONYTAIL_AGY_ALLOW_TEMP: '1' }, encoding: 'utf8', timeout: 15000 },
  );
  assert.equal(cliPartial.status, 0, cliPartial.stderr);
  assert.ok(readSessions()[staleId], 'CLI --brain-dir must leave .agy-sessions.json untouched');

  // Unfiltered default/env import prunes expired absent-transcript entries while preserving active-old and fresh SessionStart.
  importAllBrains({ ledgerDir, ponytailDir, allowTempWorkspaces: true, sessionMetaTtlMs: 5000 });
  const after = readSessions();
  assert.equal(Boolean(after[staleId]), false, 'expired absent-transcript entry should be pruned');
  assert.equal(Boolean(after[corruptId]), false, 'entry without valid updatedAt should be pruned');
  assert.ok(after[activeId], 'old entry whose transcript exists must be retained');
  assert.equal(after[freshHookId]?.customLabel, 'Fresh Start', 'fresh SessionStart entry within TTL must be retained');
});

test('inspectBandStatus, rebuildBoardHtml, and secondary parser/env branches handle broken boards and defaults', t => {
  const dir = makeTmpDir('agy-secondary-');
  const prevDefaultMode = process.env.PONYTAIL_DEFAULT_MODE;
  const prevXdgConfig = process.env.XDG_CONFIG_HOME;
  t.after(() => {
    if (prevDefaultMode === undefined) delete process.env.PONYTAIL_DEFAULT_MODE;
    else process.env.PONYTAIL_DEFAULT_MODE = prevDefaultMode;
    if (prevXdgConfig === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdgConfig;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // 1. Broken Ponytail TypeScript board triggers fallback rendering and read-only diagnostics.
  const brokenPonytailDir = path.join(dir, 'broken-ponytail');
  const bandDir = path.join(brokenPonytailDir, 'hooks', 'band');
  fs.mkdirSync(bandDir, { recursive: true });
  fs.writeFileSync(path.join(bandDir, 'logo.ts'), 'export const LOGO = "x";\n', 'utf8');
  fs.writeFileSync(path.join(bandDir, 'board.ts'), 'export function broken( {\n', 'utf8');

  const missingLedgerDir = path.join(dir, 'nonexistent-ledger');
  const status = inspectBandStatus({ brainDirs: [], ledgerDir: missingLedgerDir, ponytailDir: brokenPonytailDir });
  assert.equal(status.ponytailDir, brokenPonytailDir);
  assert.equal(status.boardMode, 'standalone');
  assert.equal(typeof status.boardCompileError, 'string');
  assert.ok(status.boardCompileError.length > 0);
  assert.equal(fs.existsSync(missingLedgerDir), false, 'inspectBandStatus must not create missing ledgerDir');

  const cliStatus = spawnSync(
    process.execPath,
    ['--no-warnings', SYNC_SCRIPT, '--status', '--ledger-dir', missingLedgerDir, '--ponytail-dir', brokenPonytailDir, '--json'],
    { encoding: 'utf8', timeout: 15000 },
  );
  assert.equal(cliStatus.status, 0, cliStatus.stderr);
  const parsedStatus = JSON.parse(cliStatus.stdout);
  assert.equal(parsedStatus.boardMode, 'standalone');
  assert.equal(typeof parsedStatus.boardCompileError, 'string');
  assert.ok(parsedStatus.boardCompileError.length > 0);
  assert.equal(fs.existsSync(missingLedgerDir), false, 'CLI --status must not mutate disk on broken board');

  const rebuildLedgerDir = path.join(dir, 'rebuild-ledger');
  fs.mkdirSync(rebuildLedgerDir, { recursive: true });
  fs.writeFileSync(path.join(rebuildLedgerDir, 'antigravity.csv'), `${CSV_HEADER}\n`, 'utf8');
  const standaloneBuild = rebuildBoardHtml(rebuildLedgerDir, brokenPonytailDir);
  assert.equal(standaloneBuild.renderer, 'standalone');
  assert.ok(fs.existsSync(standaloneBuild.boardFile));
  const fallbackBuild = rebuildBoardHtml(rebuildLedgerDir, brokenPonytailDir);
  assert.equal(fallbackBuild.renderer, 'standalone');

  // 2. Argon/carbon/hydrogen tariffs & board model formatting.
  assert.equal(formatBoardModel('gemini-4-argon'), 'Agy · Gemini 4 Argon');
  assert.equal(formatBoardModel('gemini-4-carbon'), 'Agy · Gemini 4 Carbon');
  assert.equal(formatBoardModel('gemini-4-hydrogen'), 'Agy · Gemini 4 Hydrogen');
  assert.ok(Math.abs(estimateStepCost('gemini-4-argon', false, 1e6, 1e6, 1e6) - 12.1) < 1e-9);
  assert.ok(Math.abs(estimateStepCost('gemini-4-hydrogen', false, 1e6, 1e6, 1e6) - 9.075) < 1e-9);
  assert.equal(testsLabelFromState({ state: 'fail', failed: 2 }), '2 failed');
  assert.equal(testsLabelFromState({ state: 'fail' }), 'failed');

  // 3. >30m idle gap without ask_question is excluded from agentMs, test failure renders "2 failed",
  // and XDG_CONFIG_HOME/ponytail/config.json -> PONYTAIL_DEFAULT_MODE fallback order works.
  const transcriptPath = path.join(dir, 'brain', 'sess-secondary', '.system_generated', 'logs', 'transcript.jsonl');
  writeJsonl(transcriptPath, [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-11-15T10:00:00Z',
      content:
        '<USER_SETTINGS_CHANGE>The user changed setting `Model Selection` from Auto to gemini-4-argon.</USER_SETTINGS_CHANGE>\n<USER_REQUEST>run</USER_REQUEST>',
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:00:10Z',
      input_tokens: 1000,
      cache_read_tokens: 0,
      output_tokens: 200,
      tool_calls: [],
    },
    {
      step_index: 2,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:40:00Z',
      input_tokens: 1000,
      cache_read_tokens: 0,
      output_tokens: 200,
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }],
    },
    {
      step_index: 3,
      source: 'SYSTEM',
      type: 'GENERIC',
      created_at: '2026-11-15T10:40:10Z',
      content: 'Command exited with code 1\n2 failed, 1 passed',
    },
  ]);

  const xdgDir = path.join(dir, 'xdg');
  fs.mkdirSync(path.join(xdgDir, 'ponytail'), { recursive: true });
  fs.writeFileSync(path.join(xdgDir, 'ponytail', 'config.json'), JSON.stringify({ defaultMode: 'lite' }), 'utf8');
  delete process.env.PONYTAIL_DEFAULT_MODE;
  process.env.XDG_CONFIG_HOME = xdgDir;

  const noPonytail = path.join(dir, 'missing-ponytail');
  const cfgParsed = parseAgyTranscript(transcriptPath, {}, [], { ponytailDir: noPonytail });
  assert.equal(cfgParsed.level, 'lite');
  assert.equal(cfgParsed.agentMs, 20_000, '>30m gap without ask_question must not inflate agentMs');
  assert.equal(cfgParsed.tests, '2 failed');
  assert.equal(cfgParsed.model, 'Agy · Gemini 4 Argon');

  process.env.PONYTAIL_DEFAULT_MODE = 'ultra';
  const envParsed = parseAgyTranscript(transcriptPath, {}, [], { ponytailDir: noPonytail });
  assert.equal(envParsed.level, 'ultra');
});

test('Chain A regressions: empty brainDirs, non-object JSON recovery, child CSV dedup, lock ownership, and CLI --status conflicts', t => {
  const tmp = makeTmpDir('pw-agy-chain-a-');
  const prevLockTimeout = process.env.PONYTAIL_LOCK_TIMEOUT_MS;
  const prevAllowTemp = process.env.PONYTAIL_AGY_ALLOW_TEMP;
  t.after(() => {
    if (prevLockTimeout === undefined) delete process.env.PONYTAIL_LOCK_TIMEOUT_MS;
    else process.env.PONYTAIL_LOCK_TIMEOUT_MS = prevLockTimeout;
    if (prevAllowTemp === undefined) delete process.env.PONYTAIL_AGY_ALLOW_TEMP;
    else process.env.PONYTAIL_AGY_ALLOW_TEMP = prevAllowTemp;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const ponytailDir = makePonytailFixture(tmp);
  const ledgerDir = path.join(tmp, 'band');
  const brainDir = path.join(tmp, 'brain');
  const repoDir = path.join(tmp, 'dedup-proj');
  fs.mkdirSync(repoDir, { recursive: true });
  spawnSync('git', ['init', repoDir], { stdio: 'ignore' });
  fs.mkdirSync(ledgerDir, { recursive: true });

  // 1. Corrupt non-object JSON (.agy-sessions.json = null / [], .agy-import-cache.json = {"version":1,"entries":[]})
  const sessionsPath = path.join(ledgerDir, '.agy-sessions.json');
  const importCachePath = path.join(ledgerDir, '.agy-import-cache.json');
  const convA = '11111111-aaaa-1111-1111-111111111111';
  const oldStaleId = '22222222-bbbb-2222-2222-222222222222';
  fs.writeFileSync(sessionsPath, 'null', 'utf8');
  fs.writeFileSync(importCachePath, JSON.stringify({ version: 1, entries: [] }), 'utf8');
  handleHookPayload(
    { hookEventName: 'SessionStart', conversationId: convA, workspacePaths: [repoDir], customLabel: 'Recovered' },
    { ledgerDir, ponytailDir, allowTempWorkspaces: true },
  );
  assert.equal(JSON.parse(fs.readFileSync(sessionsPath, 'utf8'))[convA]?.customLabel, 'Recovered');

  fs.writeFileSync(sessionsPath, '[]', 'utf8');
  handleHookPayload(
    { hookEventName: 'SessionStart', conversationId: convA, workspacePaths: [repoDir], customLabel: 'ArrayRecovered' },
    { ledgerDir, ponytailDir, allowTempWorkspaces: true },
  );
  const afterArr = JSON.parse(fs.readFileSync(sessionsPath, 'utf8'));
  assert.equal(Array.isArray(afterArr), false);
  assert.equal(afterArr[convA]?.customLabel, 'ArrayRecovered');

  // 2. Explicit empty brainDirs: [] must not prune expired .agy-sessions.json or foreign cache entries.
  afterArr[oldStaleId] = { cwd: repoDir, updatedAt: Date.now() - 120_000 };
  fs.writeFileSync(sessionsPath, JSON.stringify(afterArr), 'utf8');
  const emptyRes = importAllBrains({
    brainDirs: [],
    ledgerDir,
    ponytailDir,
    allowTempWorkspaces: true,
    sessionMetaTtlMs: 1000,
    force: true,
  });
  assert.equal(emptyRes.sessionsFound, 0);
  assert.ok(JSON.parse(fs.readFileSync(sessionsPath, 'utf8'))[oldStaleId], 'brainDirs: [] must not prune .agy-sessions.json');
  const repairedCache = JSON.parse(fs.readFileSync(importCachePath, 'utf8'));
  assert.equal(Array.isArray(repairedCache.entries), false, 'non-object import cache entries must be repaired to {}');

  // Corrupt non-object .agy-sessions.json alone on unfiltered import is also repaired safely without crashing.
  const corruptOnlyLedger = path.join(tmp, 'band-corrupt');
  fs.mkdirSync(corruptOnlyLedger, { recursive: true });
  fs.writeFileSync(path.join(corruptOnlyLedger, '.agy-sessions.json'), 'null', 'utf8');
  fs.writeFileSync(path.join(corruptOnlyLedger, '.agy-import-cache.json'), JSON.stringify({ version: 1, entries: [] }), 'utf8');
  process.env.PONYTAIL_AGY_ALLOW_TEMP = '1';
  assert.doesNotThrow(() =>
    importAllBrains({ ledgerDir: corruptOnlyLedger, ponytailDir, brainDirs: [], allowTempWorkspaces: true }),
  );

  // 3. Stale standalone child CSV row written by child Stop is removed when parent rolls child up via importAllBrains.
  const parentId = 'aaaa1111-1111-1111-1111-111111111111';
  const childId = 'aaaa1111-2222-2222-2222-222222222222';
  const parentStartedAt = '2026-11-15T10:00:00Z';
  const childStartedAt = '2026-11-15T10:00:07Z';
  const parentPath = path.join(brainDir, parentId, '.system_generated', 'logs', 'transcript.jsonl');
  const childPath = path.join(brainDir, childId, '.system_generated', 'logs', 'transcript.jsonl');
  writeJsonl(parentPath, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: parentStartedAt, content: 'Parent task' },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:00:05Z',
      input_tokens: 100,
      cache_read_tokens: 0,
      output_tokens: 10,
      tool_calls: [{ name: 'invoke_subagent', args: {} }, { name: 'read_file', args: { Path: JSON.stringify(path.join(repoDir, 'index.js')) } }],
    },
    { step_index: 2, source: 'MODEL', type: 'GENERIC', created_at: '2026-11-15T10:00:06Z', content: `Spawned subagent conversationId="${childId}"` },
  ]);
  writeJsonl(childPath, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: childStartedAt, content: 'Child task' },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-15T10:00:08Z', input_tokens: 50, cache_read_tokens: 0, output_tokens: 5, tool_calls: [] },
  ]);

  const parentStartedMs = Date.parse(parentStartedAt);
  const childStartedMs = Date.parse(childStartedAt);
  const legacyParent = `aaaa1111-${parentStartedMs},2026-11-15 10:00,dedup-proj,Old parent,,1,1.0,100,10,,,,,not run,full,Agy`;
  const legacyChild = `aaaa1111-${childStartedMs},2026-11-15 10:00,antigravity,Old child,,1,1.0,50,5,,,,,not run,full,Agy`;
  for (const [mode, rollupLedger] of [['import', ledgerDir], ['Stop', path.join(tmp, 'stop-dedup-band')]]) {
    const opts = { ledgerDir: rollupLedger, ponytailDir, allowTempWorkspaces: true };
    const fallbackFile = path.join(rollupLedger, 'antigravity.csv');
    const projectFile = path.join(rollupLedger, 'dedup-proj.csv');
    handleHookPayload({ hookEventName: 'Stop', conversationId: childId, transcriptPath: childPath }, opts);
    assert.ok(fs.readFileSync(fallbackFile, 'utf8').includes(`${childId}-${childStartedMs},`));
    fs.appendFileSync(fallbackFile, `${legacyChild}\n`, 'utf8');
    fs.writeFileSync(projectFile, `${CSV_HEADER}\n${legacyParent}\n${legacyChild}\n`, 'utf8');

    if (mode === 'import') {
      const result = importAllBrains({ ...opts, brainDirs: [brainDir] });
      assert.equal(result.sessionsFound, 1);
      assert.equal(result.totalBoardTasks, 1);
    } else {
      handleHookPayload({ hookEventName: 'Stop', conversationId: parentId, transcriptPath: parentPath }, opts);
      assert.equal(rebuildBoardHtml(rollupLedger, ponytailDir).totalTasks, 1);
    }

    assert.equal(fs.existsSync(fallbackFile), false, `${mode} should remove the empty fallback ledger`);
    const rows = fs.readFileSync(projectFile, 'utf8').trimEnd().split('\n');
    assert.equal(rows.length, 2);
    assert.ok(rows[1].startsWith(`${parentId}-${parentStartedMs},`));
  }

  // 4. withLedgerLock releases on throw, preserves replaced .agy-band.lock token, and ignores invalid PONYTAIL_LOCK_TIMEOUT_MS.
  const lockLedger = path.join(tmp, 'lock-band');
  fs.mkdirSync(lockLedger, { recursive: true });
  const lockPath = path.join(lockLedger, '.agy-band.lock');
  assert.throws(
    () =>
      withLedgerLock(lockLedger, () => {
        throw new Error('boom');
      }),
    /boom/,
  );
  assert.equal(fs.existsSync(lockPath), false, '.agy-band.lock must be released when callback throws');

  withLedgerLock(lockLedger, () => {
    fs.writeFileSync(lockPath, 'other-holder:999999:1\n', 'utf8');
  });
  assert.equal(fs.readFileSync(lockPath, 'utf8'), 'other-holder:999999:1\n', 'holder must not delete a replaced lock token');
  fs.rmSync(lockPath, { force: true });

  for (const invalidTimeout of ['0', '-5', 'abc']) {
    process.env.PONYTAIL_LOCK_TIMEOUT_MS = invalidTimeout;
    fs.writeFileSync(lockPath, 'temp-blocker\n', 'utf8');
    const releaser = spawn(
      process.execPath,
      ['-e', 'setTimeout(() => require("fs").rmSync(process.argv[1], { force: true }), 120)', lockPath],
      { stdio: 'ignore' },
    );
    try {
      const ok = withLedgerLock(lockLedger, () => true);
      assert.equal(ok, true, `invalid PONYTAIL_LOCK_TIMEOUT_MS=${invalidTimeout} must fall back to 5000ms default`);
    } finally {
      if (releaser.exitCode === null) releaser.kill();
    }
  }

  // 5. CLI --status rejects --force/--project with exit 2 and prints human boardCompileError without --json.
  for (const args of [['--status', '--force'], ['--status', '--project', 'demo']]) {
    const res = spawnSync(process.execPath, ['--no-warnings', SYNC_SCRIPT, ...args], {
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.equal(res.status, 2, `expected exit 2 for ${JSON.stringify(args)}, got ${res.status}`);
    assert.ok(res.stderr.includes('--help'));
  }

  const brokenPt = path.join(tmp, 'broken-pt');
  fs.mkdirSync(path.join(brokenPt, 'hooks', 'band'), { recursive: true });
  fs.writeFileSync(path.join(brokenPt, 'hooks', 'band', 'logo.ts'), 'export const LOGO = "ok";\n', 'utf8');
  fs.writeFileSync(path.join(brokenPt, 'hooks', 'band', 'board.ts'), 'export function broken( {\n', 'utf8');
  const humanStatus = spawnSync(
    process.execPath,
    ['--no-warnings', SYNC_SCRIPT, '--status', '--ledger-dir', path.join(tmp, 'no-such-band'), '--ponytail-dir', brokenPt],
    { encoding: 'utf8', timeout: 15000 },
  );
  assert.equal(humanStatus.status, 0, humanStatus.stderr);
  assert.ok(humanStatus.stdout.includes('boardCompileError:'));
});

test('manifest versions stay in lockstep and scripts/bump-version.sh handles bumps, dry-run, guards, --gate, rollback, and --tag', () => {
  const BUMP_SCRIPT = path.join(PLUGIN_ROOT, 'scripts', 'bump-version.sh');
  const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

  // 1. Repository manifest lockstep check.
  const repoPkg = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'package.json'), 'utf8'));
  const repoPlugin = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'plugin.json'), 'utf8'));
  assert.match(repoPkg.version, SEMVER_RE);
  assert.match(repoPlugin.version, SEMVER_RE);
  assert.equal(repoPlugin.version, repoPkg.version, 'plugin.json and package.json must stay at the same version');

  const tmp = makeTmpDir('ponytail-agy-bump-');
  let seq = 0;

  function makeFixture({
    pluginVersion = '0.1.0',
    pkgVersion = '0.1.0',
    testScript = 'node -e "process.exit(0)"',
    changelog = [
      '# Changelog',
      '',
      '## [Unreleased]',
      '',
      '### Added',
      '- Draft feature',
      '',
      '## [0.1.0] - 2026-11-15',
      '',
      '### Added',
      '- Initial release',
      '',
    ].join('\n'),
  } = {}) {
    const dir = path.join(tmp, `fx-${++seq}`);
    fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
    const scriptPath = path.join(dir, 'scripts', 'bump-version.sh');
    fs.copyFileSync(BUMP_SCRIPT, scriptPath);
    fs.chmodSync(scriptPath, 0o755);
    fs.writeFileSync(
      path.join(dir, 'plugin.json'),
      JSON.stringify({ name: 'demo', version: pluginVersion }, null, 2) + '\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'demo', version: pkgVersion, scripts: { test: testScript } }, null, 2) + '\n',
      'utf8',
    );
    if (Buffer.isBuffer(changelog)) {
      fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), changelog);
    } else {
      fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), changelog, 'utf8');
    }
    return {
      dir,
      scriptPath,
      run: (args, extraEnv = {}) =>
        spawnSync(scriptPath, args, {
          cwd: dir,
          encoding: 'utf8',
          env: { ...process.env, ...extraEnv },
          timeout: 15000,
        }),
      readState: () => ({
        pluginRaw: fs.readFileSync(path.join(dir, 'plugin.json'), 'utf8'),
        pkgRaw: fs.readFileSync(path.join(dir, 'package.json'), 'utf8'),
        changelogRaw: fs.readFileSync(path.join(dir, 'CHANGELOG.md')),
      }),
    };
  }

  try {
    // 2. Help & CLI/validation rejections.
    for (const flag of ['--help', '-h']) {
      const fx = makeFixture();
      const res = fx.run([flag]);
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout, /Usage:/);
    }

    const rejectCases = [
      { args: [], setup: {} },
      { args: ['--unknown'], setup: {} },
      { args: ['patch', '-m'], setup: {} },
      { args: ['patch', '-m', ''], setup: {} },
      {
        args: ['patch', '-m', '--dry-run'],
        setup: {},
        error: 'option -m requires a note, got option --dry-run',
      },
      {
        args: ['patch', '-m', '--gate'],
        setup: {},
        error: 'option -m requires a note, got option --gate',
      },
      {
        args: ['patch', '-m', '--tag'],
        setup: {},
        error: 'option -m requires a note, got option --tag',
      },
      { args: ['patch', '--tag'], setup: {}, error: 'bump-version: --tag needs a git work tree' },
      { args: ['patch', 'minor'], setup: {} },
      { args: ['1.2'], setup: {} },
      { args: ['0.1.0'], setup: {} },
      { args: ['0.0.9'], setup: {} },
      { args: ['0.1.0-rc.1'], setup: {} },
      { args: ['0.2.01'], setup: { pluginVersion: '0.2.0', pkgVersion: '0.2.0' } },
      { args: ['1.0.0-rc.01'], setup: {} },
      {
        args: ['0.2.0'],
        setup: {
          changelog: '# Changelog\n\n## [Unreleased]\n\n## [0.2.0] - 2026-11-16\n\n## [0.1.0] - 2026-11-15\n',
        },
      },
      { args: ['patch'], setup: { changelog: Buffer.from([0xff, 0xfe, 0x0a]) } },
      { args: ['patch'], setup: { pluginVersion: '0.1.0', pkgVersion: '0.1.1' } },
    ];
    for (const tc of rejectCases) {
      const fx = makeFixture(tc.setup);
      const before = fx.readState();
      const res = fx.run(tc.args);
      assert.equal(res.status, 1, `expected exit 1 for ${JSON.stringify(tc.args)}, got ${res.status}: ${res.stdout}`);
      if (tc.error) assert.equal(res.stderr.split('\n')[0], tc.error);
      const after = fx.readState();
      assert.equal(after.pluginRaw, before.pluginRaw);
      assert.equal(after.pkgRaw, before.pkgRaw);
      assert.equal(Buffer.compare(after.changelogRaw, before.changelogRaw), 0);
    }

    const semverFx = makeFixture();
    for (const version of ['1.0.0-rc.1', '1.0.0+build.01']) {
      const res = semverFx.run([version]);
      assert.equal(res.status, 0, res.stderr);
      const { pluginRaw, pkgRaw } = semverFx.readState();
      assert.equal(JSON.parse(pluginRaw).version, version);
      assert.equal(JSON.parse(pkgRaw).version, version);
    }

    // Explicit target repairs mismatched plugin.json / package.json versions into lockstep.
    const driftFx = makeFixture({ pluginVersion: '0.1.0', pkgVersion: '0.1.1' });
    const driftRes = driftFx.run(['0.2.0']);
    assert.equal(driftRes.status, 0, driftRes.stderr);
    assert.equal(JSON.parse(driftFx.readState().pluginRaw).version, '0.2.0');
    assert.equal(JSON.parse(driftFx.readState().pkgRaw).version, '0.2.0');

    // 3. --dry-run and Keep-a-Changelog splice modes.
    const spliceFx = makeFixture();
    const beforeDry = spliceFx.readState();
    const dryRes = spliceFx.run(['--dry-run', 'minor']);
    assert.equal(dryRes.status, 0, dryRes.stderr);
    assert.match(dryRes.stdout, /dry-run: 0\.1\.0 -> 0\.2\.0/);
    assert.match(dryRes.stdout, /Would add to CHANGELOG\.md:/);
    assert.equal(spliceFx.readState().pluginRaw, beforeDry.pluginRaw);
    assert.equal(spliceFx.readState().pkgRaw, beforeDry.pkgRaw);
    assert.equal(Buffer.compare(spliceFx.readState().changelogRaw, beforeDry.changelogRaw), 0);

    // minor rolls drafted [Unreleased] notes into 0.2.0 while leaving ## [Unreleased] on top.
    const minorRes = spliceFx.run(['minor']);
    assert.equal(minorRes.status, 0, minorRes.stderr);
    assert.equal(JSON.parse(spliceFx.readState().pluginRaw).version, '0.2.0');
    assert.equal(JSON.parse(spliceFx.readState().pkgRaw).version, '0.2.0');
    const clAfterMinor = spliceFx.readState().changelogRaw.toString('utf8');
    assert.match(
      clAfterMinor,
      /## \[Unreleased\]\n\n## \[0\.2\.0\] - \d{4}-\d{2}-\d{2}\n\n### Added\n- Draft feature\n\n## \[0\.1\.0\]/,
    );

    // patch -m joins an existing drafted ### Changed section.
    fs.writeFileSync(
      path.join(spliceFx.dir, 'CHANGELOG.md'),
      clAfterMinor.replace(
        '## [Unreleased]\n',
        '## [Unreleased]\n\n### Changed\n- Existing change\n',
      ),
      'utf8',
    );
    const patchRes = spliceFx.run(['patch', '-m', 'Tighten lock handling']);
    assert.equal(patchRes.status, 0, patchRes.stderr);
    assert.equal(JSON.parse(spliceFx.readState().pluginRaw).version, '0.2.1');
    const clAfterPatch = spliceFx.readState().changelogRaw.toString('utf8');
    assert.match(
      clAfterPatch,
      /## \[Unreleased\]\n\n## \[0\.2\.1\] - \d{4}-\d{2}-\d{2}\n\n### Changed\n- Tighten lock handling\n- Existing change/,
    );

    // major on empty [Unreleased] falls back to Version bump. with warning.
    const majorRes = spliceFx.run(['major']);
    assert.equal(majorRes.status, 0, majorRes.stderr);
    assert.match(majorRes.stderr, /Version bump\./);
    assert.equal(JSON.parse(spliceFx.readState().pluginRaw).version, '1.0.0');
    assert.equal(JSON.parse(spliceFx.readState().pkgRaw).version, '1.0.0');
    assert.match(
      spliceFx.readState().changelogRaw.toString('utf8'),
      /## \[1\.0\.0\] - \d{4}-\d{2}-\d{2}\n\n### Changed\n- Version bump\./,
    );

    // Pre-release progression: 1.0.1-rc.1 -> 1.0.1-rc.2 -> 1.0.1.
    const preFx = makeFixture({ pluginVersion: '1.0.0', pkgVersion: '1.0.0' });
    assert.equal(preFx.run(['1.0.1-rc.1', '-m', 'RC 1']).status, 0);
    assert.equal(preFx.run(['1.0.1-rc.2', '-m', 'RC 2']).status, 0);
    assert.equal(preFx.run(['1.0.1', '-m', 'Final 1.0.1']).status, 0);
    assert.equal(JSON.parse(preFx.readState().pluginRaw).version, '1.0.1');
    assert.equal(JSON.parse(preFx.readState().pkgRaw).version, '1.0.1');

    // 4. Dirty git worktree guard & ALLOW_DIRTY=1.
    const gitFx = makeFixture();
    fs.writeFileSync(path.join(gitFx.dir, 'notes.txt'), 'clean\n', 'utf8');
    for (const gitArgs of [
      ['init'],
      ['config', 'user.email', 'test@example.com'],
      ['config', 'user.name', 'Test User'],
      ['add', '.'],
      ['commit', '--no-gpg-sign', '-m', 'initial'],
    ]) {
      const gr = spawnSync('git', gitArgs, { cwd: gitFx.dir, encoding: 'utf8' });
      assert.equal(gr.status, 0, gr.stderr);
    }
    fs.writeFileSync(path.join(gitFx.dir, 'notes.txt'), 'dirty\n', 'utf8');
    const beforeDirty = gitFx.readState();
    const dirtyFail = gitFx.run(['patch']);
    assert.equal(dirtyFail.status, 1);
    assert.match(dirtyFail.stderr, /Working tree not clean/);
    assert.equal(gitFx.readState().pluginRaw, beforeDirty.pluginRaw);

    const dirtyOk = gitFx.run(['patch', '-m', 'Allow dirty'], { ALLOW_DIRTY: '1' });
    assert.equal(dirtyOk.status, 0, dirtyOk.stderr);
    assert.equal(JSON.parse(gitFx.readState().pluginRaw).version, '0.1.1');
    assert.equal(JSON.parse(gitFx.readState().pkgRaw).version, '0.1.1');

    // 5. --gate preflight blocks failing tests and allows passing tests.
    const failGateFx = makeFixture({ testScript: 'node -e "process.exit(1)"' });
    const beforeFailGate = failGateFx.readState();
    const failGateRes = failGateFx.run(['patch', '--gate'], { SKIP_AGY_VALIDATE: '1' });
    assert.equal(failGateRes.status, 1);
    assert.match(failGateRes.stderr, /gate failed/);
    assert.equal(failGateFx.readState().pluginRaw, beforeFailGate.pluginRaw);

    const passGateFx = makeFixture({ testScript: 'node -e "process.exit(0)"' });
    const passGateRes = passGateFx.run(['patch', '--gate', '-m', 'Gated bump'], { SKIP_AGY_VALIDATE: '1' });
    assert.equal(passGateRes.status, 0, passGateRes.stderr);
    assert.equal(JSON.parse(passGateFx.readState().pluginRaw).version, '0.1.1');
    assert.equal(JSON.parse(passGateFx.readState().pkgRaw).version, '0.1.1');

    // 6. A failed changelog rename rolls back both manifest writes.
    const rollbackFx = makeFixture();
    const originalFiles = new Map(
      ['plugin.json', 'package.json', 'CHANGELOG.md'].map(file => [
        file,
        fs.readFileSync(path.join(rollbackFx.dir, file)),
      ]),
    );
    const shimName = 'fail-changelog-rename.cjs';
    fs.writeFileSync(path.join(rollbackFx.dir, shimName), `
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const renameSync = fs.renameSync;
fs.renameSync = (source, destination) => {
  if (destination.endsWith('CHANGELOG.md')) {
    for (const file of ['plugin.json', 'package.json']) {
      const manifestPath = path.join(path.dirname(destination), file);
      assert.equal(JSON.parse(fs.readFileSync(manifestPath, 'utf8')).version, '0.1.1', file);
    }
    throw new Error('injected CHANGELOG.md rename failure');
  }
  return renameSync(source, destination);
};
`, 'utf8');

    const rollbackRes = rollbackFx.run(['patch'], { NODE_OPTIONS: `--require ./${shimName}` });
    assert.equal(rollbackRes.status, 1, rollbackRes.stderr);
    assert.match(rollbackRes.stderr, /injected CHANGELOG\.md rename failure/);
    assert.match(rollbackRes.stderr, /restored all modified files/);
    for (const [file, original] of originalFiles) {
      assert.deepEqual(fs.readFileSync(path.join(rollbackFx.dir, file)), original, `${file} bytes changed`);
    }

    // 7. --tag commits the three files and creates an annotated tag; it refuses an existing tag.
    // The fixture repository ignores the user's git config, so no signing key or identity is needed.
    const gitEnv = {
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
    };
    const tagFx = makeFixture();
    const git = (...args) => {
      const res = spawnSync('git', args, { cwd: tagFx.dir, encoding: 'utf8', env: { ...process.env, ...gitEnv } });
      assert.equal(res.status, 0, res.stderr);
      return res.stdout.trim();
    };
    git('init', '-q');
    git('add', '-A');
    git('commit', '-q', '-m', 'init');

    const tagDry = tagFx.run(['patch', '--tag', '--dry-run'], gitEnv);
    assert.equal(tagDry.status, 0, tagDry.stderr);
    assert.match(tagDry.stdout, /would commit "Release 0\.1\.1" and tag v0\.1\.1/);
    assert.equal(git('tag', '-l'), '');

    const tagRes = tagFx.run(['patch', '--tag'], gitEnv);
    assert.equal(tagRes.status, 0, tagRes.stderr);
    assert.equal(JSON.parse(tagFx.readState().pluginRaw).version, '0.1.1');
    assert.equal(git('log', '-1', '--format=%s'), 'Release 0.1.1');
    assert.deepEqual(git('show', '--name-only', '--format=', 'HEAD').split('\n').sort(),
      ['CHANGELOG.md', 'package.json', 'plugin.json']);
    assert.equal(git('cat-file', '-t', 'v0.1.1'), 'tag');
    assert.equal(git('rev-parse', 'v0.1.1^{commit}'), git('rev-parse', 'HEAD'));
    assert.equal(git('status', '--porcelain'), '');

    git('tag', '-a', '-m', 'taken', 'v0.1.2');
    const beforeTaken = tagFx.readState();
    const takenRes = tagFx.run(['patch', '--tag'], gitEnv);
    assert.equal(takenRes.status, 1);
    assert.match(takenRes.stderr, /tag v0\.1\.2 already exists/);
    assert.equal(tagFx.readState().pluginRaw, beforeTaken.pluginRaw);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// GitHub CI is not the gate, so the repo-hygiene checks live in the local suite.
test('tracked JSON manifests parse and tracked files carry no user home paths', t => {
  for (const f of ['plugin.json', 'hooks.json', 'package.json']) {
    assert.doesNotThrow(() => JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, f), 'utf8')), `${f} must be valid JSON`);
  }
  const ls = spawnSync('git', ['ls-files', '-z'], { cwd: PLUGIN_ROOT, encoding: 'utf8' });
  if (ls.status !== 0) {
    t.skip('not a git checkout');
    return;
  }
  // Built from a string so this test file does not match itself.
  const homePath = new RegExp('/(?:home|Users)/[A-Za-z0-9._-]+/');
  const offenders = ls.stdout.split('\0').filter(Boolean)
    .filter(f => homePath.test(fs.readFileSync(path.join(PLUGIN_ROOT, f), 'utf8')));
  assert.deepEqual(offenders, [], 'hardcoded user home paths in tracked files');
});

test('testCountsFromOutput reads the overall summary', () => {
  const jest = 'Test Suites: 1 passed, 1 total\nTests:       47 passed, 47 total';
  assert.deepEqual(testCountsFromOutput(jest), { passed: 47, failed: undefined });

  const jestFailure = 'Test Suites: 2 failed, 1 passed, 3 total\n' +
    '\x1b[1;37mTests:\x1b[0m       \x1b[31m1 failed\x1b[0m, \x1b[32m46 passed\x1b[0m, 47 total';
  assert.deepEqual(testCountsFromOutput(jestFailure), { passed: 46, failed: 1 });

  const vitest = ' Test Files  2 passed (2)\n      Tests  38 passed (38)';
  assert.deepEqual(testCountsFromOutput(vitest), { passed: 38, failed: undefined });

  const node = '# Log mentions 3 passed, 1 failed\n# tests 55\n# pass 55\n# fail 0';
  assert.deepEqual(testCountsFromOutput(node), { passed: 55, failed: 0 });

  const cargo = [
    'test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out',
    'test result: ok. 40 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out',
    'test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out',
  ].join('\n');
  assert.deepEqual(testCountsFromOutput(cargo), { passed: 40, failed: 0 });

  const cargoFailure = 'test result: FAILED. 4 passed; 1 failed; 0 ignored\n' +
    'test result: FAILED. 5 passed; 2 failed; 0 ignored';
  assert.deepEqual(testCountsFromOutput(cargoFailure), { passed: 9, failed: 3 });

  // A log line that quotes a summary is not a summary line.
  const cargoQuoted = 'test result: ok. 4 passed; 0 failed; 0 ignored\n' +
    'echo: test result: FAILED. 99 passed; 7 failed';
  assert.deepEqual(testCountsFromOutput(cargoQuoted), { passed: 4, failed: 0 });

  assert.deepEqual(testCountsFromOutput('5 passed, 1 failed'), { passed: 5, failed: 1 });
});

test('testsLabelFromState labels a crashed test run as failed', () => {
  assert.equal(testsLabelFromState({ state: 'fail', failed: 0 }), 'failed');
  assert.equal(testsLabelFromState({ state: 'fail', failed: 2 }), '2 failed');
  assert.equal(testsLabelFromState({ state: 'fail' }), 'failed');
  assert.equal(testsLabelFromState({ state: 'pass', passed: 0 }), '0 passed');
  assert.equal(testsLabelFromState({ state: 'pass', passed: 5 }), '5 passed');
  assert.equal(testsLabelFromState({ state: 'pass' }), 'passed');
});

test('compareCacheVersions follows SemVer pre-release precedence', () => {
  const versions = [
    '1.0.0-beta10',
    '1.0.0-beta2',
    '1.0.0-rc.10',
    '1.0.0-rc.2',
    '1.0.0-rc.2.1',
    '1.0.0-1',
    '1.0.0',
  ];
  assert.deepEqual(versions.sort(compareCacheVersions), [
    '1.0.0',
    '1.0.0-rc.10',
    '1.0.0-rc.2.1',
    '1.0.0-rc.2',
    '1.0.0-beta2',
    '1.0.0-beta10',
    '1.0.0-1',
  ]);
  // A longer identifier set wins even when the raw names differ (here by a "v" prefix).
  assert.ok(compareCacheVersions('1.0.0-rc.1.1', 'v1.0.0-rc.1') < 0);
});

test('defaultPonytailDir skips partial installs and prefers releases over pre-releases', t => {
  const tmp = makeTmpDir('pw-agy-ponytail-dir-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const fixtureDir = makePonytailFixture(tmp);
  const fixtureBoard = path.join(fixtureDir, 'hooks', 'band', 'board.ts');
  const fixtureLogo = path.join(fixtureDir, 'hooks', 'band', 'logo.ts');

  const fakeHome = path.join(tmp, 'home');
  const cacheBase = path.join(fakeHome, '.claude', 'plugins', 'cache', 'ponytail', 'ponytail');
  const installCacheVersion = (ver, includeLogo) => {
    const bandDir = path.join(cacheBase, ver, 'hooks', 'band');
    fs.mkdirSync(bandDir, { recursive: true });
    fs.copyFileSync(fixtureBoard, path.join(bandDir, 'board.ts'));
    if (includeLogo) fs.copyFileSync(fixtureLogo, path.join(bandDir, 'logo.ts'));
  };

  installCacheVersion('1.0.0', true);
  installCacheVersion('1.1.0-rc.1', true);
  installCacheVersion('2.0.0', false);

  const env = {
    ...process.env,
    HOME: fakeHome,
    PONYTAIL_BAND_DIR: path.join(tmp, 'band'),
    PONYTAIL_AGY_BRAIN_DIRS: path.join(tmp, 'brain'),
  };
  delete env.PONYTAIL_PLUGIN_DIR;

  const res = spawnSync(process.execPath, ['--no-warnings', SYNC_SCRIPT, '--status', '--json'], {
    env,
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(res.status, 0, res.stderr);
  const status = JSON.parse(res.stdout.trim());
  assert.equal(status.boardMode, 'ponytail');
  assert.equal(status.ponytailDir, path.join(cacheBase, '1.0.0'));
  assert.ok(status.ponytailDir.endsWith('1.0.0'));

  // PONYTAIL_PLUGIN_DIR still overrides discovery.
  const overrideRes = spawnSync(process.execPath, ['--no-warnings', SYNC_SCRIPT, '--status', '--json'], {
    env: { ...env, PONYTAIL_PLUGIN_DIR: fixtureDir },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(overrideRes.status, 0, overrideRes.stderr);
  const overrideStatus = JSON.parse(overrideRes.stdout.trim());
  assert.equal(overrideStatus.boardMode, 'ponytail');
  assert.equal(overrideStatus.ponytailDir, fixtureDir);

  // When only pre-releases are loadable, newest numeric core and pre-release tag wins.
  fs.rmSync(path.join(cacheBase, '1.0.0'), { recursive: true, force: true });
  installCacheVersion('1.1.0-rc.10', true);
  installCacheVersion('1.1.0-rc.2', true);
  installCacheVersion('1.0.0-rc.9', true);

  const preRes = spawnSync(process.execPath, ['--no-warnings', SYNC_SCRIPT, '--status', '--json'], {
    env,
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(preRes.status, 0, preRes.stderr);
  const preStatus = JSON.parse(preRes.stdout.trim());
  assert.equal(preStatus.boardMode, 'ponytail');
  assert.equal(preStatus.ponytailDir, path.join(cacheBase, '1.1.0-rc.10'));
});

test('hook failures are recorded and reported by --status', t => {
  const tmp = makeTmpDir('pw-agy-last-error-');
  const prevBrainEnv = process.env.PONYTAIL_AGY_BRAIN_DIRS;
  t.after(() => {
    if (prevBrainEnv === undefined) delete process.env.PONYTAIL_AGY_BRAIN_DIRS;
    else process.env.PONYTAIL_AGY_BRAIN_DIRS = prevBrainEnv;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const ponytailDir = makePonytailFixture(tmp);
  const brainDir = path.join(tmp, 'brain');
  const ledgerDir = path.join(tmp, 'band');
  const repoDir = path.join(tmp, 'foreign-proj');
  fs.mkdirSync(repoDir, { recursive: true });
  spawnSync('git', ['init', repoDir], { stdio: 'ignore' });
  fs.mkdirSync(ledgerDir, { recursive: true });

  const csvPath = path.join(ledgerDir, 'foreign-proj.csv');
  fs.writeFileSync(csvPath, 'col1,col2\nval1,val2\n', 'utf8');

  const convId = 'eeeeeeee-1111-2222-3333-444444444444';
  const tPath = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
  writeJsonl(tPath, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T10:00:00Z', content: 'Foreign header test' },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:00:05Z',
      input_tokens: 100,
      cache_read_tokens: 0,
      output_tokens: 10,
      tool_calls: [{ name: 'read_file', args: { Path: JSON.stringify(path.join(repoDir, 'index.js')) } }],
    },
  ]);

  const env = {
    ...process.env,
    PONYTAIL_BAND_DIR: ledgerDir,
    PONYTAIL_PLUGIN_DIR: ponytailDir,
    PONYTAIL_AGY_BRAIN_DIRS: brainDir,
    PONYTAIL_AGY_ALLOW_TEMP: '1',
  };

  // Stop hook fails on foreign header, stays fail-open, and records .agy-last-error.json.
  const stopRes = spawnSync(process.execPath, ['--no-warnings', SYNC_SCRIPT], {
    input: JSON.stringify({
      hookEventName: 'Stop',
      conversationId: convId,
      workspacePaths: [repoDir],
      transcriptPath: tPath,
    }),
    env,
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(stopRes.error, undefined);
  assert.equal(stopRes.status, 0, stopRes.stderr);
  assert.deepEqual(JSON.parse(stopRes.stdout.trim()), { decision: 'allow' });

  const lastErrorPath = path.join(ledgerDir, '.agy-last-error.json');
  assert.equal(fs.existsSync(lastErrorPath), true);

  // Subsequent hooks never clear .agy-last-error.json.
  const startRes = spawnSync(process.execPath, ['--no-warnings', SYNC_SCRIPT], {
    input: JSON.stringify({
      hookEventName: 'SessionStart',
      conversationId: convId,
      workspacePaths: [repoDir],
    }),
    env,
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(startRes.status, 0, startRes.stderr);
  assert.deepEqual(JSON.parse(startRes.stdout.trim()), {});
  assert.equal(fs.existsSync(lastErrorPath), true);

  // --status --json reports lastHookError mentioning the foreign header.
  const statusJsonRes = spawnSync(process.execPath, ['--no-warnings', SYNC_SCRIPT, '--status', '--json'], {
    env,
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(statusJsonRes.status, 0, statusJsonRes.stderr);
  const statusJson = JSON.parse(statusJsonRes.stdout.trim());
  assert.equal(statusJson.lastHookError?.event, 'Stop');
  assert.match(statusJson.lastHookError?.at || '', /^\d{4}-\d{2}-\d{2}T/);
  assert.match(statusJson.lastHookError?.message || '', /unexpected CSV header/i);

  // Human --status prints the lastHookError line.
  const statusHumanRes = spawnSync(process.execPath, ['--no-warnings', SYNC_SCRIPT, '--status'], {
    env,
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(statusHumanRes.status, 0, statusHumanRes.stderr);
  assert.match(
    statusHumanRes.stdout,
    /  lastHookError: \d{4}-\d{2}-\d{2}T\S+ Stop: .*unexpected CSV header/i,
  );

  // Fixing the header and running a --brain-dir scoped import leaves .agy-last-error.json in place.
  fs.writeFileSync(csvPath, `${CSV_HEADER}\n`, 'utf8');
  const scopedImportRes = spawnSync(
    process.execPath,
    ['--no-warnings', SYNC_SCRIPT, '--import', '--brain-dir', brainDir],
    { env, encoding: 'utf8', timeout: 15000 },
  );
  assert.equal(scopedImportRes.status, 0, scopedImportRes.stderr);
  assert.equal(fs.existsSync(lastErrorPath), true);
  assert.equal(inspectBandStatus({ brainDirs: [brainDir], ledgerDir, ponytailDir }).lastHookError?.at, statusJson.lastHookError.at);

  // Running an unfiltered default --import removes .agy-last-error.json.
  const importRes = spawnSync(process.execPath, ['--no-warnings', SYNC_SCRIPT, '--import'], {
    env,
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(importRes.status, 0, importRes.stderr);
  assert.equal(fs.existsSync(lastErrorPath), false);

  const clearedJsonRes = spawnSync(process.execPath, ['--no-warnings', SYNC_SCRIPT, '--status', '--json'], {
    env,
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(clearedJsonRes.status, 0, clearedJsonRes.stderr);
  assert.equal(JSON.parse(clearedJsonRes.stdout.trim()).lastHookError, undefined);

  // A hook failure recorded mid-import (newer `at`) survives a default importAllBrains run.
  process.env.PONYTAIL_AGY_BRAIN_DIRS = brainDir;
  const initialError = { at: '2026-11-15T10:00:00.000Z', event: 'Stop', message: 'older hook failure' };
  const newerError = { at: '2026-11-15T10:00:05.000Z', event: 'Stop', message: 'mid-import hook failure' };
  fs.writeFileSync(lastErrorPath, `${JSON.stringify(initialError)}\n`, 'utf8');
  const origReaddirSync = fs.readdirSync;
  let injectedMidImport = false;
  try {
    fs.readdirSync = (dir, ...args) => {
      if (!injectedMidImport && dir === brainDir) {
        injectedMidImport = true;
        fs.writeFileSync(lastErrorPath, `${JSON.stringify(newerError)}\n`, 'utf8');
      }
      return origReaddirSync(dir, ...args);
    };
    importAllBrains({ ledgerDir, ponytailDir, allowTempWorkspaces: true });
  } finally {
    fs.readdirSync = origReaddirSync;
  }
  assert.equal(injectedMidImport, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(lastErrorPath, 'utf8')), newerError);

  // An unreadable brain directory prevents clearing .agy-last-error.json.
  try {
    fs.readdirSync = (dir, ...args) => {
      if (dir === brainDir) throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
      return origReaddirSync(dir, ...args);
    };
    importAllBrains({ ledgerDir, ponytailDir, allowTempWorkspaces: true });
  } finally {
    fs.readdirSync = origReaddirSync;
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(lastErrorPath, 'utf8')), newerError);

  // A subsequent complete default import clears the unchanged error.
  importAllBrains({ ledgerDir, ponytailDir, allowTempWorkspaces: true });
  assert.equal(fs.existsSync(lastErrorPath), false);

  // A failure recorded mid-import when no error file existed at start also survives.
  const freshError = { at: '2026-11-15T10:00:10.000Z', event: 'Stop', message: 'fresh mid-import failure' };
  let injectedFresh = false;
  try {
    fs.readdirSync = (dir, ...args) => {
      if (!injectedFresh && dir === brainDir) {
        injectedFresh = true;
        fs.writeFileSync(lastErrorPath, `${JSON.stringify(freshError)}\n`, 'utf8');
      }
      return origReaddirSync(dir, ...args);
    };
    importAllBrains({ ledgerDir, ponytailDir, allowTempWorkspaces: true });
  } finally {
    fs.readdirSync = origReaddirSync;
  }
  assert.equal(injectedFresh, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(lastErrorPath, 'utf8')), freshError);

  // Malformed stdin JSON records event "unknown" and stays fail-open.
  const badJsonRes = spawnSync(process.execPath, ['--no-warnings', SYNC_SCRIPT], {
    input: '{bad',
    env,
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(badJsonRes.status, 0, badJsonRes.stderr);
  assert.deepEqual(JSON.parse(badJsonRes.stdout.trim()), {});
  const badStatus = inspectBandStatus({ brainDirs: [brainDir], ledgerDir, ponytailDir });
  assert.equal(badStatus.lastHookError?.event, 'unknown');
  assert.ok(typeof badStatus.lastHookError?.message === 'string' && badStatus.lastHookError.message.length > 0);

  // Non-object .agy-last-error.json is ignored by inspectBandStatus.
  fs.writeFileSync(lastErrorPath, '[]', 'utf8');
  assert.equal(inspectBandStatus({ brainDirs: [brainDir], ledgerDir, ponytailDir }).lastHookError, undefined);
});

test('status and import name unreadable brain dirs', t => {
  const tmp = makeTmpDir('pw-agy-unreadable-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const ponytailDir = makePonytailFixture(tmp);
  const okBrainDir = path.join(tmp, 'brain-ok');
  const blockedBrainDir = path.join(tmp, 'brain-blocked');
  const ledgerDir = path.join(tmp, 'band');
  const repoDir = path.join(tmp, 'unreadable-repo');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(blockedBrainDir, { recursive: true });
  spawnSync('git', ['init', repoDir], { stdio: 'ignore' });
  writeJsonl(path.join(okBrainDir, 'abababab-1111-2222-3333-444444444444', '.system_generated', 'logs', 'transcript.jsonl'), [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T10:00:00Z', content: 'Readable session' },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-15T10:00:05Z', input_tokens: 100, cache_read_tokens: 0, output_tokens: 10, tool_calls: [{ name: 'read_file', args: { Path: JSON.stringify(path.join(repoDir, 'a.js')) } }] },
  ]);
  const brainDirs = [okBrainDir, blockedBrainDir];
  const blocked = path.resolve(blockedBrainDir);

  const origReaddirSync = fs.readdirSync;
  let status;
  let importRes;
  try {
    fs.readdirSync = (dir, ...args) => {
      if (path.resolve(String(dir)) === blocked) throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
      return origReaddirSync(dir, ...args);
    };
    status = inspectBandStatus({ brainDirs, ledgerDir, ponytailDir });
    importRes = importAllBrains({ brainDirs, ledgerDir, ponytailDir, allowTempWorkspaces: true });
  } finally {
    fs.readdirSync = origReaddirSync;
  }

  // --status --json prints JSON.stringify(status); the human report uses formatStatusText.
  const statusJson = JSON.parse(JSON.stringify(status));
  assert.deepEqual(statusJson.unreadableBrainDirs, [blocked]);
  assert.equal(statusJson.conversationCount, 1);
  assert.ok(formatStatusText(status).split('\n').includes(`  unreadableBrainDirs: ${blocked}`));

  // --import --json prints JSON.stringify(res); the text summary uses formatImportText.
  const importJson = JSON.parse(JSON.stringify(importRes));
  assert.deepEqual(importJson.unreadableBrainDirs, [blocked]);
  assert.equal(importJson.sessionsFound, 1);
  assert.equal(importJson.cachedSessions, 0);
  const importText = formatImportText(importRes);
  assert.match(importText, /1 agy session\(s\) found \(0 from cache\)/);
  assert.ok(importText.split('\n').includes(`unreadable brain dirs: ${blocked}`));

  // The real CLI routes the unreadable report through --status and --import.
  // A regular file as --brain-dir makes readdirSync fail with ENOTDIR (unreadable).
  const fileBrainDir = path.join(tmp, 'brain-file');
  fs.writeFileSync(fileBrainDir, 'not a directory\n', 'utf8');
  const fileBlocked = path.resolve(fileBrainDir);
  const cliLedgerDir = path.join(tmp, 'cli-band');
  const runCli = extra => {
    const res = spawnSync(
      process.execPath,
      ['--no-warnings', SYNC_SCRIPT, ...extra, '--brain-dir', fileBrainDir, '--ledger-dir', cliLedgerDir, '--ponytail-dir', ponytailDir],
      { env: { ...process.env, PONYTAIL_AGY_ALLOW_TEMP: '1' }, encoding: 'utf8', timeout: 15000 },
    );
    assert.equal(res.status, 0, res.stderr);
    return res.stdout;
  };
  const cliStatusText = runCli(['--status']);
  assert.ok(cliStatusText.split('\n').includes(`  unreadableBrainDirs: ${fileBlocked}`), cliStatusText);
  assert.deepEqual(JSON.parse(runCli(['--status', '--json']).trim()).unreadableBrainDirs, [fileBlocked]);
  const cliImportText = runCli(['--import']);
  assert.ok(cliImportText.split('\n').includes(`unreadable brain dirs: ${fileBlocked}`), cliImportText);
  assert.deepEqual(JSON.parse(runCli(['--import', '--json']).trim()).unreadableBrainDirs, [fileBlocked]);

  // A readable status omits the field.
  assert.equal(inspectBandStatus({ brainDirs, ledgerDir, ponytailDir }).unreadableBrainDirs, undefined);

  // A warm CLI import with every directory readable serves the session from cache.
  const warm = spawnSync(
    process.execPath,
    ['--no-warnings', SYNC_SCRIPT, '--import', '--brain-dir', okBrainDir, '--brain-dir', blockedBrainDir, '--ledger-dir', ledgerDir, '--ponytail-dir', ponytailDir],
    { env: { ...process.env, PONYTAIL_AGY_ALLOW_TEMP: '1' }, encoding: 'utf8', timeout: 15000 },
  );
  assert.equal(warm.status, 0, warm.stderr);
  const fromCache = warm.stdout.match(/found \((\d+) from cache\)/);
  assert.ok(fromCache, warm.stdout);
  assert.ok(Number(fromCache[1]) > 0, warm.stdout);
  assert.doesNotMatch(warm.stdout, /unreadable brain dirs/);

  const warmJson = spawnSync(
    process.execPath,
    ['--no-warnings', SYNC_SCRIPT, '--import', '--json', '--brain-dir', okBrainDir, '--ledger-dir', ledgerDir, '--ponytail-dir', ponytailDir],
    { env: { ...process.env, PONYTAIL_AGY_ALLOW_TEMP: '1' }, encoding: 'utf8', timeout: 15000 },
  );
  assert.equal(warmJson.status, 0, warmJson.stderr);
  assert.deepEqual(JSON.parse(warmJson.stdout.trim()).unreadableBrainDirs, []);
});

test('CHECKPOINT steps are billed and [plan review] resets the execution tariff', t => {
  const tmp = makeTmpDir('pw-agy-checkpoint-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const ponytailDir = makePonytailFixture(tmp);

  const model = 'Orchestrator (Carbon)';
  const parentTranscript = path.join(tmp, 'parent', 'transcript.jsonl');
  const childTranscript = path.join(tmp, 'child', 'transcript.jsonl');

  const parentPlan = { input_tokens: 1_000_000, cache_read_tokens: 500_000, output_tokens: 100_000, inExec: false };
  const parentExec = { input_tokens: 800_000, cache_read_tokens: 400_000, output_tokens: 80_000, inExec: true };
  const parentCheckpoint = { input_tokens: 600_000, cache_read_tokens: 200_000, output_tokens: 60_000, inExec: false };

  const childPlan = { input_tokens: 500_000, cache_read_tokens: 250_000, output_tokens: 50_000, inExec: false };
  const childExec = { input_tokens: 400_000, cache_read_tokens: 200_000, output_tokens: 40_000, inExec: true };
  const childCheckpoint = { input_tokens: 300_000, cache_read_tokens: 100_000, output_tokens: 30_000, inExec: false };

  writeJsonl(parentTranscript, [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-11-15T10:00:00Z',
      content:
        `<USER_REQUEST>\nVerify checkpoint billing\n</USER_REQUEST>\n<USER_SETTINGS_CHANGE>\nThe user changed setting \`Model Selection\` from None to ${model}. Do not mention this.\n</USER_SETTINGS_CHANGE>`,
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:01:00Z',
      input_tokens: parentPlan.input_tokens,
      cache_read_tokens: parentPlan.cache_read_tokens,
      output_tokens: parentPlan.output_tokens,
      tool_calls: [{ name: 'exit_plan_mode', args: { plan: '"Implement change"' } }],
    },
    {
      step_index: 2,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:02:00Z',
      input_tokens: parentExec.input_tokens,
      cache_read_tokens: parentExec.cache_read_tokens,
      output_tokens: parentExec.output_tokens,
      tool_calls: [],
    },
    {
      step_index: 3,
      source: 'MODEL',
      type: 'SYSTEM_MESSAGE',
      created_at: '2026-11-15T10:02:30Z',
      content: '<SYSTEM_MESSAGE>\n[plan review] Returning to planning mode.\n</SYSTEM_MESSAGE>',
    },
    {
      step_index: 4,
      source: 'MODEL',
      type: 'CHECKPOINT',
      created_at: '2026-11-15T10:03:00Z',
      input_tokens: parentCheckpoint.input_tokens,
      cache_read_tokens: parentCheckpoint.cache_read_tokens,
      output_tokens: parentCheckpoint.output_tokens,
      tool_calls: [],
    },
  ]);

  writeJsonl(childTranscript, [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-11-15T10:01:30Z',
      content: 'Subagent task',
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:01:45Z',
      input_tokens: childPlan.input_tokens,
      cache_read_tokens: childPlan.cache_read_tokens,
      output_tokens: childPlan.output_tokens,
      tool_calls: [{ name: 'exit_plan_mode', args: { plan: '"Implement subtask"' } }],
    },
    {
      step_index: 2,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:02:15Z',
      input_tokens: childExec.input_tokens,
      cache_read_tokens: childExec.cache_read_tokens,
      output_tokens: childExec.output_tokens,
      tool_calls: [],
    },
    {
      step_index: 3,
      source: 'MODEL',
      type: 'SYSTEM_MESSAGE',
      created_at: '2026-11-15T10:02:45Z',
      content: '<SYSTEM_MESSAGE>\n[plan review] Returning to planning mode.\n</SYSTEM_MESSAGE>',
    },
    {
      step_index: 4,
      source: 'MODEL',
      type: 'CHECKPOINT',
      created_at: '2026-11-15T10:02:55Z',
      input_tokens: childCheckpoint.input_tokens,
      cache_read_tokens: childCheckpoint.cache_read_tokens,
      output_tokens: childCheckpoint.output_tokens,
      tool_calls: [],
    },
  ]);

  const expectedSteps = [
    parentPlan,
    parentExec,
    parentCheckpoint,
    childPlan,
    childExec,
    childCheckpoint,
  ];
  let expectedCost = 0;
  let expectedTokensTotal = 0;
  for (const step of expectedSteps) {
    expectedCost += estimateStepCost(
      model,
      step.inExec,
      step.input_tokens,
      step.cache_read_tokens,
      step.output_tokens,
      ponytailDir,
    );
    expectedTokensTotal += step.input_tokens + step.cache_read_tokens + step.output_tokens;
  }

  const stats = parseAgyTranscript(parentTranscript, {}, [childTranscript], { ponytailDir, allowTempWorkspaces: true });
  assert.ok(stats);
  assert.equal(stats.tokensTotal, expectedTokensTotal);
  assert.equal(stats.costUsd, expectedCost);
});

test('getClaudePrices finds the importer of an install without logo.ts', t => {
  const tmp = makeTmpDir('pw-agy-claude-prices-nologo-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const fakeHome = path.join(tmp, 'home');
  const brainDir = path.join(tmp, 'brain');
  const ledgerDir = path.join(tmp, 'band');
  const repoDir = path.join(tmp, 'claude-price-app');
  const emptyPonytailDir = path.join(tmp, 'empty-ponytail');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(emptyPonytailDir, { recursive: true });
  spawnSync('git', ['init', repoDir], { stdio: 'ignore' });

  const cacheBase = path.join(fakeHome, '.claude', 'plugins', 'cache', 'ponytail', 'ponytail');
  const importerV1 = path.join(cacheBase, '1.0.0', 'hooks', 'ponytail-band-import.js');
  fs.mkdirSync(path.dirname(importerV1), { recursive: true });
  fs.writeFileSync(
    importerV1,
    `exports.PRICES = {\n  'claude-opus-5-5': [123, 0, 0, 0, 0],\n};\n`,
    'utf8',
  );

  const convId = '12345678-aaaa-bbbb-cccc-dddddddddddd';
  const transcriptPath = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
  writeJsonl(transcriptPath, [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-11-15T10:00:00Z',
      content:
        '<USER_REQUEST>\nCheck custom Claude pricing\n</USER_REQUEST>\n<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to claude-opus-5-5.\n</USER_SETTINGS_CHANGE>',
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:00:10Z',
      input_tokens: 1_000_000,
      cache_read_tokens: 0,
      output_tokens: 0,
      tool_calls: [{ name: 'read_file', args: { Path: JSON.stringify(path.join(repoDir, 'index.js')) } }],
    },
  ]);

  const env = {
    ...process.env,
    HOME: fakeHome,
    PONYTAIL_BAND_DIR: ledgerDir,
    PONYTAIL_AGY_BRAIN_DIRS: brainDir,
    PONYTAIL_AGY_ALLOW_TEMP: '1',
  };
  delete env.PONYTAIL_PLUGIN_DIR;

  const runCli = (args, runEnv = env) =>
    spawnSync(process.execPath, ['--no-warnings', SYNC_SCRIPT, ...args], {
      env: runEnv,
      encoding: 'utf8',
      timeout: 15000,
    });

  const csvPath = path.join(ledgerDir, 'claude-price-app.csv');
  const readCost = () => {
    const lines = fs.readFileSync(csvPath, 'utf8').trim().split('\n');
    assert.equal(lines.length, 2);
    return lines[1].split(',')[4];
  };

  // Discovered install with no hooks/band still supplies custom Claude PRICES.
  const firstImport = runCli(['--import', '--json']);
  assert.equal(firstImport.status, 0, firstImport.stderr);
  const firstRes = JSON.parse(firstImport.stdout.trim());
  assert.equal(firstRes.sessionsFound, 1);
  assert.equal(firstRes.cachedSessions, 0);
  assert.equal(readCost(), '123.00');

  // Board discovery still treats an install without hooks/band as standalone.
  const statusRes = runCli(['--status', '--json']);
  assert.equal(statusRes.status, 0, statusRes.stderr);
  const status = JSON.parse(statusRes.stdout.trim());
  assert.equal(status.boardMode, 'standalone');
  assert.equal(status.ponytailDir, null);

  // Unchanged price source hits the import cache.
  const cachedImport = runCli(['--import', '--json']);
  assert.equal(cachedImport.status, 0, cachedImport.stderr);
  assert.equal(JSON.parse(cachedImport.stdout.trim()).cachedSessions, 1);
  assert.equal(readCost(), '123.00');

  // Installing a newer importer changes the resolved price source and invalidates cached rows.
  const importerV2 = path.join(cacheBase, '2.0.0', 'hooks', 'ponytail-band-import.js');
  fs.mkdirSync(path.dirname(importerV2), { recursive: true });
  fs.writeFileSync(
    importerV2,
    `exports.PRICES = {\n  'claude-opus-5-5': [234, 0, 0, 0, 0],\n};\n`,
    'utf8',
  );
  const v2Import = runCli(['--import', '--json']);
  assert.equal(v2Import.status, 0, v2Import.stderr);
  const v2Res = JSON.parse(v2Import.stdout.trim());
  assert.equal(v2Res.cachedSessions, 0);
  assert.equal(v2Res.rowsUpdated, 1);
  assert.equal(readCost(), '234.00');

  // Exported helper reports the importer path actually used and respects explicit overrides.
  assert.equal(resolveClaudePriceImporter(path.join(cacheBase, '1.0.0')), path.resolve(importerV1));
  assert.equal(resolveClaudePriceImporter(emptyPonytailDir), null);
  const probe = spawnSync(
    process.execPath,
    [
      '-e',
      `const { resolveClaudePriceImporter, importAllBrains } = require(${JSON.stringify(SYNC_SCRIPT)});
console.log(JSON.stringify({
  discovered: resolveClaudePriceImporter(),
  explicitOther: resolveClaudePriceImporter(${JSON.stringify(emptyPonytailDir)}),
  explicitOpt: (() => {
    const r = importAllBrains({
      brainDirs: [${JSON.stringify(brainDir)}],
      ledgerDir: ${JSON.stringify(path.join(tmp, 'band-opt'))},
      ponytailDir: ${JSON.stringify(emptyPonytailDir)},
      allowTempWorkspaces: true,
    });
    return { r, csv: require('fs').readFileSync(${JSON.stringify(path.join(tmp, 'band-opt', 'claude-price-app.csv'))}, 'utf8') };
  })(),
}));`,
    ],
    { env, encoding: 'utf8', timeout: 15000 },
  );
  assert.equal(probe.status, 0, probe.stderr);
  const probeData = JSON.parse(probe.stdout.trim());
  assert.equal(probeData.discovered, path.resolve(importerV2));
  assert.equal(probeData.explicitOther, null);
  assert.equal(probeData.explicitOpt.csv.trim().split('\n')[1].split(',')[4], '4.00');

  // Explicit PONYTAIL_PLUGIN_DIR stays authoritative and uses built-in rates when it has no importer.
  const envOverrideImport = runCli(['--import', '--json'], { ...env, PONYTAIL_PLUGIN_DIR: emptyPonytailDir });
  assert.equal(envOverrideImport.status, 0, envOverrideImport.stderr);
  assert.equal(JSON.parse(envOverrideImport.stdout.trim()).cachedSessions, 0);
  assert.equal(readCost(), '4.00');

  // Explicit --ponytail-dir stays authoritative even with PONYTAIL_PLUGIN_DIR unset.
  const cliOverrideImport = runCli(['--import', '--json', '--ponytail-dir', emptyPonytailDir]);
  assert.equal(cliOverrideImport.status, 0, cliOverrideImport.stderr);
  assert.equal(readCost(), '4.00');

  // Returning to discovery restores v2 custom rate; removing all importers invalidates cache back to built-ins.
  const restoreV2 = runCli(['--import', '--json']);
  assert.equal(restoreV2.status, 0, restoreV2.stderr);
  assert.equal(readCost(), '234.00');

  fs.rmSync(cacheBase, { recursive: true, force: true });
  const clearedImport = runCli(['--import', '--json']);
  assert.equal(clearedImport.status, 0, clearedImport.stderr);
  assert.equal(JSON.parse(clearedImport.stdout.trim()).cachedSessions, 0);
  assert.equal(readCost(), '4.00');
});

test('a child Stop after its parent Stop refreshes the parent row', t => {
  const tmp = makeTmpDir('pw-agy-child-stop-after-parent-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const ponytailDir = makePonytailFixture(tmp);

  const brainDir = path.join(tmp, 'brain');
  const ledgerDir = path.join(tmp, 'band');
  const repoDir = path.join(tmp, 'rollup-app');
  fs.mkdirSync(repoDir, { recursive: true });
  spawnSync('git', ['init', repoDir], { stdio: 'ignore' });

  const parentId = 'aaaa1111-1111-1111-1111-111111111111';
  const childId = 'bbbb2222-2222-2222-2222-222222222222';
  const parentPath = path.join(brainDir, parentId, '.system_generated', 'logs', 'transcript.jsonl');
  const childPath = path.join(brainDir, childId, '.system_generated', 'logs', 'transcript.jsonl');

  writeJsonl(parentPath, [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-11-15T10:00:00Z',
      content: '<USER_REQUEST>\nParent task\n</USER_REQUEST>',
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:01:00Z',
      input_tokens: 200_000,
      cache_read_tokens: 100_000,
      output_tokens: 20_000,
      tool_calls: [{ name: 'invoke_subagent', args: {} }],
    },
    {
      step_index: 2,
      source: 'MODEL',
      type: 'GENERIC',
      created_at: '2026-11-15T10:01:05Z',
      content: `Subagent launched: conversationId=${childId}`,
    },
  ]);

  const childInitialRecords = [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-11-15T10:01:01Z',
      content: 'Subagent initial work',
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:01:04Z',
      input_tokens: 50_000,
      cache_read_tokens: 0,
      output_tokens: 5_000,
      tool_calls: [],
    },
  ];
  writeJsonl(childPath, childInitialRecords);

  const hookOpts = { ledgerDir, ponytailDir, allowTempWorkspaces: true };
  handleHookPayload(
    {
      hookEventName: 'SessionStart',
      conversationId: parentId,
      workspacePaths: [repoDir],
      modelName: 'gemini-4-carbon-high',
      customLabel: 'Parent session',
    },
    hookOpts,
  );
  handleHookPayload(
    {
      hookEventName: 'SessionStart',
      conversationId: childId,
      workspacePaths: [repoDir],
      modelName: 'gemini-3.8-flash-high',
      customLabel: 'Child session',
    },
    hookOpts,
  );

  const parentStop = handleHookPayload(
    {
      hookEventName: 'Stop',
      conversationId: parentId,
      workspacePaths: [repoDir],
      transcriptPath: parentPath,
      modelName: 'auto',
    },
    hookOpts,
  );
  assert.deepEqual(parentStop, { decision: 'allow' });

  const metaPath = path.join(ledgerDir, '.agy-sessions.json');
  const readMeta = () => JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  const childMetaAfterParentStop = readMeta()[childId];
  assert.equal(childMetaAfterParentStop.rolledInto, parentId);
  assert.equal(childMetaAfterParentStop.cwd, repoDir);
  assert.equal(childMetaAfterParentStop.modelName, 'gemini-3.8-flash-high');
  assert.equal(childMetaAfterParentStop.customLabel, 'Child session');

  // Later hooks on the child must carry rolledInto forward without erasing it.
  handleHookPayload(
    {
      hookEventName: 'SessionStart',
      conversationId: childId,
      workspacePaths: [repoDir],
      modelName: 'auto',
    },
    hookOpts,
  );
  assert.equal(readMeta()[childId].rolledInto, parentId);

  // Extend the child transcript with one more answered step, then run the child's Stop.
  writeJsonl(childPath, [
    ...childInitialRecords,
    {
      step_index: 2,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-11-15T10:02:00Z',
      content: 'Follow-up subagent work',
    },
    {
      step_index: 3,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:02:10Z',
      input_tokens: 30_000,
      cache_read_tokens: 10_000,
      output_tokens: 4_000,
      tool_calls: [],
    },
  ]);

  const childStop = handleHookPayload(
    {
      hookEventName: 'Stop',
      conversationId: childId,
      transcriptPath: childPath,
      modelName: 'auto',
    },
    hookOpts,
  );
  assert.deepEqual(childStop, { decision: 'allow' });

  const csvFiles = fs.readdirSync(ledgerDir).filter(f => f.endsWith('.csv'));
  assert.deepEqual(csvFiles, ['rollup-app.csv']);
  const lines = fs.readFileSync(path.join(ledgerDir, 'rollup-app.csv'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 2, 'ledger must hold only header + one parent row');

  const cols = lines[1].split(',');
  assert.ok(cols[0].startsWith(`${parentId}-`), `expected parent row, got ${cols[0]}`);
  assert.equal(cols[2], 'rollup-app');
  assert.equal(cols[3], 'Parent session');
  assert.equal(cols[7], String(320_000 + 55_000 + 44_000));
  assert.equal(cols[8], String(20_000 + 5_000 + 4_000));
  assert.equal(cols[15], 'Agy · Gemini 4 Carbon');
  assert.equal(readMeta()[childId].rolledInto, parentId);
});

test('a child Stop after --import refreshes the parent row', t => {
  const tmp = makeTmpDir('pw-agy-child-stop-after-import-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const brainDir = path.join(tmp, 'brain');
  const ledgerDir = path.join(tmp, 'band');
  const parentId = 'aaaa1111-1111-1111-1111-111111111111';
  const childId = 'bbbb2222-2222-2222-2222-222222222222';
  const parentPath = path.join(brainDir, parentId, '.system_generated', 'logs', 'transcript.jsonl');
  const childPath = path.join(brainDir, childId, '.system_generated', 'logs', 'transcript.jsonl');

  writeJsonl(parentPath, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T10:00:00Z', content: 'Parent task' },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:01:00Z',
      input_tokens: 100,
      output_tokens: 10,
      tool_calls: [{ name: 'invoke_subagent', args: {} }],
    },
    {
      step_index: 2,
      source: 'MODEL',
      type: 'GENERIC',
      created_at: '2026-11-15T10:01:01Z',
      content: `Subagent launched: conversationId=${childId}`,
    },
  ]);
  const childRecords = [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T10:01:02Z', content: 'Child task' },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-15T10:01:03Z', input_tokens: 50, output_tokens: 5 },
  ];
  writeJsonl(childPath, childRecords);

  const assertParentTokens = (total, output) => {
    const csvFiles = fs.readdirSync(ledgerDir).filter(f => f.endsWith('.csv'));
    assert.deepEqual(csvFiles, ['antigravity.csv']);
    const rows = fs.readFileSync(path.join(ledgerDir, csvFiles[0]), 'utf8').trimEnd().split('\n');
    assert.equal(rows.length, 2, 'ledger must hold only header + one parent row');
    const cols = rows[1].split(',');
    assert.ok(cols[0].startsWith(`${parentId}-`), `expected parent row, got ${cols[0]}`);
    assert.deepEqual(cols.slice(7, 9), [String(total), String(output)]);
  };

  const options = { ledgerDir, ponytailDir: tmp };
  const imported = importAllBrains({ ...options, brainDirs: [brainDir], project: 'antigravity' });
  assert.equal(imported.sessionsFound, 1);
  assertParentTokens(165, 15);

  writeJsonl(childPath, [
    ...childRecords,
    { step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T10:02:00Z', content: 'Child follow-up' },
    { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-15T10:02:01Z', input_tokens: 30, output_tokens: 3 },
  ]);

  const stopped = handleHookPayload({ hookEventName: 'Stop', conversationId: childId, transcriptPath: childPath }, options);
  assert.deepEqual(stopped, { decision: 'allow' });
  assertParentTokens(198, 18);
});

test('a child Stop rechecks its roll-up target under the write lock', async t => {
  const tmp = makeTmpDir('pw-agy-stop-rollup-race-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const parentId = 'aaaa1111-1111-1111-1111-111111111111';
  const childId = 'bbbb2222-2222-2222-2222-222222222222';
  const grandparentId = 'cccc3333-3333-3333-3333-333333333333';
  const missingId = 'dddd4444-4444-4444-4444-444444444444';
  const brainDir = path.join(tmp, 'brain');
  const writeTranscript = (id, inputTokens, subagentId) => {
    const transcriptPath = path.join(brainDir, id, '.system_generated', 'logs', 'transcript.jsonl');
    writeJsonl(transcriptPath, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T10:00:00Z', content: 'Task' },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-15T10:01:00Z',
        input_tokens: inputTokens,
        tool_calls: subagentId ? [{ name: 'invoke_subagent', args: {} }] : [],
      },
      ...(subagentId ? [{ step_index: 2, source: 'MODEL', type: 'GENERIC', content: `Subagent launched: conversationId=${subagentId}` }] : []),
    ]);
    return transcriptPath;
  };
  const childPath = writeTranscript(childId, 50);
  writeTranscript(parentId, 100, childId);
  writeTranscript(grandparentId, 200, parentId);

  const cases = [
    { name: 'refreshes the newly recorded parent', changes: [[childId, parentId]], expectedParent: parentId },
    { name: 'defers after a second change', changes: [[childId, parentId], [parentId, grandparentId]] },
    { name: 'defers when the newly recorded parent transcript is missing', changes: [[childId, missingId]] },
  ];
  for (const { name, changes, expectedParent } of cases) {
    await t.test(name, subtest => {
      const ledgerDir = path.join(tmp, name);
      const metaPath = path.join(ledgerDir, '.agy-sessions.json');
      const lockPath = path.join(ledgerDir, '.agy-band.lock');
      const readFileSync = fs.readFileSync;
      let applied = 0;
      subtest.mock.method(fs, 'readFileSync', function (filePath, ...args) {
        const snapshot = readFileSync.call(this, filePath, ...args);
        if (filePath === metaPath && applied < changes.length && !fs.existsSync(lockPath)) {
          const [id, rolledInto] = changes[applied++];
          const liveMeta = JSON.parse(snapshot);
          liveMeta[id] = { ...liveMeta[id], rolledInto };
          fs.writeFileSync(metaPath, JSON.stringify(liveMeta), 'utf8');
        }
        return snapshot;
      });

      const stopped = handleHookPayload(
        { hookEventName: 'Stop', conversationId: childId, transcriptPath: childPath },
        { ledgerDir, ponytailDir: tmp },
      );
      assert.deepEqual(stopped, { decision: 'allow' });
      assert.equal(applied, changes.length);
      const csvFiles = fs.readdirSync(ledgerDir).filter(f => f.endsWith('.csv'));
      assert.deepEqual(csvFiles, expectedParent ? ['antigravity.csv'] : []);
      if (expectedParent) {
        const [, ...rows] = fs.readFileSync(path.join(ledgerDir, csvFiles[0]), 'utf8').trimEnd().split('\n');
        assert.equal(rows.length, 1);
        assert.ok(rows[0].startsWith(`${expectedParent}-`));
        assert.equal(rows[0].split(',')[7], '150');
      }
    });
  }
});

test('handleHookPayload rolledInto handles multi-hop chains, cycles, missing ancestor transcripts, hop cap, and standalone children', t => {
  const tmp = makeTmpDir('pw-agy-rolled-into-edges-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const ponytailDir = makePonytailFixture(tmp);

  const brainDir = path.join(tmp, 'brain');
  const ledgerDir = path.join(tmp, 'band');
  const hookOpts = { ledgerDir, ponytailDir, allowTempWorkspaces: true };
  const makeTranscript = (id, inputTokens, childId) => {
    const tp = path.join(brainDir, id, '.system_generated', 'logs', 'transcript.jsonl');
    const records = [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-11-15T10:00:00Z',
        content: `<USER_REQUEST>\nSession ${id.slice(0, 8)}\n</USER_REQUEST>`,
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-15T10:00:10Z',
        input_tokens: inputTokens,
        cache_read_tokens: 0,
        output_tokens: 10,
        tool_calls: childId ? [{ name: 'invoke_subagent', args: {} }] : [],
      },
    ];
    if (childId) {
      records.push({
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        created_at: '2026-11-15T10:00:12Z',
        content: `Subagent launched: conversationId=${childId}`,
      });
    }
    writeJsonl(tp, records);
    return tp;
  };

  // 1. Standalone child never rolled up gets its own row.
  const soloId = '10000000-0000-0000-0000-000000000001';
  const soloPath = makeTranscript(soloId, 100);
  handleHookPayload({ hookEventName: 'Stop', conversationId: soloId, transcriptPath: soloPath }, hookOpts);
  let csv = fs.readFileSync(path.join(ledgerDir, 'antigravity.csv'), 'utf8').trim().split('\n');
  assert.equal(csv.length, 2);
  assert.ok(csv[1].startsWith(`${soloId}-`));

  // 2. Missing ancestor transcript stops following and falls back to the stopping child.
  const orphanChildId = '20000000-0000-0000-0000-000000000002';
  const missingParentId = '29999999-0000-0000-0000-000000000002';
  const orphanPath = makeTranscript(orphanChildId, 200);
  const metaPath = path.join(ledgerDir, '.agy-sessions.json');
  const writeMeta = obj => {
    fs.mkdirSync(ledgerDir, { recursive: true });
    fs.writeFileSync(metaPath, JSON.stringify(obj, null, 2), 'utf8');
  };
  writeMeta({
    [orphanChildId]: { cwd: '', modelName: '', rolledInto: missingParentId, updatedAt: Date.now() },
  });
  handleHookPayload({ hookEventName: 'Stop', conversationId: orphanChildId, transcriptPath: orphanPath }, hookOpts);
  csv = fs.readFileSync(path.join(ledgerDir, 'antigravity.csv'), 'utf8').trim().split('\n');
  assert.ok(csv.some(line => line.startsWith(`${orphanChildId}-`)));
  assert.equal(csv.some(line => line.startsWith(`${missingParentId}-`)), false);

  // 3. Cycle in rolledInto terminates cleanly without hanging.
  const cycA = '30000000-0000-0000-0000-000000000003';
  const cycB = '31111111-0000-0000-0000-000000000003';
  const cycAPath = makeTranscript(cycA, 300);
  makeTranscript(cycB, 400);
  writeMeta({
    [cycA]: { cwd: '', modelName: '', rolledInto: cycB, updatedAt: Date.now() },
    [cycB]: { cwd: '', modelName: '', rolledInto: cycA, updatedAt: Date.now() },
  });
  handleHookPayload({ hookEventName: 'Stop', conversationId: cycA, transcriptPath: cycAPath }, hookOpts);
  csv = fs.readFileSync(path.join(ledgerDir, 'antigravity.csv'), 'utf8').trim().split('\n');
  assert.ok(csv.some(line => line.startsWith(`${cycB}-`)));

  // 4. Multi-hop chain stops at 8 hops (node 0 -> ... -> node 8, never reaching node 9).
  const chainLedger = path.join(tmp, 'band-chain');
  const chainOpts = { ledgerDir: chainLedger, ponytailDir, allowTempWorkspaces: true };
  const chainIds = Array.from({ length: 10 }, (_, i) => `4000000${i}-0000-0000-0000-000000000004`);
  const chainPaths = chainIds.map((cid, i) => makeTranscript(cid, 100 + i));
  const chainMeta = {};
  for (let i = 0; i < 9; i++) {
    chainMeta[chainIds[i]] = { cwd: '', modelName: '', rolledInto: chainIds[i + 1], updatedAt: Date.now() };
  }
  chainMeta[chainIds[9]] = { cwd: '', modelName: '', updatedAt: Date.now() };
  fs.mkdirSync(chainLedger, { recursive: true });
  fs.writeFileSync(path.join(chainLedger, '.agy-sessions.json'), JSON.stringify(chainMeta, null, 2), 'utf8');
  handleHookPayload({ hookEventName: 'Stop', conversationId: chainIds[0], transcriptPath: chainPaths[0] }, chainOpts);
  const chainCsv = fs.readFileSync(path.join(chainLedger, 'antigravity.csv'), 'utf8').trim().split('\n');
  assert.equal(chainCsv.length, 2);
  assert.ok(chainCsv[1].startsWith(`${chainIds[8]}-`), `expected 8-hop target ${chainIds[8]}, got ${chainCsv[1]}`);
});

test('a Stop hook takes the ledger lock at most twice when its roll-up target is stable', t => {
  const tmp = makeTmpDir('pw-agy-stop-lock-count-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const ponytailDir = makePonytailFixture(tmp);

  const brainDir = path.join(tmp, 'brain');
  const ledgerDir = path.join(tmp, 'band');
  const repoDir = path.join(tmp, 'lock-app');
  fs.mkdirSync(repoDir, { recursive: true });

  const parentId = 'aa111111-1111-1111-1111-111111111111';
  const childId = 'bb222222-2222-2222-2222-222222222222';
  const parentPath = path.join(brainDir, parentId, '.system_generated', 'logs', 'transcript.jsonl');
  const childPath = path.join(brainDir, childId, '.system_generated', 'logs', 'transcript.jsonl');

  writeJsonl(parentPath, [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-11-15T10:00:00Z',
      content: '<USER_REQUEST>\nParent work with subagent\n</USER_REQUEST>',
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:01:00Z',
      input_tokens: 100_000,
      cache_read_tokens: 0,
      output_tokens: 10_000,
      tool_calls: [{ name: 'invoke_subagent', args: {} }],
    },
    {
      step_index: 2,
      source: 'MODEL',
      type: 'GENERIC',
      created_at: '2026-11-15T10:01:05Z',
      content: `Subagent launched: conversationId=${childId}`,
    },
  ]);

  writeJsonl(childPath, [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-11-15T10:01:01Z',
      content: 'Subagent work',
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:01:04Z',
      input_tokens: 40_000,
      cache_read_tokens: 0,
      output_tokens: 4_000,
      tool_calls: [],
    },
  ]);

  let lockAcquisitions = 0;
  const origOpenSync = fs.openSync;
  fs.openSync = function (p, flags) {
    if (path.basename(String(p)) === '.agy-band.lock' && flags === 'wx') {
      lockAcquisitions++;
    }
    return origOpenSync.apply(this, arguments);
  };
  try {
    const res = handleHookPayload(
      {
        hookEventName: 'Stop',
        conversationId: parentId,
        workspacePaths: [repoDir],
        transcriptPath: parentPath,
        modelName: 'gemini-4-carbon-high',
      },
      { ledgerDir, ponytailDir, allowTempWorkspaces: true },
    );
    assert.deepEqual(res, { decision: 'allow' });
  } finally {
    fs.openSync = origOpenSync;
  }

  assert.ok(
    lockAcquisitions >= 1 && lockAcquisitions <= 2,
    `expected Stop hook to acquire .agy-band.lock at most twice, got ${lockAcquisitions}`,
  );
  const meta = JSON.parse(fs.readFileSync(path.join(ledgerDir, '.agy-sessions.json'), 'utf8'));
  assert.equal(meta[childId]?.rolledInto, parentId);
});

test('Stop prefers transcript_full.jsonl over transcript.jsonl', t => {
  const tmp = makeTmpDir('pw-agy-prefer-full-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const ponytailDir = makePonytailFixture(tmp);

  const brainDir = path.join(tmp, 'brain');
  const ledgerDir = path.join(tmp, 'band');
  const convId = 'cc333333-4444-5555-6666-777777777777';
  const logsDir = path.join(brainDir, convId, '.system_generated', 'logs');
  const compactPath = path.join(logsDir, 'transcript.jsonl');
  const fullPath = path.join(logsDir, 'transcript_full.jsonl');

  writeJsonl(compactPath, [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-11-15T10:00:00Z',
      content: '<USER_REQUEST>\nPrefer full transcript\n</USER_REQUEST>',
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:01:00Z',
      input_tokens: 1_000,
      cache_read_tokens: 0,
      output_tokens: 100,
      tool_calls: [],
    },
  ]);

  writeJsonl(fullPath, [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-11-15T10:00:00Z',
      content: '<USER_REQUEST>\nPrefer full transcript\n</USER_REQUEST>',
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:01:00Z',
      input_tokens: 50_000,
      cache_read_tokens: 10_000,
      output_tokens: 5_000,
      tool_calls: [],
    },
  ]);

  const res = handleHookPayload(
    {
      hookEventName: 'Stop',
      conversationId: convId,
      transcriptPath: compactPath,
    },
    { ledgerDir, ponytailDir, allowTempWorkspaces: true },
  );
  assert.deepEqual(res, { decision: 'allow' });

  const lines = fs.readFileSync(path.join(ledgerDir, 'antigravity.csv'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  const header = lines[0].split(',');
  const cols = lines[1].split(',');
  assert.ok(cols[header.indexOf('key')].startsWith(`${convId}-`));
  assert.equal(Number(cols[header.indexOf('tokens_total')]), 65_000);
  assert.equal(Number(cols[header.indexOf('tokens_output')]), 5_000);
});

test('steps before the first model switch bill at the previous model', t => {
  const tmp = makeTmpDir('pw-agy-prev-model-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const ponytailDir = makePonytailFixture(tmp);

  const parentTranscript = path.join(tmp, 'parent.jsonl');
  const childTranscript = path.join(tmp, 'child.jsonl');

  writeJsonl(parentTranscript, [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-11-15T10:00:00Z',
      content: '<USER_REQUEST>\nInitial exploration turn\n</USER_REQUEST>',
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:01:00Z',
      input_tokens: 1_000_000,
      cache_read_tokens: 500_000,
      output_tokens: 100_000,
      tool_calls: [],
    },
    {
      step_index: 2,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-11-15T10:05:00Z',
      content:
        '<USER_REQUEST>\nFollow-up after model switch\n</USER_REQUEST>\n<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from Gemini 3.8 Flash (High) to Claude Opus 4.6. Do not mention this.\n</USER_SETTINGS_CHANGE>',
    },
    {
      step_index: 3,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:06:00Z',
      input_tokens: 400_000,
      cache_read_tokens: 200_000,
      output_tokens: 50_000,
      tool_calls: [],
    },
  ]);

  writeJsonl(childTranscript, [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-11-15T10:01:10Z',
      content: 'Subagent task before switch',
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:01:20Z',
      input_tokens: 300_000,
      cache_read_tokens: 100_000,
      output_tokens: 20_000,
      tool_calls: [],
    },
  ]);

  const stats = parseAgyTranscript(
    parentTranscript,
    { modelName: 'Claude Opus 4.6' },
    [childTranscript],
    { ponytailDir },
  );
  assert.ok(stats);

  const expectedCost =
    estimateStepCost('Gemini 3.8 Flash (High)', false, 1_000_000, 500_000, 100_000, ponytailDir) +
    estimateStepCost('Gemini 3.8 Flash (High)', false, 300_000, 100_000, 20_000, ponytailDir) +
    estimateStepCost('Claude Opus 4.6', false, 400_000, 200_000, 50_000, ponytailDir);
  assert.ok(Math.abs(stats.costUsd - expectedCost) < 1e-9, `expected ${expectedCost}, got ${stats.costUsd}`);

  // A switch from None or auto preserves meta.modelName for pre-switch steps.
  const fromNoneTranscript = path.join(tmp, 'from-none.jsonl');
  writeJsonl(fromNoneTranscript, [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-11-15T11:00:00Z',
      content: '<USER_REQUEST>\nPre-switch turn\n</USER_REQUEST>',
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T11:01:00Z',
      input_tokens: 1_000_000,
      cache_read_tokens: 0,
      output_tokens: 100_000,
      tool_calls: [],
    },
    {
      step_index: 2,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-11-15T11:05:00Z',
      content:
        '<USER_REQUEST>\nSwitch from None\n</USER_REQUEST>\n<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to Claude Opus 4.6. Do not mention this.\n</USER_SETTINGS_CHANGE>',
    },
    {
      step_index: 3,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T11:06:00Z',
      input_tokens: 200_000,
      cache_read_tokens: 0,
      output_tokens: 20_000,
      tool_calls: [],
    },
  ]);

  const fromNoneStats = parseAgyTranscript(
    fromNoneTranscript,
    { modelName: 'Gemini 3.8 Flash (High)' },
    [],
    { ponytailDir },
  );
  const expectedFromNone =
    estimateStepCost('Gemini 3.8 Flash (High)', false, 1_000_000, 0, 100_000, ponytailDir) +
    estimateStepCost('Claude Opus 4.6', false, 200_000, 0, 20_000, ponytailDir);
  assert.ok(
    Math.abs(fromNoneStats.costUsd - expectedFromNone) < 1e-9,
    `expected ${expectedFromNone}, got ${fromNoneStats.costUsd}`,
  );

  // Sessions without any model switch continue to bill at meta.modelName.
  const noSwitchTranscript = path.join(tmp, 'no-switch.jsonl');
  writeJsonl(noSwitchTranscript, [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-11-15T12:00:00Z',
      content: '<USER_REQUEST>\nSingle model turn\n</USER_REQUEST>',
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T12:01:00Z',
      input_tokens: 500_000,
      cache_read_tokens: 100_000,
      output_tokens: 50_000,
      tool_calls: [],
    },
  ]);

  const noSwitchStats = parseAgyTranscript(
    noSwitchTranscript,
    { modelName: 'Claude Opus 4.6' },
    [],
    { ponytailDir },
  );
  const expectedNoSwitch = estimateStepCost('Claude Opus 4.6', false, 500_000, 100_000, 50_000, ponytailDir);
  assert.ok(
    Math.abs(noSwitchStats.costUsd - expectedNoSwitch) < 1e-9,
    `expected ${expectedNoSwitch}, got ${noSwitchStats.costUsd}`,
  );
});

test('a failed .agy-sessions.json read never rewrites it', t => {
  const tmp = makeTmpDir('pw-agy-unreadable-meta-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const ponytailDir = makePonytailFixture(tmp);

  const brainDir = path.join(tmp, 'brain');
  const repoDir = path.join(tmp, 'meta-guard-app');
  fs.mkdirSync(repoDir, { recursive: true });

  const otherId = '00001111-1111-1111-1111-111111111111';
  const startId = '11112222-2222-2222-2222-222222222222';
  const parentId = 'aaaa1111-1111-1111-1111-111111111111';
  const childId = 'bbbb2222-2222-2222-2222-222222222222';
  const parentPath = path.join(brainDir, parentId, '.system_generated', 'logs', 'transcript.jsonl');
  const childPath = path.join(brainDir, childId, '.system_generated', 'logs', 'transcript.jsonl');

  writeJsonl(parentPath, [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-11-15T10:00:00Z',
      content: '<USER_REQUEST>\nParent task with subagent\n</USER_REQUEST>',
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:01:00Z',
      input_tokens: 100_000,
      cache_read_tokens: 0,
      output_tokens: 10_000,
      tool_calls: [
        { name: 'invoke_subagent', args: {} },
        { name: 'read_file', args: { Path: JSON.stringify(path.join(repoDir, 'index.js')) } },
      ],
    },
    {
      step_index: 2,
      source: 'MODEL',
      type: 'GENERIC',
      created_at: '2026-11-15T10:01:05Z',
      content: `Subagent launched: conversationId=${childId}`,
    },
  ]);
  writeJsonl(childPath, [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-11-15T10:01:02Z',
      content: 'Child task',
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:01:04Z',
      input_tokens: 40_000,
      cache_read_tokens: 0,
      output_tokens: 4_000,
      tool_calls: [],
    },
  ]);

  const initialMeta = {
    [otherId]: {
      cwd: repoDir,
      modelName: 'gemini-4-carbon-high',
      customLabel: 'Keep existing session metadata',
      updatedAt: 1700000000000,
    },
  };
  const initialMetaJson = JSON.stringify(initialMeta, null, 2);
  const existingCsvRow =
    'cc123456-1700000000000,2026-11-14 09:00,meta-guard-app,Existing row,2.50,4,12.0,900000,12000,75,3,1,0,10 passed,full,claude-opus-5-5';

  const snapshotCsvs = dir => {
    const out = {};
    for (const f of fs.readdirSync(dir).filter(name => name.endsWith('.csv')).sort()) {
      out[f] = fs.readFileSync(path.join(dir, f));
    }
    return out;
  };

  const withFailingMetaRead = (targetPath, succeedFirst, fn) => {
    const origReadFileSync = fs.readFileSync;
    const resolvedTarget = path.resolve(targetPath);
    let reads = 0;
    let bytesBeforeFirstFailure = null;
    fs.readFileSync = function patchedReadFileSync(filePath, ...args) {
      if (typeof filePath === 'string' && path.resolve(filePath) === resolvedTarget) {
        reads++;
        if (reads > succeedFirst) {
          if (bytesBeforeFirstFailure === null && fs.existsSync(resolvedTarget)) {
            bytesBeforeFirstFailure = origReadFileSync.call(fs, resolvedTarget);
          }
          const err = new Error(`EIO: i/o error, read '${filePath}'`);
          err.code = 'EIO';
          throw err;
        }
      }
      return origReadFileSync.call(this, filePath, ...args);
    };
    try {
      fn();
    } finally {
      fs.readFileSync = origReadFileSync;
    }
    return { reads, bytesBeforeFirstFailure };
  };

  // Verify readSessionMeta contract on missing, corrupt, and valid files.
  const unitDir = path.join(tmp, 'unit-meta');
  fs.mkdirSync(unitDir, { recursive: true });
  const unitMetaPath = path.join(unitDir, '.agy-sessions.json');
  assert.deepEqual(readSessionMeta(unitMetaPath), { meta: {}, corrupt: false });
  fs.writeFileSync(unitMetaPath, '{corrupt', 'utf8');
  assert.deepEqual(readSessionMeta(unitMetaPath), { meta: {}, corrupt: true });
  fs.writeFileSync(unitMetaPath, 'null', 'utf8');
  assert.deepEqual(readSessionMeta(unitMetaPath), { meta: {}, corrupt: true });
  fs.writeFileSync(unitMetaPath, '[]', 'utf8');
  assert.deepEqual(readSessionMeta(unitMetaPath), { meta: {}, corrupt: true });
  fs.writeFileSync(unitMetaPath, initialMetaJson, 'utf8');
  assert.deepEqual(readSessionMeta(unitMetaPath), { meta: initialMeta, corrupt: false });

  // 1. SessionStart with the SessionStart lock read of .agy-sessions.json failing.
  const startLedgerDir = path.join(tmp, 'band-start');
  fs.mkdirSync(startLedgerDir, { recursive: true });
  const startMetaPath = path.join(startLedgerDir, '.agy-sessions.json');
  fs.writeFileSync(startMetaPath, initialMetaJson, 'utf8');
  fs.writeFileSync(path.join(startLedgerDir, 'meta-guard-app.csv'), `${CSV_HEADER}\n${existingCsvRow}\n`, 'utf8');
  const startMetaBefore = fs.readFileSync(startMetaPath);
  const startCsvsBefore = snapshotCsvs(startLedgerDir);

  const startRun = withFailingMetaRead(startMetaPath, 0, () => {
    assert.throws(
      () =>
        handleHookPayload(
          {
            hookEventName: 'SessionStart',
            conversationId: startId,
            workspacePaths: [repoDir],
            modelName: 'gemini-4-carbon-high',
            customLabel: 'Should not overwrite',
          },
          { ledgerDir: startLedgerDir, ponytailDir, allowTempWorkspaces: true },
        ),
      { code: 'EIO' },
    );
  });
  assert.equal(startRun.reads, 1);
  assert.deepEqual(fs.readFileSync(startMetaPath), startMetaBefore);
  assert.deepEqual(snapshotCsvs(startLedgerDir), startCsvsBefore);

  // 2. Rolling-up parent Stop where the locked update and rolledInto walk succeed and the rolledInto write read fails, so the rolledInto write is refused.
  const stopLedgerDir = path.join(tmp, 'band-stop');
  fs.mkdirSync(stopLedgerDir, { recursive: true });
  const stopMetaPath = path.join(stopLedgerDir, '.agy-sessions.json');
  fs.writeFileSync(stopMetaPath, initialMetaJson, 'utf8');
  fs.writeFileSync(path.join(stopLedgerDir, 'meta-guard-app.csv'), `${CSV_HEADER}\n${existingCsvRow}\n`, 'utf8');
  const stopCsvsBefore = snapshotCsvs(stopLedgerDir);

  const stopRun = withFailingMetaRead(stopMetaPath, 2, () => {
    assert.throws(
      () =>
        handleHookPayload(
          {
            hookEventName: 'Stop',
            conversationId: parentId,
            workspacePaths: [repoDir],
            transcriptPath: parentPath,
            modelName: 'gemini-4-carbon-high',
          },
          { ledgerDir: stopLedgerDir, ponytailDir, allowTempWorkspaces: true },
        ),
      { code: 'EIO' },
    );
  });
  assert.equal(stopRun.reads, 3);
  assert.deepEqual(fs.readFileSync(stopMetaPath), stopRun.bytesBeforeFirstFailure);
  const stopMetaAfter = JSON.parse(fs.readFileSync(stopMetaPath, 'utf8'));
  assert.deepEqual(stopMetaAfter[otherId], initialMeta[otherId]);
  assert.equal(stopMetaAfter[childId], undefined);
  assert.deepEqual(snapshotCsvs(stopLedgerDir), stopCsvsBefore);

  // 3. Child Stop after a parent Stop recorded rolledInto: the locked update succeeds and the rolledInto walk read fails, leaving CSVs byte-identical.
  const childStopLedgerDir = path.join(tmp, 'band-child-stop');
  fs.mkdirSync(childStopLedgerDir, { recursive: true });
  const childStopMetaPath = path.join(childStopLedgerDir, '.agy-sessions.json');
  fs.writeFileSync(childStopMetaPath, initialMetaJson, 'utf8');
  handleHookPayload(
    {
      hookEventName: 'Stop',
      conversationId: parentId,
      workspacePaths: [repoDir],
      transcriptPath: parentPath,
      modelName: 'gemini-4-carbon-high',
    },
    { ledgerDir: childStopLedgerDir, ponytailDir, allowTempWorkspaces: true },
  );
  assert.equal(JSON.parse(fs.readFileSync(childStopMetaPath, 'utf8'))[childId]?.rolledInto, parentId);
  const childStopCsvsBefore = snapshotCsvs(childStopLedgerDir);
  assert.ok(Object.keys(childStopCsvsBefore).length > 0);

  const childStopRun = withFailingMetaRead(childStopMetaPath, 1, () => {
    assert.throws(
      () =>
        handleHookPayload(
          {
            hookEventName: 'Stop',
            conversationId: childId,
            workspacePaths: [repoDir],
            transcriptPath: childPath,
            modelName: 'gemini-4-carbon-high',
          },
          { ledgerDir: childStopLedgerDir, ponytailDir, allowTempWorkspaces: true },
        ),
      { code: 'EIO' },
    );
  });
  assert.equal(childStopRun.reads, 2);
  assert.deepEqual(fs.readFileSync(childStopMetaPath), childStopRun.bytesBeforeFirstFailure);
  assert.equal(JSON.parse(fs.readFileSync(childStopMetaPath, 'utf8'))[childId]?.rolledInto, parentId);
  assert.deepEqual(snapshotCsvs(childStopLedgerDir), childStopCsvsBefore);

  // 4. --import of a parent with a child with the initial import read of .agy-sessions.json failing,
  //    leaving metadata, CSVs, and import cache unwritten; also verify a failure on the locked import read.
  const importLedgerDir = path.join(tmp, 'band-import');
  fs.mkdirSync(importLedgerDir, { recursive: true });
  const importMetaPath = path.join(importLedgerDir, '.agy-sessions.json');
  const importCachePath = path.join(importLedgerDir, '.agy-import-cache.json');
  fs.writeFileSync(importMetaPath, initialMetaJson, 'utf8');
  const importMetaBefore = fs.readFileSync(importMetaPath);

  const importRun1 = withFailingMetaRead(importMetaPath, 0, () => {
    assert.throws(
      () => importAllBrains({ brainDirs: [brainDir], ledgerDir: importLedgerDir, ponytailDir, allowTempWorkspaces: true }),
      { code: 'EIO' },
    );
  });
  assert.equal(importRun1.reads, 1);
  assert.deepEqual(fs.readFileSync(importMetaPath), importMetaBefore);
  assert.deepEqual(snapshotCsvs(importLedgerDir), {});
  assert.equal(fs.existsSync(importCachePath), false);

  const importRun2 = withFailingMetaRead(importMetaPath, 1, () => {
    assert.throws(
      () => importAllBrains({ brainDirs: [brainDir], ledgerDir: importLedgerDir, ponytailDir, allowTempWorkspaces: true }),
      { code: 'EIO' },
    );
  });
  assert.equal(importRun2.reads, 2);
  assert.deepEqual(fs.readFileSync(importMetaPath), importMetaBefore);
  assert.deepEqual(snapshotCsvs(importLedgerDir), {});
  assert.equal(fs.existsSync(importCachePath), false);

  // 5. Unfiltered default-brain --import over a corrupt .agy-sessions.json resets it to an object.
  const corruptBrainDir = path.join(tmp, 'empty-brain');
  const corruptLedgerDir = path.join(tmp, 'band-corrupt-reset');
  fs.mkdirSync(corruptBrainDir, { recursive: true });
  fs.mkdirSync(corruptLedgerDir, { recursive: true });
  const corruptMetaPath = path.join(corruptLedgerDir, '.agy-sessions.json');
  fs.writeFileSync(corruptMetaPath, '{corrupt', 'utf8');
  const prevBrainEnv = process.env.PONYTAIL_AGY_BRAIN_DIRS;
  process.env.PONYTAIL_AGY_BRAIN_DIRS = corruptBrainDir;
  try {
    importAllBrains({ ledgerDir: corruptLedgerDir, ponytailDir, allowTempWorkspaces: true });
  } finally {
    if (prevBrainEnv === undefined) delete process.env.PONYTAIL_AGY_BRAIN_DIRS;
    else process.env.PONYTAIL_AGY_BRAIN_DIRS = prevBrainEnv;
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(corruptMetaPath, 'utf8')), {});
});

test('import skips an unreadable transcript tree without aborting, expiring metadata, or clearing lastHookError', t => {
  const tmp = makeTmpDir('pw-agy-unreadable-transcript-');
  const prevBrainEnv = process.env.PONYTAIL_AGY_BRAIN_DIRS;
  t.after(() => {
    if (prevBrainEnv === undefined) delete process.env.PONYTAIL_AGY_BRAIN_DIRS;
    else process.env.PONYTAIL_AGY_BRAIN_DIRS = prevBrainEnv;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const ponytailDir = makePonytailFixture(tmp);
  const brainDir = path.join(tmp, 'brain');
  const ledgerDir = path.join(tmp, 'band');
  const repoDir = path.join(tmp, 'skip-repo');
  fs.mkdirSync(repoDir, { recursive: true });
  spawnSync('git', ['init', repoDir], { stdio: 'ignore' });

  const goodId = '11111111-1111-1111-1111-111111111111';
  const parentId = '22222222-2222-2222-2222-222222222222';
  const childId = '33333333-3333-3333-3333-333333333333';
  const emptyParentId = '44444444-4444-4444-4444-444444444444';
  const emptyChildOkId = '55555555-5555-5555-5555-555555555555';
  const emptyChildBadId = '66666666-6666-6666-6666-666666666666';
  const staleId = '99999999-9999-9999-9999-999999999999';

  const goodPath = path.join(brainDir, goodId, '.system_generated', 'logs', 'transcript.jsonl');
  const parentPath = path.join(brainDir, parentId, '.system_generated', 'logs', 'transcript.jsonl');
  const childPath = path.join(brainDir, childId, '.system_generated', 'logs', 'transcript.jsonl');
  const emptyParentPath = path.join(brainDir, emptyParentId, '.system_generated', 'logs', 'transcript.jsonl');
  const emptyChildOkPath = path.join(brainDir, emptyChildOkId, '.system_generated', 'logs', 'transcript.jsonl');
  const emptyChildBadPath = path.join(brainDir, emptyChildBadId, '.system_generated', 'logs', 'transcript.jsonl');

  writeJsonl(goodPath, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T09:00:00Z', content: 'Readable standalone task' },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T09:00:10Z',
      input_tokens: 1000,
      cache_read_tokens: 0,
      output_tokens: 100,
      tool_calls: [{ name: 'read_file', args: { Path: JSON.stringify(path.join(repoDir, 'good.js')) } }],
    },
  ]);
  writeJsonl(parentPath, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T10:00:00Z', content: 'Parent task' },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:00:10Z',
      input_tokens: 2000,
      cache_read_tokens: 0,
      output_tokens: 200,
      tool_calls: [
        { name: 'invoke_subagent', args: {} },
        { name: 'read_file', args: { Path: JSON.stringify(path.join(repoDir, 'parent.js')) } },
      ],
    },
    {
      step_index: 2,
      source: 'MODEL',
      type: 'GENERIC',
      created_at: '2026-11-15T10:00:15Z',
      content: `Subagent launched: conversationId=${childId}`,
    },
  ]);
  writeJsonl(childPath, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T10:00:12Z', content: 'Child task' },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:00:14Z',
      input_tokens: 500,
      cache_read_tokens: 0,
      output_tokens: 50,
      tool_calls: [{ name: 'read_file', args: { Path: JSON.stringify(path.join(repoDir, 'child.js')) } }],
    },
  ]);

  process.env.PONYTAIL_AGY_BRAIN_DIRS = brainDir;
  const baseOpts = { ledgerDir, ponytailDir, allowTempWorkspaces: true, sessionMetaTtlMs: 5000 };

  // Seed a clean import so CSV rows and .agy-import-cache.json exist before transcripts become unreadable.
  const initial = importAllBrains(baseOpts);
  assert.deepEqual(initial.skippedTranscripts, []);
  assert.equal(initial.sessionsFound, 2);
  assert.doesNotMatch(formatImportText(initial), /skipped unreadable transcripts/);

  const csvPath = path.join(ledgerDir, 'skip-repo.csv');
  const cachePath = path.join(ledgerDir, '.agy-import-cache.json');
  const metaPath = path.join(ledgerDir, '.agy-sessions.json');
  const lastErrorPath = path.join(ledgerDir, '.agy-last-error.json');

  const csvLines = () => fs.readFileSync(csvPath, 'utf8').trim().split('\n');
  const parentRowBefore = csvLines().find(l => l.startsWith(`${parentId}-`));
  assert.ok(parentRowBefore, 'expected initial parent row');
  assert.equal(csvLines().some(l => l.startsWith(`${childId}-`)), false);

  const readCacheEntries = () => JSON.parse(fs.readFileSync(cachePath, 'utf8')).entries;
  const parentCacheBefore = readCacheEntries()[parentId];
  const childCacheBefore = readCacheEntries()[childId];
  assert.deepEqual(parentCacheBefore?.childCandidates?.invokeIds, [childId]);

  const seedMetaAndError = (parentLabel = '') => {
    const curMeta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    curMeta[staleId] = { cwd: repoDir, updatedAt: Date.now() - 60_000 };
    if (parentLabel) {
      curMeta[parentId] = { cwd: repoDir, customLabel: parentLabel, updatedAt: Date.now() };
    }
    fs.writeFileSync(metaPath, JSON.stringify(curMeta, null, 2), 'utf8');
    fs.writeFileSync(
      lastErrorPath,
      `${JSON.stringify({ at: '2026-11-15T10:00:00.000Z', event: 'Stop', message: 'prior hook error' })}\n`,
      'utf8',
    );
  };
  seedMetaAndError();

  const withBlockedOpen = (targetPath, makeError, fn) => {
    const origOpenSync = fs.openSync;
    const resolvedTarget = path.resolve(targetPath);
    fs.openSync = function patchedOpenSync(filePath, ...args) {
      if (typeof filePath === 'string' && path.resolve(filePath) === resolvedTarget) {
        throw makeError(filePath);
      }
      return origOpenSync.call(this, filePath, ...args);
    };
    try {
      return fn();
    } finally {
      fs.openSync = origOpenSync;
    }
  };

  // 1. Discovery failure on a cached parent keeps its known child under it, preserves its CSV row & cache entry,
  //    and blocks both metadata expiry and lastHookError clearing.
  const resParentFail = withBlockedOpen(
    parentPath,
    p => Object.assign(new Error(`EACCES: permission denied, open '${p}'`), { code: 'EACCES', path: p }),
    () => importAllBrains({ ...baseOpts, force: true }),
  );
  assert.deepEqual(resParentFail.skippedTranscripts, [path.resolve(parentPath)]);
  assert.equal(resParentFail.sessionsFound, 1);
  assert.ok(formatImportText(resParentFail).split('\n').includes(`skipped unreadable transcripts: ${path.resolve(parentPath)}`));
  assert.equal(csvLines().find(l => l.startsWith(`${parentId}-`)), parentRowBefore);
  assert.equal(csvLines().some(l => l.startsWith(`${childId}-`)), false, 'known child must not be imported standalone');
  assert.deepEqual(readCacheEntries()[parentId], parentCacheBefore);
  assert.ok(JSON.parse(fs.readFileSync(metaPath, 'utf8'))[staleId], 'expired metadata must remain');
  assert.equal(fs.existsSync(lastErrorPath), true, 'lastHookError must remain');

  // 2. Discovery failure on a child skips the whole parent tree without touching the parent row or child cache.
  const resChildFail = withBlockedOpen(
    childPath,
    p => Object.assign(new Error(`EACCES: permission denied, open '${p}'`), { code: 'EACCES', path: p }),
    () => importAllBrains({ ...baseOpts, force: true }),
  );
  assert.deepEqual(resChildFail.skippedTranscripts, [path.resolve(childPath)]);
  assert.equal(resChildFail.sessionsFound, 1);
  assert.equal(csvLines().find(l => l.startsWith(`${parentId}-`)), parentRowBefore);
  assert.equal(csvLines().some(l => l.startsWith(`${childId}-`)), false);
  assert.deepEqual(readCacheEntries()[childId], childCacheBefore);
  assert.ok(JSON.parse(fs.readFileSync(metaPath, 'utf8'))[staleId]);
  assert.equal(fs.existsSync(lastErrorPath), true);

  // 3. Root-loop parseAgyTranscript failure (warm discovery cache, invalidated rootCache via sessionMeta change):
  //    3a. Error with err.path pointing at a child transcript reports the child path.
  seedMetaAndError('Updated parent label');
  const resParseChildFail = withBlockedOpen(
    childPath,
    p => Object.assign(new Error(`EACCES: permission denied, open '${p}'`), { code: 'EACCES', path: p }),
    () => importAllBrains(baseOpts),
  );
  assert.deepEqual(resParseChildFail.skippedTranscripts, [path.resolve(childPath)]);
  assert.equal(resParseChildFail.sessionsFound, 1);
  assert.equal(csvLines().find(l => l.startsWith(`${parentId}-`)), parentRowBefore);
  assert.ok(JSON.parse(fs.readFileSync(metaPath, 'utf8'))[staleId]);
  assert.equal(fs.existsSync(lastErrorPath), true);

  //    3b. Error without a string err.path falls back to the root transcript path.
  const resParseNoPath = withBlockedOpen(
    parentPath,
    () => Object.assign(new Error('EIO: synthetic read failure'), { code: 'EIO' }),
    () => importAllBrains(baseOpts),
  );
  assert.deepEqual(resParseNoPath.skippedTranscripts, [path.resolve(parentPath)]);
  assert.equal(resParseNoPath.sessionsFound, 1);
  assert.equal(csvLines().find(l => l.startsWith(`${parentId}-`)), parentRowBefore);
  assert.ok(JSON.parse(fs.readFileSync(metaPath, 'utf8'))[staleId]);
  assert.equal(fs.existsSync(lastErrorPath), true);

  // 4. An empty parent whose descendant is unreadable does not promote its readable sibling child.
  writeJsonl(emptyParentPath, [
    {
      step_index: 0,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T11:00:00Z',
      input_tokens: 100,
      output_tokens: 10,
      tool_calls: [{ name: 'invoke_subagent', args: {} }, { name: 'invoke_subagent', args: {} }],
    },
    { step_index: 1, source: 'MODEL', type: 'GENERIC', created_at: '2026-11-15T11:00:01Z', content: `conversationId=${emptyChildOkId}` },
    { step_index: 2, source: 'MODEL', type: 'GENERIC', created_at: '2026-11-15T11:00:02Z', content: `conversationId=${emptyChildBadId}` },
  ]);
  writeJsonl(emptyChildOkPath, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T11:00:05Z', content: 'Sibling child task' },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T11:00:10Z',
      input_tokens: 300,
      output_tokens: 30,
      tool_calls: [{ name: 'read_file', args: { Path: JSON.stringify(path.join(repoDir, 'sibling.js')) } }],
    },
  ]);
  writeJsonl(emptyChildBadPath, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T11:00:06Z', content: 'Bad child task' },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-15T11:00:11Z', input_tokens: 300, output_tokens: 30 },
  ]);

  const resEmptyTree = withBlockedOpen(
    emptyChildBadPath,
    p => Object.assign(new Error(`EACCES: permission denied, open '${p}'`), { code: 'EACCES', path: p }),
    () => importAllBrains(baseOpts),
  );
  assert.deepEqual(resEmptyTree.skippedTranscripts, [path.resolve(emptyChildBadPath)]);
  assert.equal(csvLines().some(l => l.startsWith(`${emptyChildOkId}-`)), false, 'must not promote children of skipped tree');

  // 5. Once every transcript is readable again, the full import updates rows, expires metadata, and clears lastHookError.
  fs.rmSync(path.join(brainDir, emptyParentId), { recursive: true, force: true });
  fs.rmSync(path.join(brainDir, emptyChildOkId), { recursive: true, force: true });
  fs.rmSync(path.join(brainDir, emptyChildBadId), { recursive: true, force: true });

  const recovered = importAllBrains(baseOpts);
  assert.deepEqual(recovered.skippedTranscripts, []);
  assert.equal(recovered.sessionsFound, 2);
  assert.match(csvLines().find(l => l.startsWith(`${parentId}-`)) || '', /Updated parent label/);
  assert.equal(JSON.parse(fs.readFileSync(metaPath, 'utf8'))[staleId], undefined);
  assert.equal(fs.existsSync(lastErrorPath), false);
});

test('CLI --import skips an unreadable transcript and reports it in JSON and text', t => {
  const tmp = makeTmpDir('pw-agy-cli-unreadable-transcript-');
  const chmodPaths = [];
  t.after(() => {
    for (const p of chmodPaths) {
      try {
        fs.chmodSync(p, 0o644);
      } catch {}
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const ponytailDir = makePonytailFixture(tmp);
  const brainDir = path.join(tmp, 'brain');
  const ledgerDir = path.join(tmp, 'band');
  const repoDir = path.join(tmp, 'cli-skip-repo');
  fs.mkdirSync(repoDir, { recursive: true });
  spawnSync('git', ['init', repoDir], { stdio: 'ignore' });

  const okId = 'aaaa1111-1111-1111-1111-111111111111';
  const badId = 'bbbb2222-2222-2222-2222-222222222222';
  const okPath = path.join(brainDir, okId, '.system_generated', 'logs', 'transcript.jsonl');
  const badPath = path.join(brainDir, badId, '.system_generated', 'logs', 'transcript.jsonl');

  writeJsonl(okPath, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T10:00:00Z', content: 'Readable CLI session' },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:00:05Z',
      input_tokens: 500,
      cache_read_tokens: 0,
      output_tokens: 50,
      tool_calls: [{ name: 'read_file', args: { Path: JSON.stringify(path.join(repoDir, 'app.js')) } }],
    },
  ]);

  const useChmod = process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0;
  if (useChmod) {
    writeJsonl(badPath, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T10:05:00Z', content: 'Blocked CLI session' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-15T10:05:05Z', input_tokens: 500, output_tokens: 50 },
    ]);
    fs.chmodSync(badPath, 0o000);
    chmodPaths.push(badPath);
  } else {
    // A directory at transcript.jsonl fails reading across platforms and privileges.
    fs.mkdirSync(badPath, { recursive: true });
  }

  const resolvedBad = path.resolve(badPath);
  const runCli = extra =>
    spawnSync(
      process.execPath,
      ['--no-warnings', SYNC_SCRIPT, '--import', ...extra, '--brain-dir', brainDir, '--ledger-dir', ledgerDir, '--ponytail-dir', ponytailDir],
      { env: { ...process.env, PONYTAIL_AGY_ALLOW_TEMP: '1' }, encoding: 'utf8', timeout: 15000 },
    );

  const textRes = runCli([]);
  assert.equal(textRes.status, 0, textRes.stderr);
  assert.ok(textRes.stdout.split('\n').includes(`skipped unreadable transcripts: ${resolvedBad}`), textRes.stdout);
  assert.equal(fs.existsSync(path.join(ledgerDir, 'cli-skip-repo.csv')), true);
  assert.match(fs.readFileSync(path.join(ledgerDir, 'cli-skip-repo.csv'), 'utf8'), new RegExp(`^${okId}-`, 'm'));

  const jsonRes = runCli(['--json']);
  assert.equal(jsonRes.status, 0, jsonRes.stderr);
  const parsed = JSON.parse(jsonRes.stdout.trim());
  assert.equal(parsed.sessionsFound, 1);
  assert.deepEqual(parsed.skippedTranscripts, [resolvedBad]);
});

test('a parse failure on an unreadable transcript never leaves stale root stats cached as fresh', t => {
  const tmp = makeTmpDir('pw-agy-unreadable-transcript-stale-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const brainDir = path.join(tmp, 'brain');
  const ledgerDir = path.join(tmp, 'band');
  const parentId = '33333333-3333-3333-3333-333333333333';
  const childId = '44444444-4444-4444-4444-444444444444';
  const parentPath = path.join(brainDir, parentId, '.system_generated', 'logs', 'transcript.jsonl');
  const childPath = path.join(brainDir, childId, '.system_generated', 'logs', 'transcript.jsonl');
  const parentRecords = [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T10:00:00Z', content: 'Parent task' },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-15T10:00:01Z', input_tokens: 100, output_tokens: 10, tool_calls: [{ name: 'invoke_subagent', args: {} }] },
    { step_index: 2, source: 'MODEL', type: 'GENERIC', created_at: '2026-11-15T10:00:02Z', content: `Spawned subagent conversationId="${childId}"` },
  ];
  writeJsonl(parentPath, parentRecords);
  writeJsonl(childPath, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T10:00:03Z', content: 'Child task' },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-15T10:00:04Z', input_tokens: 500, output_tokens: 50 },
  ]);
  const run = () => importAllBrains({ brainDirs: [brainDir], ledgerDir, ponytailDir: tmp, allowTempWorkspaces: true });
  const parentRow = () => fs.readFileSync(path.join(ledgerDir, 'antigravity.csv'), 'utf8')
    .trimEnd().split('\n').find(line => line.startsWith(parentId));

  run();
  const before = parentRow();
  // The child stays unchanged (discovery reuses its cached links), so only the parse reads it and fails;
  // the parent grows, so discovery re-reads it successfully with a new size.
  writeJsonl(parentPath, [
    ...parentRecords,
    { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-15T10:05:00Z', input_tokens: 7000, output_tokens: 700 },
  ]);
  const { mode } = fs.statSync(childPath);
  fs.chmodSync(childPath, 0o000);
  let skipped;
  try {
    skipped = run();
  } finally {
    fs.chmodSync(childPath, mode & 0o777);
  }
  assert.deepEqual(skipped.skippedTranscripts, [path.resolve(childPath)]);
  assert.equal(parentRow(), before, 'a skipped tree keeps its row');

  const after = run();
  assert.deepEqual(after.skippedTranscripts, []);
  assert.notEqual(parentRow(), before, 'the grown parent must be parsed again, not served from a stale cache entry');
});

test('git root discovery asks Git about a stray .git directory without HEAD', t => {
  const tmp = fs.realpathSync.native(makeTmpDir('pw-agy-git-root-stray-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const stray = path.join(tmp, 'not-a-repo');
  const sub = path.join(stray, 'sub');
  fs.mkdirSync(path.join(stray, '.git'), { recursive: true });
  fs.mkdirSync(sub);
  const gitLog = recordGitCalls(t, tmp);
  const gitCache = new Map();

  projectOf(sub, new Map(), gitCache);
  // Git rejects an empty .git directory, so the walk must not treat it as a repository root.
  assert.equal(gitCache.get(sub), null);
  assert.equal(fs.readFileSync(gitLog, 'utf8').trim().split('\n').length, 1);
});

test('import and Stop roll up parent and child sessions across brain dirs', t => {
  const tmp = makeTmpDir('pw-agy-cross-brain-rollup-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const brainA = path.join(tmp, 'brain-a');
  const brainB = path.join(tmp, 'brain-b');
  const ledgerDir = path.join(tmp, 'band');
  const parentId = 'aaaa1111-2222-3333-4444-555555555555';
  const childId = 'bbbb1111-2222-3333-4444-555555555555';
  const parentPath = path.join(brainA, parentId, '.system_generated', 'logs', 'transcript.jsonl');
  const childPath = path.join(brainB, childId, '.system_generated', 'logs', 'transcript.jsonl');

  writeJsonl(parentPath, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T10:00:00Z', content: 'Cross-brain parent' },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:01:00Z',
      input_tokens: 100,
      output_tokens: 10,
      tool_calls: [{ name: 'invoke_subagent', args: {} }],
    },
    {
      step_index: 2,
      source: 'MODEL',
      type: 'GENERIC',
      created_at: '2026-11-15T10:01:01Z',
      content: `Subagent launched: conversationId=${childId}`,
    },
  ]);
  const childRecords = [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T10:01:02Z', content: 'Cross-brain child' },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-15T10:01:03Z', input_tokens: 50, output_tokens: 5 },
  ];
  writeJsonl(childPath, childRecords);

  const prevBrainEnv = process.env.PONYTAIL_AGY_BRAIN_DIRS;
  process.env.PONYTAIL_AGY_BRAIN_DIRS = [brainA, brainB].join(path.delimiter);
  t.after(() => {
    if (prevBrainEnv === undefined) delete process.env.PONYTAIL_AGY_BRAIN_DIRS;
    else process.env.PONYTAIL_AGY_BRAIN_DIRS = prevBrainEnv;
  });

  const assertSingleParentRow = (total, output) => {
    const csvFiles = fs.readdirSync(ledgerDir).filter(f => f.endsWith('.csv'));
    assert.deepEqual(csvFiles, ['antigravity.csv']);
    const rows = fs.readFileSync(path.join(ledgerDir, csvFiles[0]), 'utf8').trimEnd().split('\n');
    assert.equal(rows.length, 2, 'ledger must hold only header + one parent row');
    const cols = rows[1].split(',');
    assert.ok(cols[0].startsWith(`${parentId}-`), `expected parent row, got ${cols[0]}`);
    assert.equal(rows.some(line => line.startsWith(`${childId}-`)), false, 'child must not have its own row');
    assert.deepEqual(cols.slice(7, 9), [String(total), String(output)]);
  };

  const options = { ledgerDir, ponytailDir: tmp };
  const imported = importAllBrains(options);
  assert.equal(imported.sessionsFound, 1);
  assertSingleParentRow(165, 15);
  const metaAfterImport = JSON.parse(fs.readFileSync(path.join(ledgerDir, '.agy-sessions.json'), 'utf8'));
  assert.equal(metaAfterImport[childId]?.rolledInto, parentId);

  writeJsonl(childPath, [
    ...childRecords,
    { step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T10:02:00Z', content: 'Child follow-up' },
    { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-15T10:02:01Z', input_tokens: 30, output_tokens: 3 },
  ]);

  const stopped = handleHookPayload({ hookEventName: 'Stop', conversationId: childId, transcriptPath: childPath }, options);
  assert.deepEqual(stopped, { decision: 'allow' });
  assertSingleParentRow(198, 18);
  const metaAfterStop = JSON.parse(fs.readFileSync(path.join(ledgerDir, '.agy-sessions.json'), 'utf8'));
  assert.equal(metaAfterStop[childId]?.rolledInto, parentId);
});

test('Stop and discoverChildIds resolve send_message children and newest-mtime duplicates across brain dirs', t => {
  const tmp = makeTmpDir('pw-agy-cross-brain-lookup-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const brainA = path.join(tmp, 'brain-a');
  const brainB = path.join(tmp, 'brain-b');
  const stopLedgerDir = path.join(tmp, 'band-stop');
  const importLedgerDir = path.join(tmp, 'band-import');
  const parentId = 'cccc1111-2222-3333-4444-555555555555';
  const childId = 'dddd1111-2222-3333-4444-555555555555';
  const parentPath = path.join(brainA, parentId, '.system_generated', 'logs', 'transcript.jsonl');
  const childPath = path.join(brainB, childId, '.system_generated', 'logs', 'transcript.jsonl');

  writeJsonl(parentPath, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T10:00:00Z', content: 'Message parent' },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-15T10:00:05Z',
      input_tokens: 200,
      output_tokens: 20,
      tool_calls: [{ name: 'send_message', args: { Recipient: childId } }],
    },
  ]);
  writeJsonl(childPath, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T10:00:10Z', content: 'Message child' },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-15T10:00:15Z', input_tokens: 80, output_tokens: 8 },
  ]);

  const prevBrainEnv = process.env.PONYTAIL_AGY_BRAIN_DIRS;
  process.env.PONYTAIL_AGY_BRAIN_DIRS = [brainA, brainB].join(path.delimiter);
  t.after(() => {
    if (prevBrainEnv === undefined) delete process.env.PONYTAIL_AGY_BRAIN_DIRS;
    else process.env.PONYTAIL_AGY_BRAIN_DIRS = prevBrainEnv;
  });

  assert.deepEqual(discoverChildIds(parentPath, parentId), [childId]);

  // Duplicate session id across brain dirs resolves to the newest mtime (same as collectBrainSessions).
  const dupId = 'eeee1111-2222-3333-4444-555555555555';
  const dupPathA = path.join(brainA, dupId, '.system_generated', 'logs', 'transcript.jsonl');
  const dupPathB = path.join(brainB, dupId, '.system_generated', 'logs', 'transcript.jsonl');
  writeJsonl(dupPathA, [{ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T11:00:00Z', content: 'Old copy' }]);
  writeJsonl(dupPathB, [{ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-15T11:00:00Z', content: 'New copy' }]);
  fs.utimesSync(dupPathA, 1_700_000_000, 1_700_000_000);
  fs.utimesSync(dupPathB, 1_700_000_100, 1_700_000_100);
  assert.equal(findSessionTranscript(dupId, brainA), dupPathB);
  assert.equal(collectBrainSessions().find(s => s.id === dupId)?.transcriptPath, dupPathB);

  fs.utimesSync(dupPathA, 1_700_000_200, 1_700_000_200);
  assert.equal(findSessionTranscript(dupId, brainB), dupPathA);
  assert.equal(collectBrainSessions().find(s => s.id === dupId)?.transcriptPath, dupPathA);

  // Path-traversal ids are rejected per dir.
  assert.equal(findSessionTranscript(`../${path.basename(brainB)}/${childId}`, brainA), null);
  assert.equal(findSessionTranscript('..', brainA), null);
  assert.equal(findSessionTranscript('.', brainA), null);

  // Parent Stop and import produce the same rolled-up parent row across brain dirs.
  const stopOpts = { ledgerDir: stopLedgerDir, ponytailDir: tmp };
  handleHookPayload({ hookEventName: 'Stop', conversationId: childId, transcriptPath: childPath }, stopOpts);
  handleHookPayload({ hookEventName: 'Stop', conversationId: parentId, transcriptPath: parentPath }, stopOpts);
  importAllBrains({ ledgerDir: importLedgerDir, ponytailDir: tmp });

  const stopRows = fs.readFileSync(path.join(stopLedgerDir, 'antigravity.csv'), 'utf8').trimEnd().split('\n');
  const importRows = fs.readFileSync(path.join(importLedgerDir, 'antigravity.csv'), 'utf8').trimEnd().split('\n');
  assert.deepEqual(stopRows, importRows);
  assert.equal(stopRows.length, 2);
  assert.deepEqual(stopRows[1].split(',').slice(7, 9), ['308', '28']);
});
