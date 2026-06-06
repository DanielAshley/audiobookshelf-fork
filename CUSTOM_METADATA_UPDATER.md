# Custom Metadata Updater Branch

**Branch:** `custom-metadata-updater` (merged into `main`; ongoing work on `todo`)

**Goal:** Make Audiobookshelf safe to use alongside the external **book-processor** pipeline —
automatic metadata/cover fetching is disabled; manual lookups remain available.

## Why this branch exists

The default Audiobookshelf metadata system (Quick Match, BookFinder, automatic metadata refresh
during scans, etc.) can overwrite carefully curated metadata.

Metadata and covers are produced upstream by the **book-processor** pipeline
(`/mnt/hdd1/git/book-processor`). This fork prevents ABS from clobbering that data while still
letting you perform manual lookups when needed.

## Objectives and status

- [x] Add `DISABLE_BUILTIN_METADATA_UPDATER=true` env var (env var + Docker config)
- [x] Centralize the flag check into `server/utils/metadataUpdaterConfig.js` (`isBuiltinMetadataUpdaterDisabled()`)
- [x] Block "Match All" (`Scanner.matchLibraryItems`) when flag is on
- [x] Block automatic cover search (`BookScanner.searchForCover`) when flag is on
- [x] Preserve existing curated metadata on rescan (fill-blanks-only in `BookScanner.js` apply loop)
- [x] Add `disableBuiltinMetadataUpdater` server setting with (de)serialization (`ServerSettings.js`)
- [x] Wire server setting into `isBuiltinMetadataUpdaterDisabled()` (env var overrides setting)
- [x] Add UI toggle in Settings → Scanner section (`client/pages/config/index.vue`)
- [x] Document manual vs automatic distinction (`SearchController.js` comments + this doc)
- [ ] Modify or bypass `AbsMetadataFileScanner` behavior when external management is preferred (TODO T1.5 done at apply-loop level; sidecar `.abs`/`.nfo` paths still apply unconditionally)
- [ ] Prefer embedded/sidecar cover art over fetched covers (TODO Epic 2)
- [ ] Document end-to-end book-processor workflow (TODO T3.x)
- [ ] (Optional) "Force External Metadata Sync" button/API endpoint (TODO backlog)

## Manual vs automatic: the core principle

The flag blocks **automatic, scan-time** metadata/cover fetching only.
**User-initiated** lookups remain available:

| Path | Gated by flag? |
|---|---|
| "Match All" (`Scanner.matchLibraryItems`) | ✅ blocked |
| Automatic cover search during scan (`BookScanner.searchForCover`) | ✅ blocked |
| Rescan overwriting populated fields (`BookScanner` apply loop) | ✅ blocked (fill-blanks only) |
| Manual Quick Match (`Scanner.quickMatchLibraryItem`) | ❌ stays enabled |
| `/api/search/books`, `/api/search/covers`, `/api/search/chapters` | ❌ stays enabled |
| Manual cover search picker (Cover modal → socket → `CoverSearchManager`) | ❌ stays enabled |

## How to disable the builtin metadata updater

### Option 1 — Environment variable (takes precedence)

In `docker-compose.yml`:

```yaml
environment:
  - DISABLE_BUILTIN_METADATA_UPDATER=true
```

### Option 2 — Server setting (UI)

In the ABS web UI: **Settings → Scanner → "Disable automatic metadata/cover fetching"** toggle.

The env var overrides the UI setting if both are set.

### What "disabled" means in practice

- "Match All" and automatic cover/metadata fetching during scans are blocked.
- On rescan, **existing** metadata fields are preserved (fill-blanks only: new/empty fields still populate).
- Manual Quick Match, cover search modal, and search endpoints remain available.
- Your book-processor metadata will not be overwritten by automatic processes.

## Key files changed in this fork

| File | Change |
|---|---|
| `server/utils/metadataUpdaterConfig.js` | Central `isBuiltinMetadataUpdaterDisabled()` helper |
| `server/scanner/Scanner.js` | Block "Match All"; import helper |
| `server/scanner/BookScanner.js` | Block cover search; fill-blanks-only apply loop |
| `server/controllers/SearchController.js` | Comments documenting manual paths stay on |
| `server/objects/settings/ServerSettings.js` | `disableBuiltinMetadataUpdater` setting |
| `client/pages/config/index.vue` | UI toggle in Scanner section |
| `client/strings/en-us.json` | Label + tooltip string |
| `docker-compose.yml` | Build-from-source config + env var |
| `rebuild.sh` | Quick rebuild helper |
| `docs/metadata-overwrite-audit.md` | Audit of all overwrite paths (input for Epic 2) |

## Remotes

- `origin`   = GitLab (primary) — `git@gitlab.com:DanielAshley/audiobookshelf.git`
- `github`   = GitHub fork (reference)
- `upstream` = advplyr/audiobookshelf on GitHub (for merging upstream releases)

## Docker usage

```bash
# Build from source and start
docker compose build
docker compose up -d

# Or use the rebuild helper
./rebuild.sh
```

---

Last updated: 2026-06-06
