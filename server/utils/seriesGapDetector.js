/**
 * Series-gap detector for "Suggested Purchases".
 *
 * A "gap" is a series where:
 *   - The user has finished at least one book in the series, AND
 *   - The last finished book is the highest-sequenced book in the library
 *     (i.e. the library has no N+1).
 *
 * This is a pure function — all inputs are plain data objects; no DB calls.
 * The async DB-loading wrapper lives in SuggestionController.detectSeriesGaps().
 *
 * @typedef {object} SeriesItem
 * @property {string}      bookId
 * @property {string}      bookTitle
 * @property {string|null} sequence       — numeric string or null
 * @property {string|null} seriesName
 * @property {string|null} [author]       — author(s) of this book, if known
 *
 * @typedef {object} ProgressInput
 * @property {string}  bookId
 * @property {boolean} isFinished
 *
 * @typedef {object} SeriesGap
 * @property {string}      seriesName     — name of the series
 * @property {string}      lastBookTitle  — title of the highest-seq finished book owned
 * @property {string|null} lastSequence   — sequence of that book
 * @property {string|null} nextSequence   — best-guess next sequence ("N+1" or null)
 * @property {string}      suggestedTitle — human-readable title hint for T6.2 LLM prompt
 * @property {string|null} [author]       — author from the last finished book (for provider search)
 */

/**
 * Given a series list and user progress, return gaps.
 *
 * @param {Array<{ seriesName: string, items: SeriesItem[] }>} seriesList
 * @param {Record<string, ProgressInput>} progressByBookId
 * @returns {SeriesGap[]}
 */
function detectGaps(seriesList, progressByBookId) {
  const gaps = []

  for (const series of seriesList) {
    if (!series.items?.length) continue

    // Sort by sequence ascending (non-numeric sequences go to the end)
    const sorted = [...series.items].sort((a, b) => {
      const seqA = parseFloat(a.sequence) || 9999
      const seqB = parseFloat(b.sequence) || 9999
      return seqA - seqB
    })

    // Find the highest-sequenced finished book
    let lastFinishedIdx = -1
    for (let i = 0; i < sorted.length; i++) {
      const mp = progressByBookId[sorted[i].bookId]
      if (mp?.isFinished) lastFinishedIdx = i
    }

    if (lastFinishedIdx < 0) continue // no finished books in this series

    // Is the last finished book also the last book owned in this series?
    const isLastOwned = lastFinishedIdx === sorted.length - 1

    if (!isLastOwned) continue // library has the next book — not a gap

    const lastBook = sorted[lastFinishedIdx]
    const lastSeq = parseFloat(lastBook.sequence)
    const nextSequence = !isNaN(lastSeq) ? String(lastSeq + 1) : null

    gaps.push({
      seriesName: series.seriesName,
      lastBookTitle: lastBook.bookTitle,
      lastSequence: lastBook.sequence || null,
      nextSequence,
      author: lastBook.author || null,
      // Placeholder only — callers must resolve via a real provider before showing
      suggestedTitle: nextSequence
        ? `${series.seriesName} Book ${nextSequence}`
        : `Next book in ${series.seriesName}`
    })
  }

  return gaps
}

module.exports = { detectGaps }
