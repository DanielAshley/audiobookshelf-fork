const chai = require('chai')
const expect = chai.expect

const {
  scoreSeries,
  scoreAllSeries,
  computeProgress,
  scoreAuthorBackCatalog,
  scoreGenreNeighbors,
  scoreAllCandidates,
  applyDiversityCap
} = require('../../../server/utils/suggestionScorer')

// Fixed clock so "recently active" / "new book" windows are deterministic.
const NOW = 1_700_000_000_000
const DAY = 24 * 60 * 60 * 1000
const OPTS = { nowMs: NOW, recentMs: 30 * DAY }

function book(id, overrides = {}) {
  return { id, title: `Book ${id}`, author: 'Author', seriesName: 'Series', ...overrides }
}

function item(id, sequence, overrides = {}) {
  return { book: book(id, overrides), sequence: String(sequence), libraryItemId: `li-${id}` }
}

// A 3-book series: ids b1, b2, b3 at sequence 1, 2, 3
function series() {
  return [item('b1', 1), item('b2', 2), item('b3', 3)]
}

describe('suggestionScorer', () => {
  describe('scoreSeries', () => {
    it('returns null when the series has no progress at all', () => {
      expect(scoreSeries(series(), {}, OPTS)).to.equal(null)
    })

    it('returns null when the series is already completed (last book finished)', () => {
      const progress = {
        b1: { bookId: 'b1', isFinished: true },
        b2: { bookId: 'b2', isFinished: true },
        b3: { bookId: 'b3', isFinished: true }
      }
      expect(scoreSeries(series(), progress, OPTS)).to.equal(null)
    })

    it('picks the book after the LAST finished one when several are finished', () => {
      const progress = {
        b1: { bookId: 'b1', isFinished: true },
        b2: { bookId: 'b2', isFinished: true }
      }
      const c = scoreSeries(series(), progress, OPTS)
      expect(c.bookId).to.equal('b3')
    })

    it('POSITIVE: scores series-next + finished-prior for the next unread book', () => {
      const progress = { b1: { bookId: 'b1', isFinished: true } }
      const c = scoreSeries(series(), progress, OPTS)
      expect(c).to.not.equal(null)
      expect(c.bookId).to.equal('b2')
      expect(c.libraryItemId).to.equal('li-b2')
      expect(c.score).to.be.closeTo(1.3, 1e-9) // 0.80 + 0.50
      expect(c.signals).to.include('series-next(+0.80)')
      expect(c.signals).to.include('finished-prior(+0.50)')
      expect(c.rationale).to.equal(null)
    })

    it('applies the new-book boost when the candidate was recently added', () => {
      const items = [item('b1', 1), item('b2', 2, { addedAt: NOW - 5 * DAY }), item('b3', 3)]
      const progress = { b1: { bookId: 'b1', isFinished: true } }
      const c = scoreSeries(items, progress, OPTS)
      expect(c.score).to.be.closeTo(1.5, 1e-9) // 0.80 + 0.50 + 0.20
      expect(c.signals).to.include('new-book(+0.20)')
    })

    it('does NOT apply the new-book boost for an old addedAt', () => {
      const items = [item('b1', 1), item('b2', 2, { addedAt: NOW - 200 * DAY }), item('b3', 3)]
      const progress = { b1: { bookId: 'b1', isFinished: true } }
      const c = scoreSeries(items, progress, OPTS)
      expect(c.score).to.be.closeTo(1.3, 1e-9)
      expect(c.signals.some((s) => s.startsWith('new-book'))).to.equal(false)
    })

    it('HALF-ABANDONED: penalizes a candidate stuck at 10-85% and not recently active', () => {
      const progress = {
        b1: { bookId: 'b1', isFinished: true },
        b2: { bookId: 'b2', isFinished: false, progress: 0.5, updatedAt: NOW - 200 * DAY }
      }
      const c = scoreSeries(series(), progress, OPTS)
      expect(c.score).to.be.closeTo(0.9, 1e-9) // 0.80 + 0.50 - 0.40
      expect(c.signals.some((s) => s.startsWith('half-abandoned'))).to.equal(true)
    })

    it('does NOT penalize when the candidate was recently active', () => {
      const progress = {
        b1: { bookId: 'b1', isFinished: true },
        b2: { bookId: 'b2', isFinished: false, progress: 0.5, updatedAt: NOW - 2 * DAY }
      }
      const c = scoreSeries(series(), progress, OPTS)
      expect(c.score).to.be.closeTo(1.3, 1e-9)
      expect(c.signals.some((s) => s.startsWith('half-abandoned'))).to.equal(false)
    })

    it('does NOT penalize progress at the boundaries (<=10% or >=85%)', () => {
      for (const prog of [0.1, 0.85, 0.05, 0.95]) {
        const progress = {
          b1: { bookId: 'b1', isFinished: true },
          b2: { bookId: 'b2', isFinished: false, progress: prog, updatedAt: NOW - 200 * DAY }
        }
        const c = scoreSeries(series(), progress, OPTS)
        expect(c.signals.some((s) => s.startsWith('half-abandoned')), `progress=${prog}`).to.equal(false)
      }
    })
  })

  describe('scoreAllSeries', () => {
    it('sorts items by sequence before scoring (handles unsorted input)', () => {
      // Pass the series reversed; b1 finished should still yield b2 as the candidate
      const unsorted = [item('b3', 3), item('b1', 1), item('b2', 2)]
      const progress = { b1: { bookId: 'b1', isFinished: true } }
      const out = scoreAllSeries([{ items: unsorted }], progress, OPTS)
      expect(out).to.have.lengthOf(1)
      expect(out[0].bookId).to.equal('b2')
    })

    it('clamps the stored score to [0,1] and sorts candidates by score descending', () => {
      // Series A: candidate b2 raw 1.3 ; Series B (different book) raw 0.9 (half-abandoned)
      const seriesA = { items: series() }
      const seriesB = {
        items: [item('c1', 1), item('c2', 2), item('c3', 3)]
      }
      const progress = {
        b1: { bookId: 'b1', isFinished: true },
        c1: { bookId: 'c1', isFinished: true },
        c2: { bookId: 'c2', isFinished: false, progress: 0.5, updatedAt: NOW - 200 * DAY }
      }
      const out = scoreAllSeries([seriesA, seriesB], progress, OPTS)
      expect(out).to.have.lengthOf(2)
      // Highest first; b2 (1.3 -> clamped 1.0) before c2 (0.9)
      expect(out[0].bookId).to.equal('b2')
      expect(out[0].score).to.equal(1) // clamped from 1.3
      expect(out[1].bookId).to.equal('c2')
      expect(out[1].score).to.be.closeTo(0.9, 1e-9)
    })

    it('deduplicates a shared candidate, keeping the highest score', () => {
      // Same libraryItemId (li-b2) reachable from two series; one path gets the
      // new-book boost (1.5), the other does not (1.3) -> keep 1.5 (clamped to 1.0)
      const plain = { items: series() }
      const boosted = { items: [item('b1', 1), item('b2', 2, { addedAt: NOW - 1 * DAY }), item('b3', 3)] }
      const progress = { b1: { bookId: 'b1', isFinished: true } }
      const out = scoreAllSeries([plain, boosted], progress, OPTS)
      expect(out).to.have.lengthOf(1)
      expect(out[0].libraryItemId).to.equal('li-b2')
      expect(out[0].score).to.equal(1) // 1.5 raw kept over 1.3, clamped to 1.0
    })

    it('skips series that produce no candidate', () => {
      const noProgress = { items: series() }
      const out = scoreAllSeries([noProgress], {}, OPTS)
      expect(out).to.have.lengthOf(0)
    })
  })

  describe('computeProgress', () => {
    it('prefers the precomputed progress fraction', () => {
      expect(computeProgress({ progress: 0.42, currentTime: 10 }, { duration: 100 })).to.equal(0.42)
    })

    it('falls back to currentTime / duration when progress is absent', () => {
      expect(computeProgress({ currentTime: 30 }, { duration: 120 })).to.equal(0.25)
    })

    it('returns 0 when neither progress nor currentTime/duration is usable', () => {
      expect(computeProgress({}, {})).to.equal(0)
      expect(computeProgress({ progress: 0 }, {})).to.equal(0)
    })
  })

  describe('scoreAuthorBackCatalog', () => {
    function lib(id, overrides = {}) {
      return {
        libraryItemId: `li-${id}`,
        book: { id, title: `Book ${id}`, author: 'Pat', ...overrides }
      }
    }

    it('picks an unread standalone by an author the user has finished', () => {
      const books = [lib('fin'), lib('unread')]
      const progress = { fin: { bookId: 'fin', isFinished: true } }
      const out = scoreAuthorBackCatalog(books, progress, OPTS)
      expect(out).to.have.lengthOf(1)
      expect(out[0].bookId).to.equal('unread')
      expect(out[0].signals).to.include('author-back-catalog(+0.45)')
      expect(out[0].score).to.be.closeTo(0.45, 1e-9)
    })

    it('never returns a finished book', () => {
      const books = [lib('fin'), lib('also-fin')]
      const progress = {
        fin: { bookId: 'fin', isFinished: true },
        'also-fin': { bookId: 'also-fin', isFinished: true }
      }
      expect(scoreAuthorBackCatalog(books, progress, OPTS)).to.have.lengthOf(0)
    })
  })

  describe('scoreGenreNeighbors', () => {
    function lib(id, genres, overrides = {}) {
      return {
        libraryItemId: `li-${id}`,
        book: { id, title: `Book ${id}`, author: 'Pat', genres, ...overrides }
      }
    }

    it('suggests unread books in a genre finished in the last 90 days', () => {
      const books = [
        lib('fin', ['Fantasy']),
        lib('unread', ['Fantasy'])
      ]
      const progress = {
        fin: { bookId: 'fin', isFinished: true, updatedAt: NOW - 10 * DAY }
      }
      const out = scoreGenreNeighbors(books, progress, OPTS)
      expect(out.some((c) => c.bookId === 'unread')).to.equal(true)
      expect(out.find((c) => c.bookId === 'unread').signals).to.include('genre-neighbor(+0.30)')
    })

    it('excludes a libraryItemId already taken by series-next', () => {
      const books = [
        lib('fin', ['Fantasy']),
        lib('b2', ['Fantasy'])
      ]
      const progress = {
        fin: { bookId: 'fin', isFinished: true, updatedAt: NOW - 10 * DAY }
      }
      const out = scoreGenreNeighbors(books, progress, {
        ...OPTS,
        excludeLibraryItemIds: new Set(['li-b2'])
      })
      expect(out.some((c) => c.libraryItemId === 'li-b2')).to.equal(false)
    })
  })

  describe('scoreAllCandidates', () => {
    it('keeps series-next ranked above author back-catalog', () => {
      const seriesLists = [{ items: series() }]
      const libraryBooks = [
        { libraryItemId: 'li-b1', book: { id: 'b1', title: 'Book b1', author: 'Author', seriesName: 'Series' } },
        { libraryItemId: 'li-b2', book: { id: 'b2', title: 'Book b2', author: 'Author', seriesName: 'Series' } },
        { libraryItemId: 'li-b3', book: { id: 'b3', title: 'Book b3', author: 'Author', seriesName: 'Series' } },
        { libraryItemId: 'li-fin-pat', book: { id: 'fin-pat', title: 'Pat Fin', author: 'Pat' } },
        { libraryItemId: 'li-standalone', book: { id: 'sa', title: 'Other', author: 'Pat' } }
      ]
      const progress = {
        b1: { bookId: 'b1', isFinished: true },
        'fin-pat': { bookId: 'fin-pat', isFinished: true }
      }
      const out = scoreAllCandidates({ seriesLists, libraryBooks, progressByBookId: progress }, OPTS)
      expect(out[0].bookId).to.equal('b2')
      expect(out[0].signals).to.include('series-next(+0.80)')
      expect(out.some((c) => c.bookId === 'sa')).to.equal(true)
      expect(out.find((c) => c.bookId === 'sa').score).to.be.below(out[0].score)
    })

    it('does not emit a genre neighbor when that book is already series-next', () => {
      const seriesLists = [{ items: series() }]
      const libraryBooks = [
        {
          libraryItemId: 'li-b1',
          book: { id: 'b1', title: 'Book b1', author: 'Author', genres: ['Fantasy'] }
        },
        {
          libraryItemId: 'li-b2',
          book: { id: 'b2', title: 'Book b2', author: 'Author', genres: ['Fantasy'] }
        },
        {
          libraryItemId: 'li-b3',
          book: { id: 'b3', title: 'Book b3', author: 'Author', genres: ['Fantasy'] }
        }
      ]
      const progress = {
        b1: { bookId: 'b1', isFinished: true, updatedAt: NOW - 2 * DAY }
      }
      const out = scoreAllCandidates({ seriesLists, libraryBooks, progressByBookId: progress }, OPTS)
      const b2 = out.filter((c) => c.bookId === 'b2')
      expect(b2).to.have.lengthOf(1)
      expect(b2[0].signals).to.include('series-next(+0.80)')
      expect(b2[0].signals.some((s) => s.startsWith('genre-neighbor'))).to.equal(false)
    })
  })

  describe('applyDiversityCap', () => {
    // Helper to create ScoredCandidate objects
    function candidate(overrides = {}) {
      return {
        libraryItemId: 'li-' + Math.random().toString(36).slice(2, 11),
        bookId: 'b-' + Math.random().toString(36).slice(2, 11),
        title: 'Test Book',
        author: 'Author',
        seriesName: 'Series',
        seriesSequence: '1',
        score: 0.5,
        signals: [],
        rationale: null,
        ...overrides
      }
    }

    it('limits candidates per series (maxPerSeries=2 by default)', () => {
      // 10 candidates in dominant series, 12 from other series/authors
      // → first pass should yield 2 + 12 = 14, capped at limit 12,
      //   so no fill-from-skipped needed; dominant should be at most 2
      const ranked = []
      for (let i = 0; i < 10; i++) {
        ranked.push(candidate({
          score: 0.9 - i * 0.045,
          libraryItemId: 'li-dom-' + i,
          bookId: 'b-dom-' + i,
          author: 'DominantAuthor',
          seriesName: 'DominantSeries'
        }))
      }
      for (let i = 0; i < 12; i++) {
        ranked.push(candidate({
          score: 0.4 - i * 0.02,
          libraryItemId: 'li-other-' + i,
          bookId: 'b-other-' + i,
          author: 'Author' + i,
          seriesName: 'Series' + i
        }))
      }

      const result = applyDiversityCap(ranked)

      // At most 2 from dominant series
      const dominantCount = result.filter(c => c.seriesName === 'DominantSeries').length
      expect(dominantCount).to.be.at.most(2)

      // Total should be 12 (limit)
      expect(result.length).to.equal(12)
    })

    it('fills from skipped for single-series library (single-series fallback)', () => {
      // 15 candidates all same series, same author
      const ranked = []
      for (let i = 0; i < 15; i++) {
        ranked.push(candidate({
          score: 0.9 - i * 0.04,
          libraryItemId: 'li-single-' + i,
          bookId: 'b-single-' + i,
          author: 'SingleAuthor',
          seriesName: 'SingleSeries'
        }))
      }

      const result = applyDiversityCap(ranked)

      // Cap alone would keep only 2, but fill-from-skipped should bring to limit (12)
      expect(result.length).to.equal(12)

      // All should be from the same series (fill-from-skipped ignores caps)
      const singleSeriesCount = result.filter(c => c.seriesName === 'SingleSeries').length
      expect(singleSeriesCount).to.equal(12)
    })

    it('limits candidates per author when seriesName is null (author-only case)', () => {
      // 6 candidates no series, same author; 12 from other authors → enough to fill limit
      const ranked = []
      for (let i = 0; i < 6; i++) {
        ranked.push(candidate({
          score: 0.9 - i * 0.1,
          libraryItemId: 'li-no-series-' + i,
          bookId: 'b-no-series-' + i,
          author: 'SameAuthor',
          seriesName: null
        }))
      }
      for (let i = 0; i < 12; i++) {
        ranked.push(candidate({
          score: 0.3 - i * 0.02,
          libraryItemId: 'li-other-auth-' + i,
          bookId: 'b-other-auth-' + i,
          author: 'OtherAuthor' + i,
          seriesName: null
        }))
      }

      const result = applyDiversityCap(ranked)

      // At most 3 from SameAuthor (maxPerAuthor=3)
      const sameAuthorCount = result.filter(c => c.author === 'SameAuthor').length
      expect(sameAuthorCount).to.be.at.most(3)

      // Other authors present
      const otherAuthors = new Set(result.filter(c => c.author !== 'SameAuthor').map(c => c.author))
      expect(otherAuthors.size).to.be.at.least(1)
    })

    it('respects custom maxPerSeries, maxPerAuthor, and limit options', () => {
      // 6 from SeriesA, 6 from SeriesB (distinct authors) → first pass
      // with maxPerSeries=3, maxPerAuthor=1, limit=5 should fill from
      // other authors/series until capped, without fill-from-skipped
      const ranked = []
      for (let i = 0; i < 6; i++) {
        ranked.push(candidate({
          score: 0.9 - i * 0.1,
          libraryItemId: 'li-A-' + i,
          bookId: 'b-A-' + i,
          author: 'AuthorA' + i,
          seriesName: 'SeriesA'
        }))
      }
      for (let i = 0; i < 6; i++) {
        ranked.push(candidate({
          score: 0.4 - i * 0.05,
          libraryItemId: 'li-B-' + i,
          bookId: 'b-B-' + i,
          author: 'AuthorB' + i,
          seriesName: 'SeriesB'
        }))
      }

      const result = applyDiversityCap(ranked, {
        maxPerSeries: 3,
        maxPerAuthor: 1,
        limit: 5
      })

      // limit=5, 12 distinct authors so first pass yields 5, no fill needed
      expect(result.length).to.equal(5)

      // Only 1 per author allowed
      const authorCounts = {}
      for (const c of result) {
        authorCounts[c.author] = (authorCounts[c.author] || 0) + 1
      }
      for (const [author, count] of Object.entries(authorCounts)) {
        expect(count).to.be.at.most(1)
      }

      // At most 3 from any series
      const seriesACount = result.filter(c => c.seriesName === 'SeriesA').length
      const seriesBCount = result.filter(c => c.seriesName === 'SeriesB').length
      expect(seriesACount).to.be.at.most(3)
      expect(seriesBCount).to.be.at.most(3)
    })

    it('does not mutate the input array', () => {
      const ranked = [
        candidate({ score: 0.9, libraryItemId: 'li-1', author: 'A', seriesName: 'S1' }),
        candidate({ score: 0.8, libraryItemId: 'li-2', author: 'B', seriesName: 'S2' })
      ]
      const snapshot = ranked.map(c => ({ ...c }))
      applyDiversityCap(ranked)
      expect(ranked).to.deep.equal(snapshot)
      expect(ranked.length).to.equal(2)
    })
  })
})
