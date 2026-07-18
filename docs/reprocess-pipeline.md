# Re-process a book through the book-processor pipeline (Epic 11) — design

Design/contract for the T11.1 deliverable. Implementation tasks T11.2–T11.10 build on this.

## Goal

From an audiobook's page in Audiobookshelf, the user clicks **Re-process metadata**
(with a confirmation popup) to send that one book through the **book-processor**
pipeline (`/mnt/hdd1/git/book-processor`, run as a dedicated container in this
project's `docker-compose.yml`). The pipeline re-identifies and re-tags the book;
ABS then replaces the original with the corrected version and reflects the new
metadata. A monitoring page shows per-job stage progress + logs. If the pipeline
can't confidently match, the user supplies manual search terms.

This replaces today's manual loop (fix in book-processor, copy back into the
library, delete the old mislabeled item).

## Locked decisions

- **Replacement model: delete + recreate (Option 2).** The reprocessed book becomes
  a NEW ABS library item (new id); the old item is deleted. Everything keyed to the
  old item/book id is intentionally NOT carried over — **listening position + finished
  flag (`MediaProgress`), bookmarks, collection/playlist membership, per-book stats,
  and `addedAt`**. Accepted because reprocessing happens when a mislabeled book is first
  noticed (little/no progress yet), and this avoids fragile item-id-preservation surgery
  (no DB path/inode rewriting, no watcher quiescing, no progress snapshot/replay).
- **Full metadata overwrite — effectively free.** The new item's metadata comes from ABS
  scanning the pipeline's re-tagged `.m4b` (embedded tags) + cover. No custom field-merge.
  (`DISABLE_BUILTIN_METADATA_UPDATER` does not block reading embedded tags during a scan.)
- **A queue, one book in the pipeline at a time.** Enqueue requests are never
  rejected — a job is created as `queued` (the waiting line) and the manager
  stages the oldest queued job whenever the pipeline is idle. Only ONE book is
  ever *in the pipeline* (staging/processing/completing/review/fix), which is
  what keeps output correlation unambiguous; any number may wait in `queued`.
  An item that already has a non-terminal job is not re-queued (dedup).
- **Safety first: never delete the old item until a confident `/complete` result exists.**
  A `review`/`fix` outcome leaves the original item and files fully intact.
- **Copy (don't move) into the pipeline.** The original stays in the library until a good
  result is confirmed, so a pipeline failure can never lose the book.

## Topology / mounts

Two separate host trees, both mounted into the relevant containers (both run as
PUID/PGID `1001`, so file ownership matches):

- **ABS library mount** — the existing audiobooks library (e.g. `${AUDIOBOOKS_ROOT}` →
  `/audiobooks` in the ABS container).
- **Pipeline base mount** — shared with the `abs-book-processor` container; contains the
  pipeline work dirs: `/new`, `/convert`, `/processed`, `/complete`, `/review`, `/fix`
  (+ `/non-english`, work/state). Mounted into **both** containers so ABS can drop into
  `/new` and read/move from `/complete`.

## How book-processor behaves (recap)

- Watches `/new`; moves a book through `/convert` → `/processed` → Stage 3 (Whisper
  transcribe → AI analysis → online lookup → tag) and routes the result:
  - confident match → `/complete/<Author>/<Series>/<Title>/…`
  - low confidence → `/review`
  - failure → `/fix`
  - non-English → `/non-english`
- Output per book: re-tagged `.m4b`, a `metadata.json` sidecar, and a cover image.
  Folder/file names reflect the **corrected** title/series, so the output path differs
  from the input path.
- Largely sequential; needs Ollama reachable.

## End-to-end flow

1. User clicks **Re-process** on item X → confirm modal.
2. ABS **copies** X's files into the pipeline `/new` (job: `queued` → `staging`).
3. Pipeline processes; ABS advances the job stage by watching the pipeline dirs
   (`processing`).
4. **On `/complete`** (confident result, job `completing`):
   1. Move the corrected folder from `/complete` into the ABS library mount at its
      corrected path.
   2. Delete the old ABS item X (DB item) and its old library folder.
   3. Trigger an ABS scan of the new folder → a fresh item with the corrected embedded
      metadata + cover. Record the new `libraryItemId` on the job. Job → `complete`.
5. **On `/review` or `/fix`:** leave item X untouched; job → `review`/`fix`; surface on the
   monitor for the manual-search fallback. Once a good result exists, run step 4.
6. The monitor shows stage lenses + a log tail throughout.

On any error during step 4, leave the old item + files intact and mark the job `failed`.

## Job state machine (`ReprocessJob`)

```
queued → staging → processing ──► completing → complete
                         │
                         ├──► review  (manual) ─┐
                         └──► fix     (manual) ─┘ → (manual result) → completing
any stage ──► failed   (old item left intact)
```

Each transition is logged via the built-in `Logger`; `stage` drives the UI lenses.

## Correlation (which output belongs to this job?)

- **Primary: serialization.** Only one book is in flight, so the next arrival in
  `/complete` (or `/review`/`/fix`) is this job's.
- **Mandatory marker (T12.2): the `.abs-item-id` stamp** written into the staged folder
  when copying into `/new` MUST come back in the output and match the job's item id
  before the destructive apply runs. A missing or mismatched marker hard-fails the job
  (old item left intact) and the output is quarantined to `/stale` — it is never deleted.
  (T11.6 confirmed the pipeline carries the marker through to `/complete`.)
- **Enqueue-time hygiene (T12.2):** enqueue only proceeds when no job is active, so any
  leftover entry in `/complete`, `/review` or `/fix` at that moment is stale by definition —
  it is moved to `/stale/<timestamp>-<name>` before the new book is staged, so it can
  neither be mistaken for the new job's output nor block its stage detection.

## Monitoring page

- One **row per job**: book title + a set of stage **lenses** that light green as the job
  passes `queued` → `staging` → `processing` → `complete`. `review`/`fix`/`failed` shown
  as a distinct state.
- **Click a row →** tail of the pipeline log (shared `audiobooks.log`). Book-specific
  filtering is best-effort; a shared tail is acceptable.
- Live updates via socket.

## Manual fallback (review / fix)

- When a job lands in `review`/`fix`, surface it on the monitor as "needs attention"; the
  original item stays intact.
- The user enters **manual search terms**; ABS queries Audible/another provider (reuse the
  existing match providers) and/or re-runs the pipeline with the manual hints. The user
  picks the correct result, which then proceeds through `completing` (step 4).

## Open items to resolve during implementation

- Whether the pipeline preserves the `.abs-item-id` marker through to `/complete`
  (else serialization-only correlation).
- Exact ABS internals to call for: deleting an item, triggering a targeted scan of one
  folder, and reading the old item's files (remember the `afterFind` hook moves
  `instance.book` → `instance.media` and deletes `instance.book`, so read `li.media`).
- Whether any signal beyond the `/new` file-drop is needed to trigger the pipeline
  (it auto-picks from `/new`; confirm).
- How the pipeline's per-book stage/state is best read for the monitor (watch dirs vs the
  pipeline's own state DB / `audiobooks.log`).

---

# Auto-fix: automatic multi-file book detection & repair (Epic 13)

The library invariant is **one leaf directory = one book with one audio file** (the
pipeline always outputs a single `.m4b`). A book item whose `audioFiles` array holds
2+ entries is therefore a broken state that should be repaired by sending the book
through the same reprocess pipeline — unattended.

## Detection rule

ABS already scans a multi-audio-file directory into a single book item, so the
filesystem invariant maps 1:1 onto the scanned data — no directory re-walk needed:

```sql
SELECT li.id FROM libraryItems li
JOIN books b ON b.id = li.mediaId
WHERE li.mediaType = 'book' AND json_array_length(b.audioFiles) > 1
```

Verified against the real ABS schema (in-memory DB built with `Database.buildModels()`;
this machine has no production DB — re-check against the live DB on the server box is a
formality, the schema is identical). The detector util (T13.5) uses the equivalent
sequelize form with a `json_array_length` literal on the `books` join.

## Trigger contexts (both feed the same detector)

1. **Post-scan (T13.7):** after a book library scan completes, run a debounced sweep —
   catches broken dirs the moment a scan/import surfaces them. Follows the existing
   `LibraryScanner.postScanHook` pattern (`server/Server.js`), composing with the
   suggestion-refresh hook rather than replacing it.
2. **Background (T13.6):** the `ReprocessManager` tick (every 20s) auto-enqueues when
   the queue is idle — catches pre-existing broken dirs with no scan involved.

## Eligibility / dedup rules (T13.5)

A broken item is **eligible** for auto-enqueue only if ALL hold:

1. `autoFixMultiFileBooks` server setting is ON (default OFF — opt-in, T13.4).
2. The item does not already have a non-terminal job (`queued` or in-pipeline) —
   dedup, so a book is never queued twice. (The sweep fills the queue with every
   eligible book; they drain one at a time.)
3. The item has **< 2 prior failed `auto` jobs** (`triggeredBy='auto'`, T13.3). Two
   strikes → permanently skipped (logged at warn); fix it manually via the item action.
4. The item was **not itself created by a completed `auto` job** (`newLibraryItemId`
   = item id). If an auto-fix "completed" but the result is still broken, re-enqueuing
   would loop forever — skip + warn, needs a human.
5. A `review`/`fix` outcome does NOT park the queue. When a book lands in
   review/fix its output is moved out of the pipeline dirs into `parked/<jobId>`
   (ReprocessManager.parkOutput) and the job is left PARKED awaiting a human —
   it no longer occupies the single pipeline slot, so the queue keeps draining
   past it. Any number of jobs may be parked at once; the sweep still won't
   re-enqueue a parked book (it is non-terminal, so dedup covers it).

Candidates are processed **oldest first (createdAt)**, one at a time (the queue stays
serialized; the sweep enqueues at most one job per invocation).

## Status tracking / observability

Same `ReprocessJob` machine as manual jobs, plus `triggeredBy: 'manual' | 'auto'`
(T13.3) shown as a badge on the `/config/reprocess` monitor (T13.8). Every
enqueue/skip decision is logged via the built-in `Logger`.

## No quarantine move (decision)

The original directory is **not** moved/renamed (no `.fixing` dir): the Epic 11 safety
model copies into the pipeline and keeps the original playable until a confident
result, and re-flagging is already prevented by the job-table dedup above. Moving
files would fight the watcher and add a failure mode for zero benefit.

## Failure semantics

Identical to manual jobs (Epics 11/12): staging/pipeline/apply failures leave the
original item + files intact, the job is marked `failed` with the error recorded, and
handoff leftovers are quarantined to `stale/`. The attempt cap (rule 3) bounds retries.
