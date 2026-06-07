const Logger = require('../Logger')
const Database = require('../Database')
const { isBuiltinMetadataUpdaterDisabled } = require('../utils/metadataUpdaterConfig')
const { promptJSON, isReachable, getConfig } = require('../utils/ollama')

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
    // Load all user media progress indexed by mediaItemId (bookId)
    const allProgress = await Database.mediaProgressModel.findAll({ where: { userId: user.id } })
    const progressByBookId = {}
    for (const mp of allProgress) {
      progressByBookId[mp.mediaItemId] = mp
    }

    // Load all book library items with series data
    const libraryItems = await Database.libraryItemModel.findAll({
      where: { mediaType: 'book' },
      include: [
        {
          model: Database.bookModel,
          include: [
            {
              model: Database.bookSeriesModel,
              include: [{ model: Database.seriesModel }]
            },
            { model: Database.bookAuthorModel, include: [{ model: Database.authorModel }] }
          ]
        }
      ]
    })

    const now = Date.now()
    const RECENT_MS = 30 * 24 * 60 * 60 * 1000 // 30 days

    // Build series-progress map: seriesId → { finished: Set<bookId>, sequence sorted items }
    const seriesMap = {}
    for (const li of libraryItems) {
      const book = li.book
      if (!book?.bookSeries?.length) continue
      for (const bs of book.bookSeries) {
        if (!seriesMap[bs.seriesId]) seriesMap[bs.seriesId] = { items: [] }
        seriesMap[bs.seriesId].items.push({ li, bs, book })
      }
    }
    // Sort each series by sequence
    for (const s of Object.values(seriesMap)) {
      s.items.sort((a, b) => {
        const seqA = parseFloat(a.bs.sequence) || 999
        const seqB = parseFloat(b.bs.sequence) || 999
        return seqA - seqB
      })
    }

    const scored = {}

    for (const [, series] of Object.entries(seriesMap)) {
      let lastFinishedIdx = -1
      // Find the last finished book in this series
      for (let i = 0; i < series.items.length; i++) {
        const mp = progressByBookId[series.items[i].book.id]
        if (mp?.isFinished) lastFinishedIdx = i
      }
      if (lastFinishedIdx < 0) continue // no progress in series

      // The next unread book after the last finished one is the candidate
      const nextIdx = lastFinishedIdx + 1
      if (nextIdx >= series.items.length) continue // completed the series

      const { li, book, bs } = series.items[nextIdx]
      const mp = progressByBookId[book.id]
      const isAlreadyFinished = mp?.isFinished

      if (isAlreadyFinished) continue // already done

      let score = 0.8 // base: next in series
      score += 0.5    // prior book confirmed finished

      // Half-abandoned penalty
      if (mp && !mp.isFinished) {
        const prog = mp.progress || (mp.currentTime && book.duration ? mp.currentTime / book.duration : 0)
        const recentlyActive = mp.updatedAt && now - new Date(mp.updatedAt).getTime() < RECENT_MS
        if (prog > 0.1 && prog < 0.85 && !recentlyActive) {
          score -= 0.4
        }
      }

      if (!scored[li.id] || scored[li.id].score < score) {
        const authors = (book.bookAuthors || []).map((ba) => ba.author?.name).filter(Boolean)
        scored[li.id] = {
          libraryItemId: li.id,
          title: book.title,
          author: authors.join(', ') || null,
          seriesName: bs.series?.name || null,
          seriesSequence: bs.sequence || null,
          score: Math.max(0, Math.min(score, 1)),
          rationale: null
        }
      }
    }

    return Object.values(scored).sort((a, b) => b.score - a.score)
  }

  /**
   * Re-rank the top candidates via Ollama and attach rationales.
   * Returns the original list (in deterministic order) if Ollama is unavailable.
   *
   * @param {import('../models/User')} user
   * @param {object[]} candidates
   * @returns {Promise<object[]>}
   */
  static async ollamaRerank(user, candidates) {
    const { reachable } = await isReachable()
    if (!reachable) {
      Logger.debug('[SuggestionController] Ollama unreachable — using deterministic order')
      return candidates
    }

    const listText = candidates
      .map((c, i) => `${i + 1}. "${c.title}"${c.seriesName ? ` (${c.seriesName} #${c.seriesSequence})` : ''} by ${c.author || 'Unknown'} [score: ${c.score.toFixed(2)}]`)
      .join('\n')

    const prompt = `You are a book recommendation assistant. Given this ranked list of audiobooks the user should read next (ranked by series progress and completion), provide a short one-sentence rationale for each book explaining why it is recommended. Return a JSON array with objects: {"index": <1-based>, "rationale": "<one sentence>"}. Only return the JSON array, no other text.\n\nBooks:\n${listText}`

    const result = await promptJSON(prompt, { system: 'You are a helpful audiobook recommendation assistant. Respond only with valid JSON.' })

    if (!Array.isArray(result)) {
      Logger.debug('[SuggestionController] Ollama response was not an array — using deterministic order')
      return candidates
    }

    // Attach rationales
    const out = [...candidates]
    for (const item of result) {
      const idx = (item.index || 0) - 1
      if (idx >= 0 && idx < out.length && typeof item.rationale === 'string') {
        out[idx] = { ...out[idx], rationale: item.rationale.slice(0, 300) }
      }
    }
    return out
  }
}

module.exports = new SuggestionController()
