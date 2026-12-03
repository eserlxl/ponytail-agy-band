---
name: ponytail-agy-import
description: >
  Import past and active Antigravity (agy) sessions into Ponytail's local Board.
  Use when the user asks to refresh the Ponytail board or dashboard with agy
  sessions or runs /ponytail-agy-import.
---

# Ponytail Agy Board Import

Syncs Antigravity (`agy`) conversation logs (`~/.gemini/antigravity*/brain/`) into Ponytail's per-project CSV ledgers and rebuilds `board.html` in the ledger directory without overwriting Claude Code entries.

## Command

Run the importer bundled with this plugin. Use `--force` to bypass the incremental transcript cache, `--project <name>` to filter projects, or `--help` to see all options.

```bash
node --no-warnings ~/.gemini/config/plugins/ponytail-agy-band/hooks/sync-band.js --import --json
```

Report the number of sessions parsed and rows updated, and link the path in `boardFile` from the importer's JSON output. The default path is `~/.config/ponytail/band/board.html`, and `boardFile` reflects any override such as `PONYTAIL_BAND_DIR`.

Run `--status` as a separate, read-only environment check.

```bash
node --no-warnings ~/.gemini/config/plugins/ponytail-agy-band/hooks/sync-band.js --status
```
