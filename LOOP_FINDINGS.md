# Loop findings log

Append-only log maintained by the todo-loop (see `LOOP_TASK.md` §4 / §4.5).

- After each task, a `### <task-id>` entry records follow-on work, issues, open questions, or risks
  spotted while doing it (`[follow-up]` / `[issue]` / `[question]` / `[risk]`), or `- none`.
- When an epic finishes, a `# Epic N report — <date>` summarizes what was delivered, consolidates the
  findings raised during that epic, and lists any open items for the user.

---

### T11.2 (2026-06-24)
- [follow-up] Whisper/HF model cache (`HF_HOME=/app/state/.cache`) isn't persisted — the `medium` model will re-download on every container recreate. Added **T11.11** to mount `/app/state`.
- [follow-up] Handoff dirs are `chmod 777` for now; tighten to `1001:1001` ownership once the flow is proven (the entrypoint already chowns to PUID/PGID).
- [question] `OLLAMA_MODEL` set to `qwen3.5:9b` (confirmed installed on the box). The home_website book-processor uses `qwen3:8b`, which is NOT installed — confirm the intended pipeline model.
- [note] The ABS service now also mounts `./book-processor-handoff:/book-processor-handoff` (for T11.4). ABS was not recreated this fire, so it'll pick that up on its next `up` (e.g. the epic-end restore).
- [note] Three book-processor watchers now run concurrently (abs-book-processor, home_website-book-processor, book-processor repo's own). Idle is fine; watch host resources if several process at once.

### T11.3 (2026-06-24)
- [note] The `reprocessJobs` table is created by `sequelize.sync({alter:false})` from the model on boot — confirmed (MigrationManager logged "Database is already up to date" because server version 2.35.0 < migration 2.35.2). The `v2.35.2-create-reprocess-jobs-table.js` migration is idempotent parity/future-proofing (runs once the server version exceeds 2.35.1). Same situation as the suggestions table.
- [note] `ReprocessJob` has no Sequelize associations (userId/old/newLibraryItemId are plain UUIDs), matching the Suggestion model — keeps job rows decoupled from library-item deletion (no cascade surprises during the delete+recreate in T11.7); lifecycle is managed explicitly by T11.6/T11.7.

### T11.4 (2026-06-24)
- [note] Verified live (watcher stopped + cleaned up after): `POST /api/items/:id/reprocess` (admin-gated, serialized — 409 if a job is active) copies the whole book folder into `/book-processor-handoff/new/<folder>`, writes a `.abs-item-id` marker (= the item id), and creates a `queued` ReprocessJob. Reuses `LibraryItemController.middleware` (loads `req.libraryItem`, gates `canUpdate`).
- [follow-up] The item's library folder already contained book-processor sidecars (`metadata.json`, `metadata.txt`, `cover.png`, `audiobook_processing_log.txt`) which get copied into `new/`. Since reprocessing exists to FIX wrong metadata, staging should likely strip prior book-processor sidecars so the pipeline re-identifies from scratch and the stale `metadata.json` doesn't bias the run. Added **T11.12**.
- [follow-up] Staging copies synchronously inside the HTTP request — fine for small books, but a multi-GB book will block the request. T11.6 could move staging to the background worker.
- [open] Still need to confirm (open item from T11.1) the pipeline carries `.abs-item-id` through to `complete/` — verifiable once T11.6 runs a real pipeline pass.

### T11.5 (2026-06-24)
- [note] Added a "Re-process Metadata" item to the item-page context menu (`client/pages/item/_id/index.vue`), gated admin + non-podcast + has-tracks. Confirm modal (`MessageConfirmReprocessMetadata`) → `POST /api/items/:id/reprocess` → success toast → `$router.push('/config/reprocess')` (the monitor, T11.8). New strings: ButtonReprocessMetadata, MessageConfirmReprocessMetadata, ToastReprocessQueued/Failed.
- [note] Verified by a successful `nuxt build` (the modified .vue compiles); the enqueue endpoint itself was verified live in T11.4. Could not browser-click in the loop env.
- [interim] The success path routes to `/config/reprocess`, which does not exist until T11.8 — clicking before T11.8 lands would 404. Acceptable mid-epic; T11.8 creates the monitor page (no new task needed).

### T11.6 (2026-06-24)
- [verified] `ReprocessManager` (polls every 20s, started from Server.init) autonomously drove a real job `queued → staging → processing → completing` over a full ~22-min pipeline pass; set `logPath` and captured a `logTail` snapshot on terminal. Done-when met. (Slow because CPU Whisper-medium across windows + Ollama retries.)
- [resolved] Open item from T11.1: the `.abs-item-id` marker **survived** to `complete/Morgan Ranger/Mana Knight/.../.abs-item-id` (= the item id). So T11.7 can correlate the corrected output back to the ABS item via the marker (plus serialization). Correlation approach confirmed.
- [issue] Confirmed: the pipeline logged "Using user-provided sidecar metadata.json as override" and kept the STALE metadata — it did NOT re-identify. This defeats the reprocess purpose, so **T11.12 (strip sidecars on stage) is now a dependency of T11.7** (added).
- [issue — cross-repo, book-processor] Ollama `qwen3.5:9b` "failed to produce usable JSON after all attempts" during AI analysis — almost certainly the same thinking-model empty-response issue fixed in ABS's `ollama.js` (`think:false`). The **book-processor repo's own `llm.py` needs the same `think:false` fix**; otherwise pipeline identification is degraded (it fell back to the sidecar this run). Not an ABS task — flag for the book-processor repo.
- [note] A real reprocess takes ~20+ min on CPU; the monitor (T11.8) should set expectations, and consider a smaller Whisper model (or GPU) for reprocess.

### T11.8 (2026-06-24)
- [note] Added the monitor page `client/pages/config/reprocess.vue` (route `/config/reprocess` — the target T11.5 links to). Lists jobs from `GET /api/reprocess-jobs` (admin) with per-job **stage lenses** (queued/staging/processing/complete; review/fix/failed via the status badge) and click-to-expand **logTail**. Live updates via `SocketAuthority.adminEmitter('reprocess_jobs_updated')` emitted by both `ReprocessManager` (on status change) and the enqueue endpoint; the page subscribes and refetches. Verified: list endpoint returns a seeded job incl. logTail, 401 without auth, page compiles via nuxt build. (Browser click-through not possible in the loop env.)
- [note] T11.5's link target now exists, resolving the interim 404 once this build is deployed.
- [follow-up] The page isn't in the config sidebar nav yet — reachable via URL + the item-page action. Added **T11.13** to add a nav entry for discoverability.

### T11.11 (2026-06-24)
- [note] Mounted `./book-processor-state:/app/state` on abs-book-processor (the image sets `HF_HOME=/app/state/.cache`). Verified persistence by writing a sentinel into `/app/state` and confirming it survived `docker compose up -d --force-recreate`. The faster-whisper `medium` model will download once into this host volume and persist — didn't download the full ~1.5GB model (unnecessary to prove the persistence mechanism the Done-when asks for).
- [follow-up] `book-processor-state` is `chmod 777` for now (same as the handoff dirs) — tighten ownership to 1001:1001 later (tracked alongside the T11.2 permissions follow-up).

### T11.12 (2026-06-24)
- [verified] Staging now strips book-processor sidecars (`metadata.json`, `metadata.txt`, `*processing_log*`) from the copy in `/book-processor-handoff/new/`. Confirmed live: a staged book contained only the `.m4b` + `cover.png` + `.abs-item-id` — no sidecars. This resolves the T11.6 issue where the pipeline used the stale `metadata.json` as an override instead of re-identifying.
- [note] Restricted to book-processor sidecars; ABS's own sidecars (metadata.abs/desc.txt/reader.txt) are intentionally left intact. **T11.7 is now unblocked.**

### T11.7 (2026-06-24)
- [verified] Real end-to-end apply: a job went `processing → completing → complete` autonomously; `applyCompleted` moved the corrected output into the library, detected the same path, rescanned the item in place, drained `complete/`, and set `status=complete` + `newLibraryItemId`. Library item count unchanged (46), no error.
- [deviation/note] For the **same-path** case (corrected metadata maps to the unchanged folder — e.g. an already-correct book), reprocess does an **in-place rescan that keeps the item id + progress** rather than delete+recreate. This is better than the epic's stated "lose progress" model for that case; delete+recreate only runs when the corrected path actually differs.
- [test-gap] The **different-path delete+recreate** branch (old item + folder removed, new item created) is implemented and code-reviewed but was NOT exercised live — the test book (Mana Knight) re-identifies to the same path. T11.10 should add explicit coverage of the different-path branch.
- [issue — cross-repo, dominant] book-processor's Ollama (`qwen3.5:9b`) repeatedly "failed to produce usable JSON" so each LLM step wasted ~7 min on 2 failed retries → a single reprocess took ~27 min (mostly failed retries). This is the SAME thinking-model issue fixed in ABS's `ollama.js` (`think:false`). **Strongly recommend applying `think:false` to the book-processor repo's `llm.py`** — otherwise reprocess is impractically slow. (Identification still succeeded via audnexus online lookup at confidence 1.00 despite the LLM failures.)

### T11.9 (2026-06-24)
- [verified] Backend `POST /api/reprocess-jobs/:id/resolve` (→ complete, removes the review/fix handoff folder) and `/cancel` (→ failed, removes folder); both admin-gated (401 without auth). Confirmed live via seeded review + fix jobs.
- [note] Monitor page gains a manual-fallback panel for review/fix jobs: title/author/provider inputs → existing `/api/search/books` → candidate list → "Apply" calls the existing `/api/items/:id/match` (Quick Match on the OLD item, overrideDetails/cover) then resolves the job; plus "Dismiss" → cancel. Reuses ABS's proven provider search + Quick Match.
- [note] Manual resolution applies provider metadata to the EXISTING item in place (no delete+recreate) and discards the review/fix scratch — the sensible behavior for a book the pipeline couldn't match. Page compiles; the search→apply UI flow itself wasn't browser-tested in the loop env.

### T11.10 (2026-06-24)
- [note] Extracted the reprocess decision logic into a dep-free `server/managers/reprocessLogic.js` (`decideStatus` state machine + `computeApplyPaths` same-path/destination mapping) so it's unit-testable without the heavy manager deps. ReprocessManager now imports them.
- [note] Added `test/server/managers/reprocessManager.test.js` (mocha+chai) covering the state machine (new→staging, empty→processing, complete/review/fix terminals, complete-precedence) and the apply path mapping (destination, same-path true/false incl. trailing-slash, different-path) — the logic whose correctness prevents corrupting/duplicating items. All 10 checks verified via a node:assert harness (mocha needs node_modules).
- [note] Safety tightening: `applyCompleted` failure now drains the `complete/` scratch; `ReprocessController.cleanupHandoff` now also removes the staged `new/` folder (stagedDir) on resolve/cancel. Copy-not-move + new-before-old-delete (from T11.4/T11.7) already keep failures non-destructive; re-runs are gated by the serialize check (409).
- [verified] ABS rebuilt + booted healthy (0 restarts) with the refactor; ReprocessManager started.
- [open] The different-path delete+recreate branch is now unit-covered (path logic) but still hasn't been exercised end-to-end live (test book re-identifies to the same path) — a live different-path run remains the one untested integration path.

### T11.13 (2026-06-24)
- [note] Added a "Re-process Jobs" entry (id `config-reprocess` → `/config/reprocess`) to the admin section of `ConfigSideNav.vue`, so the monitor is reachable from Settings, not only via URL / the item action. Reuses the `HeaderReprocessJobs` string. Verified: nav compiles, ABS rebuilt + healthy.

# Epic 11 report — 2026-06-24

**Delivered (T11.1–T11.13):**
- T11.1 — design/contract doc `docs/reprocess-pipeline.md` (Option 2: delete + recreate).
- T11.2 — `abs-book-processor` compose service + shared `book-processor-handoff` volume.
- T11.3 — `ReprocessJob` model + migration (created via sync on boot).
- T11.4 — `POST /api/items/:id/reprocess` (admin, serialized): copy book into `new/`, stamp `.abs-item-id`, create queued job.
- T11.5 — item-page "Re-process Metadata" action + confirm modal → enqueue → routes to monitor.
- T11.6 — `ReprocessManager` autonomous orchestration (polls handoff dirs, drives status/stage, captures log).
- T11.7 — apply: move corrected output into the library, create new item then delete old (different path) OR rescan in place (same path); fail-safe.
- T11.8 — monitor page `/config/reprocess` + `GET /api/reprocess-jobs` + live socket updates.
- T11.9 — manual fallback for review/fix: provider search + Quick Match apply, resolve/cancel endpoints.
- T11.10 — safety hardening + unit tests (`reprocessLogic` state machine + path mapping).
- T11.11 — persist the Whisper/HF model cache (`/app/state` volume).
- T11.12 — strip stale book-processor sidecars on stage (so the pipeline re-identifies).
- T11.13 — config sidebar nav entry to the monitor.

**Findings raised during the epic:**
- RESOLVED — `.abs-item-id` marker carries through to `complete/` (correlation confirmed, T11.6); stale `metadata.json` override defeated re-identification → fixed by T11.12; same-path apply handled in place (T11.7).
- OPEN — see below.

**Open items for the user:**
1. **(High impact) book-processor `think:false`** — the dominant slowdown: book-processor's own Ollama (`qwen3.5:9b`, a thinking model) repeatedly "fails to produce usable JSON" and burns ~7 min/step on failed retries, so a single reprocess takes ~25–30 min. Apply the same `think:false` fix to the book-processor repo's `llm.py`. (Identification still succeeds via audnexus online lookup, so results are correct — just slow.)
2. **Different-path delete+recreate not yet exercised live** — unit-covered (T11.10), but every test run used an already-correctly-labeled book that re-identifies to the same path (→ in-place). A real mislabeled book (corrected path differs) would exercise the delete-old-folder/create-new-item branch end-to-end.
3. **Permissions** — `book-processor-handoff` and `book-processor-state` are `chmod 777`; tighten to `1001:1001`.
4. **Behavior note** — same-path reprocess does an in-place rescan that PRESERVES the item id + progress (better than the epic's stated "lose progress" model); delete+recreate only when the corrected path differs.
5. **Perf** — Whisper-medium on CPU is slow (~9 min/book); consider a smaller model or GPU. Staging copies synchronously in the request (large books block the HTTP call) — could move to the background worker.

### T12.1 (2026-07-14)
- [note] This session runs on a machine that is NOT the deployment host (no node on PATH, no ABS image/containers, no `/mnt/hdd3` library or `book-processor-handoff`). All verification done via `node:20-bookworm` containers (`npm ci` + mocha + sequelize in-memory harnesses). Runtime/live checks (double-request 409, container rebuild) must be redone on the server box when convenient.
- [follow-up] The one-active-job DB index also protects the future auto-enqueue path (Epic 13, T13.6) — the T13.2 shared service should reuse `createSerializer()` so manual + auto enqueues share one lock.
- [risk] If a legacy DB already holds 2+ active jobs, the index creation is skipped with a warning at boot; those rows must be cancelled via the monitor before the DB-level guarantee takes effect.

### T12.2 (2026-07-15)
- [note] Quarantine dir is `/book-processor-handoff/stale/` — leftovers are moved there timestamped, never deleted. User should occasionally empty it.
- [follow-up] The apply-fail path now quarantines the complete/ output; `cleanupHandoff` (resolve/cancel) still hard-deletes review/fix/complete paths — consider quarantining there too if manual-resolution forensics ever matter.
- none otherwise

### T12.3 (2026-07-15)
- [note] The physical-equality check runs before the copy; the removal guard re-realpaths after the copy. Both fail safe (skip removal / route in-place) when paths can't be resolved.
- none otherwise

### T12.4 (2026-07-15)
- [note] Validation is scoped to the delete+recreate branch (the destructive one). The in-place branch overwrite-copies the same folder before its rescan — a partial tree there can still degrade the existing folder, but findBookDir's ≥1-audio-file gate + the T12.5 staged placement narrow that window.
- none otherwise

### T12.5 (2026-07-15)
- [note] On success the whole complete/<Author> scratch is still drained; if a multi-book author output ever appears (pipeline processes one book per job today), only the active book is placed — the rest is removed with the scratch. Serialization makes this a non-issue now.
- none otherwise

### T12.6 (2026-07-15)
- [question] review/fix jobs block new enqueues until manually resolved/cancelled (existing design). If that ever bites, add an age bound for them too — deliberately NOT done now since they represent "needs human attention".
- none otherwise

### T12.7 (2026-07-15)
- [issue] Upstream ABS bug found & fixed in passing: Watcher.removeIgnoreDir used a single shared timer for its 5s delayed removal — two quick removals left the first path in ignoreDirs forever (a permanent watcher blind spot). Now per-path timers. PodcastManager (single-path user) unaffected.
- none otherwise

### T12.8 (2026-07-15)
- [note] test/server/models/ is a new test dir (first model-level DB test); reuses the in-memory-sqlite bootstrap from LibraryItemController.test.js.
- none otherwise

### T12.9 (2026-07-15)
- none

### T12.10 (2026-07-15)
- [note] Client monitor already renders `queued`/`staging` as distinct lenses, so the new pending-staging window is visible without UI changes.
- [follow-up] T13.2 (shared enqueue service) can now be a thin extraction: the controller body minus req/res is the service.

# Epic 12 report — 2026-07-15

**Delivered (T12.1–T12.10):**
- T12.1 — atomic enqueue: in-process serializer + one-active-job unique partial DB index (boot-ensured).
- T12.2 — mandatory `.abs-item-id` marker before any destructive apply; stale complete/review/fix leftovers quarantined to `stale/` (never deleted).
- T12.3 — physical (dev+ino) path identity routes symlinked/case-insensitive same-folder applies in place; realpath guard blocks old-folder removal when the new tree resolves into it.
- T12.4 — corrected item validated (≥1 audio track, >0 duration) before the original is destroyed; failed validation undoes the half-applied copy.
- T12.5 — apply places only the corrected book dir; shared author folders/sibling books never merged or overwritten; destination collision → fail.
- T12.6 — stuck-job recovery: 3h age bound (queued/staging/processing), 3-attempt bound (completing), handoff quarantined, queue freed.
- T12.7 — watcher quiesced (ignore dirs) during the apply window; fixed upstream Watcher shared-timer bug (per-path delayed-removal timers).
- T12.8 — AI-suggestions shelf hydrates via ONE batched findAll (`getExpandedBooksByIds`) instead of a findByPk per suggestion.
- T12.9 — pipeline-log tail reads only the final 64KB.
- T12.10 — staging moved out of the HTTP request into ReprocessManager.stageJob (enqueue returns immediately).

**Findings raised during the epic:**
- RESOLVED — Watcher removeIgnoreDir shared-timer bug (fixed in T12.7); enqueue-time double-staging race (T12.1+T12.10: no fs work in the request at all).
- OPEN — review/fix jobs still gate the queue until a human resolves/cancels (by design; add an age bound if it ever bites).
- OPEN — `cleanupHandoff` (resolve/cancel) still hard-deletes rather than quarantines.

**Open items for the user:**
1. **This machine is NOT the deployment host** (no node, no ABS image/containers, no /mnt/hdd3 library, no book-processor-handoff). All Epic 12 verification ran as containerized unit/DB tests (full suite 418 passing). On the server box: rebuild the ABS image, `docker compose up -d`, and sanity-check one manual reprocess end-to-end (also exercises the new background staging + double-click 409).
2. The stack could not be "restored at epic end" here for the same reason — nothing was taken down; the deployment is untouched.

### T13.1 (2026-07-15)
- [note] Detection is DB-level (json_array_length on books.audioFiles > 1), not a directory walk — ABS already folds a multi-file dir into one book item at scan time, so the invariant maps 1:1.
- none otherwise

### T13.2 (2026-07-15)
- [note] The T12.1 "two near-simultaneous enqueues" acceptance check is now a permanent unit test (reprocessService.test.js) instead of a live-only check.
- none otherwise

### T13.3 (2026-07-15)
- [note] Decision: userId remains NOT NULL; auto jobs will be attributed to the root user (avoids a SQLite NOT-NULL table rebuild). T13.6 must look up the root user at enqueue time.
- none otherwise

### T13.4 (2026-07-15)
- none

### T13.5 (2026-07-15)
- none

### T13.6 (2026-07-15)
- [note] Auto jobs are attributed to the root user; the monitor's per-job user display will show root for auto fixes (the T13.8 badge makes the distinction visible).
- [risk] The idle sweep runs the detector every ≥2 min while enabled; on very large libraries the json_array_length scan is a books full-table scan — acceptable at 1000+ books, revisit only if it ever shows in profiles.

### T13.7 (2026-07-15)
- none

### T13.8 (2026-07-15)
- none

# Epic 13 report — 2026-07-15

**Delivered (T13.1–T13.8):**
- T13.1 — design: detection rule (json_array_length > 1), two trigger contexts, 5 eligibility rules, no-quarantine decision (docs/reprocess-pipeline.md § Auto-fix).
- T13.2 — shared enqueue service (`reprocessService.enqueueReprocessJob`) used by both HTTP and the sweep; controller is a thin mapper.
- T13.3 — `triggeredBy` ('manual'|'auto') on ReprocessJob: model + v2.35.3 migration + boot-time column ensure (fork version pinning bypasses migrations).
- T13.4 — `autoFixMultiFileBooks` server setting (default OFF) + config UI toggle.
- T13.5 — `brokenBookDetector`: eligibility rules (2-strike auto-failure cap, created-by-auto-still-broken skip) + oldest-first detection query.
- T13.6 — `ReprocessManager.maybeAutoEnqueue()`: idle-queue sweep (2-min throttle), root-user attribution, full logging.
- T13.7 — post-scan hook composes suggestion refresh + immediate sweep request.
- T13.8 — blue `auto` badge on the jobs monitor.

**How the goal's Part 1 flow maps to code:** detect (T13.5 query, fed by scan hook T13.7 + background tick T13.6) → send through book-processor (T13.2 service → T12.10 background staging → existing pipeline watch) → status tracked (ReprocessJob + monitor) → on success new corrected dir created, old dir + item removed, server rescans new location (Epic 11 apply, hardened by Epic 12) → failures leave the original intact, quarantine outputs, cap retries.

**Open items for the user:**
1. **Runtime verification on the server box** (this machine has no deployment): rebuild the ABS image + client (`docker compose build && up -d`), enable "Auto-fix multi-file books" in Settings, drop a 2-file book dir into the library, scan — expect an `auto` job to appear on /config/reprocess within ~20s of the scan and the book to come back as a single-file item. All logic is unit/DB-test covered (full suite 447 passing) but no live pipeline run happened here.
2. The auto sweep is OFF by default — nothing changes until the toggle is enabled.
3. Auto jobs are attributed to the root user (userId stays NOT NULL); the badge distinguishes them.
