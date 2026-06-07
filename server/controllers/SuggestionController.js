const Logger = require('../Logger')
const Database = require('../Database')
const { isBuiltinMetadataUpdaterDisabled } = require('../utils/metadataUpdaterConfig')
const { promptJSON, isReachable, getConfig } = require('../utils/ollama')
const { scoreAllSeries } = require('../utils/suggestionScorer')
const { detectGaps } = require('../utils/seriesGapDetector')

/**
 * Controller for AI suggestion endpoints.
 *
 * Routes (registered in ApiRouter):
 *   POST /api/suggestions/refresh   — generate+cache suggestions for the current user
 *   GET  /api/suggestions           — read cached suggestions for the current user
 *
 * Generation is broken into two phases (mirroring TODO.md T5/T6):
 *   1. Score candidates deterministically (series-next, finished-prior, half-abandoned penalty)
 *   2. Re-rank top candidates via Ollama for a one-line rationale
 *
 * Phase 1 is implemented here. Phase 2 calls promptJSON() and falls back gracefully
 * to the deterministic order when Ollama is unavailable.
 */
class SuggestionController {
  constructor() {}

  /**
   * Middleware: require logged-in user.
   */
  static middleware(req, res, next) {
    if (!req.user) return res.sendStatus(401)
    next()
  }

  /**
   * POST /api/suggestions/refresh
   * (Re)generate and cache next-book suggestions for the current user.
   * Returns the new suggestion list.
   *
   * @param {import('express').Request} req
   * @param {import('express').Response} res
   */
  async refreshSuggestions(req, res) {
    const user = req.user
    const config = getConfig()

    if (!config.enabled) {
      return res.status(400).json({ error: 'AI suggestions are disabled. Enable them in Settings → AI Suggestions.' })
    }

    try {
      const suggestions = await SuggestionController.generateNextBookSuggestions(user)
      res.json({ count: suggestions.length, suggestions: suggestions.map((s) => s.toJSON()) })
    } catch (error) {
      Logger.error(`[SuggestionController] refreshSuggestions failed for user "${user.username}":`, error)
      res.status(500).json({ error: 'Failed to generate suggestions' })
    }
  }

  /**
   * GET /api/suggestions
   * Return cached suggestions for the current user, split by type.
   *
   * @param {import('express').Request} req
   * @param {import('express').Response} res
   */
  async getSuggestions(req, res) {
    const user = req.user
    try {
      const rows = await Database.suggestionModel.findAll({
        where: { userId: user.id },
        order: [['score', 'DESC'], ['generatedAt', 'DESC']]
      })
      const nextBook = rows.filter((r) => r.type === 'next-book').map((r) => r.toJSON())
      const purchase = rows.filter((r) => r.type === 'purchase').map((r) => r.toJSON())
      res.json({ nextBook, purchase })
    } catch (error) {
      Logger.error(`[SuggestionController] getSuggestions failed for user "${user.username}":`, error)
      res.status(500).json({ error: 'Failed to fetch suggestions' })
    }
  }

  /**
   * Core generation logic for next-book suggestions.
   * Phase 1: deterministic scoring from MediaProgress + series data.
   * Phase 2: Ollama re-ranking with rationale (degrades gracefully).
   *
   * @param {import('../models/User')} user
   * @returns {Promise<import('../models/Suggestion')[]>}
   */
  static async generateNextBookSuggestions(user) {
    // ── Phase 1: collect candidate library items ──────────────────────────────
    const candidates = await SuggestionController.scoreCandidates(user)

    if (!candidates.length) {
      await Database.suggestionModel.replaceForUser(user.id, 'next-book', [])
      return []
    }

    // ── Phase 2: Ollama re-rank top candidates ────────────────────────────────
    const TOP_N = 20
    const top = candidates.slice(0, TOP_N)
    const ranked = await SuggestionController.ollamaRerank(user, top)

    // ── Persist ───────────────────────────────────────────────────────────────
    const rows = ranked.map((c) => ({
      libraryItemId: c.libraryItemId,
      title: c.title,
      author: c.author,
      seriesName: c.seriesName,
      seriesSequence: c.seriesSequence,
      score: c.score,
      rationale: c.rationale || null
    }))

    return Database.suggestionModel.replaceForUser(user.id, 'next-book', rows)
  }

  /**
   * Score all owned library items for the user using:
   *   +0.8  — next unread book in a series the user has progressed through
   *   +0.5  — prior book in the series is finished
   *   +0.2  — new book added to a series whose prior book is finished
   *   -0.4  — half-abandoned (progress 10-85%, not finished, not recently active)
   *
   * Returns candidates sorted by score descending.
   *
   * @param {import('../models/User')} user
   * @returns {Promise<object[]>}
   */
  static async scoreCandidates(user) {
    // Load all user media progress indexed by bookId
    const allProgress = await Database.mediaProgressModel.findAll({ where: { userId: user.id } })
    const progressByBookId = {}
    for (const mp of allProgress) {
      progressByBookId[mp.mediaItemId] = {
        bookId:      mp.mediaItemId,
        isFinished:  !!mp.isFinished,
        progress:    mp.extraData?.progress ?? 0,
        currentTime: mp.currentTime,
        updatedAt:   mp.updatedAt ? new Date(mp.updatedAt).getTime() : null
      }
    }

    // Load all book library items with series data
    const libraryItems = await Database.libraryItemModel.findAll({
      where: { mediaType: 'book' },
      include: [
        {
          model: Database.bookModel,
          include: [
            { model: Database.bookSeriesModel, include: [{ model: Database.seriesModel }] },
            { model: Database.bookAuthorModel, include: [{ model: Database.authorModel }] }
          ]
        }
      ]
    })

    // Build series list in the shape scoreAllSeries() expects
    const seriesMap = {}
    for (const li of libraryItems) {
      const book = li.book
      if (!book?.bookSeries?.length) continue
      const authors = (book.bookAuthors || []).map((ba) => ba.author?.name).filter(Boolean)
      for (const bs of book.bookSeries) {
        if (!seriesMap[bs.seriesId]) seriesMap[bs.seriesId] = { items: [] }
        seriesMap[bs.seriesId].items.push({
          libraryItemId: li.id,
          sequence: bs.sequence || null,
          book: {
            id:             book.id,
            title:          book.title,
            author:         authors.join(', ') || null,
            seriesName:     bs.series?.name || null,
            seriesSequence: bs.sequence || null,
            duration:       book.duration,
            addedAt:        li.createdAt ? new Date(li.createdAt).getTime() : null
          }
        })
      }
    }

    return scoreAllSeries(Object.values(seriesMap), progressByBookId)
  }

  /**
   * Detect series gaps: series where the user finished the last owned book
   * but the library has no next book (N+1 is missing → purchase candidate).
   *
   * @param {import('../models/User')} user
   * @returns {Promise<import('../utils/seriesGapDetector').SeriesGap[]>}
   */
  static async detectSeriesGaps(user) {
    // Load progress
    const allProgress = await Database.mediaProgressModel.findAll({ where: { userId: user.id } })
    const progressByBookId = {}
    for (const mp of allProgress) {
      progressByBookId[mp.mediaItemId] = { bookId: mp.mediaItemId, isFinished: !!mp.isFinished }
    }

    // Load all book library items with series data (reuse same query shape as scoreCandidates)
    const libraryItems = await Database.libraryItemModel.findAll({
      where: { mediaType: 'book' },
      include: [
        {
          model: Database.bookModel,
          include: [{ model: Database.bookSeriesModel, include: [{ model: Database.seriesModel }] }]
        }
      ]
    })

    // Build series list for detectGaps()
    const seriesMap = {}
    for (const li of libraryItems) {
      const book = li.book
      if (!book?.bookSeries?.length) continue
      for (const bs of book.bookSeries) {
        const key = bs.seriesId
        if (!seriesMap[key]) seriesMap[key] = { seriesName: bs.series?.name || key, items: [] }
        seriesMap[key].items.push({
          bookId:    book.id,
          bookTitle: book.title,
          sequence:  bs.sequence || null,
          seriesName: bs.series?.name || null
        })
      }
    }

    return detectGaps(Object.values(seriesMap), progressByBookId)
  }

  /**
   * Re-rank the top candidates via Ollama and attach rationales.
   * Returns the original list (in deterministic order) if Ollama is unavailable.
   *
   * @param {import('../models/User')} user
   * @param {object[]} candidates
   * @returns {Promise<object[]>}
   */
  /**
   * Re-rank candidates via Ollama and attach a one-line rationale to each.
   * Falls back to deterministic order (with null rationales) when Ollama is down
   * or returns an unusable response — the caller always gets a usable list.
   *
   * @param {import('../models/User')} user
   * @param {object[]} candidates — pre-sorted by deterministic score
   * @returns {Promise<object[]>}
   */
  static async ollamaRerank(user, candidates) {
    const { reachable } = await isReachable()
    if (!reachable) {
      Logger.debug('[SuggestionController] Ollama unreachable — using deterministic order without rationales')
      return candidates
    }

    // Build a compact list including the scoring signals so the model has context
    const listText = candidates
      .map((c, i) => {
        const series = c.seriesName ? ` (${c.seriesName}${c.seriesSequence ? ' #' + c.seriesSequence : ''})` : ''
        const why = (c.signals || []).join(', ')
        return `${i + 1}. "${c.title}"${series} by ${c.author || 'Unknown'} [signals: ${why || 'series-next'}]`
      })
      .join('\n')

    const prompt = [
      'You are a personalised audiobook recommendation assistant.',
      'The list below shows audiobooks the user should read next, pre-ranked by series progress.',
      'For each book, write a single friendly sentence explaining why the user should read it next.',
      'Optionally re-order the books if you think a different order better suits a typical reader.',
      '',
      'Return ONLY a JSON array — no other text — where each element is:',
      '{"index": <original 1-based position>, "rank": <your suggested 1-based rank>, "rationale": "<one sentence>"}',
      '',
      'Books:',
      listText
    ].join('\n')

    const result = await promptJSON(prompt, {
      system: 'You are a helpful audiobook recommendation assistant. Respond only with valid JSON.'
    })

    // Graceful degradation: if Ollama returned nothing useful, keep deterministic order
    if (!Array.isArray(result) || !result.length) {
      Logger.debug('[SuggestionController] Ollama returned no usable array — using deterministic order')
      return candidates
    }

    // Build a map from original index → { rationale, rank }
    const annoMap = {}
    for (const item of result) {
      const idx = (item.index || 0) - 1
      if (idx >= 0 && idx < candidates.length) {
        annoMap[idx] = {
          rationale: typeof item.rationale === 'string' ? item.rationale.slice(0, 300) : null,
          rank: typeof item.rank === 'number' && item.rank > 0 ? item.rank : idx + 1
        }
      }
    }

    // Attach rationales; re-order by Ollama rank where provided, keeping deterministic
    // order as tiebreaker for any missing entries.
    const annotated = candidates.map((c, i) => ({
      ...c,
      rationale: annoMap[i]?.rationale ?? null,
      _ollamaRank: annoMap[i]?.rank ?? i + 1
    }))

    annotated.sort((a, b) => a._ollamaRank - b._ollamaRank || candidates.indexOf(a) - candidates.indexOf(b))

    // Strip internal sort key before returning
    return annotated.map(({ _ollamaRank, ...rest }) => rest)
  }
}

module.exports = new SuggestionController()
