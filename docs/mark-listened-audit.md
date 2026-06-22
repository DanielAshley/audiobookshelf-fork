# T9.1 — Audit: `PATCH /me/progress/batch/update` for "Mark as Previously Listened"

**Conclusion:** the existing batch endpoint already does everything Epic 9 needs — no new backend
work is required. Sending an array of `{ libraryItemId, isFinished: true, currentTime: book.duration }`
objects marks each book finished, and those rows flow unchanged into the suggestion scorer's
`progressByBookId`. Per-book duration must be supplied by the client (the endpoint does not look it up).

## Payload shape (confirmed)

`PATCH /api/me/progress/batch/update` → `MeController.batchUpdateMediaProgress`
(`server/controllers/MeController.js:177`). The **request body is an array** of progress payloads;
each element is forwarded to `req.user.createUpdateMediaProgressFromPayload(itemProgress)`
(`server/models/User.js:731`). Failures are logged per-item and skipped (the loop continues); if any
item updates, a `user_updated` socket event is emitted. Always returns `200`.

Each array element for a book should contain:

```json
{ "libraryItemId": "<libraryItem id>", "isFinished": true, "currentTime": <book.duration>, "duration": <book.duration> }
```

- `libraryItemId` resolves the library item → `mediaItemId = libraryItem.media.id` (the **book id**);
  the item must be `mediaType === 'book'` or it is rejected (`User.js:785`).
- `isFinished: true` is the authoritative flag. On a **new** progress row it sets
  `finishedAt = now` and `extraData.progress = 1` (`User.js:819-821`). On an **existing** row,
  `MediaProgress.applyProgressUpdate` (`server/models/MediaProgress.js:190`) sets `finishedAt = now`
  and `progress = 1` when `isFinished && !this.isFinished`.
- `currentTime: book.duration` sets the play position to the end (consistent "fully listened" state).
- `duration` is optional but worth sending so `timeRemaining` computes correctly; even without it,
  `progress` is forced to `1` by the `isFinished` branch, so the book still reads as finished.

> Note: the single-book sibling `PATCH /me/progress/:libraryItemId` (`MeController.js:155`) takes the
> same object **without** `libraryItemId` (it comes from the URL param). T9.2 uses that; T9.3/T9.4 use
> the batch array form.

## Does it flow into the suggestion scorer? (yes)

`SuggestionController.scoreCandidates` (`server/controllers/SuggestionController.js:135`) loads all
of the user's `mediaProgress` rows and builds `progressByBookId` keyed by `mp.mediaItemId`
(= book id), carrying `isFinished`, `extraData.progress`, `currentTime`, `updatedAt`
(`SuggestionController.js:138-147`). Because the batch update writes exactly those fields on a row
whose `mediaItemId` is the book id, a book marked via this endpoint appears in `progressByBookId`
with `isFinished: true, progress: 1` and is treated as listened by the scorer (and by the series-gap
detector, which reads the same map at `SuggestionController.js:200-202`).

## Verdict

`isFinished: true, currentTime: book.duration` is correct and sufficient. Downstream tasks
(T9.2 single, T9.3 batch, T9.4 filtered-bulk) only need client wiring to build these payloads.
