/**
 * Pure, unit-testable suggestion scorer.
 *
 * All inputs are plain data objects — no DB calls, no side effects.
 * The async DB-loading wrapper lives in SuggestionController.scoreCandidates(),
 * which calls scoreSeries() with hydrated data.
 *
 * Scoring weights (all clamped to [0, 1] at the end):
 *   +0.80  series-next base   (next unread book in a progressed series)
 *   +0.50  finished-prior     (the immediately preceding book is finished)
 *   +0.20  new-book boost     (book was recently added and prior is finished)
 *   -0.40  half-abandoned     (progress 10–85%, not finished, not recently active)
 */

/** How long "recently active" means (default 30 days). */
const DEFAULT_RECENT_MS = 30 * 24 * 60 * 60 * 1000

/**
 * @typedef {object} BookInput
 * @property {string}      id
 * @property {string}      [title]
 * @property {string}      [author]      — comma-separated author names
 * @property {string}      [seriesName]
 * @property {string}      [seriesSequence]
 * @property {number}      [duration]    — seconds, used as fallback for progress calc
 * @property {number}      [addedAt]     — ms timestamp when the item was added to ABS
 *
 * @typedef {object} ProgressInput
 * @property {string}   bookId
 * @property {boolean}  isFinished
 * @property {number}   [progress]    — 0–1 fraction (pre-computed by ABS)
 * @property {number}   [currentTime] — seconds
 * @property {number}   [updatedAt]   — ms timestamp of last update
 *
 * @typedef {object} SeriesItem
 * @property {BookInput}   book
 * @property {string}      [sequence]  — numeric string ("1", "2.5", …)
 * @property {string}      libraryItemId
 *
 * @typedef {object} ScoredCandidate
 * @property {string}       libraryItemId
 * @property {string}       bookId
 * @property {string}       title
 * @property {string|null}  author
 * @property {string|null}  seriesName
 * @property {string|null}  seriesSequence
 * @property {number}       score        — 0–1
 * @property {string[]}     signals      — human-readable reasons (for debugging / rationale seed)
 * @property {string|null}  rationale    — null until Ollama fills it in
 */

/**
 * Score a single series and return a candidate if one exists.
 *
 * @param {SeriesItem[]}                  items          — books in the series, ordered by sequence
 * @param {Record<string, ProgressInput>} progressByBookId — keyed by book ID
 * @param {object}                        [opts]
 * @param {number}                        [opts.nowMs]      — override for testability
 * @param {number}                        [opts.recentMs]   — override for testability
 * @returns {ScoredCandidate|null}
 */
function scoreSeries(items, progressByBookId, opts = {}) {
  const now = opts.nowMs ?? Date.now()
  const recentMs = opts.recentMs ?? DEFAULT_RECENT_MS

  // Find the index of the last finished book in this series
  let lastFinishedIdx = -1
  for (let i = 0; i < items.length; i++) {
    const mp = progressByBookId[items[i].book.id]
    if (mp?.isFinished) lastFinishedIdx = i
  }

  if (lastFinishedIdx < 0) return null // no progress in this series

  const nextIdx = lastFinishedIdx + 1
  if (nextIdx >= items.length) return null // series completed

  const { book, sequence, libraryItemId } = items[nextIdx]
  const mp = progressByBookId[book.id]

  if (mp?.isFinished) return null // already done

  let score = 0
  const signals = []

  // Base: next unread book in a progressed series
  score += 0.8
  signals.push('series-next(+0.80)')

  // Prior book is confirmed finished
  score += 0.5
  signals.push('finished-prior(+0.50)')

  // New-book boost: recently added to the library AND prior is finished
  if (book.addedAt && now - book.addedAt < recentMs) {
    score += 0.2
    signals.push('new-book(+0.20)')
  }

  // Half-abandoned penalty
  if (mp && !mp.isFinished) {
    const prog = computeProgress(mp, book)
    const recentlyActive = mp.updatedAt != null && now - mp.updatedAt < recentMs
    if (prog > 0.1 && prog < 0.85 && !recentlyActive) {
      score -= 0.4
      signals.push(`half-abandoned(-0.40, progress=${prog.toFixed(2)})`)
    }
  }

  return {
    libraryItemId,
    bookId: book.id,
    title: book.title || '',
    author: book.author || null,
    seriesName: book.seriesName || null,
    seriesSequence: sequence || null,
    // Raw score (may exceed 1.0) — used for ranking in scoreAllSeries;
    // clamped to [0,1] there after deduplication and sorting.
    score,
    signals,
    rationale: null
  }
}

/**
 * Score all series and return candidates sorted by score descending.
 * Deduplicates: if a book appears in multiple series, keeps the highest score.
 *
 * @param {Array<{ items: SeriesItem[] }>} seriesList
 * @param {Record<string, ProgressInput>}  progressByBookId
 * @param {object}                         [opts]  — same as scoreSeries
 * @returns {ScoredCandidate[]}
 */
function scoreAllSeries(seriesList, progressByBookId, opts = {}) {
  const best = {}

  for (const series of seriesList) {
    // Sort by sequence before scoring (caller may pass unsorted)
    const sorted = [...series.items].sort((a, b) => {
      const seqA = parseFloat(a.sequence) || 999
      const seqB = parseFloat(b.sequence) || 999
      return seqA - seqB
    })

    const candidate = scoreSeries(sorted, progressByBookId, opts)
    if (!candidate) continue

    const existing = best[candidate.libraryItemId]
    if (!existing || candidate.score > existing.score) {
      best[candidate.libraryItemId] = candidate
    }
  }

  // Sort by raw score descending, then clamp to [0,1] for storage/display.
  return Object.values(best)
    .sort((a, b) => b.score - a.score)
    .map((c) => ({ ...c, score: Math.max(0, Math.min(1, c.score)) }))
}

/**
 * Compute a 0–1 progress fraction from a ProgressInput.
 * Prefers the pre-computed `progress` field; falls back to currentTime/duration.
 *
 * @param {ProgressInput} mp
 * @param {BookInput}     book
 * @returns {number}
 */
function computeProgress(mp, book) {
  if (typeof mp.progress === 'number' && mp.progress > 0) return mp.progress
  if (mp.currentTime && book.duration) return mp.currentTime / book.duration
  return 0
}

module.exports = { scoreSeries, scoreAllSeries, computeProgress }
