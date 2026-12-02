# CLI Options & Environment Variables

Every flag and environment variable `hooks/sync-band.js` reads, and its exit codes.

| Option / Variable | Description |
| :--- | :--- |
| `--import` | Scan all `agy` brain directories and rebuild `~/.config/ponytail/band/board.html` |
| `--force` | Bypass incremental transcript stat cache (`.agy-import-cache.json`) and re-parse all transcripts |
| `--status` | Inspect discovered brain directories, ledger CSVs, and board mode without modifying disk state |
| `-h`, `--help` | Print CLI usage summary and exit `0` |
| `--brain-dir <path>` | Override brain directories to scan (repeatable) |
| `--ledger-dir <path>` | Override target CSV + `board.html` directory |
| `--ponytail-dir <path>` | Override installed Ponytail plugin directory |
| `--project <name>` | Filter `--import` to a specific project basename (repeatable, case-insensitive) |
| `--json` | Emit `--import` or `--status` summary as single-line JSON on stdout |
| `PONYTAIL_BAND_DIR` | Default ledger directory override (otherwise `$XDG_CONFIG_HOME/ponytail/band`) |
| `PONYTAIL_PLUGIN_DIR` | Installed Ponytail plugin directory override |
| `PONYTAIL_AGY_BRAIN_DIRS` | Delimiter-separated (`:` / `;`) brain directory paths used by default `--import` scans |
| `PONYTAIL_LOCK_TIMEOUT_MS` | Positive integer lock wait timeout in milliseconds for ledger writes (default `5000`) |
| `PONYTAIL_DEFAULT_MODE` | Fallback Ponytail level (`lite`, `full`, `ultra`, `off`) |
| `PONYTAIL_AGY_ALLOW_TEMP` | Set to `1` to allow temp-directory workspaces during testing |

CLI exit codes: `0` on normal completion (`-h`/`--help`, `--import`, `--status`, or stdin hook mode with no arguments), or `2` on invalid/unknown flags, positional arguments, `--option=value` syntax (use space-separated `--option <value>`), missing values, or conflicting/incomplete mode combinations.
