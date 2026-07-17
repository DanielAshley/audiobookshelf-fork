# AGENTS.md — operating rules for this audiobookshelf fork

This is a customized fork (`custom-metadata-updater` branch lineage) that adds a
**book-processor reprocess pipeline** (Epics 11–13): from a book's page, or
automatically via the `autoFixMultiFileBooks` sweep, a book is copied into a
shared handoff volume, re-identified/re-tagged by the `abs-book-processor`
container, and the corrected result is applied back into the library. See
`docs/reprocess-pipeline.md`.

## Rule: quiesce the reprocess pipeline before taking the containers down

**Before bringing the Docker stack down, restarting it, rebuilding an image, or
otherwise resetting either the `audiobookshelf` or `abs-book-processor`
container, you MUST first run the maintenance-stop script and let it complete:**

```bash
./scripts/reprocess-maintenance-stop.sh          # interactive
./scripts/reprocess-maintenance-stop.sh --yes    # non-interactive (automation)
```

This applies to `docker compose down`, `docker compose up` with a rebuild,
`docker compose restart`, `docker compose stop/start`, image rebuilds, and any
host reboot you initiate — anything that stops a container that may be mid-job.

### Why

A reprocess job can be actively encoding/transcribing (in `abs-book-processor`)
or mid-apply (in `audiobookshelf`) at any moment the `autoFixMultiFileBooks`
sweep is enabled or a manual reprocess is running. Tearing the containers down
underneath an in-flight job:

- kills the in-flight `m4b-tool`/`ffmpeg`/Whisper subprocess, wasting 20–30 min
  of work and potentially leaving a half-written `.m4b` or partial staged copy;
- can leave the job stuck until its 3-hour timeout; and
- can — narrowly — leave an in-place apply half-committed (the original folder
  set aside at `<path>.abs-reprocess-old`, the corrected copy placed but not yet
  validated) if the stop lands in that exact window.

The **original library files are never at risk** — ABS never deletes/replaces
the original until a corrected result is validated — but the job and the
pipeline's scratch state can be left inconsistent. The script prevents all of
the above by, in order: cancelling the active job via the ABS API (restoring the
in-place backup if one is present), force-stopping `abs-book-processor`, and
quarantining `book-processor-handoff/{new,convert,processed}` to `stale/`.

### After redeploying

The script does not re-queue anything. Once the new containers are up, re-run
the reprocess manually from the item page, or simply leave `autoFixMultiFileBooks`
on and the next sweep will pick the book back up. Nothing to restore by hand.

## Repo/remote conventions

- `origin` = GitLab `DanielAshley/audiobookshelf` (primary; auto-mirrors to the
  GitHub fork). Active development happens on the `todo` branch.
- `main` is the fork's **mainline** — it carries the custom-metadata-updater /
  reprocess work. `todo` is promoted into `main` (fast-forward) when a batch of
  work is ready. **Do NOT hard-reset `main` to a bare upstream tag** — that
  wipes the fork. To take a new upstream release, run
  `scripts/update-to-latest-release.sh`, which now *merges* the release tag into
  `main` (preserving fork commits), never resets it.
- Run the server test suite before committing server changes:
  `npx mocha "test/server/**/*.test.js"`.
