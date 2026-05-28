# Custom Metadata Updater Branch

**Branch:** `custom-metadata-updater`

**Goal:** Isolate all changes related to disabling / replacing the built-in metadata updater in Audiobookshelf.

## Why this branch exists

The default Audiobookshelf metadata system (Quick Match, BookFinder, automatic metadata refresh during scans, etc.) can overwrite carefully curated metadata.

I have developed a better metadata management system in the separate **book-processor** repository. This branch is for making Audiobookshelf safe to use alongside that external tool.

## Objectives on this branch

- Prevent automatic metadata fetching / overwriting from external providers (Google Books, etc.).
- Still allow manual metadata editing in the UI if desired.
- Respect metadata managed by the external book-processor tool (e.g. `metadata.json` files, custom fields, etc.).
- Avoid the built-in `AbsMetadataFileScanner` and `quickMatchLibraryItem` logic from interfering during normal library scans.
- Add clear configuration (server settings or environment variables) to control this behavior.

## Current State (as of branch creation)

- Branched from `main` at commit `04af0a4d` (v2.35.0 + GitLab migration).
- No functional changes yet — this is the clean starting point.

## Planned / Desired Changes

- [ ] Add a new server setting: `disableBuiltinMetadataUpdater` (or similar)
- [ ] Disable / short-circuit calls to `Scanner.quickMatchLibraryItem` and `BookFinder.search` during automatic scans
- [ ] Modify or bypass `AbsMetadataFileScanner` behavior when external management is preferred
- [ ] Prevent "Match All" and background metadata refresh from running
- [ ] Document how to use the external book-processor tool with this Audiobookshelf instance
- [ ] (Optional) Keep a manual "Force External Metadata Sync" button or API endpoint

## Remotes on this branch

- `origin`   = GitLab (primary) — `git@gitlab.com:DanielAshley/audiobookshelf.git`
- `github`   = Old GitHub fork (reference only)
- `upstream` = advplyr/audiobookshelf on GitHub (for occasional merges of stable releases)

## How to work on this branch

```bash
git checkout custom-metadata-updater
# make changes
git add .
git commit -m "description of change"
git push origin custom-metadata-updater
```

Never merge this branch into `main` without careful review — `main` should stay clean and follow official releases.

---

Last updated: $(date +%Y-%m-%d)
