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
 *   +0.45  author back-catalog (unread owned book by an author the user has finished)
 *   +0.30  genre neighbor     (unread owned book sharing a genre of a recently finished book)
 */

/** How long "recently active" means (default 30 days). */
const DEFAULT_RECENT_MS = 30 * 24 * 60 * 60 * 1000

/**
 * @typedef {object} BookInput
 * @property {string}      id
 * @property {string}      [title]
 * @property {string}      [author]      — comma-separated author names
 * @property {string[]}    [genres]      — genre labels (author/genre scoring)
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
 * Score author back-catalog: for each author with >=1 finished book,
 * pick the highest-priority unread owned book that is not already a series-next candidate.
 * Weight ~+0.45 (below series-next).
 *
 * @param {Array<{ libraryItemId: string, book: BookInput }>} libraryBooks
 * @param {Record<string, ProgressInput>} progressByBookId
 * @param {object} [opts]
 * @param {number} [opts.nowMs]
 * @param {number} [opts.recentMs]
 * @param {Set<string>} [opts.excludeLibraryItemIds] - libraryItemIds to skip (e.g., series-next)
 * @returns {ScoredCandidate[]}
 */
function scoreAuthorBackCatalog(libraryBooks, progressByBookId, opts = {}) {
  const now = opts.nowMs ?? Date.now()
  const recentMs = opts.recentMs ?? DEFAULT_RECENT_MS
  const excludeIds = opts.excludeLibraryItemIds ?? new Set()

  // Group books by author (lowercased)
  const authorToBooks = {}
  for (const { libraryItemId, book } of libraryBooks) {
    if (excludeIds.has(libraryItemId)) continue
    if (!book.author) continue

    const authors = book.author.split(',').map(a => a.trim().toLowerCase()).filter(Boolean)
    for (const author of authors) {
      if (!authorToBooks[author]) authorToBooks[author] = []
      authorToBooks[author].push({ libraryItemId, book })
    }
  }

  // Find authors with at least one finished book
  const finishedAuthors = new Set()
  for (const [author, books] of Object.entries(authorToBooks)) {
    for (const { book } of books) {
      const mp = progressByBookId[book.id]
      if (mp?.isFinished) {
        finishedAuthors.add(author)
        break
      }
    }
  }

  // For each finished author, find their unread owned books
  const candidates = []
  for (const author of finishedAuthors) {
    const books = authorToBooks[author]
    let bestCandidate = null
    let bestScore = -Infinity

    for (const { libraryItemId, book } of books) {
      const mp = progressByBookId[book.id]

      // Skip finished books
      if (mp?.isFinished) continue

      // Skip in-progress recently-active books (existing 30-day recentMs window)
      if (mp && !mp.isFinished) {
        const prog = computeProgress(mp, book)
        const recentlyActive = mp.updatedAt != null && now - mp.updatedAt < recentMs
        if (prog > 0 && recentlyActive) continue
      }

      // Skip half-abandoned (progress 0.10-0.85, not finished, not recently active)
      // UNLESS touched in the last 7 days
      if (mp && !mp.isFinished) {
        const prog = computeProgress(mp, book)
        const recentlyActive = mp.updatedAt != null && now - mp.updatedAt < recentMs
        const sevenDaysMs = 7 * 24 * 60 * 60 * 1000
        const recentlyTouched = mp.updatedAt != null && now - mp.updatedAt < sevenDaysMs

        if (prog > 0.1 && prog < 0.85 && !recentlyActive && !recentlyTouched) {
          continue
        }
      }

      // Score this candidate
      let score = 0.45 // base weight for author back-catalog
      const signals = ['author-back-catalog(+0.45)']

      // Small boost if book was recently added
      if (book.addedAt && now - book.addedAt < recentMs) {
        score += 0.1
        signals.push('new-book(+0.10)')
      }

      // Prefer books by authors with more finished books (optional tiebreaker)
      // We don't track count here, but we could add it later

      if (score > bestScore) {
        bestScore = score
        bestCandidate = {
          libraryItemId,
          bookId: book.id,
          title: book.title || '',
          author: book.author || null,
          seriesName: book.seriesName || null,
          seriesSequence: book.seriesSequence || null,
          score,
          signals,
          rationale: null
        }
      }
    }

    if (bestCandidate) {
      candidates.push(bestCandidate)
    }
  }

  return candidates
}

/**
 * Score genre neighbors: from genres of books finished in the last 90 days,
 * pick unread owned books in those genres. Weight ~+0.30. Cap 3 per genre.
 *
 * @param {Array<{ libraryItemId: string, book: BookInput }>} libraryBooks
 * @param {Record<string, ProgressInput>} progressByBookId
 * @param {object} [opts]
 * @param {number} [opts.nowMs]
 * @param {number} [opts.recentMs]
 * @param {Set<string>} [opts.excludeLibraryItemIds] - libraryItemIds to skip
 * @returns {ScoredCandidate[]}
 */
function scoreGenreNeighbors(libraryBooks, progressByBookId, opts = {}) {
  const now = opts.nowMs ?? Date.now()
  const recentMs = opts.recentMs ?? DEFAULT_RECENT_MS
  const ninetyDaysMs = 90 * 24 * 60 * 60 * 1000
  const excludeIds = opts.excludeLibraryItemIds ?? new Set()

  // Collect genres from finished books in the last 90 days
  const finishedGenres = new Set()
  for (const { book } of libraryBooks) {
    const mp = progressByBookId[book.id]
    if (mp?.isFinished && mp.updatedAt && now - mp.updatedAt < ninetyDaysMs) {
      if (book.genres && Array.isArray(book.genres)) {
        for (const genre of book.genres) {
          if (genre) finishedGenres.add(genre.toLowerCase())
        }
      }
    }
  }

  if (finishedGenres.size === 0) return []

  // Group books by genre
  const genreToBooks = {}
  for (const { libraryItemId, book } of libraryBooks) {
    if (excludeIds.has(libraryItemId)) continue
    if (!book.genres || !Array.isArray(book.genres)) continue

    for (const genre of book.genres) {
      const g = genre.toLowerCase()
      if (!finishedGenres.has(g)) continue
      if (!genreToBooks[g]) genreToBooks[g] = []
      genreToBooks[g].push({ libraryItemId, book })
    }
  }

  // For each genre, pick up to 3 unread owned books
  const candidates = []
  for (const [genre, books] of Object.entries(genreToBooks)) {
    let count = 0
    for (const { libraryItemId, book } of books) {
      if (count >= 3) break

      const mp = progressByBookId[book.id]

      // Skip finished books
      if (mp?.isFinished) continue

      // Skip in-progress recently-active books
      if (mp && !mp.isFinished) {
        const prog = computeProgress(mp, book)
        const recentlyActive = mp.updatedAt != null && now - mp.updatedAt < recentMs
        if (prog > 0 && recentlyActive) continue
      }

      // Skip half-abandoned unless touched in last 7 days
      if (mp && !mp.isFinished) {
        const prog = computeProgress(mp, book)
        const recentlyActive = mp.updatedAt != null && now - mp.updatedAt < recentMs
        const sevenDaysMs = 7 * 24 * 60 * 60 * 1000
        const recentlyTouched = mp.updatedAt != null && now - mp.updatedAt < sevenDaysMs

        if (prog > 0.1 && prog < 0.85 && !recentlyActive && !recentlyTouched) {
          continue
        }
      }

      // Score this candidate
      let score = 0.30 // base weight for genre neighbor
      const signals = ['genre-neighbor(+0.30)']

      if (book.addedAt && now - book.addedAt < recentMs) {
        score += 0.05
        signals.push('new-book(+0.05)')
      }

      candidates.push({
        libraryItemId,
        bookId: book.id,
        title: book.title || '',
        author: book.author || null,
        seriesName: book.seriesName || null,
        seriesSequence: book.seriesSequence || null,
        score,
        signals,
        rationale: null
      })
      count++
    }
  }

  return candidates
}

/**
 * Score all candidates from all sources, combine, dedupe by libraryItemId (keep highest),
 * sort by raw score desc, clamp to [0,1].
 *
 * @param {object} params
 * @param {Array<{ items: SeriesItem[] }>} params.seriesLists
 * @param {Array<{ libraryItemId: string, book: BookInput }>} params.libraryBooks
 * @param {Record<string, ProgressInput>} params.progressByBookId
 * @param {object} [opts]
 * @returns {ScoredCandidate[]}
 */
function scoreAllCandidates({ seriesLists, libraryBooks, progressByBookId }, opts = {}) {
  // First get series-next candidates (strongest signal)
  const seriesCandidates = scoreAllSeries(seriesLists, progressByBookId, opts)

  // Track libraryItemIds already used by series-next
  const seriesItemIds = new Set(seriesCandidates.map(c => c.libraryItemId))

  // Get author back-catalog candidates (excluding series-next)
  const authorCandidates = scoreAuthorBackCatalog(libraryBooks, progressByBookId, {
    ...opts,
    excludeLibraryItemIds: seriesItemIds
  })

  // Get genre neighbor candidates (excluding series-next and author picks)
  const authorItemIds = new Set(authorCandidates.map(c => c.libraryItemId))
  const genreExcludeIds = new Set([...seriesItemIds, ...authorItemIds])
  const genreCandidates = scoreGenreNeighbors(libraryBooks, progressByBookId, {
    ...opts,
    excludeLibraryItemIds: genreExcludeIds
  })

  // Combine all candidates
  const allCandidates = [...seriesCandidates, ...authorCandidates, ...genreCandidates]

  // Sort by raw score descending, then dedupe by libraryItemId keeping highest
  const best = {}
  for (const c of allCandidates.sort((a, b) => b.score - a.score)) {
    if (!best[c.libraryItemId] || c.score > best[c.libraryItemId].score) {
      best[c.libraryItemId] = c
    }
  }

  // Return sorted by score desc, clamped to [0,1]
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

/**
 * Apply diversity cap to ranked candidates to prevent dominance by single series/author.
 * Stable single pass, then fill-from-skipped for single-series libraries.
 *
 * @param {ScoredCandidate[]} ranked - Array of scored candidates sorted by score DESC
 * @param {Object} opts - Options
 * @param {number} [opts.maxPerSeries=2] - Max candidates per series
 * @param {number} [opts.maxPerAuthor=3] - Max candidates per author
 * @param {number} [opts.limit=12] - Max total candidates to return
 * @returns {ScoredCandidate[]} - Filtered candidates (new array, input not mutated)
 */
function applyDiversityCap(ranked, { maxPerSeries = 2, maxPerAuthor = 3, limit = 12 } = {}) {
    const kept = [];
    const skipped = [];
    const seriesCounts = {};
    const authorCounts = {};

    // Walk ranked in order (already score DESC)
    for (const candidate of ranked) {
        // Stop if we've reached the limit
        if (kept.length >= limit) break;

        const seriesName = candidate.seriesName;
        const author = candidate.author;

        // Check series cap (skip check if seriesName is falsy)
        const seriesCount = seriesName ? (seriesCounts[seriesName] || 0) : 0;
        const seriesOK = !seriesName || seriesCount < maxPerSeries;

        // Check author cap (skip check if author is falsy)
        const authorCount = author ? (authorCounts[author] || 0) : 0;
        const authorOK = !author || authorCount < maxPerAuthor;

        // Keep if both caps are satisfied
        if (seriesOK && authorOK) {
            kept.push(candidate);
            if (seriesName) seriesCounts[seriesName] = seriesCount + 1;
            if (author) authorCounts[author] = authorCount + 1;
        } else {
            skipped.push(candidate);
        }
    }

    // If we haven't filled the limit and we have skipped items, fill from skipped
    if (kept.length < limit && skipped.length > 0) {
        const needed = limit - kept.length;
        for (let i = 0; i < needed && i < skipped.length; i++) {
            kept.push(skipped[i]);
        }
    }

    // Log via existing Logger or console.log
    const logMsg = '[suggestionScorer] applyDiversityCap: kept=' + kept.length + ' skipped=' + skipped.length + ' limit=' + limit;
    if (typeof Logger !== 'undefined') {
        Logger.debug(logMsg);
    } else {
        console.log(logMsg);
    }

    return kept;
}

module.exports = {
  scoreSeries,
  scoreAllSeries,
  computeProgress,
  scoreAuthorBackCatalog,
  scoreGenreNeighbors,
  scoreAllCandidates,
  applyDiversityCap
}
