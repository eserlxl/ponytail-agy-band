# Changelog

All notable changes to `ponytail-agy-band` are documented in this file.

## [Unreleased]

## [0.5.0] - 2026-12-03

### Fixed
- Re-read and merge project ledgers when a Claude Code writer changes them outside the band lock, with up to five write attempts.
- Key ledger rows by the full session ID so sessions that share the first eight characters keep separate rows. Migrate legacy rows by their exact key on the next write.

## [0.4.0] - 2026-12-03

### Added
- `scripts/bump-version.sh --tag` commits the bumped `plugin.json`, `package.json` and `CHANGELOG.md` as `Release X.Y.Z` and creates the annotated tag `vX.Y.Z` (signed when the repository signs commits or tags); it refuses an existing tag and never pushes.
- `--import` reports `staleSkipped` (and a text line) for session trees whose transcripts changed between parsing and the write; those rows are left to the `Stop` that wrote them.

### Changed
- Find a repository root by walking up to its `.git` directory; Git is spawned only for `.git` files (worktrees, submodules) or a `.git` without `HEAD` (82 real transcripts: 20 spawns to 0).

### Fixed
- Pair each tool result with its own call, so a file read that quotes "Command exited with code" no longer takes a command's result.
- An `ask_question` batched with other tools keeps the user's wait out of agent minutes until its own result arrives.
- Read Model Selection changes only from the `<USER_SETTINGS_CHANGE>` block: a prompt quoting such a change no longer re-prices the session (a real transcript showed the model `Agy · Y" and drops X`).
- Brain-directory discovery errors other than a missing path (EIO on a `PONYTAIL_AGY_BRAIN_DIRS` entry, EACCES on `~/.gemini`) are reported as unreadable instead of silently dropping the directory.
- `Stop` finds parent and child transcripts in every brain directory (newest copy wins, as in `--import`), so cross-channel subagents roll up in both paths.
- `Stop` re-checks its roll-up target under the write lock, so a parent `Stop` racing with a child no longer leaves a double-counted child row.

## [0.3.0] - 2026-12-03

### Added
- Record hook errors (`{at, event, message}`) in `.agy-last-error.json` while keeping hooks fail-open, and expose them in `--status` and `--status --json` as `lastHookError`. Only an unfiltered `--import` over the default brain directories that read every directory clears it, and never a record a hook wrote during that import.
- Name unreadable brain directories in `--status` (`unreadableBrainDirs`, only when present) and `--import` (`unreadableBrainDirs` in `--json`, an `unreadable brain dirs:` line in text), and show `(<n> from cache)` after the found count in the `--import` text summary.

### Changed
- Title the standalone board `Ponytail Board`, as ponytail-codex-band does, so the shared `board.html` keeps one title whichever plugin wrote it last.
- `README.md` trimmed to a landing page with a Quick start, a "What it writes" safety section and a Documentation table; the metrics, configuration and troubleshooting sections moved to `docs/metrics.md`, `docs/configuration.md` and `docs/troubleshooting.md`.
- The JSON manifest and hardcoded home-path checks moved from the GitHub workflow into `npm test`.
- README, CONTRIBUTING and the troubleshooting guide state that rendering through Ponytail's `board.ts` needs `module.stripTypeScriptTypes` (Node.js 22.13+ on 22.x, 23.2+ on 23.x, or 24+); the hook itself still runs on 22.6. The import skill shows `--status` as its own command and links the `boardFile` the importer reports.
- Added a regression test in `tests/sync-band.test.js` verifying `scripts/bump-version.sh` rollback of `plugin.json` and `package.json` after a late `CHANGELOG.md` write failure.

### Fixed
- Reject recognized option tokens as `-m` or `--message` notes in `scripts/bump-version.sh`, preventing accidental version bumps when a note is missing.
- Abort `upsertCsvRows` on non-`ENOENT` ledger read errors (such as `EIO` or `EACCES`) instead of treating the CSV as empty and overwriting existing Claude Code and `agy` rows.
- Anchor stale temp-file cleanup (`sweepStaleTempFiles`) to `writeAtomic` temporary filenames so project ledger CSVs whose names contain `.tmp.<digits>` are never deleted.
- Fall back across `workspacePaths` and `payload.cwd` in `handleHookPayload` to store the first non-ignored hook `cwd` when the first workspace path is ignored (such as home or temp directories).
- Reject SemVer core and numeric pre-release identifiers with a leading zero (such as `0.2.01` or `1.0.0-rc.01`) in `scripts/bump-version.sh`.
- Report crashed or cancelled non-zero test runs whose summary reports zero failures as `failed` rather than `"0 failed"`.
- Store the plugin version in `.agy-import-cache.json` and invalidate cached entries when the plugin version changes so parser and tariff updates apply without `--force`.
- Refuse to rewrite a ledger CSV whose header differs from `CSV_HEADER`, keeping foreign-header target and sibling ledgers byte-identical instead of re-serializing them under a fixed column layout.
- Regenerate standalone `board.html` pages instead of reusing their stale template, while still preserving Ponytail-rendered board pages on fallback.
- Truncate session titles and custom labels by Unicode code point (and drop trailing lone high surrogates from cached labels) so emoji at the cut never become `U+FFFD`.
- Require both `hooks/band/board.ts` and `hooks/band/logo.ts` in `defaultPonytailDir` and prefer the newest stable cached Ponytail release over pre-releases so board rendering does not fall back unnecessarily.
- Preserve an existing file's permissions (such as `0600` ledgers and session caches) in `writeAtomic` instead of widening them to the process umask on rename.
- Keep cache entries and session metadata when a brain directory is unreadable (`EACCES`, `EIO`) instead of pruning them as if its sessions had disappeared.
- Keep the ledger lock of a holder that is still running: a lock older than 15 s is reaped only when its process is gone or it has been held for more than 5 minutes.
- Load custom Claude prices from an installed Ponytail that has `hooks/ponytail-band-import.js` but no `hooks/band/logo.ts`, and re-parse cached rows when the price source changes.
- Order cached Ponytail pre-release directories by SemVer pre-release precedence (`beta2` before `beta10`).
- A child subagent's `Stop` after its parent's `Stop` refreshes the parent row instead of adding a second, double-counted child row.
- Import the subagent children of an empty parent (one without an answered human turn) instead of dropping them with it.
- Bill steps before a session's first model switch at the transcript's previous model instead of the latest model a hook saved, which re-billed early turns at the new model's rate.
- Read the overall test summary for the tests label: the Jest/Vitest `Tests` line, the node --test summary, or the sum of cargo `test result` lines that start a line, with ANSI colours stripped (Jest and Vitest showed their suite or file count).
- Price Claude `(Thinking)` and `-thinking` variants like their base model instead of leaving the session's cost blank, and label dated (`-YYYYMMDD`) and Fable Claude ids correctly.
- `--import` records `rolledInto` for the children it rolls into a parent, so a later child `Stop` refreshes the parent row instead of adding a double-counted child row.
- Scan every `~/.gemini/antigravity*/brain` directory, not only `antigravity-cli`, `antigravity` and `antigravity-ide`.
- Limit memory during a first or `--force` import. The shared transcript record cache holds 64 MiB of transcripts by default (`importAllBrains` option `recordCacheMaxBytes`) and drops each session tree once parsed (a 600 MB synthetic brain peaked at 281 MB instead of 843 MB).
- A failed read of `.agy-sessions.json` (EIO, EACCES) never causes the file to be rewritten from that read. The hook or import stops before any later metadata, CSV or import-cache write.
- Skip an unreadable transcript's session tree during `--import` instead of aborting the whole import, leaving its existing CSV rows untouched, keeping the scan incomplete (preserving `.agy-sessions.json` entries and `lastHookError`), and reporting skipped paths in `skippedTranscripts` (`--json`) and `skipped unreadable transcripts:` (text).

## [0.2.0] - 2026-11-16

### Added
- Incremental stat-validated transcript caching (`.agy-import-cache.json`) for `importAllBrains` / `--import`, plus `--force` rebuild option.
- Stale atomic write temporary file cleanup (`sweepStaleTempFiles`) inside `withLedgerLock` and `PONYTAIL_LOCK_TIMEOUT_MS` lock timeout override.
- CLI `--help` (`-h`) usage output and read-only `--status` diagnostic check mode (`inspectBandStatus`), including Ponytail `board.ts` compile diagnostics (`boardCompileError` on load/export failures) and single-read `defaultPonytailLevel()` reuse (`defaultLevel`) across `importAllBrains`.
- CLI `--import` options `--project <name>` (repeatable project filter) and `--json` (machine-readable summary output), plus strict CLI flag/mode validation (`parseCliArgs`) exiting fast with exit code `2` and stderr hint on unknown flags, positional args, `--option=value` syntax, missing values, `--status` combined with `--force`/`--project`, or conflicting modes (`--help` precedence preserved), and synchronous CLI output flushing before exit.
- Support for hook `customLabel`/`title` session naming persisted across `Stop` and `--import`, plus `PONYTAIL_AGY_BRAIN_DIRS` environment override.
- `README.md` `Troubleshooting` runbook, CLI exit code documentation, and `PONYTAIL_AGY_ALLOW_TEMP` environment table entry aligned with `skills/ponytail-agy-import/SKILL.md`.
- Release helper script [`scripts/bump-version.sh`](./scripts/bump-version.sh) (`major|minor|patch|X.Y.Z`, `-m`/`--message`, `--dry-run`, `--gate`) to bump `plugin.json`, `package.json`, and `CHANGELOG.md` versions atomically in lockstep.

### Fixed
- `inspectBandStatus` and `importAllBrains` honor explicit empty `brainDirs: []` arrays instead of falling back to default brain directories or treating empty scans as global pruning sweeps.
- Corrupt non-object JSON (`null`, `[]`, primitives) in `.agy-sessions.json` and `.agy-import-cache.json` is safely normalized and repaired instead of throwing or dropping hook metadata.
- `withLedgerLock` uses per-holder ownership tokens and serialized stale-lock reaping to prevent active-lock reclamation races, and `writeAtomic` unlinks temporary files immediately on write/rename failure.
- `importAllBrains` and `Stop` hooks remove stale standalone child subagent CSV rows when rolling descendants into their parent conversation so child usage is never double-counted.
- Malformed hook stdin payloads (including UTF-8 BOM-prefixed `Stop` events) preserve `{ decision: 'allow' }` fail-open output on `Stop` turns without aborting hooks.
- Unfiltered `importAllBrains` / `--import` scans prune vanished session entries from `.agy-import-cache.json` strictly scoped to the scanned `brainDirs` (and compact 0-session entries) while preserving `--project` and sibling-directory entries.
- Unfiltered `importAllBrains` / `--import` scans prune expired or corrupt absent-transcript entries from `.agy-sessions.json` under `withLedgerLock` (TTL-gated) while retaining active sessions and fresh `SessionStart` metadata.

## [0.1.0] - 2026-11-15

### Added
- Native Antigravity (`agy`) plugin manifest ([`plugin.json`](./plugin.json)), SVG icon ([`assets/logo.svg`](./assets/logo.svg)), and lifecycle hooks ([`hooks.json`](./hooks.json)) for `SessionStart` and `Stop`.
- Companion importer skill [`/ponytail-agy-import`](./skills/ponytail-agy-import/SKILL.md) and CLI flag `--import` to backfill existing conversations across `~/.gemini/antigravity*/brain/`.
- Parent/child subagent transcript rollup, human wait exclusion (`ask_question`), idle-capped active agent minutes, and test pass/fail/stale tracking.
- Per-1M-token API cost estimation across Claude Code tariffs (read dynamically from installed Ponytail when present), Gemini 4 / 3.8 / 3.5 / 3.1 / 2.5 tariffs, and phase-aware Orchestrator rates (Carbon/Argon in plan mode, Hydrogen in execution mode), leaving `cost_usd` blank on `auto` or unknown models.
- Non-destructive per-project CSV upsert preserving Claude Code entries, Ponytail `board.ts` HTML rendering (via `module.stripTypeScriptTypes`), and standalone HTML fallback when Ponytail is not installed.
- Self-contained Node test suite (`node:test`) with zero external dependencies and cross-platform GitHub Actions CI.
