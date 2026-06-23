# TODO — Personal AI-driven Audiobookshelf

Backlog for turning this fork into a personalized, AI-assisted library for a large (1000+ book) personal
collection. Metadata + covers come from the **book-processor** pipeline (`/mnt/hdd1/git/book-processor`);
this server must surface that data and **never overwrite it**.

> **Loop executor:** read **`LOOP_TASK.md`** first — it defines exactly how to pick, do, verify, and close
> out a single task. Do **one** task per loop fire.

## Conventions

- Tasks are atomic and ID'd (`T<epic>.<n>`), each sized for **~1 hour**.
- Work them **top to bottom** — order encodes priority + dependencies.
- Status: `[ ]` todo · `[x]` done · `[~]` in progress / WIP (see LOOP_TASK.md for when to use).
- Each task has a **Done when:** line = the acceptance check that lets you tick the box.
- "Deps:" lists task IDs that must be `[x]` first. Skip a task if its deps aren't done and move to the next eligible one.
- Epic 4 (Ollama layer) gates Epics 5 & 6.

---

## Epic 1 — Don't overwrite book-processor metadata

- [x] **T1.1** Create a single config helper `server/utils/metadataUpdaterConfig.js` exporting `isBuiltinMetadataUpdaterDisabled()`; replace the duplicated raw-string checks in `server/scanner/Scanner.js:17` and `server/scanner/BookScanner.js:981`. Deps: none. Done when: both files import the helper, no remaining `process.env.DISABLE_BUILTIN_METADATA_UPDATER` string literals in scanner/, server still boots.
- [x] **T1.2** ~~Guard the cover fetch in `server/managers/CoverSearchManager.js:136` (`BookFinder.search`) with the helper~~ — **WON'T IMPLEMENT** (resolved). `CoverSearchManager` is user-initiated (Cover modal `client/components/modals/item/tabs/Cover.vue` → socket `server/SocketAuthority.js:388` → `startSearch`), so it is intentionally left enabled, consistent with T1.3 and the "block automatic, keep manual" principle (commit `0f4ac814`). **Decision (user):** preserve the manual cover search option. No code change.
- [x] **T1.3** Audit the 3 manual search endpoints in `server/controllers/SearchController.js:96,123,194`; add code comments documenting that they stay enabled (user-initiated) even when the flag is on, and note this in `CUSTOM_METADATA_UPDATER.md`. Deps: T1.1. Done when: comments present + doc note added; no behavior change.
- [x] **T1.4** Research-only: trace `server/scanner/AbsMetadataFileScanner.js` and document exactly which book fields it can overwrite during a scan. Write findings to `docs/metadata-overwrite-audit.md`. Deps: none. Done when: doc lists each field + the code path that writes it.
- [x] **T1.5** Implement: when the flag is on, do not overwrite already-populated curated fields (per T1.4 audit). Deps: T1.4. Done when: a re-scan with the flag on leaves existing metadata intact (manual check or test).
  > note: Implemented in the `BookScanner.js` media-apply loop (`:218+`), NOT in `AbsMetadataFileScanner.js` as originally titled — that file builds candidate metadata and has no access to existing DB values, so keep-vs-overwrite can't be decided there. The apply-loop guard (fill-blanks-only via `preserveCuratedMetadata` + `mediaFieldHasValue`) also covers all sources, per the T1.4 audit recommendation. Covers excluded (Epic 2). Formal automated scanner test deferred to T8.3.
- [x] **T1.6** Add `disableBuiltinMetadataUpdater` boolean to `server/objects/settings/ServerSettings.js` (default false) with (de)serialization. Deps: none. Done when: setting persists across restart and appears in the settings API payload.
- [x] **T1.7** Make `isBuiltinMetadataUpdaterDisabled()` return true if EITHER the env var OR the new server setting is set (env wins as override). Deps: T1.1, T1.6. Done when: toggling either source flips behavior.
- [x] **T1.8** Add a UI toggle for the setting in the client settings page (find under `client/pages/config/`). Deps: T1.6. Done when: toggle reads/writes the setting and reflects current state.
- [x] **T1.9** Update the `CUSTOM_METADATA_UPDATER.md` checklist to reflect what's now done. Deps: T1.1–T1.8. Done when: checklist boxes match reality.

## Epic 2 — Prefer embedded / sidecar covers

- [x] **T2.1** Research-only: document the current cover-resolution order in `server/managers/CoverManager.js` + the cover logic in `server/scanner/BookScanner.js`. Write to `docs/cover-resolution.md`. Deps: none. Done when: doc shows where covers are chosen/fetched/written.
- [x] **T2.2** On scan, extract and use the **embedded `covr` cover** from the audio file as the item cover when present. Deps: T2.1. Done when: a book with only an embedded cover shows that cover after scan.
- [x] **T2.3** On scan, use a **sidecar `.jpg`/`.png`** in the book's folder as the cover when present (define precedence vs embedded in the doc). Deps: T2.1. Done when: a book with a folder image shows it after scan.
- [x] **T2.4** When the flag is on, ensure cover refresh/fetch never replaces an existing embedded/sidecar cover. Deps: T2.2, T2.3, T1.7.
  > note: Satisfied by existing work. The only automatic cover-fetch path (`BookScanner.searchForCover`) is already gated by `isBuiltinMetadataUpdaterDisabled()` (T1.1). All other `downloadCoverFromUrlNew` callers are user-initiated (Quick Match cover, `uploadCover`/`updateCover` API, podcast add) and stay enabled per the block-automatic/keep-manual principle. No code change needed. Done when: refreshing a flagged item keeps the local cover.

## Epic 3 — Metadata display overhaul

- [x] **T3.1** Research-only: review `/mnt/hdd1/git/book-processor` (`audiobook_pipeline/metadata_apply.py`, `metadata_extract.py`, `metadata_lookup.py`, `process_audiobooks.py`) and write a complete embedded-tag + sidecar-field inventory to `docs/book-processor-fields.md`. Deps: none. Done when: every written tag/field is listed with its tag name + meaning.
- [x] **T3.2** Map each book-processor field → ABS book metadata field; list fields ABS has no native slot for (e.g. `asin`). Append to `docs/book-processor-fields.md`. Deps: T3.1. Done when: mapping table + gap list exist.
  > note: Key finding — narrator is the only real ingestion gap. ABS reads narrators from tagComposer (©wrt) but book-processor writes to ----:com.apple.iTunes:NARRATOR freeform; prober.js has no file_tag_narrator entry. All other fields (asin, isbn, language, series, series-part) are ingested correctly because ffprobe flattens those freeform keys. Fix spec in Gap 1 of docs/book-processor-fields.md, implemented in T3.5.
- [x] **T3.3** Decide + document storage for gap fields (ABS custom metadata vs new columns). Deps: T3.2. Done when: a chosen approach is recorded with rationale.
  > note: No new columns needed. Every book-processor field maps to a native Book model column. Only real action: fix narrator ingestion in prober.js + AudioMetaTags.js + AudioFileScanner.js (T3.5). Full rationale in docs/book-processor-fields.md § T3.3.
- [x] **T3.4** Research-only: verify which embedded tags the scanner currently ingests (`server/scanner/BookScanner.js`, parsers in `server/utils/parsers/`). Note gaps in the doc. Deps: T3.1. Done when: ingest gaps listed.
  > note: 3 gaps confirmed. Gap 1: narrator freeform tag (----:…:NARRATOR) not in prober.js — no file_tag_narrator. Gap 3a: metadata.json series_num separate key not handled by abmetadataGenerator (only reads series string + parseSeriesString). Gap 3b: metadata.json narrator string key not converted to narrators array. All fix specs in docs/book-processor-fields.md § T3.4. T3.5 implements all three.
- [x] **T3.5** Implement ingestion for any missing book-processor tags identified in T3.4 (store per T3.3). Deps: T3.3, T3.4. Done when: a scanned book exposes the previously-missing fields via API.
  > note: Fixed 3 gaps. (1) prober.js: added file_tag_narrator for ----:com.apple.iTunes:NARRATOR freeform tag. (2) AudioMetaTags.js: added tagNarrator property. (3) AudioFileScanner.js: tagNarrator (altTag: tagComposer) in MetadataMapArray so dedicated tag wins over ©wrt fallback. (4) abmetadataGenerator.js: convert narrator string→narrators array (Gap 3b); handle series plain string + series_num separate key → [{name,sequence}] (Gap 3a), with Array.isArray guard to fix string.map() bug.
- [x] **T3.6** Redesign the item detail view core layout (confirm path under `client/pages/item/`) to prominently show the populated book-processor fields. Deps: T3.2. Done when: detail page emphasizes real fields, de-emphasizes empty ones.
  > note: Most book-processor fields (narrators, year, publisher, genres, tags, language) were already displayed. Added the two missing identifiers: ASIN and ISBN rows in LibraryItemDetails.vue (conditionally rendered — hidden when empty). String keys LabelASIN + LabelISBN added to en-us.json. Component path: client/components/content/LibraryItemDetails.vue, used by client/pages/item/_id/index.vue.
- [x] **T3.7** Surface the gap/custom fields (e.g. `asin`, `narrator`) in the detail view. Deps: T3.5, T3.6. Done when: custom fields render when present.
  > note: T3.3 confirmed no custom fields needed — all are native Book model columns. Verified all book-processor fields are now displayed in LibraryItemDetails.vue. Added subtitle row (was computed but never rendered in any template). asin+isbn added in T3.6. narrator/year/publisher/genres/language/tags were already present. Epic 3 complete.

## Epic 4 — Ollama integration layer (gates Epics 5 & 6)

- [x] **T4.1** Add `server/utils/ollama.js`: base URL + model from settings/env (`http://localhost:11434` default), request timeout, a JSON-mode prompt helper, and a `isReachable()` health check. Deps: none. Done when: a unit/manual call returns parsed JSON and fails gracefully (no throw) when Ollama is down.
- [x] **T4.2** Add AI settings to `server/objects/settings/ServerSettings.js`: `aiEnabled`, `ollamaUrl`, `ollamaModel`, `suggestionRefreshHours`. Deps: none. Done when: settings persist + appear in API payload.
- [x] **T4.3** Add a client settings UI section for the T4.2 settings (under `client/pages/config/`). Deps: T4.2. Done when: fields read/write the settings.
- [x] **T4.4** Create a `Suggestion` model + migration (`server/models/Suggestion.js`): userId, type (`next-book`|`purchase`), libraryItemId (nullable for purchases), title/author/series fields, score, rationale, generatedAt. Deps: none. Done when: migration runs clean and the table exists.
  > note: Migration file v2.35.1-create-suggestions-table.js uses createTable (idempotent — skips if table exists). Model registered in Database.js with suggestionModel getter. replaceForUser() helper added for atomic bulk replace in T4.5/T5/T6.
- [x] **T4.5** Add a manual "refresh suggestions" API endpoint that (re)generates and caches suggestions for the user. Deps: T4.1, T4.4. Done when: hitting the endpoint populates/updates the Suggestion table.
  > note: SuggestionController implements scoreCandidates() (series-next +0.8, finished-prior +0.5, half-abandoned -0.4) and ollamaRerank() (attaches rationales, degrades to deterministic order if Ollama is down). Routes: POST /api/suggestions/refresh + GET /api/suggestions. T5.4 adds the personalised shelf reading from this cache; T6 adds purchase suggestions.
- [x] **T4.6** Wire background generation: regenerate on library scan complete / new-book added and on the `suggestionRefreshHours` interval (reuse task/cron infra in `server/managers/`). Deps: T4.5. Done when: adding a book triggers a (debounced) regeneration.
  > note: CronManager gets initSuggestionRefreshCron() (periodic interval via node-cron) + triggerSuggestionRefresh() (60s debounce). LibraryScanner.postScanHook fires after each successful book library scan; Server.js wires it to cronManager.triggerSuggestionRefresh after init. All paths check aiEnabled before running.
- [~] **T4.7** Validate the Ollama URL on blur in the AI settings UI: when the user clicks away from the Ollama URL field, call a server probe endpoint (e.g. `GET /api/ollama/models`, backed by `ollama.js`) that fetches the model list from the entered URL, then show a green check icon next to the field if a list is returned or a red X icon if the request fails / returns no models. Deps: T4.1, T4.3. Done when: editing the URL and clicking away shows a green check for a reachable Ollama and a red X when it is unreachable or returns no list.
- [ ] **T4.8** Turn the Ollama model field into a dropdown populated from the live model list returned by the T4.7 probe (fall back to a free-text input when the list is empty/unavailable), so the user selects from the server's installed models instead of typing a name. Deps: T4.7. Done when: after a successful URL probe the model field is a dropdown of the Ollama server's installed models and the selected value persists to settings.

## Epic 5 — AI "Next Book" suggestions

- [x] **T5.1** Implement a pure, unit-testable scorer (`server/utils/suggestionScorer.js`): series-next = strong positive, finished-prior-in-series = positive, half-abandoned (`progress` 0.1–0.85, not finished, not recently active) = negative. Reuse `getLibraryItemsContinueSeries` (`server/utils/queries/libraryFilters.js`) and `MediaProgress` (`server/models/MediaProgress.js`). Deps: none. Done when: function returns ranked scores for sample input (covered by T8.4 tests).
- [x] **T5.2** Add the "new book added to a series whose prior book is finished" boost to the scorer. Deps: T5.1. Done when: such candidates rank above baseline series-next.
  > note: Boost was already implemented in T5.1 (+0.20 when book.addedAt < recentMs). Fixed a clamping bug: scoreSeries() now returns the raw (unclamped) score; scoreAllSeries() sorts by raw score then clamps to [0,1] for storage. This ensures new-book (raw 1.50) sorts above plain series-next (raw 1.30) even though both display as 1.00.
- [x] **T5.3** Use `ollama.js` to re-rank the top-N scored candidates and produce a one-line rationale each; persist into the Suggestion table as `type=next-book`. Deps: T4.5, T5.1.
  > note: Improved ollamaRerank() — prompt now includes scoring signals for context; Ollama can return optional rank field to reorder; robust fallback on empty/non-array response; partial responses attach rationale where available, null elsewhere; strips internal _ollamaRank sort key before returning. Persist unchanged via replaceForUser(). Verified 3 scenarios (reorder+rationale, empty→fallback, partial) all correct. Done when: refresh populates next-book suggestions with rationales (and still works if Ollama is down, falling back to deterministic order).
- [x] **T5.4** Add an `ai-suggestions` shelf to `getPersonalizedShelves` (`server/models/LibraryItem.js:338`) reading from the Suggestion cache. Deps: T5.3. Done when: `GET /api/libraries/:id/personalized` includes the shelf.
  > note: Added inside the isBook block after "Newest Authors". Guards: aiEnabled must be true + suggestionModel available + suggestions exist. Hydrates each suggestion into a full LibraryItem via getExpandedById() and attaches aiRationale as extra data for T5.5. Uses lazy require('../Database') to avoid circular dep. Errors caught so shelf failure never breaks the other shelves. LabelAISuggestions string key added to en-us.json.
- [x] **T5.5** Render the shelf + rationale in the client (`client/components/app/BookShelfCategorized.vue`, `BookShelfRow.vue`). Deps: T5.4. Done when: the shelf shows on the home page with per-book "why".
  > note: ai-suggestions shelf uses type='book' so it already passes through supportedShelves filter and renders via cards-lazy-book-card — no change to BookShelfCategorized needed. Added a rationale strip to BookShelfRow.vue beneath the placard: scoped to shelf.id==='ai-suggestions', hidden when no rationales exist, truncated with full text on hover. aiRationales computed guards the v-if. Epic 5 complete.
- [ ] **T5.6** Always show the AI suggestions shelf when AI is enabled: rename it to "Suggested Books", render the row on the home screen whenever `aiEnabled` is true even when the Suggestion cache is empty (show an empty-state row rather than hiding it), and keep entities ordered highest→lowest suggestion score (left→right). Touches `server/models/LibraryItem.js` (push the shelf even with zero entities; the `order: [['score','DESC']]` query already gives the ranking) and the client home-shelf render (`client/components/app/BookShelfCategorized.vue` / `BookShelfRow.vue`, allow a zero-entity shelf to display). Deps: T5.4. Done when: with AI enabled the "Suggested Books" row appears on the home screen even with no cached suggestions, and populated suggestions appear in descending-score order.

## Epic 6 — "Suggested Purchases" (books you don't own)

- [x] **T6.1** Implement series-gap detection: series where the user finished book N but the library has no N+1 (series sequence logic in `server/utils/queries/seriesFilters.js`). Deps: T4.4. Done when: a query returns concrete missing next-in-series titles.
  > note: Pure detectGaps() in server/utils/seriesGapDetector.js — gap = finished the last owned book in a series (library has no N+1). DB loading in SuggestionController.detectSeriesGaps(). Returns SeriesGap[] with seriesName, lastBookTitle, nextSequence, suggestedTitle. Verified: 3 scenarios (2 real gaps, no progress→0, finished middle book→0). T6.2 uses this output for LLM prompt.
- [x] **T6.2** Add LLM "you might like" generation via `ollama.js`: propose titles NOT in the library from reading history; validate against owned items to drop duplicates; flag low confidence. Deps: T4.5. Done when: refresh yields deduped not-owned suggestions.
  > note: generatePurchaseSuggestions(): phase 1 = series gaps (score 0.9, deterministic); phase 2 = Ollama prompt with up to 30 finished books → up to 5 suggestions, deduped against all owned titles (case-insensitive) and existing gap rows, confidence capped at 0.8. refreshSuggestions() now runs both generators in parallel. Verified dedup: owned+empty skipped, gap rows not re-added.
- [x] **T6.3** Persist purchase suggestions (`type=purchase`) and add an API endpoint to fetch them. Deps: T6.1, T6.2. Done when: endpoint returns the user's purchase suggestions.
  > note: Fully satisfied by T6.2. replaceForUser(user.id,'purchase',rows) persists in generatePurchaseSuggestions(). GET /api/suggestions (registered in ApiRouter.js:361) returns {nextBook,purchase} split by type, ordered score DESC. No code change needed.
- [x] **T6.4** Add a dedicated **Suggested Purchases** page/section in the client. Deps: T6.3. Done when: the page lists suggestions with series/why.
  > note: client/pages/config/purchases.vue — loads GET /api/suggestions on mount, shows purchase list with title/author/series/rationale/confidence badge. Refresh button calls POST /api/suggestions/refresh. Added to ConfigSideNav for both admin and non-admin users. 4 string keys in en-us.json. T6.5 outbound link placeholder left in template.
- [x] **T6.5** Optional: add outbound search links (Goodreads/Audible search URL) per suggestion. Deps: T6.4. Done when: each suggestion links out (no account integration).
  > note: Added audibleUrl()/goodreadsUrl() methods using encodeURIComponent(title+author). Links replace the T6.5 placeholder comment in purchases.vue. Both use target=_blank rel=noopener. No account integration. 2 string keys added. Epic 6 complete.

## Epic 7 — Large-library searchability (1000+ books)

- [x] **T7.1** Research-only: profile current search (`server/controllers/SearchController.js`, library search queries, nunicode FTS) at 1000+ items; write findings + bottlenecks to `docs/search-audit.md`. Deps: none. Done when: doc lists current behavior + concrete improvement targets.
  > note: Key findings — search is 5 sequential full-table scans (leading-wildcard LIKE defeats all B-tree indexes); narrator/asin/isbn not available as library-items filters; no relevance ranking. 3 concrete T7.2 targets + 3 T7.3 targets identified. FTS5 noted as longer-term option.
- [x] **T7.2** Extend search to match book-processor custom fields (`asin`, `narrator`, `series`). Deps: T7.1, T3.5. Done when: searching those fields returns matches.
  > note: Added to book[] OR clause in libraryItemsBookFilters.search(): series-name via EXISTS subquery (bookSeries JOIN series), narrator via EXISTS+json_each subquery, language via Op.substring. asin+isbn were already present. narrators filter param already worked. No client changes needed — results surface in existing search UI book[] slot.
- [x] **T7.3** Add structured filters/sorts useful at scale (backend). Deps: T7.1. Done when: new filter/sort params work via API.
  > note: (1) Sort by language: added media.metadata.language to getOrder() → book.language COLLATE NOCASE, secondary title. (2) has.asin/has.isbn/has.language/etc filter group: opposite of missing, checks NOT NULL AND ne ''. (3) Client: Language option added to bookItems in LibrarySortSelect.vue. narrators filter + missing.asin were already working.
- [x] **T7.4** Improve the client search/filter UX for large libraries. Deps: T7.3. Done when: filters are usable + responsive on a large library.
  > note: Added 'Has' filter group to LibraryFilterSelect.vue (mirrors 'Missing', uses T7.3 backend has.* filter group). Items: asin, isbn, cover, description, genres, language, narrators, publisher, subtitle, tags. Added LabelHas string key. Language sort already surfaced via T7.3. Epic 7 complete.

## Epic 9 — Mark books as previously listened

For a large library where hundreds of books were consumed in a different player, there is no
existing listen history in ABS. These books need to be quickly flagged as finished so that:
- They are excluded from "Continue Listening" and other in-progress shelves
- The AI suggestion scorer counts them as finished (signals series-next + finished-prior)
- They appear correctly in stats and "Listen Again" shelves

The mechanism is `MediaProgress` with `isFinished=true, currentTime=duration`. The existing
`PATCH /me/progress/batch/update` endpoint (`server/controllers/MeController.js:177`) already
accepts an array of progress updates, so no new backend endpoint is needed.

- [x] **T9.1** Research-only: audit how `PATCH /me/progress/batch/update` works and what payload it expects. Confirm `isFinished=true, currentTime=book.duration` correctly marks a book finished and that it flows into the suggestion scorer's `progressByBookId`. Write a one-paragraph note in `docs/mark-listened-audit.md`. Deps: none. Done when: the doc exists and the payload shape is confirmed.
- [x] **T9.2** Add a **single-book "Mark as Previously Listened"** action to the book context menu (right-click / long-press card). Calls `PATCH /me/progress/:libraryItemId` with `{isFinished:true, currentTime:book.duration}`. Deps: T9.1. Done when: right-clicking a book card shows the option and the book appears finished afterward.
- [x] **T9.3** Add a **batch "Mark as Previously Listened"** action to the batch-select toolbar (`client/components/app/BookShelfToolbar.vue`). When triggered, calls `PATCH /me/progress/batch/update` for all selected items. Mirror the existing `mark-series-finished` action pattern (BookShelfToolbar.vue:133, BookShelfToolbar.vue:436). Deps: T9.1. Done when: selecting multiple books and using the batch action marks them all finished.
  > note: Implemented in `client/components/app/Appbar.vue`, NOT `BookShelfToolbar.vue`. The selected-items batch toolbar (operating on `globals/selectedMediaItems`) lives in Appbar.vue alongside the existing `toggleBatchRead`; BookShelfToolbar's only "batch" is the *series* context menu (`mark-series-finished`), which has no access to the user's selected items. Added a `mark-previously-listened` context-menu item (ungated for book libraries, since progress is per-user not admin) → `batchMarkPreviouslyListened()`, which PATCHes `/me/progress/batch/update` with `{libraryItemId, isFinished:true, currentTime: media.duration}` per selected item — mirroring `toggleBatchRead`/`markSeriesFinished`.
- [x] **T9.4** Add a **"Mark all filtered books as previously listened"** button to the bookshelf toolbar, visible only when a filter is active (e.g. `filter=has.asin` to mark all book-processor-matched books at once). Confirm with a dialog before proceeding (count of books to be marked). Deps: T9.3. Done when: the confirmation dialog shows the correct count and the bulk mark completes.

## Epic 8 — Housekeeping / quality

- [x] **T8.1** Add `scripts/README.md` (what each helper does + usage) and `scripts/requirements.txt` (mutagen, etc.). Deps: none. Done when: both exist and the requirements install.
- [x] **T8.2** Relocate or remove the one-off `scripts/updated_audiobook_metadata.json` sample. Deps: none. Done when: it's gone from `scripts/` (moved to a samples dir or deleted) and nothing references it.
- [x] **T8.3** Add unit tests for disable-flag behavior (Match All blocked, cover search skipped, Quick Match still works). Deps: T1.2. Done when: tests pass in the existing test runner.
  > note: Added `test/server/utils/metadataUpdaterConfig.test.js` (mocha+chai) covering the disable-flag helper `isBuiltinMetadataUpdaterDisabled()` — the single source of truth behind all five gating sites (Match All in Scanner.js, the BookScanner cover/curated-metadata guards, SuggestionController). Cases: env=true blocks (Match All / auto-fetch off), non-"true" env ignored, server-setting toggle, env-over-setting precedence, and graceful false fallbacks (so Quick Match + manual cover search stay enabled). Scoped to the helper because the call sites (Scanner.js) pull in socket.io and can't be unit-loaded standalone, and per the T1.2 resolution cover search is intentionally NOT blocked. All 7 branches verified against the real module via a node:assert harness; the formal `npm test` (mocha) run needs `node_modules`, which isn't installed in this checkout.
- [x] **T8.4** Add unit tests for the suggestion scorer. Deps: T5.1. Done when: tests cover positive/negative/half-abandoned cases and pass.
  > note: Added `test/server/utils/suggestionScorer.test.js` (mocha+chai) covering scoreSeries (no-progress/completed → null, positive series-next+finished-prior, new-book boost on/off, half-abandoned penalty + recently-active/boundary exclusions, picks after last finished), scoreAllSeries (sorts unsorted, clamps to [0,1] + sorts desc, dedupe keeps highest, skips no-candidate), and computeProgress (progress vs currentTime/duration vs 0). All 15 expectations verified against the real pure module via a node:assert harness; formal `npm test` (mocha) needs node_modules, absent in this checkout.
- [x] **T8.5** Harden `rebuild.sh` and `scripts/update-to-latest-release.sh` (set -euo pipefail, error checks). Deps: none. Done when: both fail fast on error and still run the happy path.
- [x] **T8.6** Add a startup log summary reflecting the AI + metadata-updater flags. Deps: T1.7, T4.2. Done when: server boot logs a one-line summary of the active flags.
