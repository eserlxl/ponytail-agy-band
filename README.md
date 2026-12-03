# ponytail-agy-band

[![License: GPL-3.0-or-later](https://img.shields.io/badge/license-GPL--3.0--or--later-blue.svg)](./LICENSE)
[![Node.js >= 22.6.0](https://img.shields.io/badge/node-%3E%3D22.6.0-339933.svg)](https://nodejs.org/)

Companion Antigravity (`agy`) telemetry plugin for [Ponytail](https://github.com/DietrichGebert/ponytail)'s local Board, which defaults to `~/.config/ponytail/band/board.html`.

Upstream Ponytail logs Claude Code sessions through its `claude-code` Band listener and `~/.claude/projects` importer. `ponytail-agy-band` stays completely separate so Ponytail upgrades never overwrite it: it captures live `agy` turns via Antigravity lifecycle hooks, backfills historical `agy` conversations into the same per-project CSV ledgers, preserves existing Claude Code rows, and rebuilds `board.html`.

## Contents

- [Quick start](#quick-start)
- [Features](#features)
- [Install](#install)
- [Importing Past Sessions](#importing-past-sessions)
- [What it writes](#what-it-writes)
- [Documentation](#documentation)
- [Development & Testing](#development--testing)
- [Uninstall](#uninstall)
- [License](#license)

## Quick start

```bash
agy plugin install https://github.com/eserlxl/ponytail-agy-band
```

Start a new `agy` session so the hooks load, then run `/ponytail-agy-import` once to backfill past conversations. Open `~/.config/ponytail/band/board.html` (or the `boardFile` the importer reports when `PONYTAIL_BAND_DIR` moves it).

## Features

- **Live sync via `agy` hooks** ([`hooks.json`](./hooks.json)): runs on `SessionStart` (capturing initial workspace path and model) and `Stop` (parsing the updated transcript and refreshing `board.html`).
- **Historical backfill** scans `~/.gemini/antigravity*/brain/`, rolls child subagent transcripts up into their parent conversation, and deduplicates rows by full session ID. Run it with [`/ponytail-agy-import`](./skills/ponytail-agy-import/SKILL.md) or `--import`.
- **Claude + `agy` unified ledger**: updates `~/.config/ponytail/band/<project>.csv` atomically without altering existing Claude Code rows, and cleans up stale `antigravity.csv` fallback entries once a session's project resolves.
- **Works with or without Ponytail installed**: dynamically discovers Ponytail across `.gemini/config/plugins`, `.gemini/extensions`, `.codex/plugins`, and `.claude/plugins/cache`, renders via Ponytail's `hooks/band/board.ts` when available, and falls back to a built-in standalone HTML board otherwise.
- **Zero dependencies**: plain Node.js (`>= 22.6.0`); rendering through Ponytail's `board.ts` needs `module.stripTypeScriptTypes` (Node.js 22.13+ on 22.x, 23.2+ on 23.x, or 24+), and older versions get the standalone board.

## Install

Install from GitHub with Antigravity CLI:

```bash
agy plugin install https://github.com/eserlxl/ponytail-agy-band
```

Or install from a local checkout:

```bash
agy plugin install /path/to/ponytail-agy-band
```

Restart or start a new `agy` session after installation so `SessionStart` and `Stop` hooks become active.

## Importing Past Sessions

Invoke `/ponytail-agy-import` inside an `agy` session, or run the script directly:

```bash
node --no-warnings ~/.gemini/config/plugins/ponytail-agy-band/hooks/sync-band.js --import
```

## What it writes

Every hook run and `--import` rewrites files under the ledger directory (`$PONYTAIL_BAND_DIR`, else `$XDG_CONFIG_HOME/ponytail/band` or `~/.config/ponytail/band`):

- `<project>.csv` is rewritten atomically. The session's rows are matched by its full session ID and replaced; every other row, Claude Code rows included, is kept. Rows written by version 0.4.0 and earlier move to the new key on their next write.
- Every other `*.csv` in that directory: rows of a session that resolved to another project, or of a child conversation rolled up into its parent, are **deleted**, and a CSV left with no rows is **removed** (typically the `antigravity.csv` fallback).
- `board.html`: regenerated after each `Stop` hook that parses a transcript, and on `--import`.
- `.agy-sessions.json`, `.agy-import-cache.json`, `.agy-band.lock`: plugin state; an unfiltered `--import` prunes sessions that no longer exist on disk.
- `.agy-last-error.json`: the last failed hook's time, event and message, shown by `--status`; removed by an unfiltered `--import` over the default brain directories.

Back up the ledger directory before a first `--import` if its CSVs matter to you. `--status` reads without writing.

## Documentation

**User guides**

| Guide | Covers |
| :--- | :--- |
| [Configuration](./docs/configuration.md) | CLI options, environment variables, exit codes |
| [Metrics & pricing](./docs/metrics.md) | How tokens, turns, agent minutes, test status, cost and model labels are derived |
| [Troubleshooting](./docs/troubleshooting.md) | Standalone board, stale cache, lock contention, exit code `2` |
| [`/ponytail-agy-import` skill](./skills/ponytail-agy-import/SKILL.md) | The in-session backfill command |

**Maintainer docs**

| Doc | Covers |
| :--- | :--- |
| [Contributing](./CONTRIBUTING.md) | Prerequisites, test gate, release version bumps |
| [Changelog](./CHANGELOG.md) | Release notes |

## Development & Testing

```bash
npm test
agy plugin validate .
```

## Uninstall

```bash
agy plugin uninstall ponytail-agy-band
```

## License

Copyright (C) 2026 Eser KUBALI. Licensed under the [GNU General Public License v3.0 or later](./LICENSE) (`GPL-3.0-or-later`).