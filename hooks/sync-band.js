#!/usr/bin/env node
// ponytail-agy-band — Syncs Antigravity (agy) sessions into Ponytail's local Board ledger.
// SPDX-FileCopyrightText: 2026 Eser KUBALI
// SPDX-License-Identifier: GPL-3.0-or-later

const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { spawnSync } = require('child_process');
const { StringDecoder } = require('string_decoder');

const PLUGIN_VERSION = (() => {
  try {
    return require(path.join(__dirname, '..', 'package.json')).version ?? '';
  } catch {
    return '';
  }
})();

const CSV_HEADER =
  'key,started,project,name,cost_usd,turns,agent_minutes,tokens_total,tokens_output,reuse_pct,reused,new,callers_open,tests,level,model';

const IDLE_MS = 30 * 60000;
const STDIN_TIMEOUT_MS = 4000;
const SESSION_META_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const IMPORT_RECORD_CACHE_MAX_BYTES = 64 * 1024 * 1024;
const LAST_ERROR_FILE = '.agy-last-error.json';
const SKIP_SOURCE_DIR =
  /(^|\/)(node_modules|\.git|dist|build|out|vendor|venv|\.venv|__pycache__|coverage|\.next|target|migrations|fixtures|tests?|__tests__|spec)(\/|$)/;
const SKIP_TEST_FILE =
  /(^|\/)(test_[^/]*|[^/]*(_test|\.test|\.spec|\.gen|\.min|\.d)\.[a-z]+)$/;
const CODE_EXT = /\.(?:[cm]?[jt]sx?|py|go|rs|rb|sh|php|java|c|cpp|h|hpp)$/i;
const TEST_CMD =
  /\b(npm (run )?test|pnpm (run )?test|yarn test|bun test|npx (jest|vitest)|jest|vitest|pytest|python3? -m pytest|go test|cargo test|mvn test|gradle test|rspec|phpunit|dotnet test|node(?: --[\w-]+)* --test|deno test|make test|tests\/run\.sh|release-gate\.sh|lint-gate\.sh|mutation-gate\.sh)\b/;
const TEMP_PREFIXES = [os.tmpdir(), '/tmp/', '/private/tmp/', '/var/folders/', '/private/var/folders/'];
const SYSTEM_SKIP_PREFIXES = ['/proc/', '/sys/', '/dev/', '/usr/', '/bin/', '/sbin/', '/lib/', '/etc/', '/opt/google/'];
const WORKTREE_SPLIT_RE = /[\\/](?:\.claude[\\/]worktrees|\.worktrees|\.git[\\/]worktrees)[\\/]/;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

// Built-in Claude Code tariffs matching Ponytail's ponytail-band-import.js:
// [input, 5m-cache-write, 1h-cache-write, cache-read, output] per 1M tokens.
const OPUS_DEFAULT = [5, 6.25, 10, 0.5, 25];
const BUILTIN_CLAUDE_PRICES = {
  'claude-fable-5-1': [10, 12.5, 20, 0.25, 50],
  'claude-fable-5': [10, 12.5, 20, 1, 50],
  'claude-opus-5-5': [4, 5, 8, 0.2, 20],
  'claude-opus-5': OPUS_DEFAULT,
  'claude-opus-4-8': OPUS_DEFAULT,
  'claude-opus-4-7': OPUS_DEFAULT,
  'claude-opus-4-6': OPUS_DEFAULT,
  'claude-opus-4-5': OPUS_DEFAULT,
  'claude-sonnet-5-5': [2, 2.5, 4, 0.1, 10],
  'claude-sonnet-5': [2, 2.5, 4, 0.2, 10],
  'claude-sonnet-4-6': [3, 3.75, 6, 0.3, 15],
  'claude-sonnet-4-5': [3, 3.75, 6, 0.3, 15],
  'claude-haiku-5-5': [0.1, 0.125, 0.2, 0.01, 0.5],
  'claude-haiku-4-5': [1, 1.25, 2, 0.1, 5],
};

function defaultLedgerDir() {
  if (process.env.PONYTAIL_BAND_DIR) return process.env.PONYTAIL_BAND_DIR;
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(xdg, 'ponytail', 'band');
}

function parseCacheVersion(name) {
  const m = /^v?(\d+(?:\.\d+)*)(?:-([^+]+))?(?:\+.*)?$/i.exec(name);
  if (!m) return { tier: 2, core: [], pre: '', raw: name };
  const pre = m[2] || '';
  return {
    tier: pre ? 1 : 0,
    core: m[1].split('.').map(Number),
    pre,
    raw: name,
  };
}

function compareCacheVersions(a, b) {
  const pa = parseCacheVersion(a);
  const pb = parseCacheVersion(b);
  if (pa.tier !== pb.tier) return pa.tier - pb.tier;
  const len = Math.max(pa.core.length, pb.core.length);
  for (let i = 0; i < len; i++) {
    const diff = (pb.core[i] || 0) - (pa.core[i] || 0);
    if (diff !== 0) return diff;
  }
  if (pa.pre !== pb.pre) {
    const aIdentifiers = pa.pre.split('.');
    const bIdentifiers = pb.pre.split('.');
    const sharedLength = Math.min(aIdentifiers.length, bIdentifiers.length);
    for (let i = 0; i < sharedLength; i++) {
      const aId = aIdentifiers[i];
      const bId = bIdentifiers[i];
      if (aId === bId) continue;
      const aNumeric = /^\d+$/.test(aId);
      const bNumeric = /^\d+$/.test(bId);
      if (aNumeric !== bNumeric) return aNumeric ? 1 : -1;
      if (!aNumeric) return aId < bId ? 1 : -1;
      const diff = BigInt(bId) - BigInt(aId);
      if (diff !== 0n) return diff > 0n ? 1 : -1;
    }
    const diff = bIdentifiers.length - aIdentifiers.length;
    if (diff !== 0) return diff;
  }
  return pb.raw.localeCompare(pa.raw, undefined, { numeric: true, sensitivity: 'base' });
}

/** List candidate Ponytail plugin directories across supported agent hosts in discovery order. */
function ponytailCandidates() {
  const home = os.homedir();
  const candidates = [
    path.join(home, '.gemini', 'config', 'plugins', 'ponytail'),
    path.join(home, '.gemini', 'extensions', 'ponytail'),
    path.join(home, '.codex', 'plugins', 'ponytail'),
  ];
  const claudeCacheBase = path.join(home, '.claude', 'plugins', 'cache', 'ponytail', 'ponytail');
  try {
    if (fs.existsSync(claudeCacheBase)) {
      const versions = fs
        .readdirSync(claudeCacheBase, { withFileTypes: true })
        .filter(entry => entry.isDirectory())
        .map(entry => entry.name)
        .sort(compareCacheVersions);
      for (const ver of versions) candidates.push(path.join(claudeCacheBase, ver));
    }
  } catch {}
  candidates.push(claudeCacheBase);
  return candidates;
}

/** Discover the installed Ponytail plugin directory across supported agent hosts. */
function defaultPonytailDir() {
  if (process.env.PONYTAIL_PLUGIN_DIR) return process.env.PONYTAIL_PLUGIN_DIR;
  const candidates = ponytailCandidates();
  for (const dir of candidates) {
    try {
      if (
        fs.existsSync(path.join(dir, 'hooks', 'band', 'board.ts')) &&
        fs.existsSync(path.join(dir, 'hooks', 'band', 'logo.ts'))
      ) {
        return dir;
      }
    } catch {}
  }
  return candidates[0];
}

/** Record `p` in `unreadableDirs` unless `err` only says the path is missing. */
function noteDiscoveryError(err, p, unreadableDirs) {
  if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') unreadableDirs?.add(path.resolve(p));
}

/** Return true when `p` is a directory; stat failures other than a missing path go to `unreadableDirs`. */
function isDiscoverableDir(p, unreadableDirs) {
  // statSync directly: existsSync would hide errors such as EIO or EACCES.
  try {
    return fs.statSync(p).isDirectory();
  } catch (err) {
    noteDiscoveryError(err, p, unreadableDirs);
    return false;
  }
}

/**
 * Discover brain directories from PONYTAIL_AGY_BRAIN_DIRS or the Antigravity channels under ~/.gemini.
 * Paths that exist but cannot be inspected are added to the optional `unreadableDirs` set
 * so callers do not mistake a failed discovery for a complete scan.
 */
function defaultBrainDirs(unreadableDirs) {
  const envDirs = (process.env.PONYTAIL_AGY_BRAIN_DIRS || '').trim();
  if (envDirs) {
    const dirs = [];
    for (const raw of envDirs.split(path.delimiter)) {
      const p = raw.trim();
      if (!p) continue;
      if (isDiscoverableDir(p, unreadableDirs) && !dirs.includes(p)) dirs.push(p);
    }
    return dirs;
  }
  const geminiDir = path.join(os.homedir(), '.gemini');
  const knownNames = ['antigravity-cli', 'antigravity', 'antigravity-ide'];
  // Any other Antigravity channel (~/.gemini/antigravity*/brain) follows the known ones, sorted by name.
  let extraNames = [];
  try {
    extraNames = fs
      .readdirSync(geminiDir)
      .filter(name => name.startsWith('antigravity') && !knownNames.includes(name))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  } catch (err) {
    noteDiscoveryError(err, geminiDir, unreadableDirs);
  }
  const dirs = [];
  for (const name of [...knownNames, ...extraNames]) {
    const p = path.join(geminiDir, name, 'brain');
    if (isDiscoverableDir(p, unreadableDirs)) dirs.push(p);
  }
  return dirs;
}

function defaultPonytailLevel() {
  const envMode = (process.env.PONYTAIL_DEFAULT_MODE || '').trim().toLowerCase();
  if (['lite', 'full', 'ultra', 'off'].includes(envMode)) return envMode;
  try {
    const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
    const cfg = JSON.parse(fs.readFileSync(path.join(xdg, 'ponytail', 'config.json'), 'utf8'));
    const mode = typeof cfg.defaultMode === 'string' ? cfg.defaultMode.trim().toLowerCase() : '';
    if (['lite', 'full', 'ultra', 'off'].includes(mode)) return mode;
  } catch {}
  return 'full';
}

let atomicSeq = 0;
const SLEEP_VIEW = new Int32Array(new SharedArrayBuffer(4));
const activeLedgerLocks = new Map();
const LOCK_STALE_MS = 15000;
const LOCK_MAX_HOLD_MS = 5 * 60 * 1000;
const TMP_ORPHAN_RE = /\.tmp\.\d+(?:\.\d+\.\d+)?$/;

function defaultLockTimeoutMs() {
  const raw = String(process.env.PONYTAIL_LOCK_TIMEOUT_MS || '').trim();
  if (/^\d+$/.test(raw)) {
    const ms = Number(raw);
    if (Number.isSafeInteger(ms) && ms > 0) return ms;
  }
  return 5000;
}

/** Remove orphaned writeAtomic temporary files older than staleMs in dir. */
function sweepStaleTempFiles(dir, staleMs = LOCK_STALE_MS) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  const cutoff = Date.now() - staleMs;
  let removed = 0;
  for (const name of entries) {
    if (!TMP_ORPHAN_RE.test(name)) continue;
    const full = path.join(dir, name);
    try {
      const st = fs.statSync(full);
      if (st.isFile() && st.mtimeMs < cutoff) {
        fs.rmSync(full, { force: true });
        removed++;
      }
    } catch {}
  }
  return removed;
}

function readLedgerText(filePath, allowMissing) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (allowMissing && err?.code === 'ENOENT') return '';
    throw err;
  }
}

function writeAtomic(filePath, content, expected) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  let st;
  try {
    st = fs.statSync(filePath);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const mode = st ? st.mode & 0o777 : 0o666;
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${++atomicSeq}`;
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8', mode });
    if (st) fs.chmodSync(tmp, mode);
    if (expected !== undefined && readLedgerText(filePath, true) !== expected) {
      fs.rmSync(tmp, { force: true });
      return false;
    }
    fs.renameSync(tmp, filePath);
    return true;
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
    throw err;
  }
}

function parseLockPid(token) {
  const m = /^(\d+)(?::|\r?\n|$)/.exec(String(token || ''));
  if (!m) return null;
  const pid = Number(m[1]);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

function isLockHolderAlive(token) {
  const pid = parseLockPid(token);
  if (pid === null) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

/** Serialize read-modify-write ledger mutations across concurrent hook/import processes. */
function withLedgerLock(ledgerDir, fn, timeoutOrOpts, staleMsArg) {
  const key = path.resolve(ledgerDir);
  const depth = activeLedgerLocks.get(key) || 0;
  if (depth > 0) {
    activeLedgerLocks.set(key, depth + 1);
    try {
      return fn();
    } finally {
      activeLedgerLocks.set(key, depth);
    }
  }

  const opts = timeoutOrOpts && typeof timeoutOrOpts === 'object'
    ? timeoutOrOpts
    : { timeoutMs: timeoutOrOpts, staleMs: staleMsArg };
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : defaultLockTimeoutMs();
  const staleMs = Number.isFinite(opts.staleMs) && opts.staleMs > 0 ? opts.staleMs : LOCK_STALE_MS;
  const maxHoldMs = Math.max(LOCK_MAX_HOLD_MS, staleMs);
  const isReapableLock = (ageMs, token) =>
    ageMs > staleMs && (ageMs > maxHoldMs || !isLockHolderAlive(token));

  fs.mkdirSync(ledgerDir, { recursive: true });
  const lockPath = path.join(ledgerDir, '.agy-band.lock');
  const reapPath = `${lockPath}.reap`;
  const lockToken = `${process.pid}:${Date.now()}:${++atomicSeq}\n`;
  const readLockToken = p => {
    try {
      return fs.readFileSync(p, 'utf8');
    } catch {
      return '';
    }
  };
  const deadline = Date.now() + timeoutMs;
  let acquired = false;
  while (true) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeSync(fd, lockToken);
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      if (err && err.code !== 'EEXIST') throw err;
      let reaped = false;
      try {
        const st = fs.statSync(lockPath);
        const ageMs = Date.now() - st.mtimeMs;
        if (ageMs > staleMs) {
          const staleToken = readLockToken(lockPath);
          if (isReapableLock(ageMs, staleToken)) {
            let reapAcquired = false;
            try {
              try {
                const rst = fs.statSync(reapPath);
                if (Date.now() - rst.mtimeMs > staleMs) fs.rmSync(reapPath, { force: true });
              } catch {}
              const rfd = fs.openSync(reapPath, 'wx');
              fs.closeSync(rfd);
              reapAcquired = true;
              const st2 = fs.statSync(lockPath);
              const age2 = Date.now() - st2.mtimeMs;
              const token2 = readLockToken(lockPath);
              if (token2 === staleToken && isReapableLock(age2, token2)) {
                fs.rmSync(lockPath, { force: true });
                reaped = true;
              }
            } catch {} finally {
              if (reapAcquired) {
                try {
                  fs.rmSync(reapPath, { force: true });
                } catch {}
              }
            }
          }
        }
      } catch {}
      if (reaped) continue;
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for ledger lock: ${lockPath}`);
      }
      Atomics.wait(SLEEP_VIEW, 0, 0, 15);
    }
  }

  activeLedgerLocks.set(key, 1);
  try {
    sweepStaleTempFiles(ledgerDir, staleMs);
    return fn();
  } finally {
    activeLedgerLocks.delete(key);
    if (acquired && readLockToken(lockPath) === lockToken) {
      fs.rmSync(lockPath, { force: true });
    }
  }
}

function readJsonSafe(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function readSessionMeta(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return { meta: {}, corrupt: false };
    throw err;
  }
  try {
    const parsed = JSON.parse(raw);
    if (isPlainObject(parsed)) return { meta: parsed, corrupt: false };
    return { meta: {}, corrupt: true };
  } catch {
    return { meta: {}, corrupt: true };
  }
}

function rolledIntoOf(entry) {
  return isPlainObject(entry) && typeof entry.rolledInto === 'string' ? entry.rolledInto.trim() : '';
}

function markRolledInto(meta, childId, parentId, nowMs) {
  const prev = isPlainObject(meta[childId]) ? meta[childId] : {};
  if (prev.rolledInto === parentId) return false;
  meta[childId] = {
    ...prev,
    rolledInto: parentId,
    updatedAt: Number.isFinite(prev.updatedAt) ? prev.updatedAt : nowMs,
  };
  return true;
}

/** Resolve the hooks/ponytail-band-import.js path used for Claude pricing, or null if built-ins apply. */
function resolveClaudePriceImporter(ponytailDir) {
  const discoveredDir = ponytailDir ? null : defaultPonytailDir();
  const dir = ponytailDir || discoveredDir;
  const primary = path.join(dir, 'hooks', 'ponytail-band-import.js');
  try {
    if (fs.existsSync(primary)) return path.resolve(primary);
  } catch {}
  if (!process.env.PONYTAIL_PLUGIN_DIR) {
    const defaultDir = discoveredDir ?? defaultPonytailDir();
    if (path.resolve(dir) === path.resolve(defaultDir)) {
      for (const candidate of ponytailCandidates()) {
        const importer = path.join(candidate, 'hooks', 'ponytail-band-import.js');
        try {
          if (fs.existsSync(importer)) return path.resolve(importer);
        } catch {}
      }
    }
  }
  return null;
}

const cachedClaudePrices = new Map();
function getClaudePrices(ponytailDir) {
  const importer = resolveClaudePriceImporter(ponytailDir);
  if (!importer) return BUILTIN_CLAUDE_PRICES;
  if (cachedClaudePrices.has(importer)) return cachedClaudePrices.get(importer);
  let prices = BUILTIN_CLAUDE_PRICES;
  try {
    const mod = require(importer);
    if (mod && mod.PRICES && typeof mod.PRICES === 'object') {
      prices = { ...BUILTIN_CLAUDE_PRICES, ...mod.PRICES };
    }
  } catch {}
  cachedClaudePrices.set(importer, prices);
  return prices;
}

function unwrapArg(val) {
  if (typeof val !== 'string') return val;
  const s = val.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith('[') && s.endsWith(']')) || (s.startsWith('{') && s.endsWith('}'))) {
    try {
      return JSON.parse(s);
    } catch {
      return val;
    }
  }
  return val;
}

function streamJsonl(filePath, onRecord) {
  const fd = fs.openSync(filePath, 'r');
  const buf = Buffer.alloc(1 << 20);
  const dec = new StringDecoder('utf8');
  let rest = '';
  const take = line => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) return;
    let record;
    try {
      record = JSON.parse(trimmed);
    } catch {
      return;
    }
    onRecord(record);
  };
  try {
    for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0; ) {
      const parts = (rest + dec.write(buf.subarray(0, n))).split('\n');
      rest = parts.pop() || '';
      for (const part of parts) take(part);
    }
    take(rest + dec.end());
  } finally {
    fs.closeSync(fd);
  }
}

/** Replay cached records or stream the file, optionally caching a miss. */
function streamTranscriptRecords(filePath, onRecord, recordCache, cacheOnMiss = true) {
  if (!recordCache) {
    streamJsonl(filePath, onRecord);
    return;
  }
  const key = path.resolve(filePath);
  let cached = recordCache.get(key);
  if (!cached) {
    if (!cacheOnMiss) {
      streamJsonl(filePath, onRecord);
      return;
    }
    cached = [];
    streamJsonl(filePath, r => {
      cached.push({
        created_at: r.created_at,
        source: r.source,
        type: r.type,
        content: r.content,
        input_tokens: r.input_tokens,
        cache_read_tokens: r.cache_read_tokens,
        output_tokens: r.output_tokens,
        tool_calls: r.tool_calls,
      });
    });
    recordCache.set(key, cached);
  }
  for (const r of cached) onRecord(r);
}

/** Resolve the main repository root directory via `git --git-common-dir`, or null. */
function gitCommonRoot(dir) {
  const git = spawnSync('git', ['-C', dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
    encoding: 'utf8',
  });
  return git.status === 0 && /[\\/]\.git$/.test(git.stdout.trim()) ? path.dirname(git.stdout.trim()) : null;
}

/** Normalize an agent worktree path back to its parent repository root when present. */
function stripWorktreeSegment(p) {
  return String(p || '').split(WORKTREE_SPLIT_RE)[0];
}

function resolveGitRoot(candidatePath, gitCache) {
  let dir = stripWorktreeSegment(candidatePath);
  try {
    while (dir && path.dirname(dir) !== dir && !fs.existsSync(dir)) dir = path.dirname(dir);
    if (!dir || path.dirname(dir) === dir) return null;
    const stat = fs.statSync(dir);
    if (stat.isFile()) dir = path.dirname(dir);
    else if (!stat.isDirectory()) return null;
    if (path.dirname(dir) === dir) return null;
    // Git discovers repositories from the physical directory after changing to it.
    dir = fs.realpathSync.native(dir);
  } catch {
    return null;
  }

  const visited = [];
  let root = null;
  for (;;) {
    if (gitCache?.has(dir)) {
      root = gitCache.get(dir);
      break;
    }
    visited.push(dir);

    const markerPath = path.join(dir, '.git');
    let needsGit = true;
    try {
      const marker = fs.lstatSync(markerPath, { throwIfNoEntry: false });
      if (marker?.isDirectory() && fs.statSync(path.join(markerPath, 'HEAD'), { throwIfNoEntry: false })?.isFile()) {
        root = dir;
        break;
      }
      needsGit = Boolean(marker);
    } catch {
      // Let Git handle a marker that could not be inspected.
    }
    if (needsGit) {
      root = gitCommonRoot(dir);
      break;
    }

    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  for (const entry of visited) gitCache?.set(entry, root);
  return root;
}

function projectOf(cwd, cache, gitCache) {
  if (!cwd) return 'antigravity';
  if (!cache.has(cwd)) {
    const clean = stripWorktreeSegment(cwd);
    let root = clean;
    if (fs.existsSync(clean)) {
      root = resolveGitRoot(clean, gitCache) || clean;
    } else {
      let probe = clean;
      while (probe && path.dirname(probe) !== probe && !fs.existsSync(probe)) {
        probe = path.dirname(probe);
      }
      const gitRoot = probe && path.dirname(probe) !== probe ? resolveGitRoot(probe, gitCache) : null;
      if (gitRoot) root = gitRoot;
    }
    const base = path.basename(root.replace(/[\\/]+$/, ''));
    cache.set(cwd, base || 'antigravity');
  }
  return cache.get(cwd);
}

function isIgnoredWorkspacePath(p, allowTempWorkspaces = false) {
  if (typeof p !== 'string' || !path.isAbsolute(p)) return true;
  const trimmed = p.length > 1 ? p.replace(/[\\/]+$/, '') : p;
  if (!trimmed) return true;
  const norm = trimmed.replace(/\\/g, '/');
  const home = os.homedir().replace(/\\/g, '/').replace(/\/+$/, '');
  if (norm === '/' || norm === '/home' || norm === home) return true;
  if (norm.includes('/.gemini/') || norm.endsWith('/.gemini')) return true;
  const withSlash = `${norm}/`;
  if (
    !allowTempWorkspaces &&
    (TEMP_PREFIXES.some(t => {
      const prefix = t.replace(/\\/g, '/').replace(/\/+$/, '');
      return prefix && (norm === prefix || withSlash.startsWith(`${prefix}/`));
    }) ||
      norm === '/tmp')
  ) {
    return true;
  }
  if (SYSTEM_SKIP_PREFIXES.some(s => withSlash.startsWith(s))) return true;
  return false;
}

function extractCommandPaths(cmd) {
  if (typeof cmd !== 'string') return [];
  const matches = cmd.match(/(?:^|[\s"'=])(\/(?:home|opt|srv|var\/www|Users)\/[^\s"'`;|&<>()]+)/g) || [];
  return matches.map(m => m.replace(/^[\s"'=]+/, '').replace(/[.,;:]+$/, ''));
}

function truncateCodePoints(s, n) {
  return Array.from(s).slice(0, n).join('').replace(/[\uD800-\uDBFF]$/, '');
}

function extractPromptTitle(content) {
  if (typeof content !== 'string') return '';
  let text = '';
  const m = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(content);
  if (m) {
    text = m[1];
  } else {
    text = content
      .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
      .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
      .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/g, '');
  }
  const line = text
    .split('\n')
    .map(l => l.trim())
    .find(l => l && !l.startsWith('<') && !l.startsWith('/'));
  return line ? truncateCodePoints(line, 60) : '';
}

function extractRawPromptText(content) {
  if (typeof content !== 'string') return '';
  const m = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(content);
  return (m ? m[1] : content).trim();
}

function isRealModelName(model) {
  const s = String(model || '').trim().toLowerCase();
  return Boolean(s && s !== 'auto' && s !== 'none');
}

function detectModelChange(content) {
  if (typeof content !== 'string') return null;
  const outsideRequest = content.replace(/<USER_REQUEST>[\s\S]*?<\/USER_REQUEST>/g, '\n');
  const settingsBlocks = outsideRequest.match(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g);
  const changeText = settingsBlocks ? settingsBlocks.join('\n') : outsideRequest;
  const m = /changed setting `Model Selection` from ([^\n<]+?) to ([^\n<]+?)(?=\.(?:\s|$|<)|$|\n|<)/.exec(changeText);
  if (!m) return null;
  const to = m[2].trim();
  if (!to) return null;
  return { from: m[1].trim(), to };
}

function normalizeClaudeId(model) {
  let s = String(model || '')
    .trim()
    .toLowerCase()
    .replace(/\s*\(thinking\)\s*$/i, '')
    .replace(/-thinking$/i, '')
    .replace(/\s*\((?:high|medium|low|xhigh|max)\)\s*$/i, '')
    .replace(/-(?:high|medium|low|xhigh|max)$/i, '')
    .replace(/\[.*\]$/, '')
    .replace(/-\d{8}$/, '')
    .replace(/[\s.]+/g, '-');
  if (!s.startsWith('claude-') && /^(?:opus|sonnet|haiku|fable)-/.test(s)) {
    s = `claude-${s}`;
  }
  return s;
}

function estimateStepCost(
  model,
  inExecPhase,
  inputTokens,
  cacheReadTokens,
  outputTokens,
  ponytailDir,
  preloadedClaudePrices,
) {
  const raw = String(model || '').trim().toLowerCase();
  if (!raw || raw === 'auto' || raw === 'none') return null;

  const claudePrices = preloadedClaudePrices || getClaudePrices(ponytailDir);
  const claudeId = normalizeClaudeId(raw);
  if (claudePrices[claudeId]) {
    const p = claudePrices[claudeId];
    let inRate = p[0];
    let readRate = p[3];
    let outRate = p[4];
    if (claudeId === 'claude-haiku-5-5' && inputTokens + cacheReadTokens > 100000) {
      inRate = 0.5;
      readRate = 0.05;
      outRate = 2.5;
    }
    return (inputTokens * inRate + cacheReadTokens * readRate + outputTokens * outRate) / 1e6;
  }

  let rates = null;
  if (raw.includes('orchestrator')) {
    rates = inExecPhase ? [1.5, 0.075, 7.5] : [2.0, 0.1, 10.0];
  } else if (raw.includes('argon') || raw.includes('carbon')) {
    rates = [2.0, 0.1, 10.0];
  } else if (raw.includes('hydrogen')) {
    rates = [1.5, 0.075, 7.5];
  } else if (/3\.[678][-\s]flash/.test(raw)) {
    rates = [0.75, 0.075, 3.75];
  } else if (/3\.5[-\s]flash[-\s]lite/.test(raw)) {
    rates = [0.3, 0.03, 2.5];
  } else if (/3\.1[-\s]pro/.test(raw)) {
    rates = inputTokens + cacheReadTokens > 200000 ? [4.0, 0.4, 18.0] : [2.0, 0.2, 12.0];
  } else if (/3\.1[-\s]flash[-\s]lite/.test(raw)) {
    rates = [0.25, 0.025, 1.5];
  } else if (/2\.5[-\s]pro/.test(raw)) {
    rates = [1.25, 0.125, 10.0];
  } else if (/2\.5[-\s]flash/.test(raw)) {
    rates = [0.3, 0.03, 2.5];
  }

  if (!rates) return null;
  return (inputTokens * rates[0] + cacheReadTokens * rates[1] + outputTokens * rates[2]) / 1e6;
}

// Ponytail's board.ts modelName(m) splits on "-" and drops segments >= 3 chars,
// so returned strings must NEVER contain ASCII "-" hyphens.
function formatBoardModel(model) {
  const raw = String(model || '').trim();
  const s = raw.toLowerCase();
  if (!s || s === 'auto' || s === 'none') return 'Agy';

  if (s.includes('orchestrator')) {
    return s.includes('argon') ? 'Agy · Orchestrator (Argon)' : 'Agy · Orchestrator (Carbon)';
  }
  if (s.includes('gemini-4-argon') || s.includes('gemini 4 argon')) return 'Agy · Gemini 4 Argon';
  if (s.includes('gemini-4-carbon') || s.includes('gemini 4 carbon')) return 'Agy · Gemini 4 Carbon';
  if (s.includes('gemini-4-hydrogen') || s.includes('gemini 4 hydrogen')) return 'Agy · Gemini 4 Hydrogen';
  if (/3\.8[-\s]flash/.test(s)) return 'Agy · Gemini 3.8 Flash';
  if (/3\.7[-\s]flash/.test(s)) return 'Agy · Gemini 3.7 Flash';
  if (/3\.6[-\s]flash/.test(s)) return 'Agy · Gemini 3.6 Flash';
  if (/3\.5[-\s]flash[-\s]lite/.test(s)) return 'Agy · Gemini 3.5 Flash Lite';
  if (/3\.1[-\s]flash[-\s]lite/.test(s)) return 'Agy · Gemini 3.1 Flash Lite';
  if (/3\.1[-\s]pro/.test(s)) return 'Agy · Gemini 3.1 Pro';
  if (/2\.5[-\s]pro/.test(s)) return 'Agy · Gemini 2.5 Pro';
  if (/2\.5[-\s]flash/.test(s)) return 'Agy · Gemini 2.5 Flash';
  if (s.includes('gpt-oss-120b') || s.includes('gpt oss 120b')) return 'Agy · GPT OSS 120B';

  // Drop a trailing effort suffix and then a trailing -YYYYMMDD date so the
  // version regex below never swallows the date as a minor version.
  const claudeBase = s
    .replace(/\s*\((?:high|medium|low|xhigh|max)\)\s*$/i, '')
    .replace(/-(?:high|medium|low|xhigh|max)$/i, '')
    .replace(/-\d{8}$/, '');
  for (const [family, label] of [
    ['opus', 'Opus'],
    ['sonnet', 'Sonnet'],
    ['haiku', 'Haiku'],
    ['fable', 'Fable'],
  ]) {
    if (!claudeBase.includes(family)) continue;
    const m = new RegExp(`${family}[-\\s]*(\\d+(?:[.\\s-]\\d+)?)`, 'i').exec(claudeBase);
    const ver = m ? ` ${m[1].replace(/[-\s]+/g, '.')}` : '';
    return `Agy · ${label}${ver}`;
  }

  const cleaned = raw
    .replace(/\s*\((?:High|Medium|Low|XHigh|Max)\)\s*$/i, '')
    .replace(/-(?:high|medium|low|xhigh|max)$/i, '')
    .replace(/-/g, ' ')
    .trim();
  return cleaned ? `Agy · ${cleaned}` : 'Agy';
}

function isSourceCodeFile(filePath, baseRoot = '') {
  if (typeof filePath !== 'string' || !filePath) return false;
  const norm = filePath.replace(/\\/g, '/');
  if (!CODE_EXT.test(norm) || SKIP_TEST_FILE.test(norm)) return false;
  let rel = norm;
  if (typeof baseRoot === 'string' && baseRoot) {
    const cleanRoot = stripWorktreeSegment(baseRoot).replace(/\\/g, '/').replace(/\/+$/, '');
    if (cleanRoot && (norm === cleanRoot || norm.startsWith(`${cleanRoot}/`))) {
      rel = norm.slice(cleanRoot.length + 1);
    }
  }
  return !SKIP_SOURCE_DIR.test(rel);
}

function testCountsFromOutput(output) {
  const plainOutput = output.replace(/\x1b\[[\d;]*m/g, '');
  const num = re => {
    const m = re.exec(plainOutput);
    return m ? Number(m[1]) : undefined;
  };
  const sumCounts = re => {
    let total;
    for (const match of plainOutput.matchAll(re)) {
      total = (total ?? 0) + Number(match[1]);
    }
    return total;
  };
  return {
    passed:
      num(/^[ \t]*Tests:?[ \t]+.*?(\d+)[ \t]+passed\b/im) ??
      num(/(?:ℹ|#)\s*pass\s+(\d+)/i) ??
      sumCounts(/^[ \t]*test result:.*?(\d+)[ \t]+passed\b/gim) ??
      num(/(\d+)\s+(?:passed|passing)\b/i) ??
      num(/\bpassed:\s*(\d+)/i),
    failed:
      num(/^[ \t]*Tests:?[ \t]+.*?(\d+)[ \t]+failed\b/im) ??
      num(/(?:ℹ|#)\s*fail\s+(\d+)/i) ??
      sumCounts(/^[ \t]*test result:.*?(\d+)[ \t]+failed\b/gim) ??
      num(/(\d+)\s+(?:failed|failing)\b/i) ??
      num(/\bfailed:\s*(\d+)/i),
  };
}

function testsLabelFromState(tests) {
  if (!tests || tests.state === 'none') return 'not run';
  if (tests.state === 'stale') return 'stale';
  if (tests.state === 'pass') return tests.passed !== undefined ? `${tests.passed} passed` : 'passed';
  if (tests.state === 'fail') return tests.failed > 0 ? `${tests.failed} failed` : 'failed';
  return 'not run';
}

function applyTestOutput(testsState, outputText) {
  const codeMatch = /Command exited with code (\d+)/.exec(outputText);
  if (!codeMatch) return testsState;
  const exitCode = Number(codeMatch[1]);
  const counts = testCountsFromOutput(outputText);
  return {
    state: exitCode === 0 ? 'pass' : 'fail',
    passed: counts.passed,
    failed: counts.failed,
  };
}

function collectChildCandidates(transcriptPath, selfId, recordCache) {
  const invokeIds = new Set();
  const messageIds = new Set();
  let startedMs = NaN;
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { invokeIds: [], messageIds: [], startedMs };
  }
  let pendingInvokeCount = 0;
  streamTranscriptRecords(
    transcriptPath,
    r => {
      const t = r.created_at ? Date.parse(r.created_at) : NaN;
      if (!Number.isFinite(startedMs) && Number.isFinite(t)) startedMs = t;
      if (r.type === 'PLANNER_RESPONSE') {
        const tcs = Array.isArray(r.tool_calls) ? r.tool_calls : [];
        pendingInvokeCount = tcs.filter(tc => tc && tc.name === 'invoke_subagent').length;
        for (const tc of tcs) {
          if (tc && tc.name === 'send_message' && tc.args && tc.args.Recipient) {
            const rec = String(unwrapArg(tc.args.Recipient) || '');
            for (const u of rec.match(UUID_RE) || []) {
              if (u !== selfId) messageIds.add(u);
            }
          }
        }
        return;
      }
      if (r.type === 'GENERIC' && pendingInvokeCount > 0) {
        const c = String(r.content || '');
        if (c.includes('conversationId') || c.includes('conversation://') || c.includes('Subagent')) {
          const uuids = (c.match(UUID_RE) || []).filter(u => u !== selfId);
          for (const u of uuids) invokeIds.add(u);
          if (uuids.length > 0) pendingInvokeCount--;
        }
      }
    },
    recordCache,
  );
  return { invokeIds: [...invokeIds], messageIds: [...messageIds], startedMs };
}

function isReverseParentTarget(selfId, selfStartedMs, targetId, targetInfo) {
  if (!targetInfo) return true;
  if (Array.isArray(targetInfo.invokeIds) && targetInfo.invokeIds.includes(selfId)) return true;
  if (Number.isFinite(selfStartedMs) && Number.isFinite(targetInfo.startedMs) && targetInfo.startedMs < selfStartedMs) {
    return true;
  }
  return false;
}

function discoverChildIds(transcriptPath, selfId, recordCache) {
  const selfInfo = collectChildCandidates(transcriptPath, selfId, recordCache);
  const children = new Set(selfInfo.invokeIds);
  if (selfInfo.messageIds.length > 0 && transcriptPath) {
    const brainDir = path.dirname(path.dirname(path.dirname(path.dirname(transcriptPath))));
    for (const cid of selfInfo.messageIds) {
      if (children.has(cid)) continue;
      const targetPath = findSessionTranscript(cid, brainDir);
      if (!targetPath) continue;
      const targetInfo = collectChildCandidates(targetPath, cid, recordCache);
      if (!isReverseParentTarget(selfId, selfInfo.startedMs, cid, targetInfo)) {
        children.add(cid);
      }
    }
  }
  return [...children];
}

function modelAtTime(timeline, ts, fallbackModel) {
  let picked = timeline[0] ? timeline[0].model : fallbackModel;
  if (!Number.isFinite(ts)) return picked || fallbackModel;
  for (const entry of timeline) {
    if (!Number.isFinite(entry.t) || entry.t <= ts) picked = entry.model;
    else break;
  }
  return picked;
}

function updatePhaseFromTools(toolCalls, inExec) {
  let next = inExec;
  for (const tc of toolCalls) {
    if (!tc || !tc.name) continue;
    if (tc.name === 'exit_plan_mode') next = true;
    else if (tc.name === 'enter_plan_mode') next = false;
  }
  return next;
}

function parseAgyTranscript(transcriptPath, meta = {}, childTranscriptPaths = [], options = {}) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return null;
  const gitCache = options.gitCache || new Map();
  const projectCache = options.projectCache || new Map();
  const ponytailDir = options.ponytailDir;
  const allowTemp = Boolean(options.allowTempWorkspaces || process.env.PONYTAIL_AGY_ALLOW_TEMP === '1');
  const hasExplicitCwd = Boolean(meta.cwd && !isIgnoredWorkspacePath(meta.cwd, allowTemp));
  const { recordCache, cacheOnMiss } = options;

  const records = [];
  const rootCounts = new Map();
  const cmdFallbackCounts = new Map();

  let currentModel = isRealModelName(meta.modelName) ? String(meta.modelName).trim() : '';
  const modelTimeline = [{ t: Number.NEGATIVE_INFINITY, model: currentModel }];
  let seenModelChange = false;
  const preSwitchSteps = [];
  let inExecPhase = false;
  const modelReplyCounts = {};

  let tokensTotal = 0;
  let tokensOutput = 0;
  let totalCost = 0;
  let anyUnpriced = false;
  let hasReply = false;
  let hasHuman = false;
  let firstHumanName = '';
  const metaCustomLabel =
    typeof meta.customLabel === 'string' ? truncateCodePoints(meta.customLabel.replace(/\s+/g, ' ').trim(), 120) : '';
  const validLevels = new Set(['lite', 'full', 'ultra', 'off']);
  let startedMs = NaN;
  let level = validLevels.has(options.defaultLevel) ? options.defaultLevel : defaultPonytailLevel();

  let claudePrices;
  const billStep = (rec, model, inExec, trackDominant) => {
    const inp = rec.input_tokens || 0;
    const cr = rec.cache_read_tokens || 0;
    const out = rec.output_tokens || 0;
    if (inp + cr + out <= 0) return;
    tokensTotal += inp + cr + out;
    tokensOutput += out;
    if (trackDominant && model) {
      modelReplyCounts[model] = (modelReplyCounts[model] || 0) + 1;
    }
    if (!claudePrices) claudePrices = getClaudePrices(ponytailDir);
    const c = estimateStepCost(model, inExec, inp, cr, out, ponytailDir, claudePrices);
    if (c === null) anyUnpriced = true;
    else totalCost += c;
  };

  let tests = { state: 'none' };
  let stepToolNames = [];
  let stepRunCmds = [];
  const stepResults = [];
  const legacyRunCmds = [];
  const asyncTestTasks = new Map();

  const scorePath = (rawPath, weight, targetMap) => {
    if (hasExplicitCwd || typeof rawPath !== 'string') return;
    if (isIgnoredWorkspacePath(rawPath, allowTemp)) return;
    const gRoot = resolveGitRoot(rawPath, gitCache);
    if (gRoot) {
      targetMap.set(gRoot, (targetMap.get(gRoot) || 0) + weight);
      return;
    }
    try {
      let dir = rawPath;
      while (dir && path.dirname(dir) !== dir && !fs.existsSync(dir)) dir = path.dirname(dir);
      if (!dir || isIgnoredWorkspacePath(dir, allowTemp)) return;
      if (fs.statSync(dir).isFile()) dir = path.dirname(dir);
      if (isIgnoredWorkspacePath(dir, allowTemp)) return;
      targetMap.set(dir, (targetMap.get(dir) || 0) + weight);
    } catch {}
  };

  const consumeAsyncCompletions = text => {
    const re = /Task id "([^"]+)" finished with result:\n([\s\S]*?)(?=\nTask id "|\n<\/SYSTEM_MESSAGE>|$)/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (asyncTestTasks.has(m[1])) {
        tests = applyTestOutput(tests, m[2]);
        asyncTestTasks.delete(m[1]);
      }
    }
  };

  const flushStepResults = () => {
    const paired = stepRunCmds.length === stepResults.length;
    if (!paired) {
      for (const entry of stepRunCmds) {
        if (entry) legacyRunCmds.push(entry);
      }
    }
    for (const [i, { content, record }] of stepResults.entries()) {
      if (paired && typeof stepToolNames[i] === 'string' && stepToolNames[i]) {
        record.toolName = stepToolNames[i];
      }
      const command = stepRunCmds[i];
      if (!paired || command) {
        const bg = /Tool is running as a background task with task id:\s*([^\s]+)\nTask Description:\s*([^\n]+)/.exec(content);
        if (bg || /Command exited with code \d+/.test(content)) {
          const entry = paired ? command : legacyRunCmds.shift();
          if (bg) {
            if (entry?.isTest || TEST_CMD.test(bg[2])) {
              asyncTestTasks.set(bg[1].trim(), entry?.cmd || bg[2]);
            }
          } else if (entry?.isTest) {
            tests = applyTestOutput(tests, content);
          }
        }
      }
      if (content.includes('Task id "')) {
        consumeAsyncCompletions(content);
      }
    }
    stepToolNames = [];
    stepRunCmds = [];
    stepResults.length = 0;
  };

  streamTranscriptRecords(
    transcriptPath,
    r => {
      if (r.type !== 'GENERIC') flushStepResults();
      const t = r.created_at ? Date.parse(r.created_at) : NaN;
    if (!Number.isFinite(startedMs) && Number.isFinite(t)) startedMs = t;

    const isHuman = r.source === 'USER_EXPLICIT' && r.type === 'USER_INPUT';
    if (isHuman) {
      hasHuman = true;
      inExecPhase = false;
      const content = String(r.content || '');
      const switched = detectModelChange(content);
      if (switched) {
        if (!seenModelChange) {
          seenModelChange = true;
          const preModel = isRealModelName(switched.from) ? switched.from : currentModel;
          modelTimeline[0].model = preModel;
          for (const step of preSwitchSteps) {
            billStep(step, preModel, step.inExec, true);
          }
          preSwitchSteps.length = 0;
        }
        currentModel = switched.to;
        modelTimeline.push({ t: Number.isFinite(t) ? t : Number.NEGATIVE_INFINITY, model: currentModel });
      }
      if (!firstHumanName) firstHumanName = extractPromptTitle(content);

      const promptLower = extractRawPromptText(content).toLowerCase();
      const lvlMatch = /^[/@$]ponytail(?::ponytail)?\s+(lite|full|ultra|off)\b/.exec(promptLower);
      if (lvlMatch) level = lvlMatch[1];
      else if (/\b(?:stop ponytail|normal mode)\b/.test(promptLower)) level = 'off';
    } else if (r.type === 'SYSTEM_MESSAGE') {
      const content = String(r.content || '');
      if (content.includes('[plan review]')) inExecPhase = false;
      consumeAsyncCompletions(content);
    }

    const record = {
      type: r.type,
      source: r.source,
      t,
      toolCalls: Array.isArray(r.tool_calls) ? r.tool_calls.map(tc => tc && tc.name) : [],
    };
    if (r.type === 'PLANNER_RESPONSE' || r.type === 'CHECKPOINT') {
      if (r.type === 'PLANNER_RESPONSE') hasReply = true;
      if (!seenModelChange) {
        // The model before the first switch is known only once that switch is read.
        preSwitchSteps.push({
          input_tokens: r.input_tokens || 0,
          cache_read_tokens: r.cache_read_tokens || 0,
          output_tokens: r.output_tokens || 0,
          inExec: inExecPhase,
        });
      } else {
        billStep(r, currentModel, inExecPhase, true);
      }

      const tcs = Array.isArray(r.tool_calls) ? r.tool_calls : [];
      inExecPhase = updatePhaseFromTools(tcs, inExecPhase);
      // Preserve each command's position among all the tool calls.
      stepToolNames = record.toolCalls;
      stepRunCmds = new Array(tcs.length);
      for (const [i, tc] of tcs.entries()) {
        if (!tc || !tc.name || tc.name === 'exit_plan_mode' || tc.name === 'enter_plan_mode') continue;
        const args = tc.args && typeof tc.args === 'object' ? tc.args : {};
        if (tc.name === 'run_command') {
          const cmd = String(unwrapArg(args.CommandLine) || '');
          if (!hasExplicitCwd) {
            const cwdArg = unwrapArg(args.Cwd);
            if (cwdArg) scorePath(String(cwdArg), 1, cmdFallbackCounts);
            for (const cp of extractCommandPaths(cmd)) scorePath(cp, 1, cmdFallbackCounts);
          }
          stepRunCmds[i] = { isTest: TEST_CMD.test(cmd), cmd };
        } else {
          if (!hasExplicitCwd) {
            const weight = tc.name === 'edit_file' || tc.name === 'write_file' ? 5 : 1;
            for (const key of ['Path', 'SearchPath', 'DirectoryPath', 'Cwd']) {
              if (args[key] !== undefined) {
                const val = String(unwrapArg(args[key]) || '');
                scorePath(val, weight, rootCounts);
              }
            }
          }
          if (tc.name === 'edit_file' || tc.name === 'write_file') {
            const target = String(unwrapArg(args.Path) || '');
            if (tests.state === 'pass' || tests.state === 'fail') {
              const explicitBase =
                meta.cwd && !isIgnoredWorkspacePath(meta.cwd, allowTemp)
                  ? resolveGitRoot(meta.cwd, gitCache) || stripWorktreeSegment(meta.cwd)
                  : '';
              const baseRoot = explicitBase || resolveGitRoot(target, gitCache) || '';
              if (isSourceCodeFile(target, baseRoot)) {
                tests = { state: 'stale' };
              }
            }
          }
        }
      }
    } else if (r.type === 'GENERIC') {
      stepResults.push({ content: String(r.content || ''), record });
    }

    records.push(record);
  }, recordCache, cacheOnMiss);
  flushStepResults();

  if (!hasHuman || !hasReply || !Number.isFinite(startedMs)) return null;

  if (!seenModelChange) {
    for (const step of preSwitchSteps) {
      billStep(step, currentModel, step.inExec, true);
    }
  }

  // Include child subagent transcripts in token and estimated cost totals.
  for (const childPath of childTranscriptPaths || []) {
    if (!childPath || !fs.existsSync(childPath)) continue;
    let subModel;
    let subExec = false;
    streamTranscriptRecords(
      childPath,
      sr => {
      const st = sr.created_at ? Date.parse(sr.created_at) : NaN;
      if (subModel === undefined && Number.isFinite(st)) {
        subModel = modelAtTime(modelTimeline, st, currentModel);
      }
      if (sr.type === 'USER_INPUT') {
        subExec = false;
        const switched = detectModelChange(String(sr.content || ''));
        if (switched) subModel = switched.to;
      } else if (sr.type === 'SYSTEM_MESSAGE' && String(sr.content || '').includes('[plan review]')) {
        subExec = false;
      }
      if (sr.type === 'PLANNER_RESPONSE' || sr.type === 'CHECKPOINT') {
        if (subModel === undefined) subModel = currentModel;
        billStep(sr, subModel, subExec, false);
        const tcs = Array.isArray(sr.tool_calls) ? sr.tool_calls : [];
        subExec = updatePhaseFromTools(tcs, subExec);
      }
    },
    recordCache,
    cacheOnMiss,
  );
  }

  // Compute turns & agent active time (excluding ask_question wait intervals and gaps > IDLE_MS).
  const userIdx = records
    .map((r, i) => (r.source === 'USER_EXPLICIT' && r.type === 'USER_INPUT' ? i : -1))
    .filter(i => i >= 0);

  let turns = 0;
  let agentMs = 0;
  for (let k = 0; k < userIdx.length; k++) {
    const end = k + 1 < userIdx.length ? userIdx[k + 1] : records.length;
    const slice = records.slice(userIdx[k], end);
    if (!slice.some(r => r.type === 'PLANNER_RESPONSE')) continue;
    turns++;
    let prev = slice[0].t;
    let waitingOnUser = false;
    for (let j = 1; j < slice.length; j++) {
      const step = slice[j];
      if (!Number.isFinite(step.t)) continue;
      if (!waitingOnUser && Number.isFinite(prev) && step.t > prev && step.t - prev <= IDLE_MS) {
        agentMs += step.t - prev;
      }
      prev = Number.isFinite(prev) ? Math.max(prev, step.t) : step.t;
      if (step.type === 'PLANNER_RESPONSE') {
        waitingOnUser = step.toolCalls.includes('ask_question');
      } else if (step.type === 'GENERIC' && (!step.toolName || step.toolName === 'ask_question')) {
        waitingOnUser = false;
      }
    }
  }
  if (turns === 0) return null;

  // Determine project name: explicit meta.cwd > file tool root > command path root > fallback.
  let project = '';
  if (hasExplicitCwd) {
    project = projectOf(meta.cwd, projectCache, gitCache);
  } else {
    const pickBest = map => [...map.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    const bestDir = pickBest(rootCounts) || pickBest(cmdFallbackCounts);
    project = bestDir ? projectOf(bestDir, projectCache, gitCache) : 'antigravity';
  }

  const dominantModel =
    Object.keys(modelReplyCounts).sort((a, b) => modelReplyCounts[b] - modelReplyCounts[a])[0] || currentModel;
  const costUsd = anyUnpriced || !dominantModel || totalCost <= 0 ? null : totalCost;

  return {
    startedMs,
    project,
    name: metaCustomLabel || firstHumanName,
    costUsd,
    turns,
    agentMs,
    tokensTotal,
    tokensOutput,
    tests: testsLabelFromState(tests),
    level,
    model: formatBoardModel(dominantModel),
  };
}

const two = n => String(n).padStart(2, '0');
function formatStamp(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

function csvField(v) {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function rowPrefix(id) {
  return `${id}-`;
}

function legacyRowKey(id, startedMs) {
  return id.length > 8 && Number.isFinite(startedMs) ? `${id.slice(0, 8)}-${startedMs}` : null;
}

function formatCsvRow(conversationId, stats) {
  const key = `${rowPrefix(conversationId)}${stats.startedMs}`;
  const cols = [
    key,
    formatStamp(stats.startedMs),
    stats.project,
    stats.name,
    stats.costUsd === null ? '' : stats.costUsd.toFixed(2),
    stats.turns,
    (stats.agentMs / 60000).toFixed(1),
    stats.tokensTotal,
    stats.tokensOutput,
    '',
    '',
    '',
    '',
    stats.tests,
    stats.level,
    stats.model,
  ];
  return cols.map(csvField).join(',');
}

// Same RFC-4180 CSV parser / tasksFrom as Ponytail's board.ts (fallback only if board.ts is absent).
function parseCsvLocal(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') {
        quoted = false;
      } else {
        field += c;
      }
    } else if (c === '"') {
      quoted = true;
    } else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      if (row.some(f => f !== '')) rows.push(row);
      row = [];
      field = '';
    } else {
      field += c;
    }
  }
  row.push(field);
  if (row.some(f => f !== '')) rows.push(row);
  return rows;
}

function tasksFromLocal(text) {
  const [head, ...rows] = parseCsvLocal(text);
  if (!head || !head.includes('key')) return [];
  const at = (r, col) => r[head.indexOf(col)] ?? '';
  const num = (r, col) => Number(at(r, col)) || 0;
  return rows.map(r => ({
    started: at(r, 'started'),
    project: at(r, 'project'),
    name: at(r, 'name'),
    cost: num(r, 'cost_usd'),
    turns: num(r, 'turns'),
    agentMinutes: num(r, 'agent_minutes'),
    tokens: num(r, 'tokens_total'),
    reuse: at(r, 'reuse_pct') === '' ? null : num(r, 'reuse_pct'),
    tests: at(r, 'tests'),
    level: at(r, 'level'),
    model: at(r, 'model'),
  }));
}

function keyPrefix(key) {
  const s = String(key || '');
  const idx = s.lastIndexOf('-');
  return idx >= 0 ? s.slice(0, idx + 1) : '';
}

function upsertCsvRows(ledgerDir, entries, options = {}) {
  return withLedgerLock(ledgerDir, () => {
    const byFile = new Map();
    const targetFileByPrefix = new Map();
    const removePrefixes = new Set(options?.removePrefixes);
    const removeKeys = new Set(options?.removeKeys);

    for (const entry of entries) {
      const file = path.join(ledgerDir, `${entry.project.replace(/[^\w.-]/g, '_')}.csv`);
      if (!byFile.has(file)) byFile.set(file, []);
      byFile.get(file).push({ conversationId: entry.conversationId, stats: entry.stats });
      targetFileByPrefix.set(rowPrefix(entry.conversationId), file);
      const legacyKey = legacyRowKey(entry.conversationId, entry.stats.startedMs);
      if (legacyKey) removeKeys.add(legacyKey);
    }

    const cleanupSiblings = targetFileByPrefix.size > 0 || removePrefixes.size > 0 || removeKeys.size > 0;
    const processedFiles = new Set();
    for (const file of byFile.keys()) {
      processedFiles.add(path.resolve(file));
    }

    const readAndValidateLedger = (filePath, allowMissing) => {
      const existing = readLedgerText(filePath, allowMissing);
      const parsed = parseCsvLocal(existing);
      const headerOk = parsed.length > 0 ? parsed[0].map(csvField).join(',') === CSV_HEADER : existing.trim().length === 0;
      if (!headerOk) {
        const err = new Error(`Refusing to rewrite ledger with unexpected CSV header: ${filePath}`);
        err.code = 'EFOREIGNHEADER';
        throw err;
      }
      return { existing, rows: parsed.slice(1) };
    };

    const dropPrefixesForSibling = siblingResolved => {
      const dropHere = new Set();
      for (const [pref, destFile] of targetFileByPrefix) {
        if (path.resolve(destFile) !== siblingResolved) dropHere.add(pref);
      }
      if (!processedFiles.has(siblingResolved)) {
        for (const rp of removePrefixes) dropHere.add(rp);
      }
      return dropHere;
    };

    // A later conflict can restart the pass after some target rows were written.
    const updatedEntries = new Set();
    const writePass = () => {
      // Validate every CSV in this pass before performing any write.
      const targetReads = new Map();
      for (const file of byFile.keys()) {
        targetReads.set(file, readAndValidateLedger(file, true));
      }

      const siblingReads = new Map();
      // A sibling with a foreign header is left untouched rather than blocking the target write.
      const foreignSiblings = new Set();
      if (cleanupSiblings && fs.existsSync(ledgerDir)) {
        let csvFiles = [];
        try {
          csvFiles = fs.readdirSync(ledgerDir).filter(f => f.endsWith('.csv'));
        } catch {}
        for (const fname of csvFiles) {
          const siblingPath = path.join(ledgerDir, fname);
          const siblingResolved = path.resolve(siblingPath);
          if (processedFiles.has(siblingResolved)) continue;
          if (removeKeys.size === 0 && dropPrefixesForSibling(siblingResolved).size === 0) continue;
          try {
            siblingReads.set(siblingResolved, readAndValidateLedger(siblingPath, false));
          } catch (err) {
            if (err.code !== 'EFOREIGNHEADER') throw err;
            foreignSiblings.add(siblingResolved);
          }
        }
      }

      for (const [file, items] of byFile) {
        const { existing, rows: existingRows } = targetReads.get(file);
        const prefixes = new Set(items.map(it => rowPrefix(it.conversationId)));
        const priorByPrefix = new Map();
        const keptLines = [];
        for (const cols of existingRows) {
          const pref = keyPrefix(cols[0]);
          const line = cols.map(csvField).join(',');
          if (prefixes.has(pref)) {
            if (!priorByPrefix.has(pref)) priorByPrefix.set(pref, []);
            priorByPrefix.get(pref).push(line);
          } else if (!removePrefixes.has(pref) && !removeKeys.has(cols[0])) {
            keptLines.push(line);
          }
        }
        const newLines = [];
        const changedItems = [];
        for (const it of items) {
          const pref = rowPrefix(it.conversationId);
          const line = formatCsvRow(it.conversationId, it.stats);
          newLines.push(line);
          const prev = priorByPrefix.get(pref);
          if (!prev || prev.length !== 1 || prev[0] !== line) {
            changedItems.push(it);
          }
        }
        const nextText = [CSV_HEADER, ...keptLines, ...newLines].join('\n') + '\n';
        if (nextText !== existing && !writeAtomic(file, nextText, existing)) return file;
        for (const item of changedItems) updatedEntries.add(item);
      }

      // Remove stale rows for moved sessions or rolled-up child conversations across sibling *.csv ledgers.
      if (cleanupSiblings && fs.existsSync(ledgerDir)) {
        let csvFiles = [];
        try {
          csvFiles = fs.readdirSync(ledgerDir).filter(f => f.endsWith('.csv'));
        } catch {}
        for (const fname of csvFiles) {
          const siblingPath = path.join(ledgerDir, fname);
          const siblingResolved = path.resolve(siblingPath);
          if (foreignSiblings.has(siblingResolved)) continue;
          const dropHere = dropPrefixesForSibling(siblingResolved);
          const isTarget = processedFiles.has(siblingResolved);
          const removeExactKeys = !isTarget && removeKeys.size > 0;
          if (dropHere.size === 0 && !removeExactKeys) continue;
          const { existing, rows } =
            !isTarget && siblingReads.has(siblingResolved)
              ? siblingReads.get(siblingResolved)
              : readAndValidateLedger(siblingPath, false);
          const kept = rows.filter(cols => !dropHere.has(keyPrefix(cols[0])) && !(removeExactKeys && removeKeys.has(cols[0])));
          if (kept.length !== rows.length) {
            if (kept.length === 0) {
              if (readLedgerText(siblingPath, true) !== existing) return siblingPath;
              fs.rmSync(siblingPath, { force: true });
            } else {
              const text = [CSV_HEADER, ...kept.map(c => c.map(csvField).join(','))].join('\n') + '\n';
              if (!writeAtomic(siblingPath, text, existing)) return siblingPath;
            }
          }
        }
      }

      return null;
    };

    let changedFile;
    for (let attempt = 0; attempt < 5; attempt++) {
      changedFile = writePass();
      if (changedFile === null) return updatedEntries.size;
    }
    throw new Error(`Ledger kept changing during the write: ${changedFile}`);
  });
}

function loadPonytailBoardModule(ponytailDir) {
  const { stripTypeScriptTypes } = require('module');
  if (typeof stripTypeScriptTypes !== 'function') {
    throw new Error('Node stripTypeScriptTypes unavailable');
  }
  const bandDir = path.join(ponytailDir, 'hooks', 'band');
  const boardPath = path.join(bandDir, 'board.ts');
  const logoPath = path.join(bandDir, 'logo.ts');
  if (!fs.existsSync(boardPath) || !fs.existsSync(logoPath)) {
    throw new Error(`Ponytail board sources missing under ${bandDir}`);
  }

  const compileTs = (tsPath, deps = {}) => {
    let js = stripTypeScriptTypes(fs.readFileSync(tsPath, 'utf8'));
    js = js
      .replace(/^import\s+\{\s*([^}]+)\s*\}\s+from\s+['"](\.\/\w+)['"]/gm, 'const { $1 } = __deps["$2"];')
      .replace(/^export\s+const\s+(\w+)/gm, 'const $1 = exports.$1')
      .replace(/^export\s+function\s+(\w+)/gm, 'exports.$1 = $1; function $1');
    const exports = {};
    vm.runInNewContext(js, {
      exports,
      __deps: deps,
      JSON,
      Math,
      Date,
      Number,
      String,
      Array,
      Object,
      RegExp,
      Set,
      Map,
      encodeURIComponent,
    });
    return exports;
  };

  const logo = compileTs(logoPath);
  return compileTs(boardPath, { './logo': logo });
}

const BOARD_DATA_RE = /(<script type="application\/json" id="board-data">)[\s\S]*?(<\/script>)/;

function serializeBoardPayload(tasks, now) {
  return JSON.stringify({ now, tasks })
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/** Render a standalone HTML board when Ponytail's TypeScript board renderer is not installed. */
function renderStandaloneBoardHtml(payload) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Ponytail Board</title>
<style>
  :root{color-scheme:dark;--bg:#0d1117;--fg:#e6edf3;--muted:#8b949e;--card:#161b22;--border:#30363d;--accent:#58a6ff}
  body{margin:0;padding:24px;font:14px/1.5 ui-sans-serif,system-ui,-apple-system,sans-serif;background:var(--bg);color:var(--fg)}
  header{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:baseline;gap:12px;margin-bottom:16px}
  h1{margin:0;font-size:18px;font-weight:600}
  .meta{color:var(--muted);font-size:12px}
  .wrap{overflow-x:auto;background:var(--card);border:1px solid var(--border);border-radius:8px}
  table{width:100%;border-collapse:collapse;text-align:left}
  th,td{padding:8px 12px;border-bottom:1px solid var(--border);white-space:nowrap}
  th{color:var(--muted);font-weight:500;font-size:12px}
  td.title{white-space:normal;min-width:220px}
  tr:last-child td{border-bottom:none}
  .num{text-align:right;font-variant-numeric:tabular-nums}
  .empty{padding:24px;color:var(--muted);text-align:center}
</style>
</head>
<body>
<header>
  <h1>Ponytail Board</h1>
  <span class="meta" id="board-summary"></span>
</header>
<div class="wrap">
  <table>
    <thead>
      <tr><th>Started</th><th>Project</th><th>Task</th><th class="num">Cost</th><th class="num">Turns</th><th class="num">Min</th><th class="num">Tokens</th><th>Tests</th><th>Level</th><th>Model</th></tr>
    </thead>
    <tbody id="board-rows"></tbody>
  </table>
</div>
<script type="application/json" id="board-data">${payload}</script>
<script>
(function(){
  var data = JSON.parse(document.getElementById('board-data').textContent || '{}');
  var tasks = Array.isArray(data.tasks) ? data.tasks.slice() : [];
  tasks.sort(function(a,b){ return String(b.started || '').localeCompare(String(a.started || '')); });
  var totalCost = tasks.reduce(function(s,t){ return s + (Number(t.cost) || 0); }, 0);
  document.getElementById('board-summary').textContent = tasks.length + ' task(s) · $' + totalCost.toFixed(2);
  var tbody = document.getElementById('board-rows');
  if (!tasks.length) {
    var tr = document.createElement('tr');
    var td = document.createElement('td');
    td.colSpan = 10;
    td.className = 'empty';
    td.textContent = 'No sessions recorded yet.';
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }
  tasks.forEach(function(t){
    var tr = document.createElement('tr');
    var cells = [
      [t.started || '', ''],
      [t.project || '', ''],
      [t.name || '', 'title'],
      [t.cost ? '$' + Number(t.cost).toFixed(2) : '-', 'num'],
      [String(t.turns || 0), 'num'],
      [Number(t.agentMinutes || 0).toFixed(1), 'num'],
      [Number(t.tokens || 0).toLocaleString(), 'num'],
      [t.tests || '', ''],
      [t.level || '', ''],
      [t.model || '', '']
    ];
    cells.forEach(function(pair){
      var td = document.createElement('td');
      if (pair[1]) td.className = pair[1];
      td.textContent = pair[0];
      tr.appendChild(td);
    });
    tbody.appendChild(tr);
  });
})();
</script>
</body>
</html>
`;
}

function rebuildBoardHtml(ledgerDir, ponytailDir = defaultPonytailDir()) {
  return withLedgerLock(ledgerDir, () => {
    const csvFiles = fs.readdirSync(ledgerDir).filter(f => f.endsWith('.csv')).sort();
    const boardFile = path.join(ledgerDir, 'board.html');

    try {
      const board = loadPonytailBoardModule(ponytailDir);
      const tasks = csvFiles.flatMap(f => board.tasksFrom(fs.readFileSync(path.join(ledgerDir, f), 'utf8')));
      const html = board.boardHtml(tasks, Date.now());
      writeAtomic(boardFile, html);
      return { boardFile, totalTasks: tasks.length, renderer: 'ponytail' };
    } catch {
      const tasks = csvFiles.flatMap(f => tasksFromLocal(fs.readFileSync(path.join(ledgerDir, f), 'utf8')));
      const payload = serializeBoardPayload(tasks, Date.now());
      if (fs.existsSync(boardFile)) {
        const current = fs.readFileSync(boardFile, 'utf8');
        if (BOARD_DATA_RE.test(current) && !current.includes('id="board-summary"')) {
          const updated = current.replace(BOARD_DATA_RE, (_, open, close) => `${open}${payload}${close}`);
          writeAtomic(boardFile, updated);
          return { boardFile, totalTasks: tasks.length, renderer: 'fallback' };
        }
      }
      writeAtomic(boardFile, renderStandaloneBoardHtml(payload));
      return { boardFile, totalTasks: tasks.length, renderer: 'standalone' };
    }
  });
}

function resolveBestTranscriptPath(candidatePath) {
  if (!candidatePath) return null;
  if (path.basename(candidatePath) === 'transcript.jsonl') {
    const full = path.join(path.dirname(candidatePath), 'transcript_full.jsonl');
    if (fs.existsSync(full)) return full;
  }
  return fs.existsSync(candidatePath) ? candidatePath : null;
}

function sessionTranscriptPath(brainDir, id) {
  return resolveBestTranscriptPath(path.join(brainDir, id, '.system_generated', 'logs', 'transcript.jsonl'));
}

/**
 * Find the transcript for session `id` across `preferredBrainDir` and `defaultBrainDirs()`.
 * Duplicate ids across brain directories resolve to the copy with the newest mtime.
 */
function findSessionTranscript(id, preferredBrainDir) {
  if (typeof id !== 'string' || !id || /[/\\]/.test(id) || id === '.' || id === '..') return null;
  const dirs = [];
  const seenDirs = new Set();
  const addDir = dir => {
    if (typeof dir !== 'string' || !dir) return;
    const resolved = path.resolve(dir);
    if (seenDirs.has(resolved)) return;
    seenDirs.add(resolved);
    dirs.push(dir);
  };
  addDir(preferredBrainDir);
  for (const dir of defaultBrainDirs()) addDir(dir);

  let bestPath = null;
  let bestMtimeMs = -Infinity;
  for (const brainDir of dirs) {
    if (!isPathInsideDir(path.join(brainDir, id), brainDir)) continue;
    const transcriptPath = sessionTranscriptPath(brainDir, id);
    if (!transcriptPath) continue;
    let st;
    try {
      st = fs.statSync(transcriptPath);
    } catch {
      continue;
    }
    if (!bestPath || st.mtimeMs > bestMtimeMs) {
      bestPath = transcriptPath;
      bestMtimeMs = st.mtimeMs;
    }
  }
  return bestPath;
}

function collectDescendants(rootId, getChildren) {
  const out = [];
  const seen = new Set([rootId]);
  const queue = [...(getChildren(rootId) || [])];
  while (queue.length > 0) {
    const cid = queue.shift();
    if (!cid || seen.has(cid)) continue;
    seen.add(cid);
    out.push(cid);
    for (const gid of getChildren(cid) || []) {
      if (!seen.has(gid)) queue.push(gid);
    }
  }
  return out;
}

/** Discover deduplicated Antigravity session transcripts across brain directories without mutating disk state. */
function collectBrainSessions(brainDirs = defaultBrainDirs(), unreadableDirs) {
  const sessions = new Map();
  for (const brainDir of brainDirs) {
    let ids = [];
    try {
      ids = fs.readdirSync(brainDir);
    } catch (err) {
      if (err?.code !== 'ENOENT') unreadableDirs?.add(path.resolve(brainDir));
      continue;
    }
    for (const id of ids) {
      const transcriptPath = sessionTranscriptPath(brainDir, id);
      if (!transcriptPath) continue;
      let st;
      try {
        st = fs.statSync(transcriptPath);
      } catch {
        continue;
      }
      const prev = sessions.get(id);
      if (!prev || st.mtimeMs > prev.mtimeMs) {
        sessions.set(id, { id, brainDir, transcriptPath, mtimeMs: st.mtimeMs, size: st.size });
      }
    }
  }
  return [...sessions.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/** Return true when `childPath` resolves cleanly inside `parentDir`. */
function isPathInsideDir(childPath, parentDir) {
  if (typeof childPath !== 'string' || typeof parentDir !== 'string' || !childPath || !parentDir) return false;
  const rel = path.relative(path.resolve(parentDir), path.resolve(childPath));
  return Boolean(rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** Inspect configured brain directories, ledger files, and board mode without creating files or directories. */
function inspectBandStatus(options = {}) {
  const unreadableDirs = new Set();
  const brainDirs = Array.isArray(options.brainDirs)
    ? options.brainDirs
    : defaultBrainDirs(unreadableDirs);
  const sessions = collectBrainSessions(brainDirs, unreadableDirs);
  const ledgerDir = options.ledgerDir || defaultLedgerDir();
  let csvFiles = [];
  try {
    if (fs.existsSync(ledgerDir) && fs.statSync(ledgerDir).isDirectory()) {
      csvFiles = fs.readdirSync(ledgerDir).filter(f => f.endsWith('.csv')).sort();
    }
  } catch {}
  const candidatePonytailDir = options.ponytailDir || defaultPonytailDir();
  const hasPonytailBoard = Boolean(
    candidatePonytailDir &&
    fs.existsSync(path.join(candidatePonytailDir, 'hooks', 'band', 'board.ts')) &&
    fs.existsSync(path.join(candidatePonytailDir, 'hooks', 'band', 'logo.ts')),
  );
  let boardMode = 'standalone';
  let boardCompileError = '';
  if (hasPonytailBoard) {
    try {
      const board = loadPonytailBoardModule(candidatePonytailDir);
      if (typeof board?.tasksFrom === 'function' && typeof board?.boardHtml === 'function') {
        boardMode = 'ponytail';
      } else {
        boardCompileError = 'Ponytail board module missing tasksFrom or boardHtml exports';
      }
    } catch (err) {
      boardCompileError = String(err?.message || err || 'Ponytail board compile error')
        .replace(/\s+/g, ' ')
        .trim();
    }
  }
  const lastHookError = readJsonSafe(path.join(ledgerDir, LAST_ERROR_FILE), null);
  const status = {
    brainDirs,
    conversationCount: sessions.length,
    ledgerDir,
    csvFiles,
    ponytailDir: hasPonytailBoard ? candidatePonytailDir : null,
    boardMode,
  };
  if (unreadableDirs.size > 0) status.unreadableBrainDirs = [...unreadableDirs];
  if (boardCompileError) status.boardCompileError = boardCompileError;
  if (isPlainObject(lastHookError)) status.lastHookError = lastHookError;
  return status;
}

function isValidImportCache(cache) {
  return Boolean(
    cache &&
    cache.version === 1 &&
    cache.pluginVersion === PLUGIN_VERSION &&
    isPlainObject(cache.entries),
  );
}

function isSameTranscript(cached, info) {
  return Boolean(
    cached &&
    cached.transcriptPath === info.transcriptPath &&
    cached.size === info.size &&
    cached.mtimeMs === info.mtimeMs,
  );
}

function importAllBrains(options = {}) {
  const ledgerDir = options.ledgerDir || defaultLedgerDir();
  const ponytailDir = options.ponytailDir || defaultPonytailDir();
  const unreadableDirs = new Set();
  const brainDirs = Array.isArray(options.brainDirs) ? options.brainDirs : defaultBrainDirs(unreadableDirs);
  const force = Boolean(options.force);
  const recordCacheMaxBytes = Number.isFinite(options.recordCacheMaxBytes) && options.recordCacheMaxBytes >= 0
    ? options.recordCacheMaxBytes
    : IMPORT_RECORD_CACHE_MAX_BYTES;
  const rawProjects = [
    ...(Array.isArray(options.projects) ? options.projects : []),
    ...(options.project ? [options.project] : []),
  ]
    .map(p => String(p || '').trim().toLowerCase())
    .filter(Boolean);
  const projectFilter = rawProjects.length > 0 ? new Set(rawProjects) : null;

  const metaCachePath = path.join(ledgerDir, '.agy-sessions.json');
  const { meta: sessionMeta } = readSessionMeta(metaCachePath);
  const importCachePath = path.join(ledgerDir, '.agy-import-cache.json');
  const rawImportCache = readJsonSafe(importCachePath, null);
  const hasValidImportCache = isValidImportCache(rawImportCache);
  const prevCacheEntries = hasValidImportCache ? rawImportCache.entries : {};
  const nextCacheEntries = {};
  let cacheDirty = !fs.existsSync(importCachePath) || !hasValidImportCache;
  const lastErrorPath = path.join(ledgerDir, LAST_ERROR_FILE);
  const initialLastError = readJsonSafe(lastErrorPath, null);
  const skippedTranscripts = new Set();
  const skippedIds = new Set();
  const sessions = new Map(collectBrainSessions(brainDirs, unreadableDirs).map(s => [s.id, s]));
  const hasExplicitBrainDirs = Array.isArray(options.brainDirs);
  const resolvedBrainDirs = brainDirs.map(bd => path.resolve(bd));
  const shouldPruneCacheEntry = (id, entry) => {
    if (projectFilter || sessions.has(id)) return false;
    const tp = entry && typeof entry.transcriptPath === 'string' ? entry.transcriptPath : '';
    if (!tp) return false;
    for (const dir of unreadableDirs) {
      if (isPathInsideDir(tp, dir)) return false;
    }
    if (resolvedBrainDirs.some(bd => isPathInsideDir(tp, bd))) return true;
    return !hasExplicitBrainDirs && force && !fs.existsSync(tp);
  };
  if (!projectFilter && !cacheDirty) {
    for (const [id, entry] of Object.entries(prevCacheEntries)) {
      if (shouldPruneCacheEntry(id, entry)) {
        cacheDirty = true;
        break;
      }
    }
  }

  // Build parent -> child subagent graph so child conversations roll up into their parent.
  const childToParent = new Map();
  const parentToChildren = new Map();
  const linksById = new Map();
  const recordCache = new Map();
  let cachedTranscriptBytes = 0;
  const hasValidChildCandidates = entry => Boolean(
    entry &&
    entry.childCandidates &&
    Array.isArray(entry.childCandidates.invokeIds) &&
    Array.isArray(entry.childCandidates.messageIds),
  );
  for (const [id, info] of sessions) {
    const cached = !force ? prevCacheEntries[id] : null;
    if (isSameTranscript(cached, info) && hasValidChildCandidates(cached)) {
      linksById.set(id, {
        invokeIds: cached.childCandidates.invokeIds,
        messageIds: cached.childCandidates.messageIds,
        startedMs: Number.isFinite(cached.childCandidates.startedMs) ? cached.childCandidates.startedMs : NaN,
      });
    } else {
      const cache = recordCacheMaxBytes > 0 && cachedTranscriptBytes + info.size <= recordCacheMaxBytes
        ? recordCache
        : undefined;
      const previousCacheSize = recordCache.size;
      let links;
      try {
        links = collectChildCandidates(info.transcriptPath, id, cache);
      } catch {
        skippedTranscripts.add(path.resolve(info.transcriptPath));
        skippedIds.add(id);
        const prevEntry = prevCacheEntries[id];
        if (hasValidChildCandidates(prevEntry)) {
          linksById.set(id, {
            invokeIds: prevEntry.childCandidates.invokeIds,
            messageIds: prevEntry.childCandidates.messageIds,
            startedMs: Number.isFinite(prevEntry.childCandidates.startedMs) ? prevEntry.childCandidates.startedMs : NaN,
          });
        } else {
          linksById.set(id, { invokeIds: [], messageIds: [], startedMs: NaN });
        }
        continue;
      }
      if (recordCache.size > previousCacheSize) cachedTranscriptBytes += info.size;
      linksById.set(id, links);
      cacheDirty = true;
    }
    const storedLinks = linksById.get(id);
    nextCacheEntries[id] = {
      transcriptPath: info.transcriptPath,
      size: info.size,
      mtimeMs: info.mtimeMs,
      childCandidates: {
        invokeIds: storedLinks.invokeIds,
        messageIds: storedLinks.messageIds,
        startedMs: Number.isFinite(storedLinks.startedMs) ? storedLinks.startedMs : null,
      },
      ...(cached && cached.rootCache ? { rootCache: cached.rootCache } : {}),
    };
  }
  const createsCycle = (parentId, childId) => {
    let cur = parentId;
    const seen = new Set();
    while (cur && !seen.has(cur)) {
      if (cur === childId) return true;
      seen.add(cur);
      cur = childToParent.get(cur);
    }
    return false;
  };
  const linkEdge = (parentId, childId) => {
    if (!sessions.has(childId) || childId === parentId) return;
    if (childToParent.has(childId) || createsCycle(parentId, childId)) return;
    if (!parentToChildren.has(parentId)) parentToChildren.set(parentId, []);
    parentToChildren.get(parentId).push(childId);
    childToParent.set(childId, parentId);
  };
  for (const [id, links] of linksById) {
    for (const cid of links.invokeIds) linkEdge(id, cid);
  }
  for (const [id, links] of linksById) {
    for (const cid of links.messageIds) {
      const target = linksById.get(cid);
      if (!isReverseParentTarget(id, links.startedMs, cid, target)) {
        linkEdge(id, cid);
      }
    }
  }

  const gitCache = new Map();
  const projectCache = new Map();
  const entries = [];
  const allowTemp = Boolean(options.allowTempWorkspaces || process.env.PONYTAIL_AGY_ALLOW_TEMP === '1');
  const defaultLevel = defaultPonytailLevel();
  const priceImporter = resolveClaudePriceImporter(ponytailDir) || '';
  const envSig = `${ponytailDir}|${priceImporter}|${allowTemp}|${defaultLevel}`;

  const rootsToImport = [...sessions.keys()].filter(id => !childToParent.has(id));
  for (const id of rootsToImport) {
    const info = sessions.get(id);
    const descendantIds = collectDescendants(id, pid => parentToChildren.get(pid));
    const childPaths = descendantIds.map(cid => sessions.get(cid).transcriptPath);
    if (skippedIds.has(id) || descendantIds.some(cid => skippedIds.has(cid))) {
      recordCache.delete(path.resolve(info.transcriptPath));
      for (const childPath of childPaths) recordCache.delete(path.resolve(childPath));
      continue;
    }
    const childSigs = descendantIds
      .map(cid => {
        const cs = sessions.get(cid);
        return `${cid}:${cs.transcriptPath}:${cs.size}:${cs.mtimeMs}`;
      })
      .join('|');
    const metaSig = JSON.stringify(sessionMeta[id] || null);
    const cached = !force ? prevCacheEntries[id] : null;
    const rc = isSameTranscript(cached, info) ? cached.rootCache : null;
    const cacheValid = Boolean(
      rc &&
      rc.metaSig === metaSig &&
      rc.envSig === envSig &&
      rc.childSigs === childSigs &&
      Object.prototype.hasOwnProperty.call(rc, 'stats') &&
      (rc.stats === null || (typeof rc.stats === 'object' && Number.isFinite(rc.stats.startedMs))),
    );

    let stats;
    let fromCache = false;
    if (cacheValid) {
      stats = rc.stats;
      fromCache = true;
    } else {
      try {
        stats = parseAgyTranscript(info.transcriptPath, sessionMeta[id] || {}, childPaths, {
          gitCache,
          projectCache,
          ponytailDir,
          allowTempWorkspaces: options.allowTempWorkspaces,
          defaultLevel,
          recordCache,
          cacheOnMiss: false,
        });
      } catch (err) {
        const failedPath = err && typeof err.path === 'string' && err.path ? err.path : info.transcriptPath;
        skippedTranscripts.add(path.resolve(failedPath));
        skippedIds.add(id);
        delete nextCacheEntries[id];
        recordCache.delete(path.resolve(info.transcriptPath));
        for (const childPath of childPaths) recordCache.delete(path.resolve(childPath));
        continue;
      }
      nextCacheEntries[id].rootCache = { metaSig, envSig, childSigs, stats: stats || null };
      cacheDirty = true;
    }
    recordCache.delete(path.resolve(info.transcriptPath));
    if (!stats) {
      // Promoted children parse next, so keep their cached records until then.
      for (const cid of parentToChildren.get(id) || []) rootsToImport.push(cid);
      continue;
    }
    for (const childPath of childPaths) recordCache.delete(path.resolve(childPath));
    entries.push({ conversationId: id, project: stats.project, stats, fromCache, descendantIds });
  }

  const targetEntries = projectFilter
    ? entries.filter(e => projectFilter.has(e.project.toLowerCase()))
    : entries;
  const found = targetEntries.length;
  const cachedSessions = targetEntries.filter(e => e.fromCache).length;
  const rootPrefixes = new Set(entries.map(e => rowPrefix(e.conversationId)));
  // True when a transcript no longer matches the size/mtime it was parsed (or cache-validated) against.
  const transcriptChanged = sid => {
    const info = sessions.get(sid);
    try {
      const st = fs.statSync(info.transcriptPath);
      return st.size !== info.size || st.mtimeMs !== info.mtimeMs;
    } catch {
      return true;
    }
  };

  const { updated, boardResult, staleSkipped } = withLedgerLock(ledgerDir, () => {
    // Parsing ran outside the lock, so a concurrent Stop may already have written a newer row for a
    // transcript that grew since. Drop such entries with their roll-up and cache contributions rather
    // than overwrite that row with older stats; a write landing after this re-check still races.
    const freshEntries = [];
    for (const e of targetEntries) {
      const treeIds = [e.conversationId, ...e.descendantIds];
      if (treeIds.some(transcriptChanged)) {
        for (const sid of treeIds) delete nextCacheEntries[sid];
        continue;
      }
      freshEntries.push(e);
    }
    const removePrefixes = new Set();
    const removeKeys = new Set();
    const rolledIntoById = new Map();
    for (const e of freshEntries) {
      for (const cid of e.descendantIds) {
        const cp = rowPrefix(cid);
        if (!rootPrefixes.has(cp)) {
          removePrefixes.add(cp);
          const legacyKey = legacyRowKey(cid, linksById.get(cid).startedMs);
          if (legacyKey) removeKeys.add(legacyKey);
        }
        rolledIntoById.set(cid, e.conversationId);
      }
    }
    const shouldPruneMeta =
      !projectFilter && !hasExplicitBrainDirs && unreadableDirs.size === 0 && skippedTranscripts.size === 0;
    let metaToWrite = null;
    if (shouldPruneMeta || rolledIntoById.size > 0) {
      const { meta: latestMeta, corrupt } = readSessionMeta(metaCachePath);
      const nowMs = Date.now();
      let metaChanged = shouldPruneMeta && corrupt;
      if (shouldPruneMeta) {
        const ttlMs = Number.isFinite(options.sessionMetaTtlMs) && options.sessionMetaTtlMs > 0
          ? options.sessionMetaTtlMs
          : SESSION_META_TTL_MS;
        for (const [id, meta] of Object.entries(latestMeta)) {
          if (sessions.has(id)) continue;
          const updatedAt = meta && typeof meta === 'object' ? meta.updatedAt : NaN;
          if (!Number.isFinite(updatedAt) || nowMs - updatedAt > ttlMs) {
            delete latestMeta[id];
            metaChanged = true;
          }
        }
      }
      for (const [childId, parentId] of rolledIntoById) {
        if (markRolledInto(latestMeta, childId, parentId, nowMs)) metaChanged = true;
      }
      if (metaChanged) {
        metaToWrite = JSON.stringify(latestMeta, null, 2);
      }
    }
    if (cacheDirty) {
      const latestCache = readJsonSafe(importCachePath, null);
      const baseEntries = isValidImportCache(latestCache) ? { ...latestCache.entries } : {};
      if (!projectFilter) {
        for (const [id, entry] of Object.entries(baseEntries)) {
          if (shouldPruneCacheEntry(id, entry)) {
            delete baseEntries[id];
          }
        }
      }
      writeAtomic(
        importCachePath,
        JSON.stringify({ version: 1, pluginVersion: PLUGIN_VERSION, entries: { ...baseEntries, ...nextCacheEntries } }),
      );
    }
    const rowsToUpsert = freshEntries.map(({ conversationId, project, stats }) => ({ conversationId, project, stats }));
    const rowsUpdated = rowsToUpsert.length > 0 ? upsertCsvRows(ledgerDir, rowsToUpsert, { removePrefixes, removeKeys }) : 0;
    if (metaToWrite !== null) {
      writeAtomic(metaCachePath, metaToWrite);
    }
    const htmlRes = rebuildBoardHtml(ledgerDir, ponytailDir);
    // Only a complete default re-sync clears the hook error observed before scanning.
    if (!projectFilter && !hasExplicitBrainDirs && unreadableDirs.size === 0 && skippedTranscripts.size === 0) {
      const currentLastError = readJsonSafe(lastErrorPath, null);
      const initialAt = isPlainObject(initialLastError) ? initialLastError.at : undefined;
      const currentAt = isPlainObject(currentLastError) ? currentLastError.at : undefined;
      if (currentAt === initialAt) {
        try {
          fs.rmSync(lastErrorPath, { force: true });
        } catch {}
      }
    }
    return { updated: rowsUpdated, boardResult: htmlRes, staleSkipped: targetEntries.length - freshEntries.length };
  });
  return {
    sessionsFound: found,
    cachedSessions,
    rowsUpdated: updated,
    totalBoardTasks: boardResult.totalTasks,
    boardFile: boardResult.boardFile,
    unreadableBrainDirs: [...unreadableDirs],
    skippedTranscripts: [...skippedTranscripts],
    staleSkipped,
  };
}

function handleHookPayload(payload, options = {}) {
  const ledgerDir = options.ledgerDir || defaultLedgerDir();
  const ponytailDir = options.ponytailDir || defaultPonytailDir();
  const event = String(payload?.hookEventName || '');
  const id = String(payload?.conversationId || '').trim();
  const modelName = String(payload?.modelName || '').trim();
  const rawLabel = String(payload?.customLabel || payload?.title || '').replace(/\s+/g, ' ').trim();
  const customLabel = truncateCodePoints(rawLabel, 120);

  const allowTemp = Boolean(options.allowTempWorkspaces || process.env.PONYTAIL_AGY_ALLOW_TEMP === '1');
  const candidates = [...(Array.isArray(payload?.workspacePaths) ? payload.workspacePaths : []), payload?.cwd]
    .filter(c => typeof c === 'string');
  const validCwd = candidates.find(c => !isIgnoredWorkspacePath(c, allowTemp)) || '';

  const metaCachePath = path.join(ledgerDir, '.agy-sessions.json');
  const sessionMetaForStop = id
    ? withLedgerLock(ledgerDir, () => {
        const { meta: cache } = readSessionMeta(metaCachePath);
        const prev = isPlainObject(cache[id]) ? cache[id] : {};
        const prevValidCwd = prev.cwd && !isIgnoredWorkspacePath(prev.cwd, allowTemp) ? prev.cwd : '';
        const savedLabel = customLabel || (typeof prev.customLabel === 'string' ? truncateCodePoints(prev.customLabel, 120) : '');
        const prevRolledInto = rolledIntoOf(prev);
        const nextMeta = {
          cwd: validCwd || prevValidCwd,
          modelName: modelName && !['auto', 'none'].includes(modelName.toLowerCase()) ? modelName : prev.modelName || '',
          ...(savedLabel ? { customLabel: savedLabel } : {}),
          ...(prevRolledInto ? { rolledInto: prevRolledInto } : {}),
          updatedAt: Date.now(),
        };
        cache[id] = nextMeta;
        writeAtomic(metaCachePath, JSON.stringify(cache, null, 2));
        return nextMeta;
      })
    : {};

  if (event === 'Stop' && id && payload?.transcriptPath) {
    const tPath = resolveBestTranscriptPath(String(payload.transcriptPath));
    if (!tPath) return { decision: 'allow' };
    const brainDir = path.dirname(path.dirname(path.dirname(path.dirname(tPath))));
    let staleTargetId;
    for (let attempt = 0; attempt < 2; attempt++) {
      // writeAtomic replaces .agy-sessions.json by rename, so a lock-free read always sees a complete file.
      const { meta: metaCache } = readSessionMeta(metaCachePath);
      let targetId = id;
      let targetPath = tPath;
      let targetMeta = sessionMetaForStop;
      const seenAncestors = new Set([id]);
      for (let hop = 0; hop < 8; hop++) {
        const parentId = rolledIntoOf(metaCache[targetId]);
        if (!parentId || seenAncestors.has(parentId)) break;
        const parentPath = findSessionTranscript(parentId, brainDir);
        if (!parentPath) break;
        seenAncestors.add(parentId);
        targetId = parentId;
        targetPath = parentPath;
        targetMeta = isPlainObject(metaCache[parentId]) ? metaCache[parentId] : {};
      }

      const recordCache = new Map();
      const resolvedTranscripts = new Map([[targetId, targetPath]]);
      const resolveTranscript = sid => {
        if (resolvedTranscripts.has(sid)) return resolvedTranscripts.get(sid);
        const found = findSessionTranscript(sid, brainDir);
        resolvedTranscripts.set(sid, found);
        return found;
      };
      const descendantIds = collectDescendants(targetId, pid => {
        const p = resolveTranscript(pid);
        return p ? discoverChildIds(p, pid, recordCache) : [];
      });
      const rolledChildren = descendantIds
        .map(cid => ({
          id: cid,
          path: resolveTranscript(cid),
        }))
        .filter(c => Boolean(c.path));
      const childPaths = rolledChildren.map(c => c.path);
      const stats = parseAgyTranscript(targetPath, targetMeta, childPaths, {
        ponytailDir,
        allowTempWorkspaces: options.allowTempWorkspaces,
        recordCache,
      });
      if (!stats) break;

      const selfPrefix = rowPrefix(targetId);
      const removePrefixes = [];
      const removeKeys = [];
      for (const child of rolledChildren) {
        const prefix = rowPrefix(child.id);
        if (prefix === selfPrefix) continue;
        removePrefixes.push(prefix);
        const { startedMs } = collectChildCandidates(child.path, child.id, recordCache);
        const legacyKey = legacyRowKey(child.id, startedMs);
        if (legacyKey) removeKeys.push(legacyKey);
      }
      const snapshotParentId = rolledIntoOf(metaCache[targetId]);
      const wroteRow = withLedgerLock(ledgerDir, () => {
        const { meta: cache } = readSessionMeta(metaCachePath);
        const parentId = rolledIntoOf(cache[targetId]);
        // A retry can still stop at the invalidated target if it cannot follow its parent.
        if (parentId && !seenAncestors.has(parentId) && (parentId !== snapshotParentId || targetId === staleTargetId)) {
          return false;
        }

        const nowMs = Date.now();
        let metaChanged = false;
        for (const c of rolledChildren) {
          if (!c.id || c.id === targetId) continue;
          if (markRolledInto(cache, c.id, targetId, nowMs)) metaChanged = true;
        }
        const metaToWrite = metaChanged ? JSON.stringify(cache, null, 2) : null;
        upsertCsvRows(ledgerDir, [{ conversationId: targetId, project: stats.project, stats }], { removePrefixes, removeKeys });
        if (metaToWrite !== null) {
          writeAtomic(metaCachePath, metaToWrite);
        }
        rebuildBoardHtml(ledgerDir, ponytailDir);
        return true;
      });
      if (wroteRow) break;
      staleTargetId = targetId;
    }
  }

  return event === 'Stop' ? { decision: 'allow' } : {};
}

/** Render the human-readable `--status` report for an `inspectBandStatus` result. */
function formatStatusText(status) {
  return [
    `ponytail-agy-band status:`,
    `  brainDirs (${status.brainDirs.length}): ${status.brainDirs.join(', ') || '(none)'}`,
    ...(status.unreadableBrainDirs?.length ? [`  unreadableBrainDirs: ${status.unreadableBrainDirs.join(', ')}`] : []),
    `  conversations: ${status.conversationCount}`,
    `  ledgerDir: ${status.ledgerDir} (${status.csvFiles.length} csv file(s))`,
    `  boardMode: ${status.boardMode}${status.ponytailDir ? ` (${status.ponytailDir})` : ''}`,
    ...(status.boardCompileError ? [`  boardCompileError: ${status.boardCompileError}`] : []),
    ...(status.lastHookError
      ? [
          `  lastHookError: ${status.lastHookError.at || 'unknown'} ${status.lastHookError.event || 'unknown'}: ${status.lastHookError.message || ''}`,
        ]
      : []),
  ].join('\n') + '\n';
}

/** Render the human-readable `--import` summary for an `importAllBrains` result. */
function formatImportText(res) {
  const unreadable = Array.isArray(res.unreadableBrainDirs) ? res.unreadableBrainDirs : [];
  const skipped = Array.isArray(res.skippedTranscripts) ? res.skippedTranscripts : [];
  return [
    `ponytail-agy-band import: ${res.sessionsFound} agy session(s) found (${res.cachedSessions} from cache), ${res.rowsUpdated} row(s) updated, ${res.totalBoardTasks} total task(s) on ${res.boardFile}`,
    ...(unreadable.length > 0 ? [`unreadable brain dirs: ${unreadable.join(', ')}`] : []),
    ...(skipped.length > 0 ? [`skipped unreadable transcripts: ${skipped.join(', ')}`] : []),
    ...(res.staleSkipped > 0 ? [`skipped ${res.staleSkipped} session(s) whose transcripts changed during import`] : []),
  ].join('\n') + '\n';
}

const CLI_HELP_TEXT = [
  'Usage: sync-band.js [options]',
  '',
  'Antigravity (agy) telemetry hook and Board importer for Ponytail.',
  'When run with neither --import nor --status, reads hook JSON from stdin.',
  '',
  'Options:',
  '  --import                Scan agy brain directories, update CSVs, and rebuild board.html',
  '  --force                 Bypass .agy-import-cache.json and re-parse all transcripts during --import',
  '  --status                Inspect detected brain dirs, ledger CSVs, and board mode (read-only)',
  '  --brain-dir <path>      Override brain directory to scan (repeatable)',
  '  --ledger-dir <path>     Override target CSV and board.html directory',
  '  --ponytail-dir <path>   Override installed Ponytail plugin directory',
  '  --project <name>        Filter --import to a project basename (repeatable, case-insensitive)',
  '  --json                  Emit --import or --status output as single-line JSON',
  '  -h, --help              Show this help text and exit',
].join('\n');

function parseCliArgs(argv) {
  const opts = {
    importMode: false,
    force: false,
    statusMode: false,
    help: false,
    json: false,
    brainDirs: [],
    projects: [],
    ledgerDir: undefined,
    ponytailDir: undefined,
  };
  const finalize = error => {
    if (opts.brainDirs.length === 0) delete opts.brainDirs;
    if (opts.projects.length === 0) delete opts.projects;
    if (error) opts.error = error;
    return opts;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--import') opts.importMode = true;
    else if (a === '--force') opts.force = true;
    else if (a === '--status') opts.statusMode = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--brain-dir' || a === '--project' || a === '--ledger-dir' || a === '--ponytail-dir') {
      const val = argv[i + 1];
      if (val === undefined || val === '' || !val.trim() || val.startsWith('-')) {
        return finalize(`missing or invalid value for ${a}; use ${a} <value> (run --help for usage)`);
      }
      i++;
      if (a === '--brain-dir') opts.brainDirs.push(val);
      else if (a === '--project') opts.projects.push(val);
      else if (a === '--ledger-dir') opts.ledgerDir = val;
      else opts.ponytailDir = val;
    } else if (a.startsWith('--') && a.includes('=')) {
      return finalize(`unsupported "--option=value" form "${a}"; use space-separated --option <value> (run --help for usage)`);
    } else if (a.startsWith('-')) {
      return finalize(`unknown option "${a}" (run --help for usage)`);
    } else {
      return finalize(`unexpected argument "${a}" (run --help for usage)`);
    }
  }
  if (!opts.help) {
    if (opts.importMode && opts.statusMode) {
      return finalize('cannot combine --import and --status (run --help for usage)');
    }
    if (opts.statusMode && (opts.force || opts.projects.length > 0)) {
      return finalize('cannot combine --status with --force or --project (run --help for usage)');
    }
    if (argv.length > 0 && !opts.importMode && !opts.statusMode) {
      return finalize('missing mode flag: specify --import or --status (run --help for usage)');
    }
  }
  return finalize();
}

if (require.main === module) {
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.error) {
    fs.writeSync(2, `ponytail-agy-band: ${cli.error}\n`);
    process.exit(2);
  }
  if (cli.help) {
    fs.writeSync(1, `${CLI_HELP_TEXT}\n`);
    process.exit(0);
  }
  if (cli.statusMode) {
    const status = inspectBandStatus(cli);
    if (cli.json) {
      fs.writeSync(1, `${JSON.stringify(status)}\n`);
    } else {
      fs.writeSync(1, formatStatusText(status));
    }
    process.exit(0);
  }
  if (cli.importMode) {
    const res = importAllBrains(cli);
    if (cli.json) {
      fs.writeSync(1, `${JSON.stringify(res)}\n`);
    } else {
      fs.writeSync(1, formatImportText(res));
    }
    process.exit(0);
  }

  let input = '';
  let done = false;
  let hookEventName = '';
  const finish = () => {
    if (done) return;
    done = true;
    let out = {};
    const stripped = input.replace(/^\uFEFF/, '');
    try {
      const payload = JSON.parse(stripped || '{}');
      hookEventName = String(payload?.hookEventName || '');
      out = handleHookPayload(payload);
    } catch (err) {
      const isStop =
        hookEventName === 'Stop' ||
        /^\s*\{[\s\S]*"hookEventName"\s*:\s*"Stop"/.test(stripped);
      out = isStop ? { decision: 'allow' } : {};
      try {
        const message = String(err?.message || err || 'Unknown hook error')
          .replace(/\s+/g, ' ')
          .trim();
        writeAtomic(
          path.join(defaultLedgerDir(), LAST_ERROR_FILE),
          `${JSON.stringify({ at: new Date().toISOString(), event: hookEventName.trim() || 'unknown', message })}\n`,
        );
      } catch {}
    }
    fs.writeSync(1, `${JSON.stringify(out)}\n`);
  };

  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    input += chunk;
  });
  process.stdin.on('end', () => {
    finish();
    process.exit(0);
  });
  process.stdin.on('error', () => {
    finish();
    process.exit(0);
  });
  setTimeout(() => {
    finish();
    process.exit(0);
  }, STDIN_TIMEOUT_MS);
}

module.exports = {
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
};
