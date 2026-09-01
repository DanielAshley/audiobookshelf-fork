# Next-book suggestion scoring (SUG-01)

Pure scorer: `server/utils/suggestionScorer.js`. Wired from `SuggestionController.scoreCandidates()`.

Weights (raw, then clamped to `[0, 1]` after merge):

| Signal | Weight | Source |
|---|---|---|
| series-next | +0.80 | next unread volume in a progressed series |
| finished-prior | +0.50 | immediately preceding book is finished |
| new-book (series) | +0.20 | candidate added within `recentMs` (30d) |
| half-abandoned | −0.40 | series-next only: progress 10–85%, not recently active |
| author back-catalog | +0.45 | unread owned book by an author the user has finished |
| genre neighbor | +0.30 | unread owned book sharing a genre of a book finished in the last 90 days (cap 3/genre) |

Merge: series-next first, then author (excluding series-next ids), then genre (excluding both). Deduped by `libraryItemId` (keep highest). Series-next always outranks author/genre.

Author/genre skip finished books, recently-active in-progress (30d), and stale half-abandoned unless touched in the last 7 days.
