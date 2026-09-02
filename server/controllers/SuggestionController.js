const Logger = require('../Logger')
const Database = require('../Database')
const { isBuiltinMetadataUpdaterDisabled } = require('../utils/metadataUpdaterConfig')
const { promptJSON, isReachable, getConfig, listModels } = require('../utils/ollama')
const { scoreAllCandidates, applyDiversityCap } = require('../utils/suggestionScorer')
const { detectGaps } = require('../utils/seriesGapDetector')
const { normalizeTitleKey, normalizeAsin, resolveSeriesGap, validateLlmPurchase } = require('../utils/purchaseSuggestionResolver')
const { enqueueSuggestionWorker } = require('../utils/suggestionWorkerEnqueue')
const path = require('path')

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
  constructor() {
    this._refreshStatus = { status: 'idle', startedAt: null }
  }

  /**
   * Generate both next-book and purchase suggestions for a user.
   * Used by both manual refresh (HTTP) and background cron.
   * @param {import('../models/User')} user
   * @returns {Promise<{nextBook: Suggestion[], purchase: Suggestion[]}>}
   */
  async refreshBothForUser(user, reason = 'interval') {
    // Enqueue the worker request
    const queueDir = process.env.SUGGESTION_WORKER_QUEUE_DIR || '/mnt/hdd1/git/hermes-workers/sections/abs-suggestions/queue'
    enqueueSuggestionWorker({
      requestedAt: new Date().toISOString(),
      userId: user.id,
      reason
    }, queueDir)

    // Stale fallback: only run deterministic scoring if cache is older than suggestionRefreshHours * 2
    const settings = Database.serverSettings
    const staleThresholdHours = (settings?.suggestionRefreshHours || 24) * 2
    const staleThresholdMs = staleThresholdHours * 60 * 60 * 1000

    const latestSuggestion = await Database.suggestionModel.findOne({
      where: { userId: user.id },
      order: [['generatedAt', 'DESC']]
    })

    const shouldRunFallback = !latestSuggestion ||
      (Date.now() - new Date(latestSuggestion.generatedAt).getTime()) > staleThresholdMs

    if (shouldRunFallback) {
      Logger.info(`[SuggestionController] Stale fallback triggered for user "${user.username}" (reason: ${reason})`)
      // Run only deterministic next-book scoring (no Ollama)
      const candidates = await this.scoreCandidates(user)
      if (candidates.length) {
        const cappedList = applyDiversityCap(candidates)
        const rows = cappedList.map((c) => ({
          libraryItemId: c.libraryItemId,
          title: c.title,
          author: c.author,
          seriesName: c.seriesName,
          seriesSequence: c.seriesSequence,
          score: c.score,
          rationale: null
        }))
        await Database.suggestionModel.replaceForUser(user.id, 'next-book', rows)
      }
      // Purchase suggestions: leave cache as-is on fallback (per spec)
    }

    Logger.info(`[SuggestionController] Refresh enqueued for "${user.username}" (reason: ${reason})`)
    return { nextBook: [], purchase: [] }
  }

  /**
   * Middleware: require logged-in user.
   */
  middleware(req, res, next) {
    if (!req.user) return res.sendStatus(401)
    next()
  }

  /**
   * Private helper to read cached suggestions for a user.
   * @param {import('../models/User')} user
   * @returns {Promise<{nextBook: Suggestion[], purchase: Suggestion[]}>}
   */
  async _readCachedSuggestions(user) {
    const rows = await Database.suggestionModel.findAll({
      where: { userId: user.id },
      order: [['score', 'DESC'], ['generatedAt', 'DESC']]
    })
    const nextBook = rows.filter((r) => r.type === 'next-book').map((r) => r.toJSON())
    const purchase = rows.filter((r) => r.type === 'purchase').map((r) => r.toJSON())
    return { nextBook, purchase }
  }

  /**
   * POST /api/suggestions/refresh
   * Start a non-blocking suggestion refresh. Returns immediately with current cache.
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

    Logger.info(`[SuggestionController] Manual suggestion refresh requested by "${user.username}"`)

    try {
      const currentCache = await this._readCachedSuggestions(user)

      if (this._refreshStatus.status === 'running') {
        return res.status(202).json({ status: 'already-running', ...currentCache })
      }

      this._refreshStatus = { status: 'running', startedAt: Date.now() }
      res.status(202).json({ status: 'started', ...currentCache })
    } catch (error) {
      Logger.error(`[SuggestionController] refreshSuggestions failed for user "${user.username}":`, error)
      return res.status(500).json({ error: 'Failed to read cached suggestions' })
    }

    setImmediate(async () => {
      try {
        await this.refreshBothForUser(user, 'manual')
        this._refreshStatus = { status: 'idle', startedAt: null }
      } catch (error) {
        Logger.error(`[SuggestionController] Background refresh failed for user "${user.username}":`, error)
        this._refreshStatus = { status: 'failed', startedAt: this._refreshStatus.startedAt }
      }
    })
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
      const { nextBook, purchase } = await this._readCachedSuggestions(user)
      res.json({ nextBook, purchase })
    } catch (error) {
      Logger.error(`[SuggestionController] getSuggestions failed for user "${user.username}":`, error)
      res.status(500).json({ error: 'Failed to fetch suggestions' })
    }
  }

  /**
   * POST /api/suggestions/feedback
   * Record user feedback (dismiss / not-interested / already-listened) on a suggestion card.
   * Removes the suggestion from the user's cached suggestions and stores the feedback
   * for future filtering (suppressions).
   *
   * @param {import('express').Request} req
   * @param {import('express').Response} res
   */
  async postSuggestionFeedback(req, res) {
    const user = req.user
    const { type, action, libraryItemId, asin, title } = req.body || {}
    if (!['next-book', 'purchase'].includes(type)) return res.status(400).json({ error: 'Invalid type' })
    if (!['dismiss', 'not-interested', 'already-listened'].includes(action)) return res.status(400).json({ error: 'Invalid action' })
    try {
      if (type === 'next-book') {
        if (!libraryItemId) return res.status(400).json({ error: 'libraryItemId required for next-book feedback' })
        await Database.suggestionFeedbackModel.recordFeedback(user.id, { action, libraryItemId })
        await Database.suggestionModel.destroy({ where: { userId: user.id, type: 'next-book', libraryItemId } })
        if (action === 'already-listened') {
          const libraryItem = await Database.libraryItemModel.findByPk(libraryItemId, { include: [{ model: Database.bookModel, attributes: ['duration'] }] })
          const duration = libraryItem?.media?.duration || 0
          await user.createUpdateMediaProgressFromPayload({ libraryItemId, isFinished: true, duration, currentTime: duration })
        }
      } else {
        const normalizedAsin = normalizeAsin(asin)
        const key = normalizedAsin ? null : normalizeTitleKey(title)
        if (!normalizedAsin && !key) return res.status(400).json({ error: 'asin or title required for purchase feedback' })
        await Database.suggestionFeedbackModel.recordFeedback(user.id, { action, asin: normalizedAsin || null, titleKey: key || null })
        const where = { userId: user.id, type: 'purchase' }
        if (normalizedAsin) where.asin = normalizedAsin
        await Database.suggestionModel.destroy({ where })
        if (key) {
          // also drop any cached purchase row matching by title when there's no ASIN
          const purchaseRows = await Database.suggestionModel.findAll({ where: { userId: user.id, type: 'purchase' } })
          const toRemove = purchaseRows.filter((r) => normalizeTitleKey(r.title) === key).map((r) => r.id)
          if (toRemove.length) await Database.suggestionModel.destroy({ where: { id: toRemove } })
        }
      }
      res.sendStatus(200)
    } catch (error) {
      Logger.error(`[SuggestionController] postSuggestionFeedback failed for user "${user.username}":`, error)
      res.status(500).json({ error: 'Failed to record feedback' })
    }
  }

  /**
   * GET /api/suggestions/status
   * Return the current refresh background job status.
   *
   * @param {import('express').Request} req
   * @param {import('express').Response} res
   */
  async getRefreshStatus(req, res) {
    res.json({ status: this._refreshStatus.status, startedAt: this._refreshStatus.startedAt })
  }

  /**
   * GET /api/ollama/models
   * Probe an Ollama server and return its model list. Admin only. Used by the AI
   * settings UI to validate the URL (green check / red X, T4.7) and to populate the
   * model dropdown (T4.8). Accepts an optional `?url=` to test the value being
   * edited before it is saved; otherwise uses the configured URL.
   *
   * @param {import('express').Request} req
   * @param {import('express').Response} res
   */
  async getOllamaModels(req, res) {
    if (!req.user?.isAdminOrUp) return res.sendStatus(403)
    const url = typeof req.query.url === 'string' && req.query.url.trim() ? req.query.url.trim() : undefined
    const target = url || getConfig().baseUrl
    Logger.info(`[SuggestionController] Probing Ollama for models at "${target}" (requested by "${req.user.username}")`)
    const result = await listModels(url)
    if (!result.success) {
      Logger.warn(`[SuggestionController] Ollama probe failed at "${target}": ${result.error}`)
      return res.status(502).json({ models: [], error: result.error || 'Ollama unreachable' })
    }
    Logger.info(`[SuggestionController] Ollama probe at "${target}" returned ${result.models.length} model(s)`)
    res.json({ models: result.models })
  }

  /**
   * Core generation logic for next-book suggestions.
   * Phase 1: deterministic scoring from MediaProgress + series data.
   * Phase 2: Ollama re-ranking with rationale (degrades gracefully).
   *
   * @param {import('../models/User')} user
   * @returns {Promise<import('../models/Suggestion')[]>}
   */
  async generateNextBookSuggestions(user) {
    // ── Phase 1: collect candidate library items ──────────────────────────────
    const candidates = await this.scoreCandidates(user)

    if (!candidates.length) {
      await Database.suggestionModel.replaceForUser(user.id, 'next-book', [])
      return []
    }

    // ── Phase 2: diversity cap, then Ollama re-rank capped candidates ────────
    const cappedList = applyDiversityCap(candidates)
    const ranked = await this.ollamaRerank(user, cappedList)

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
  async scoreCandidates(user) {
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

    // Load all book library items with series + author data. Series/authors are
    // belongsToMany associations, so include the `series`/`author` models directly:
    // each yields `book.series` / `book.authors` with the join row at `.bookSeries` /
    // `.bookAuthor` (the `bookSeries`/`bookAuthor` model accessors are NOT populated).
    const libraryItems = await Database.libraryItemModel.findAll({
      where: { mediaType: 'book' },
      include: [
        {
          model: Database.bookModel,
          include: [{ model: Database.seriesModel }, { model: Database.authorModel }]
        }
      ]
    })

    // Build series list in the shape scoreAllCandidates() expects
    const seriesMap = {}
    for (const li of libraryItems) {
      // LibraryItem's afterFind hook moves `book` onto `media` and deletes `book`, so read li.media
      const book = li.media
      if (!book?.series?.length) continue
      const authors = (book.authors || []).map((a) => a.name).filter(Boolean)
      for (const s of book.series) {
        const sequence = s.bookSeries?.sequence || null
        if (!seriesMap[s.id]) seriesMap[s.id] = { items: [] }
        seriesMap[s.id].items.push({
          libraryItemId: li.id,
          sequence,
          book: {
            id:             book.id,
            title:          book.title,
            author:         authors.join(', ') || null,
            seriesName:     s.name || null,
            seriesSequence: sequence,
            duration:       book.duration,
            addedAt:        li.createdAt ? new Date(li.createdAt).getTime() : null
          }
        })
      }
    }

    // Flat owned-book list (standalones included) for author/genre scoring.
    const libraryBooks = []
    for (const li of libraryItems) {
      const book = li.media
      if (!book) continue
      const authors = (book.authors || []).map((a) => a.name).filter(Boolean)
      libraryBooks.push({
        libraryItemId: li.id,
        book: {
          id: book.id,
          title: book.title,
          author: authors.join(', ') || null,
          seriesName: (book.series || []).map((s) => s.name).filter(Boolean).join(', ') || null,
          seriesSequence: null,
          duration: book.duration,
          addedAt: li.createdAt ? new Date(li.createdAt).getTime() : null,
          genres: book.genres || []
        }
      })
    }

    const suppressions = await Database.suggestionFeedbackModel.getSuppressions(user.id)
    const candidates = scoreAllCandidates({
      seriesLists: Object.values(seriesMap),
      libraryBooks,
      progressByBookId
    }).filter((c) => !suppressions.libraryItemIds.has(c.libraryItemId))
    const nSeries = candidates.filter((c) => (c.signals || []).some((s) => s.startsWith('series-next'))).length
    const nAuthor = candidates.filter((c) => (c.signals || []).some((s) => s.startsWith('author-back-catalog'))).length
    const nGenre = candidates.filter((c) => (c.signals || []).some((s) => s.startsWith('genre-neighbor'))).length
    Logger.info(`[SuggestionController] scoreCandidates: ${libraryItems.length} book item(s), ${Object.keys(seriesMap).length} series with data, ${Object.keys(progressByBookId).length} progress row(s) → series=${nSeries} author=${nAuthor} genre=${nGenre} merged=${candidates.length}`)
    return candidates
  }

  /**
   * Detect series gaps: series where the user finished the last owned book
   * but the library has no next book (N+1 is missing → purchase candidate).
   *
   * @param {import('../models/User')} user
   * @returns {Promise<import('../utils/seriesGapDetector').SeriesGap[]>}
   */
  async detectSeriesGaps(user) {
    // Load progress
    const allProgress = await Database.mediaProgressModel.findAll({ where: { userId: user.id } })
    const progressByBookId = {}
    for (const mp of allProgress) {
      progressByBookId[mp.mediaItemId] = { bookId: mp.mediaItemId, isFinished: !!mp.isFinished }
    }

    // Load all book library items with series + authors (afterFind maps book → media)
    const libraryItems = await Database.libraryItemModel.findAll({
      where: { mediaType: 'book' },
      include: [
        {
          model: Database.bookModel,
          include: [{ model: Database.seriesModel }, { model: Database.authorModel }]
        }
      ]
    })

    // Build series list for detectGaps()
    const seriesMap = {}
    for (const li of libraryItems) {
      // LibraryItem's afterFind hook moves `book` onto `media` and deletes `book`, so read li.media
      const book = li.media
      if (!book?.series?.length) continue
      const authors = (book.authors || []).map((a) => a.name).filter(Boolean).join(', ') || null
      for (const s of book.series) {
        const key = s.id
        if (!seriesMap[key]) seriesMap[key] = { seriesName: s.name || key, items: [] }
        seriesMap[key].items.push({
          bookId: book.id,
          bookTitle: book.title,
          sequence: s.bookSeries?.sequence || null,
          seriesName: s.name || null,
          author: authors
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
   * Generate purchase suggestions by combining:
   *   1. Series gaps — find N+1 missing from library, then resolve a REAL title via providers
   *   2. LLM "you might like" — propose titles, then validate each against providers
   *
   * Nothing is shown unless a provider (Audible / Google Books) confirms a real match
   * that is not already owned. Placeholder titles like "Series Book 9" are never persisted.
   *
   * @param {import('../models/User')} user
   * @returns {Promise<import('../models/Suggestion')[]>}
   */
  async generatePurchaseSuggestions(user) {
    // ── Owned library: title keys + ASINs (afterFind maps book → media) ───────
    const allLibraryItems = await Database.libraryItemModel.findAll({
      where: { mediaType: 'book' },
      include: [{ model: Database.bookModel, attributes: ['title', 'asin'] }]
    })
    const owned = { titles: new Set(), asins: new Set() }
    for (const li of allLibraryItems) {
      const book = li.media || li.book
      const key = normalizeTitleKey(book?.title)
      if (key) owned.titles.add(key)
      const asin = normalizeAsin(book?.asin)
      if (asin) owned.asins.add(asin)
    }

    const suppressions = await Database.suggestionFeedbackModel.getSuppressions(user.id)
    for (const key of suppressions.titleKeys) owned.titles.add(key)
    for (const a of suppressions.asins) owned.asins.add(a)

    // Finished-author weights for ranking bias (more finishes → stronger boost)
    const allProgress = await Database.mediaProgressModel.findAll({ where: { userId: user.id } })
    const finishedBookIds = new Set(allProgress.filter((mp) => mp.isFinished).map((mp) => mp.mediaItemId))
    const finishedAuthorWeights = new Map() // lowercased author name → finish count
    if (finishedBookIds.size) {
      const finishedItems = await Database.libraryItemModel.findAll({
        where: { mediaType: 'book' },
        include: [
          {
            model: Database.bookModel,
            attributes: ['id', 'title', 'asin'],
            include: [{ model: Database.authorModel, attributes: ['name'] }]
          }
        ]
      })
      for (const li of finishedItems) {
        const book = li.media || li.book
        if (!book || !finishedBookIds.has(book.id)) continue
        for (const a of book.authors || []) {
          const name = String(a.name || '')
            .toLowerCase()
            .trim()
          if (!name) continue
          finishedAuthorWeights.set(name, (finishedAuthorWeights.get(name) || 0) + 1)
        }
      }
    }
    const favoriteAuthors = [...finishedAuthorWeights.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 12)
      .map(([name, n]) => `${name} (${n} finished)`)

    Logger.info(
      `[SuggestionController] purchase owned: ${owned.titles.size} title(s), ${owned.asins.size} ASIN(s); finished authors: ${finishedAuthorWeights.size}`
    )

    const rows = []
    // Track accepted within this run (titles + asins)
    const accepted = {
      titles: new Set(owned.titles),
      asins: new Set(owned.asins)
    }

    const rememberAccepted = (row) => {
      const key = normalizeTitleKey(row.title)
      if (key) accepted.titles.add(key)
      const asin = normalizeAsin(row.asin)
      if (asin) accepted.asins.add(asin)
    }

    const alreadyAccepted = (row) => {
      const key = normalizeTitleKey(row.title)
      if (key && accepted.titles.has(key)) return true
      const asin = normalizeAsin(row.asin)
      if (asin && accepted.asins.has(asin)) return true
      return false
    }

    // ── Phase 1: series gaps → Audible US English real titles ─────────────────
    const gaps = await this.detectSeriesGaps(user)
    Logger.info(`[SuggestionController] purchase: ${gaps.length} series gap(s) to resolve (Audible US / English)`)
    let gapsResolved = 0
    let gapsDropped = 0
    const MAX_GAPS = 12
    for (const gap of gaps.slice(0, MAX_GAPS)) {
      const resolved = await resolveSeriesGap(gap, accepted, { finishedAuthorWeights })
      if (!resolved || alreadyAccepted(resolved)) {
        gapsDropped++
        continue
      }
      rememberAccepted(resolved)
      rows.push({
        libraryItemId: null,
        title: resolved.title,
        author: resolved.author,
        seriesName: resolved.seriesName,
        seriesSequence: resolved.seriesSequence,
        score: resolved.score,
        rationale: resolved.rationale,
        coverUrl: resolved.coverUrl || null,
        asin: resolved.asin || null
      })
      gapsResolved++
    }
    Logger.info(`[SuggestionController] purchase gaps: ${gapsResolved} resolved, ${gapsDropped} dropped`)

    // ── Phase 2: LLM "you might like" → Audible US validated ──────────────────
    const { reachable } = await isReachable()
    if (reachable && finishedBookIds.size > 0) {
      const finishedItems = await Database.libraryItemModel.findAll({
        where: { mediaType: 'book' },
        include: [
          {
            model: Database.bookModel,
            attributes: ['id', 'title'],
            include: [{ model: Database.authorModel, attributes: ['name'] }]
          }
        ]
      })

      const finishedBooks = finishedItems
        .filter((li) => {
          const book = li.media || li.book
          return book && finishedBookIds.has(book.id)
        })
        .map((li) => {
          const book = li.media || li.book
          const authors = (book.authors || []).map((a) => a.name).filter(Boolean)
          return `"${book.title}" by ${authors.join(', ') || 'Unknown'}`
        })
        .slice(0, 30)

      Logger.info(`[SuggestionController] purchase LLM context: ${finishedBooks.length} finished book(s)`)
      if (finishedBooks.length) {
        const prompt = [
          'You are an audiobook recommendation assistant for Audible.com (US, English editions).',
          "Based on the user's finished books below, suggest up to 5 REAL, published English audiobooks available on Audible US that they do NOT already own.",
          'Only suggest books that actually exist (correct official title + author). Do NOT invent titles, sequels, or placeholder names like "Series Book N".',
          favoriteAuthors.length
            ? `Strongly prefer more books by authors the user already finishes: ${favoriteAuthors.join('; ')}.`
            : 'Prefer authors and series similar to the finished list.',
          'Prefer well-known published English works in similar genres/themes.',
          '',
          'Return a JSON object of the form:',
          '{"suggestions":[{"title":"<exact published title>","author":"<author name>","rationale":"<one sentence why>","confidence":0.0}]}',
          'Use between 1 and 5 items in "suggestions". No other keys required.',
          '',
          'Reading history (finished):',
          finishedBooks.join('\n')
        ].join('\n')

        const llmResult = await promptJSON(prompt, {
          system: 'You recommend only real published English audiobooks on Audible US. Respond only with valid JSON.',
          numPredict: 1600,
          timeoutMs: 90000
        })

        let items = llmResult
        if (!Array.isArray(items) && items && typeof items === 'object') {
          const nested = Object.values(items).find((v) => Array.isArray(v))
          if (nested) items = nested
          else if (items.title) items = [items]
          else items = null
        }

        let llmAccepted = 0
        let llmDropped = 0
        if (!Array.isArray(items) || !items.length) {
          Logger.warn(
            `[SuggestionController] purchase LLM returned no usable list (type=${llmResult == null ? 'null' : Array.isArray(llmResult) ? 'array' : typeof llmResult})`
          )
        } else {
          for (const item of items.slice(0, 8)) {
            if (typeof item?.title !== 'string' || !item.title.trim()) {
              llmDropped++
              continue
            }
            if (alreadyAccepted({ title: item.title, asin: null })) {
              llmDropped++
              continue
            }

            const validated = await validateLlmPurchase(
              {
                title: item.title.trim(),
                author: typeof item.author === 'string' ? item.author.trim() : null,
                rationale: typeof item.rationale === 'string' ? item.rationale : null,
                confidence: typeof item.confidence === 'number' ? item.confidence : 0.6
              },
              accepted,
              { finishedAuthorWeights }
            )
            if (!validated || alreadyAccepted(validated)) {
              llmDropped++
              Logger.info(`[SuggestionController] Dropped LLM purchase "${item.title}" by ${item.author || '?'} — no Audible US match / owned`)
              continue
            }
            rememberAccepted(validated)
            rows.push({
              libraryItemId: null,
              title: validated.title,
              author: validated.author,
              seriesName: validated.seriesName,
              seriesSequence: validated.seriesSequence,
              score: validated.score,
              rationale: validated.rationale,
              coverUrl: validated.coverUrl || null,
              asin: validated.asin || null
            })
            llmAccepted++
          }
          Logger.info(`[SuggestionController] purchase LLM: ${llmAccepted} accepted, ${llmDropped} dropped of ${items.length} proposed`)
        }
      }
    } else if (!reachable) {
      Logger.debug('[SuggestionController] Ollama unreachable — purchase suggestions are gap-only (Audible US)')
    }

    if (!rows.length) {
      await Database.suggestionModel.replaceForUser(user.id, 'purchase', [])
      return []
    }

    rows.sort((a, b) => b.score - a.score)
    Logger.info(`[SuggestionController] purchase: persisting ${rows.length} validated Audible-US suggestion(s) for "${user.username}"`)
    return Database.suggestionModel.replaceForUser(user.id, 'purchase', rows)
  }

  /**
   * Re-rank candidates via Ollama and attach a one-line rationale to each.
   * Falls back to deterministic order (with null rationales) when Ollama is down
   * or returns an unusable response — the caller always gets a usable list.
   *
   * @param {import('../models/User')} user
   * @param {object[]} candidates — pre-sorted by deterministic score
   * @returns {Promise<object[]>}
   */
  async ollamaRerank(user, candidates) {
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

    // Normalize Ollama's format:"json" output to an array. The model may return:
    //   - a bare array (ideal),
    //   - an object wrapping the array (e.g. {"recommendations":[...]}), or
    //   - a single object (e.g. {"index":1,"rank":1,"rationale":"..."}) when there is
    //     only one book — accept all three shapes.
    let items = result
    if (!Array.isArray(items) && items && typeof items === 'object') {
      const nested = Object.values(items).find((v) => Array.isArray(v))
      if (nested) items = nested
      else if ('rationale' in items || 'index' in items) items = [items]
      else items = null
    }

    // Graceful degradation: if Ollama returned nothing useful, keep deterministic order
    if (!Array.isArray(items) || !items.length) {
      Logger.debug('[SuggestionController] Ollama returned no usable array — using deterministic order')
      return candidates
    }

    // Build a map from original index → { rationale, rank }. Prefer an explicit
    // 1-based `index`; fall back to the element's position so array-order responses
    // (no index field) still attach rationales.
    const annoMap = {}
    items.forEach((item, pos) => {
      if (!item || typeof item !== 'object') return
      let idx = Number.isInteger(item.index) ? item.index - 1 : pos
      if (idx < 0 || idx >= candidates.length) idx = pos
      if (idx < 0 || idx >= candidates.length) return
      annoMap[idx] = {
        rationale: typeof item.rationale === 'string' ? item.rationale.slice(0, 300) : null,
        rank: typeof item.rank === 'number' && item.rank > 0 ? item.rank : idx + 1
      }
    })

    const attachedCount = Object.values(annoMap).filter((a) => a.rationale).length
    Logger.info(`[SuggestionController] ollamaRerank attached ${attachedCount}/${candidates.length} rationale(s)`)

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

  /**
   * GET /api/suggestions/snapshot
   * Build a snapshot of the user's library state for the Hermes worker.
   * Admin only — the worker authenticates via an API key bound to an admin user.
   *
   * @param {import('express').Request} req
   * @param {import('express').Response} res
   */
  async getSuggestionSnapshot(req, res) {
    if (!req.user?.isAdminOrUp) return res.sendStatus(403)

    const targetUserId = req.query.userId || req.user.id
    let user
    if (req.query.userId) {
      user = await Database.userModel.getUserById(targetUserId)
      if (!user) return res.status(404).json({ error: 'User not found' })
    } else {
      user = req.user
    }

    try {
      const snapshot = await this._buildSnapshot(user)
      res.json(snapshot)
    } catch (error) {
      Logger.error('[SuggestionController] getSuggestionSnapshot failed:', error)
      res.status(500).json({ error: 'Failed to build snapshot' })
    }
  }

  /**
   * Build the snapshot object for a given user.
   * @param {import('../models/User')} user
   * @returns {Promise<object>}
   */
  async _buildSnapshot(user) {
    // ── Load all library items with book data (same query shape as scoreCandidates) ────
    const libraryItems = await Database.libraryItemModel.findAll({
      where: { mediaType: 'book' },
      include: [
        {
          model: Database.bookModel,
          include: [{ model: Database.seriesModel }, { model: Database.authorModel }]
        }
      ]
    })

    // Build owned[] (cap 2000)
    const owned = []
    const bookIdToLibraryItemId = new Map()
    for (const li of libraryItems.slice(0, 2000)) {
      const book = li.media
      if (!book) continue
      const authors = (book.authors || []).map((a) => a.name).filter(Boolean)
      const narrators = book.narrators || []
      const series = (book.series || []).map((s) => ({
        name: s.name,
        sequence: s.bookSeries?.sequence || null
      }))
      const genres = book.genres || []
      const key = normalizeTitleKey(book.title)
      const asin = normalizeAsin(book.asin)
      owned.push({
        libraryItemId: li.id,
        bookId: book.id,
        title: book.title,
        titleKey: key,
        author: authors[0] || null,
        authors,
        narrators,
        series,
        genres,
        asin,
        addedAt: li.createdAt ? new Date(li.createdAt).toISOString() : null,
        duration: book.duration || 0
      })
      bookIdToLibraryItemId.set(book.id, li.id)
    }

    // ── Load progress for owned books (only rows with isFinished OR currentTime > 0) ───
    const allProgress = await Database.mediaProgressModel.findAll({ where: { userId: user.id } })
    const progress = []
    const finishedBookIds = new Set()
    for (const mp of allProgress) {
      if (mp.isFinished || (mp.currentTime && mp.currentTime > 0)) {
        const libraryItemId = bookIdToLibraryItemId.get(mp.mediaItemId)
        if (libraryItemId) {
          progress.push({
            bookId: mp.mediaItemId,
            libraryItemId,
            isFinished: !!mp.isFinished,
            progress: mp.extraData?.progress ?? 0,
            currentTime: mp.currentTime || 0,
            updatedAt: mp.updatedAt ? new Date(mp.updatedAt).toISOString() : null
          })
          if (mp.isFinished) finishedBookIds.add(mp.mediaItemId)
        }
      }
    }

    // ── Series gaps (cap 30) ─────────────────────────────────────────────────────────
    const seriesGaps = (await this.detectSeriesGaps(user)).slice(0, 30).map((gap) => ({
      seriesName: gap.seriesName,
      lastBookTitle: gap.lastBookTitle,
      nextSequence: gap.nextSequence,
      author: gap.author
    }))

    // ── Deterministic next-book candidates (cap 30) ──────────────────────────────────
    const candidates = await this.scoreCandidates(user)
    const deterministicNextBook = candidates.slice(0, 30).map((c) => ({
      libraryItemId: c.libraryItemId,
      title: c.title,
      author: c.author,
      seriesName: c.seriesName,
      seriesSequence: c.seriesSequence,
      score: c.score
    }))

    // ── Suppressions from suggestionFeedbackModel ────────────────────────────────────
    const feedbackRows = await Database.suggestionFeedbackModel.findAll({ where: { userId: user.id } })
    const suppressions = feedbackRows.map((row) => ({
      action: row.action,
      libraryItemId: row.libraryItemId || null,
      asin: row.asin || null,
      titleKey: row.titleKey || null
    }))

    // ── Finished author weights (cap 20, sorted descending) ─────────────────────────
    const finishedAuthorWeights = await this._buildFinishedAuthorWeights(finishedBookIds)

    // ── Recently finished (last ~30 by updatedAt desc) ───────────────────────────────
    const finishedProgress = allProgress
      .filter((mp) => mp.isFinished)
      .sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt))
      .slice(0, 30)

    const recentlyFinished = []
    for (const mp of finishedProgress) {
      const libraryItemId = bookIdToLibraryItemId.get(mp.mediaItemId)
      if (!libraryItemId) continue
      const li = libraryItems.find((item) => item.id === libraryItemId)
      const book = li?.media
      if (!book) continue
      const authors = (book.authors || []).map((a) => a.name).filter(Boolean)
      const narrators = book.narrators || []
      recentlyFinished.push({
        title: book.title,
        author: authors[0] || null,
        genres: book.genres || [],
        narrators
      })
    }

    // ── Taste profile (genres, narrators, DNFs, recency) ────────────────────────
    // Build Map<bookId, ownedEntry> for fast lookup
    const ownedMap = new Map()
    for (const entry of owned) {
      ownedMap.set(entry.bookId, entry)
    }

    // finishedByGenre: tally genres from finished books, track lastFinishedAt per genre
    const genreMap = new Map()
    for (const p of progress.filter((p) => p.isFinished)) {
      const ownedEntry = ownedMap.get(p.bookId)
      if (!ownedEntry) continue
      for (const genre of ownedEntry.genres) {
        const existing = genreMap.get(genre) || { count: 0, lastFinishedAt: null }
        const updatedAtDate = new Date(p.updatedAt)
        const lastFinishedAtDate = existing.lastFinishedAt ? new Date(existing.lastFinishedAt) : null
        const newer = !lastFinishedAtDate || updatedAtDate > lastFinishedAtDate
        genreMap.set(genre, {
          genre,
          count: existing.count + 1,
          lastFinishedAt: newer ? p.updatedAt : existing.lastFinishedAt
        })
      }
    }
    const finishedByGenre = [...genreMap.values()]
      .sort((a, b) => b.count - a.count)
      .slice(0, 20)

    // finishedByAuthor: reuse existing finishedAuthorWeights (already sorted/capped)
    const finishedByAuthor = finishedAuthorWeights

    // finishedByNarrator: tally narrators from finished books
    const narratorMap = new Map()
    for (const p of progress.filter((p) => p.isFinished)) {
      const ownedEntry = ownedMap.get(p.bookId)
      if (!ownedEntry) continue
      for (const narrator of ownedEntry.narrators) {
        const existing = narratorMap.get(narrator) || { count: 0 }
        narratorMap.set(narrator, { name: narrator, count: existing.count + 1 })
      }
    }
    const finishedByNarrator = [...narratorMap.values()]
      .sort((a, b) => b.count - a.count)
      .slice(0, 20)

    // dnf: half-abandoned books (progress >0.1 && <0.85 && not recently active)
    const dnf = []
    const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000
    const now = Date.now()
    for (const p of progress) {
      if (p.isFinished) continue
      if (p.progress <= 0.1 || p.progress >= 0.85) continue
      const recentlyActive = p.updatedAt && (now - new Date(p.updatedAt).getTime()) < thirtyDaysMs
      if (recentlyActive) continue
      const ownedEntry = ownedMap.get(p.bookId)
      if (!ownedEntry) continue
      dnf.push({
        libraryItemId: p.libraryItemId,
        title: ownedEntry.title,
        progress: p.progress,
        updatedAt: p.updatedAt
      })
    }
    dnf.sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt))
    dnf.length = Math.min(dnf.length, 20)

    // recentlyFinished: compact view from existing finishedProgress (already capped at 30)
    const tasteRecentlyFinished = finishedProgress.slice(0, 10).map((mp) => {
      const libraryItemId = bookIdToLibraryItemId.get(mp.mediaItemId)
      if (!libraryItemId) return null
      const li = libraryItems.find((item) => item.id === libraryItemId)
      if (!li || !li.media) return null
      const book = li.media
      const authors = (book.authors || []).map((a) => a.name).filter(Boolean)
      return {
        title: book.title,
        author: authors[0] || null,
        genres: book.genres || [],
        finishedAt: mp.updatedAt
      }
    }).filter(Boolean)

    // recentlyAddedUnread: owned books added within last 14 days with zero progress
    const fourteenDaysMs = 14 * 24 * 60 * 60 * 1000
    const progressBookIds = new Set(progress.map((p) => p.bookId))
    const recentlyAddedUnread = []
    for (const entry of owned) {
      if (!entry.addedAt) continue
      const addedRecently = (now - new Date(entry.addedAt).getTime()) < fourteenDaysMs
      if (!addedRecently) continue
      if (progressBookIds.has(entry.bookId)) continue
      recentlyAddedUnread.push({
        libraryItemId: entry.libraryItemId,
        title: entry.title,
        addedAt: entry.addedAt
      })
    }
    recentlyAddedUnread.length = Math.min(recentlyAddedUnread.length, 20)

    return {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      user: { id: user.id, username: user.username },
      owned,
      progress,
      seriesGaps,
      deterministicNextBook,
      suppressions,
      finishedAuthorWeights,
      recentlyFinished,
      taste: {
        finishedByGenre,
        finishedByAuthor,
        finishedByNarrator,
        dnf,
        recentlyFinished: tasteRecentlyFinished,
        recentlyAddedUnread
      }
    }
  }

  /**
   * Build finishedAuthorWeights from finishedBookIds.
   * Duplicates logic from generatePurchaseSuggestions to avoid premature extraction.
   * @param {Set<string>} finishedBookIds
   * @returns {Promise<Array<{name: string, count: number}>>}
   */
  async _buildFinishedAuthorWeights(finishedBookIds) {
    const finishedAuthorWeights = new Map()
    if (!finishedBookIds.size) return []

    const finishedItems = await Database.libraryItemModel.findAll({
      where: { mediaType: 'book' },
      include: [
        {
          model: Database.bookModel,
          attributes: ['id', 'title', 'asin'],
          include: [{ model: Database.authorModel, attributes: ['name'] }]
        }
      ]
    })
    for (const li of finishedItems) {
      const book = li.media || li.book
      if (!book || !finishedBookIds.has(book.id)) continue
      for (const a of book.authors || []) {
        const name = String(a.name || '').toLowerCase().trim()
        if (!name) continue
        finishedAuthorWeights.set(name, (finishedAuthorWeights.get(name) || 0) + 1)
      }
    }
    return [...finishedAuthorWeights.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 20)
      .map(([name, count]) => ({ name, count }))
  }

  /**
   * POST /api/suggestions/import
   * Import suggestions from the Hermes worker.
   * Admin only — the worker authenticates via an API key bound to an admin user.
   *
   * @param {import('express').Request} req
   * @param {import('express').Response} res
   */
  async importSuggestions(req, res) {
    if (!req.user?.isAdminOrUp) return res.sendStatus(403)

    const { schemaVersion, userId, nextBook, purchase } = req.body || {}
    if (schemaVersion !== 1) return res.status(400).json({ error: 'Unsupported schemaVersion' })
    if (!userId) return res.status(400).json({ error: 'userId required' })

    const dryRun = req.query.dryRun === '1' || req.query.dryRun === 'true'

    try {
      const user = await Database.userModel.getUserById(userId)
      if (!user) return res.status(404).json({ error: 'User not found' })

      const suppressions = await Database.suggestionFeedbackModel.getSuppressions(userId)

      // Validate nextBook rows
      const acceptedNextBook = []
      const rejectedNextBook = []
      for (const row of nextBook || []) {
        const libraryItem = await Database.libraryItemModel.findByPk(row.libraryItemId)
        if (!libraryItem || libraryItem.mediaType !== 'book') {
          rejectedNextBook.push({ libraryItemId: row.libraryItemId, reason: 'libraryItemId not found or not a book' })
          continue
        }
        if (suppressions.libraryItemIds.has(row.libraryItemId)) {
          rejectedNextBook.push({ libraryItemId: row.libraryItemId, reason: 'suppressed' })
          continue
        }
        acceptedNextBook.push({
          libraryItemId: row.libraryItemId,
          title: row.title,
          author: row.author || null,
          seriesName: row.seriesName || null,
          seriesSequence: row.seriesSequence || null,
          score: Number(row.score) || 0,
          rationale: row.rationale || null
        })
      }

      // Validate purchase rows
      const acceptedPurchase = []
      const rejectedPurchase = []
      for (const row of purchase || []) {
        const asin = normalizeAsin(row.asin)
        if (!asin) {
          rejectedPurchase.push({ title: row.title, reason: 'missing asin' })
          continue
        }
        if (suppressions.asins.has(asin) || (row.title && suppressions.titleKeys.has(normalizeTitleKey(row.title)))) {
          rejectedPurchase.push({ title: row.title, reason: 'suppressed' })
          continue
        }
        acceptedPurchase.push({
          libraryItemId: null,
          title: row.title,
          author: row.author || null,
          seriesName: row.seriesName || null,
          seriesSequence: row.seriesSequence || null,
          score: Number(row.score) || 0,
          rationale: row.rationale || null,
          coverUrl: row.coverUrl || null,
          asin
        })
      }

      const accepted = { nextBook: acceptedNextBook.length, purchase: acceptedPurchase.length }
      const rejected = { nextBook: rejectedNextBook, purchase: rejectedPurchase }

      if (dryRun) {
        return res.json({ dryRun: true, accepted, rejected })
      }

      const t = await Database.sequelize.transaction()
      try {
        await Database.suggestionModel.replaceForUser(userId, 'next-book', acceptedNextBook, t)
        await Database.suggestionModel.replaceForUser(userId, 'purchase', acceptedPurchase, t)
        await t.commit()
        res.json({ dryRun: false, accepted, rejected })
      } catch (error) {
        await t.rollback()
        throw error
      }
    } catch (error) {
      Logger.error('[SuggestionController] importSuggestions failed:', error)
      res.status(500).json({ error: 'Failed to import suggestions' })
    }
  }

  /**
   * POST /api/suggestions/resolve
   * Resolve a candidate (series gap or LLM-proposed title) against Audible US catalog.
   * Admin only.
   *
   * Body: { userId, kind: 'gap'|'search', query }
   *   - kind 'gap': query = { seriesName, nextSequence, lastBookTitle, author }
   *   - kind 'search': query = { title, author, seriesName?, seriesSequence?, rationale?, confidence? }
   *
   * Returns { resolved: true, asin, title, author, seriesName, seriesSequence, coverUrl, score, rationale, source }
   *      or { resolved: false, reason }
   *
   * @param {import('express').Request} req
   * @param {import('express').Response} res
   */
  async resolveCandidate(req, res) {
    if (!req.user?.isAdminOrUp) return res.sendStatus(403)

    const { userId, kind, query } = req.body || {}
    if (!userId) return res.status(400).json({ error: 'userId required' })
    if (!['gap', 'search'].includes(kind)) return res.status(400).json({ error: 'kind must be "gap" or "search"' })
    if (!query || typeof query !== 'object') return res.status(400).json({ error: 'query required' })

    try {
      const user = await Database.userModel.getUserById(userId)
      if (!user) return res.status(404).json({ error: 'User not found' })

      // Build owned (library + suppressions)
      const allLibraryItems = await Database.libraryItemModel.findAll({
        where: { mediaType: 'book' },
        include: [{ model: Database.bookModel, attributes: ['title', 'asin'] }]
      })
      const owned = { titles: new Set(), asins: new Set() }
      for (const li of allLibraryItems) {
        const book = li.media || li.book
        const key = normalizeTitleKey(book?.title)
        if (key) owned.titles.add(key)
        const asin = normalizeAsin(book?.asin)
        if (asin) owned.asins.add(asin)
      }
      const suppressions = await Database.suggestionFeedbackModel.getSuppressions(userId)
      for (const key of suppressions.titleKeys) owned.titles.add(key)
      for (const a of suppressions.asins) owned.asins.add(a)

      // Build finishedAuthorWeights Map
      const allProgress = await Database.mediaProgressModel.findAll({ where: { userId: userId } })
      const finishedBookIds = new Set(allProgress.filter((mp) => mp.isFinished).map((mp) => mp.mediaItemId))
      const finishedAuthorWeightsArray = await this._buildFinishedAuthorWeights(finishedBookIds)
      const finishedAuthorWeightsMap = new Map(finishedAuthorWeightsArray.map((w) => [w.name, w.count]))

      const ctx = { finishedAuthorWeights: finishedAuthorWeightsMap }

      let resolved
      if (kind === 'gap') {
        resolved = await resolveSeriesGap(query, owned, ctx)
      } else {
        resolved = await validateLlmPurchase(query, owned, ctx)
      }

      if (!resolved) {
        return res.json({ resolved: false, reason: 'no Audible US English match, or owned' })
      }

      return res.json({
        resolved: true,
        asin: resolved.asin,
        title: resolved.title,
        author: resolved.author,
        seriesName: resolved.seriesName,
        seriesSequence: resolved.seriesSequence,
        coverUrl: resolved.coverUrl,
        score: resolved.score,
        rationale: resolved.rationale,
        source: resolved._provider || 'audible'
      })
    } catch (error) {
      Logger.error('[SuggestionController] resolveCandidate failed:', error)
      return res.status(500).json({ error: 'Failed to resolve candidate' })
    }
  }
}

module.exports = new SuggestionController()
