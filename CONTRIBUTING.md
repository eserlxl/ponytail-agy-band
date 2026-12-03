# Contributing

Contributions to `ponytail-agy-band` are welcome under the terms of the [GNU General Public License v3.0 or later](./LICENSE).

## Prerequisites

- **Node.js 22.13+ on the 22.x line, 23.2+ on the 23.x line, or 24 or later**. The test suite needs `module.stripTypeScriptTypes` to exercise Ponytail board rendering. The hook itself runs on Node.js `>= 22.6.0`.
- **Antigravity CLI (`agy`)** if validating the plugin layout locally

## Development Workflow

1. **Zero external dependencies:** keep `package.json` free of third-party runtime or dev dependencies so the plugin installs and runs directly from a single script.
2. **Run tests:**
   ```bash
   npm test
   ```
3. **Validate the Antigravity plugin layout:**
   ```bash
   agy plugin validate .
   ```
4. **No user-specific paths:** keep absolute local home paths out of tracked files (use `os.homedir()` or `~/` in docs); `npm test` verifies this, along with the JSON manifests.
5. **Bump versions in lockstep:** use `./scripts/bump-version.sh <major|minor|patch|X.Y.Z> [--dry-run] [--gate] [--tag]` when cutting a release so `plugin.json`, `package.json`, and `CHANGELOG.md` stay synchronized. With `--tag` it also commits those three files as `Release X.Y.Z` and creates the annotated tag `vX.Y.Z` (signed when `tag.gpgSign` or `commit.gpgSign` is set); it refuses an existing tag before writing anything and never pushes.

## Pull Requests

- Keep changes focused, preserve upstream Claude Code CSV rows (`~/.config/ponytail/band/*.csv`), and include regression tests in [`tests/sync-band.test.js`](./tests/sync-band.test.js).
- Update [`CHANGELOG.md`](./CHANGELOG.md) when adding features or changing behavior.
