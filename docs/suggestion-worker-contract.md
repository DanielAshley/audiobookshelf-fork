# Suggestion Worker Contract

This document defines the stable contract between Audiobookshelf (ABS) and the Hermes worker for suggestion generation. Once the Hermes worker owns generation, ABS never calls the LLM; instead, it provides a snapshot of its state via `GET /api/suggestions/snapshot` and accepts imported suggestions via `POST /api/suggestions/import`.

## Failure Modes

- **Worker down / unreachable**: ABS's own suggestion cache (populated by the last successful worker import, or by the deterministic cron fallback) keeps serving the 'Suggested Books' shelf. Next-book series-next candidates are still shown (with null rationale if only the deterministic fallback ran); purchase suggestions may be empty or stale — this is expected, not an error.
- **Queue directory unreachable / enqueue write fails**: `enqueueSuggestionWorker` catches and logs the error; the interval cron retries on its next scheduled tick (per `suggestionRefreshHours`); a scan-triggered enqueue is similarly best-effort and non-blocking.
- **Import returns 4xx**: the worker's fault (malformed pack, failed hard-rule validation, etc. — see Import's own Failure Behavior subsection below for exact codes); ABS keeps the previous cache untouched, so the shelf does not go empty just because one import attempt was rejected.

## Snapshot (GET /api/suggestions/snapshot)

Returns a JSON object representing the current user's state needed for suggestion generation. Requires `req.user.isAdminOrUp`.

### Response Schema

```json
{
  "schemaVersion": 1,
  "generatedAt": "2026-09-01T12:34:56.789Z",
  "user": {
    "id": 1,
    "username": "example"
  },
  "owned": [
    {
      "libraryItemId": "1",
      "bookId": "1",
      "title": "Example Book",
      "titleKey": "example book",
      "author": "Example Author",
      "authors": ["Example Author"],
      "narrators": ["Example Narrator"],
      "series": [
        {
          "name": "Example Series",
          "sequence": 1
        }
      ],
      "genres": ["Fiction", "Example"],
      "asin": "B0EXAMPLE",
      "addedAt": "2026-08-01T10:00:00.000Z",
      "duration": 3600
    }
  ],
  "progress": [
    {
      "bookId": "1",
      "libraryItemId": "1",
      "isFinished": true,
      "progress": 1.0,
      "currentTime": 3600,
      "updatedAt": "2026-08-15T14:30:00.000Z"
    }
  ],
  "seriesGaps": [
    {
      "seriesName": "Example Series",
      "lastBookTitle": "Example Book",
      "nextSequence": 2,
      "author": "Example Author"
    }
  ],
  "deterministicNextBook": [
    {
      "libraryItemId": "2",
      "title": "Next Book in Series",
      "author": "Example Author",
      "seriesName": "Example Series",
      "seriesSequence": 2,
      "score": 0.95
    }
  ],
  "suppressions": [
    {
      "action": "dismiss",
      "libraryItemId": "3",
      "asin": "B0SUPPRESSED",
      "titleKey": "suppressed book"
    }
  ],
  "finishedAuthorWeights": [
    {
      "name": "example author",
      "count": 5
    }
  ],
  "recentlyFinished": [
    {
      "title": "Recently Finished Book",
      "author": "Example Author",
      "genres": ["Fiction"],
      "narrators": ["Example Narrator"]
    }
  ],
  "taste": {
    "finishedByGenre": [{ "genre": "Fiction", "count": 3, "lastFinishedAt": "2026-08-15T14:30:00.000Z" }],
    "finishedByAuthor": [{ "name": "example author", "count": 5 }],
    "finishedByNarrator": [{ "name": "Example Narrator", "count": 2 }],
    "dnf": [{ "libraryItemId": "4", "title": "Abandoned Book", "progress": 0.4, "updatedAt": "2026-07-01T10:00:00.000Z" }],
    "recentlyFinished": [{ "title": "Recently Finished Book", "author": "Example Author", "genres": ["Fiction"], "finishedAt": "2026-08-15T14:30:00.000Z" }],
    "recentlyAddedUnread": [{ "libraryItemId": "5", "title": "New Unread Book", "addedAt": "2026-08-20T10:00:00.000Z" }]
  }
}
```

### Field Descriptions

- `schemaVersion`: Integer version of the snapshot format. Currently `1`.
- `generatedAt`: ISO timestamp when the snapshot was generated.
- `user`: The user for whom the snapshot is taken (`id` and `username`).
- `owned`: Array of owned library items (books), capped at 2000 items. Each item includes:
  - `libraryItemId`: ID of the library item.
  - `bookId`: ID of the book.
  - `title`: Book title.
  - `titleKey`: Normalized title key (lowercase, punctuation removed).
  - `author`: Primary author string (first author name).
  - `authors`: Array of author names.
  - `narrators`: Array of narrator names.
  - `series`: Array of series objects (each with `name` and `sequence`).
  - `genres`: Array of genre strings.
  - `asin`: Amazon Standard Identification Number.
  - `addedAt`: ISO timestamp when the item was added to the library.
  - `duration`: Duration in seconds (from book model).
- `progress`: Array of media progress entries for owned books that have any progress (`isFinished` OR `currentTime > 0`). Each entry includes:
  - `bookId`: ID of the book.
  - `libraryItemId`: ID of the library item.
  - `isFinished`: Boolean indicating if the book is finished.
  - `progress`: Fraction of completion (0.0 to 1.0).
  - `currentTime`: Current playback position in seconds.
  - `updatedAt`: ISO timestamp of last progress update.
- `seriesGaps`: Array of detected series gaps (from `detectSeriesGaps`), capped at 30. Each gap includes:
  - `seriesName`: Name of the series.
  - `lastBookTitle`: Title of the last book in the series owned.
  - `nextSequence`: Expected sequence number of the next book.
  - `author`: Author of the series.
- `deterministicNextBook`: Array of deterministic next-book candidates (from `scoreCandidates`), capped at 30. Each candidate includes:
  - `libraryItemId`: ID of the library item.
  - `title`: Book title.
  - `author`: Primary author string.
  - `seriesName`: Series name (if any).
  - `seriesSequence`: Sequence number in series (if any).
  - `score`: Deterministic score (higher is better).
- `suppressions`: Array of suppression records (from `suggestionFeedback`), each including:
  - `action`: Feedback action (`dismiss`, `not-interested`, `already-listened`).
  - `libraryItemId`: ID of the suppressed library item (if applicable).
  - `asin`: ASIN of the suppressed item (if applicable).
  - `titleKey`: Normalized title key of the suppressed item (if applicable).
- `finishedAuthorWeights`: Array of `{ name, count }` for finished authors, sorted by count descending, capped at 20. `name` is lowercased author name.
- `recentlyFinished`: Array of last ~30 finished books (by `mediaProgress.updatedAt` descending), each including:
  - `title`: Book title.
  - `author`: Primary author string.
  - `genres`: Array of genre strings.
  - `narrators`: Array of narrator names.
- `taste`: Object containing user's taste profile with six sub-fields:
  - `finishedByGenre`: Array of `{ genre, count, lastFinishedAt }` for genres from finished books, sorted by count descending, capped at 20.
  - `finishedByAuthor`: Array of `{ name, count }` for finished authors (reuses `finishedAuthorWeights`), sorted by count descending, capped at 20.
  - `finishedByNarrator`: Array of `{ name, count }` for narrators from finished books, sorted by count descending, capped at 20.
  - `dnf`: Array of `{ libraryItemId, title, progress, updatedAt }` for half-abandoned books (progress >0.1 && <0.85 && not recently active in last 30 days), sorted by updatedAt descending, capped at 20.
  - `recentlyFinished`: Compact view of last 10 finished books with `finishedAt` timestamp, each including `{ title, author, genres, finishedAt }`.
  - `recentlyAddedUnread`: Array of `{ libraryItemId, title, addedAt }` for books added in last 14 days with zero progress, sorted by addedAt descending, capped at 20.

## Import (POST /api/suggestions/import)

Accepts a snapshot-generated suggestion set and imports it into ABS's suggestion cache. Requires `req.user.isAdminOrUp`.

### Request

```json
{
  "schemaVersion": 1,
  "userId": "...",
  "nextBook": [
    {
      "libraryItemId": "...",
      "title": "...",
      "author": "...",
      "seriesName": null,
      "seriesSequence": null,
      "score": 0.8,
      "rationale": "..."
    }
  ],
  "purchase": [
    {
      "title": "...",
      "author": "...",
      "seriesName": null,
      "seriesSequence": null,
      "score": 0.7,
      "rationale": "...",
      "coverUrl": null,
      "asin": "B0XXXXX"
    }
  ]
}
```

#### Query Parameters

- `dryRun`: If set to `1` or `true`, performs validation only and returns acceptance/rejection counts without writing to the database.

### Dry-Run Example

```json
// POST /api/suggestions/import?dryRun=1
// body:
{
  "schemaVersion": 1,
  "userId": "1",
  "nextBook": [
    { "libraryItemId": "2", "title": "Next Book in Series", "author": "Example Author", "seriesName": "Example Series", "seriesSequence": 2, "score": 0.8, "rationale": "Continues the example series." }
  ],
  "purchase": [
    { "title": "Example Purchase", "author": "Example Author", "seriesName": null, "seriesSequence": null, "score": 0.7, "rationale": "Matches the example author.", "coverUrl": null, "asin": "B0XXXXX" }
  ]
}
// response:
{
  "dryRun": true,
  "accepted": { "nextBook": 1, "purchase": 1 },
  "rejected": { "nextBook": [], "purchase": [] }
}
```

### Real-Import Example

```json
// POST /api/suggestions/import
// body:
{
  "schemaVersion": 1,
  "userId": "1",
  "nextBook": [
    { "libraryItemId": "2", "title": "Next Book in Series", "author": "Example Author", "seriesName": "Example Series", "seriesSequence": 2, "score": 0.8, "rationale": "Continues the example series." }
  ],
  "purchase": [
    { "title": "Example Purchase", "author": "Example Author", "seriesName": null, "seriesSequence": null, "score": 0.7, "rationale": "Matches the example author.", "coverUrl": null, "asin": "B0XXXXX" }
  ]
}
// response:
{
  "dryRun": false,
  "accepted": { "nextBook": 1, "purchase": 1 },
  "rejected": { "nextBook": [], "purchase": [] }
}
```

### Response

```json
{
  "dryRun": true,
  "accepted": {
    "nextBook": 3,
    "purchase": 2
  },
  "rejected": {
    "nextBook": [
      {
        "libraryItemId": "bad-id",
        "reason": "libraryItemId not found or not a book"
      }
    ],
    "purchase": [
      {
        "title": "...",
        "reason": "missing asin"
      }
    ]
  }
}
```

### Field Descriptions

- `dryRun`: Boolean indicating if the request was a dry run.
- `accepted`: Counts of accepted suggestions by type.
- `rejected`: Arrays of rejected suggestions with identifying field and reason.

#### Next-book Rejection Reasons

- `libraryItemId not found or not a book`: The `libraryItemId` does not exist or is not a book.
- `suppressed`: The item is suppressed via user feedback.

#### Purchase Rejection Reasons

- `missing asin`: The `asin` field is missing or empty after normalization.
- `suppressed`: The item is suppressed via user feedback (by ASIN or title key).

### Failure Behavior

Import is atomic: both `next-book` and `purchase` replacements occur within a single database transaction. If any error occurs during the import, the transaction is rolled back and the suggestion cache remains unchanged.

## Resolve (POST /api/suggestions/resolve)

Resolves a series-gap placeholder or a free-form proposed title/author into a real
Audible US (English) catalog hit, using the same provider search and validation
logic ABS already uses for its own purchase suggestions (`purchaseSuggestionResolver.js`
→ `BookFinder`). This lets the worker research real ASINs without a second HTTP
stack against Audible — provider rate-limits and cookies stay in one place.

### Request

```json
{
  "userId": "...",
  "kind": "gap",
  "query": {
    "seriesName": "Example Series",
    "nextSequence": "3",
    "lastBookTitle": "Example Series Book 2",
    "author": "Example Author"
  }
}
```

`kind: "gap"` — `query` is a `SeriesGap`-shaped object: `{ seriesName, nextSequence, lastBookTitle, author }` (same shape as the snapshot's `seriesGaps[]` entries).

`kind: "search"` — `query` is a free-form proposed title: `{ title, author, seriesName?, seriesSequence?, rationale?, confidence? }`.

### Response

```json
// resolved
{
  "resolved": true,
  "asin": "B0EXAMPLE1",
  "title": "Example Series Book 3",
  "author": "Example Author",
  "seriesName": "Example Series",
  "seriesSequence": "3",
  "coverUrl": "https://...",
  "score": 0.91,
  "rationale": "Next in the Example Series series after \"Example Series Book 2\" (Audible US).",
  "source": "audible"
}
```

```json
// not resolved (no match, or the only match is already owned/suppressed)
{
  "resolved": false,
  "reason": "no Audible US English match, or owned"
}
```

### Failure Behavior

Never invents a title or ASIN — a miss returns `resolved: false`, not a guess. Owned titles/ASINs and current suppressions are rejected even if the provider returns a matching hit (defense in depth; ABS's own import validation is the second layer per the Import section above).

## Authentication

All three endpoints require the requesting user to be an admin (`req.user.isAdminOrUp`). The Hermes worker authenticates using an ABS API key (created via the existing `/api/api-keys` admin endpoint) associated with an admin user. No additional API-key vs admin branching is needed; the existing JWT/API-key authentication resolves the API key to its owning user's `isAdminOrUp` flag.

## Error Codes

- `401`: Not authenticated.
- `403`: Not admin (insufficient permissions).
- `400`: Bad request (unsupported `schemaVersion`, missing required fields, malformed body).
- `404`: User not found (when resolving `userId` query parameter or request body field).
- `500`: Internal server error (unexpected failure during snapshot generation or import).