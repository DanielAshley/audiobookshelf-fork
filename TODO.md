# TODO — Personal AI-driven Audiobookshelf

This file is the backlog for turning this fork into a personalized, AI-assisted library for a large
(1000+ book) personal collection. Metadata and covers are produced upstream by the **book-processor**
pipeline (`/mnt/hdd1/git/book-processor`); this server must surface that data and **never overwrite it**.

## How to use this file (for the executor agent)

1. Work on **one unchecked `[ ]` item at a time**. Do not batch unrelated items.
2. Before coding, **break the chosen item into smaller subtasks** (read the referenced files, design, implement, test).
3. Implement on the `todo` branch. Keep changes scoped to the one item.
4. **Verify** it (run the relevant tests / start the app / exercise the endpoint) before moving on.
5. Tick the box (`[x]`), then commit with a message referencing the epic + item.
6. Prefer **reusing existing code** (noted file paths below) over writing new subsystems.
7. AI features are **opt-in** and must **degrade gracefully** when Ollama is unreachable — never a hard dependency.
8. Assume a **single primary user**, but keep data keyed per-user where the schema already is.

Epics are roughly ordered by priority/dependency. Epic 4 (Ollama layer) is a prerequisite for Epics 5 and 6.

---

## Epic 1 — Don't overwrite book-processor metadata (finish the fork's core purpose)

Builds on the existing `DISABLE_BUILTIN_METADATA_UPDATER` work.

- [ ] Centralize the flag check into one helper/config module (currently duplicated raw strings in `server/scanner/Scanner.js:17` and `server/scanner/BookScanner.js:981`).
- [ ] Apply the flag to the remaining fetch path in `server/managers/CoverSearchManager.js:136` (`BookFinder.search`).
- [ ] Decide + document behavior of the manual search endpoints in `server/controllers/SearchController.js:96,123,194` under the flag (user-initiated — likely keep, but make the intent explicit).
- [ ] Make `server/scanner/AbsMetadataFileScanner.js` read/respect book-processor fields without overwriting curated values.
- [ ] Promote the flag to a real server setting in `server/objects/settings/ServerSettings.js` with a UI toggle (keep the env var as an override).
- [ ] Update the `CUSTOM_METADATA_UPDATER.md` checklist to reflect what's now done.

## Epic 2 — Prefer embedded / sidecar covers (no remote cover fetching)

book-processor embeds the cover into the MP4 `covr` atom (`book-processor/audiobook_pipeline/metadata_apply.py:61`).

- [ ] On scan, prefer the **embedded cover** (`covr`) or a **`.jpg`/`.png` in the book's folder** as the displayed cover, over any fetched cover (`server/managers/CoverManager.js`, cover logic in `server/scanner/BookScanner.js`).
- [ ] Ensure cover refresh never replaces an embedded/sidecar cover when the flag is on.

## Epic 3 — Metadata display overhaul (research-driven)

- [ ] **Research**: review `/mnt/hdd1/git/book-processor` (`audiobook_pipeline/metadata_apply.py`, `metadata_extract.py`, `metadata_lookup.py`, `process_audiobooks.py`) and enumerate every embedded tag + sidecar field actually written. Observed so far: `title, subtitle, series, series_part, asin, isbn, year/date, publisher, description, narrator, artist, albumartist, album, composer, genre, comment`. Record a field inventory.
- [ ] Map each book-processor field → ABS book metadata field; identify gaps (fields ABS has no native slot for, e.g. `asin`) and decide storage (custom metadata fields).
- [ ] Redesign the item detail view (confirm path under `client/pages/item/`) to prominently surface the fields book-processor provides and de-emphasize unused ones.
- [ ] Verify the scanner ingests those embedded tags on import (`server/scanner/BookScanner.js`, parsers in `server/utils/parsers/`).

## Epic 4 — Ollama integration layer (foundation for AI features)

Hybrid: cached results + a manual "Refresh suggestions" trigger. Mirror book-processor's Ollama env
conventions (`OLLAMA_*`, base URL `http://localhost:11434`). **Prerequisite for Epics 5 & 6.**

- [ ] Add an Ollama client util (`server/utils/ollama.js`): base URL + model from settings/env, timeout, JSON-mode prompt helper, graceful degradation when Ollama is down.
- [ ] Add settings to `server/objects/settings/ServerSettings.js`: enable AI, Ollama URL, model name, refresh cadence.
- [ ] Add a new DB model/table (e.g. `server/models/Suggestion.js`) caching per-user suggestions (owned-next-book AND not-owned purchases) with generated-at timestamp, signal/score, and LLM rationale.
- [ ] Background generation: trigger on library scan / new-book-added and on a periodic interval (reuse task/cron infra in `server/managers/`); add a manual refresh endpoint.

## Epic 5 — AI "Next Book" suggestions (deterministic score + LLM re-rank)

Extends the personalized shelves system (`server/models/LibraryItem.js:338` `getPersonalizedShelves`, served at
`GET /api/libraries/:id/personalized`).

- [ ] Compute a deterministic feature/score per candidate from existing signals:
  - series-next (reuse `getLibraryItemsContinueSeries` in `server/utils/queries/libraryFilters.js`) → strong positive
  - finished prior book in series (`MediaProgress.isFinished`, `server/models/MediaProgress.js`) → positive; a **new book added to a series whose prior book is finished** → trigger/boost
  - **half-abandoned penalty**: `progress` between thresholds (e.g. 0.1–0.85), not finished, not recently active → negative weight (`MediaProgress.progress`, `currentTime`, `hideFromContinueListening`)
- [ ] Feed the top-scored candidates to Ollama to re-rank + produce a one-line "why" per suggestion.
- [ ] Surface as a new shelf (`id: 'ai-suggestions'`) in `getPersonalizedShelves`, reading from the Suggestion cache.
- [ ] Render the shelf + rationale in the client (`client/components/app/BookShelfCategorized.vue`, `client/components/app/BookShelfRow.vue`).

## Epic 6 — "Suggested Purchases" (books you don't own)

Series-gap detection + LLM discovery; stored separately (these are not library items).

- [ ] Series-gap detection: for series where the user finished book N but the library has no N+1, mark N+1 as a purchase suggestion (series sequence logic in `server/utils/queries/seriesFilters.js`).
- [ ] LLM "you might like": prompt Ollama with reading history to propose titles **not** in the library; validate against owned items to avoid duplicates; flag uncertainty (hallucination risk).
- [ ] Persist purchase suggestions in the Suggestion table; add an API endpoint + a dedicated **Suggested Purchases** page/section in the client.
- [ ] (Optional) include outbound search links (Goodreads/Audible search URL) per suggestion — no account integration.

## Epic 7 — Large-library searchability (1000+ books)

- [ ] Audit current search (`server/controllers/SearchController.js`, library search queries, nunicode FTS) for performance + relevance at 1000+ items.
- [ ] Extend search to cover book-processor custom fields (e.g. `asin`, `narrator`, `series`) and add structured filters/sorts useful at scale.
- [ ] Client: improve the search/filter UX for large libraries (faster, more filter facets).

## Epic 8 — Housekeeping / quality (low-level)

- [ ] Add `scripts/README.md` + `requirements.txt` for the Python helpers (mutagen, etc.).
- [ ] Relocate/remove the one-off `scripts/updated_audiobook_metadata.json` sample.
- [ ] Unit tests for the disable-flag behavior (Match All blocked, cover skipped, Quick Match still works) and for the deterministic suggestion scorer.
- [ ] Harden `rebuild.sh` / `scripts/update-to-latest-release.sh` with error handling.
- [ ] Startup log summary reflecting the AI + metadata-updater flags.
