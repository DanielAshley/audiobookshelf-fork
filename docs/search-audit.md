# Search audit (T7.1)

Documents how the current library search works and identifies concrete improvement
targets for a 1000+ book personal library. Input for **T7.2** (extend fields) and
**T7.3** (new filters/sorts).

---

## Current search architecture

### Entry point

`GET /api/libraries/:id/search?q=<query>&limit=<n>`
→ `LibraryController.search()` (`server/controllers/LibraryController.js:959`)
→ `libraryItemFilters.search()` (`server/utils/queries/libraryFilters.js:181`)
→ `libraryItemsBookFilters.search()` (`server/utils/queries/libraryItemsBookFilters.js:1092`)

### What gets searched

The book search runs **five parallel subqueries** against the DB:

| Category | What is searched | Method |
|---|---|---|
| `book` | `book.title`, `book.subtitle`, `book.asin` (substring), `book.isbn` (substring) | `matchExpression()` LIKE + Op.substring |
| `narrators` | JSON array elements in `books.narrators` | Raw SQL `json_each` + LIKE |
| `tags` | JSON array elements in `books.tags` | Raw SQL `json_each` + LIKE |
| `genres` | JSON array elements in `books.genres` | Raw SQL `json_each` + LIKE |
| `series` | `series.name` | `matchExpression()` LIKE |
| `authors` | `authors.name` | `matchExpression()` LIKE (in `authorFilters.search`) |

Results are returned as `{ book[], narrators[], tags[], genres[], series[], authors[] }`.

### Text matching mechanism — `TextSearchQuery`

`Database.createTextSearchQuery()` (`server/Database.js:845`) creates a `TextSearchQuery`
that wraps the query in a `%query%` LIKE pattern:

- **With nunicode/unaccent support** (production): normalises both the column and the query
  via `unaccent()` so `"Tolkien"` matches `"Tölkien"`. Accent normalisation is checked at
  init time against the query itself.
- **Without unaccent support**: falls back to plain `column LIKE '%query%'` (case-insensitive
  in SQLite).

This is **not** a full-text search index (no FTS5 table) — it's a **full table scan** with a
LIKE expression on each searched column.

### Indexes relevant to search

From `server/models/Book.js:173`:
- `title` (NOCASE collate) — helps ORDER BY title but **not** LIKE '%query%' (leading
  wildcard defeats the B-tree index)
- `publishedYear`, `duration` — sort/filter use; irrelevant to text search

**There are no indexes** that help `%query%` LIKE patterns. SQLite cannot use a B-tree index
for leading-wildcard LIKE. At 1000+ books every text search is a full table scan.

---

## Performance analysis at 1000+ books

### What scales well

- The `json_each` narrator/tag/genre queries run on aggregated flat tables; SQLite handles
  small JSON arrays acceptably.
- `asin` and `isbn` use `Op.substring` (LIKE) — same full-scan issue but these are exact-
  identifier lookups so users rarely search them by partial string.
- Author and series search use their own indexed tables (small row count relative to books).

### Bottlenecks

| Issue | Impact | Root cause |
|---|---|---|
| **Leading-wildcard LIKE on title** | Full table scan on `books` | `%query%` defeats B-tree index |
| **No narrator field search** | Narrators aren't searchable by name in the library-items endpoint (`/api/libraries/:id/items?q=`) — only in the dedicated search endpoint | `narrators` is a JSON column; no index |
| **No language or asin search in library items filter** | Users can't filter/search the book list by language or ASIN | Fields exist on `books` table but absent from `getLibraryItems` filter options |
| **Five separate round-trips** | Each search fires 5+ separate SQL queries sequentially | No UNION or parallel execution |
| **No result ranking** | All matches have equal weight; a title match ranks the same as a tag match | No relevance scoring |

### Fields currently **not** searchable via library-items filter

The book-processor embeds: `narrator`, `asin`, `isbn`, `language`, `series`. Of these:
- `series` — searchable via the `/search` endpoint; also a dedicated filter in library view ✅
- `narrator` — searchable via `/search` endpoint only; not in the library-items `?filter=` param
- `asin`, `isbn` — searchable via `/search` endpoint only; no library-items filter
- `language` — a library-items filter exists (`filter=languages.<lang>`) ✅

---

## Concrete improvement targets (for T7.2 and T7.3)

### T7.2 — Extend search to book-processor custom fields

1. **Narrator search in library-items filter** — add `narrators` as a supported `filter=`
   value in `libraryItemsBookFilters.js`. Currently only works in the `/search` endpoint.
   Already uses `json_each` in search; replicate in filter logic (`getBookWhereQuery`).

2. **ASIN exact-match search** — add `asin` to the `getLibraryItems` filter so users can
   paste an Audible ASIN and jump straight to the book.

3. **Series search in library-items `q=` param** — the search endpoint returns series matches
   but `getLibraryItems?q=` only matches title/subtitle. Extend it to also match books via
   their series name using the existing `bookSeries` join.

### T7.3 — Structured filters and sorts useful at scale

4. **Add `narrator` as a filter facet** in the library sidebar (similar to how `authors` and
   `genres` already have dedicated filter pages). Already a `narrators` filter page exists at
   `/library/:id/narrators` — confirm it works correctly at scale.

5. **Sort by `language`** — currently missing from the sort options; useful for multilingual
   collections.

6. **Filter by `asin` presence** — "only books with an ASIN" filter, useful for confirming
   which books book-processor has matched to Audible.

### Longer-term (not in scope for T7.2/T7.3)

- FTS5 virtual table on `books(title, subtitle, description)` with trigram tokenizer — would
  make LIKE searches O(log n) instead of O(n). Requires a migration and a sync trigger on
  insert/update. High effort but would scale to 10k+ books.
- Relevance scoring — weight title matches above description/tag matches.
- Client-side prefix cache for instant filtering on already-loaded library pages.
