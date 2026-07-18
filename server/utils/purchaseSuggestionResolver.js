/**
 * Resolve / validate purchase suggestions against real metadata providers.
 *
 * Gap detection and LLM prompts often invent placeholders like
 * "Murderbot Diaries Book 9". Before we surface a purchase suggestion we
 * require a provider hit (Audible, then Google Books) that looks like a real
 * book and is not already owned.
 */

const BookFinder = require('../finders/BookFinder')
const Logger = require('../Logger')
const { levenshteinSimilarity } = require('./index')

// Audible first: Google Books free tier rate-limits easily (429) and is weak for audiobooks.
const PROVIDERS = ['audible', 'google']
const MIN_ACCEPT_SCORE = 0.55

/**
 * Normalize a title for ownership / equality checks.
 * @param {string|null|undefined} title
 * @returns {string}
 */
function normalizeTitleKey(title) {
  return String(title || '')
    .toLowerCase()
    .replace(/\(unabridged\)/gi, '')
    .replace(/\(dramatized adaptation\)/gi, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * @param {string|null|undefined} a
 * @param {string|null|undefined} b
 */
function authorOverlap(a, b) {
  if (!a || !b) return 0.5 // unknown author — neutral
  const ta = new Set(
    String(a)
      .toLowerCase()
      .split(/[,&/]/)
      .map((s) => s.trim())
      .filter((s) => s.length > 1)
  )
  const tb = new Set(
    String(b)
      .toLowerCase()
      .split(/[,&/]/)
      .map((s) => s.trim())
      .filter((s) => s.length > 1)
  )
  if (!ta.size || !tb.size) return 0.5
  let hits = 0
  for (const part of ta) {
    for (const other of tb) {
      if (other.includes(part) || part.includes(other) || levenshteinSimilarity(part, other) >= 0.8) {
        hits++
        break
      }
    }
  }
  return hits / ta.size
}

/**
 * Score how well a provider result matches the intended purchase candidate.
 * @returns {number} 0–1
 */
function scoreProviderHit(hit, candidate) {
  if (!hit?.title) return 0
  const hitTitle = String(hit.title)
  const hitKey = normalizeTitleKey(hitTitle)
  const candTitle = candidate.title || ''
  const candKey = normalizeTitleKey(candTitle)

  let score = 0

  // Title similarity to the search hint
  const titleSim = levenshteinSimilarity(hitKey, candKey)
  score += 0.4 * titleSim
  // Exact (normalized) title is strong evidence the book is real and intended
  if (hitKey && hitKey === candKey) score += 0.25

  // Series name present in result title
  if (candidate.seriesName) {
    const seriesKey = normalizeTitleKey(candidate.seriesName)
    if (seriesKey && hitKey.includes(seriesKey)) score += 0.2
  }

  // Sequence number appears as a whole token in the title
  if (candidate.seriesSequence) {
    const seq = String(candidate.seriesSequence).trim()
    const seqRe = new RegExp(`(?:^|[^0-9])0*${seq.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:[^0-9]|$)`)
    if (seqRe.test(hitTitle) || seqRe.test(hit.subtitle || '')) score += 0.2
    else score -= 0.2 // wrong volume is common when searching "Series Book N"
  }

  // Author
  score += 0.2 * authorOverlap(candidate.author, hit.author)

  // Soft penalty for dramatized adaptations as the primary suggestion
  if (/dramatized adaptation/i.test(hitTitle)) score -= 0.05

  return Math.max(0, Math.min(1, score))
}

/**
 * Build search queries to try for a candidate, most specific first.
 * @param {{ title?: string, author?: string|null, seriesName?: string|null, seriesSequence?: string|null, lastBookTitle?: string|null }} candidate
 * @returns {Array<{ title: string, author: string }>}
 */
function buildSearchQueries(candidate) {
  const author = candidate.author || ''
  const series = (candidate.seriesName || '').trim()
  const seq = candidate.seriesSequence != null ? String(candidate.seriesSequence).trim() : ''
  const title = (candidate.title || '').trim()
  const queries = []

  const push = (t, a = author) => {
    if (!t) return
    const key = `${t}||${a}`
    if (queries.some((q) => `${q.title}||${q.author}` === key)) return
    queries.push({ title: t, author: a })
  }

  // Prefer concrete title when it does not look like a placeholder
  const placeholder = series && seq && new RegExp(`^${series.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+book\\s+${seq}$`, 'i').test(title)
  if (title && !placeholder) push(title, author)

  if (series && seq) {
    push(`${series} ${seq}`, author)
    push(`${series} Book ${seq}`, author)
    push(`#${seq} ${series}`, author)
  }

  // Pattern: last finished title ends with a number → bump it
  if (candidate.lastBookTitle) {
    const m = String(candidate.lastBookTitle).match(/^(.*?)(\d+)\s*(?:\([^)]*\))?\s*$/)
    if (m && seq) {
      const base = m[1].trim()
      push(`${base} ${seq}`, author)
    }
  }

  if (title) push(title, author)
  return queries
}

/**
 * Search providers for the best real-book match for a purchase candidate.
 *
 * @param {object} candidate
 * @param {Set<string>} ownedTitleKeys — normalizeTitleKey values already owned
 * @param {{ providers?: string[], minScore?: number }} [options]
 * @returns {Promise<object|null>} resolved suggestion fields or null if unresolvable
 */
async function resolvePurchaseCandidate(candidate, ownedTitleKeys, options = {}) {
  const providers = options.providers || PROVIDERS
  const minScore = options.minScore ?? MIN_ACCEPT_SCORE
  const queries = buildSearchQueries(candidate)
  if (!queries.length) return null

  let best = null

  for (const q of queries) {
    for (const provider of providers) {
      let results = []
      try {
        results = await BookFinder.search(null, provider, q.title, q.author || '', null, null, { maxFuzzySearches: 0 })
      } catch (err) {
        Logger.debug(`[purchaseSuggestionResolver] ${provider} search failed for "${q.title}": ${err.message}`)
        continue
      }
      if (!Array.isArray(results) || !results.length) continue

      for (const hit of results.slice(0, 8)) {
        if (!hit?.title) continue
        const key = normalizeTitleKey(hit.title)
        if (!key) continue
        if (ownedTitleKeys.has(key)) continue

        const matchScore = scoreProviderHit(hit, { ...candidate, title: candidate.title || q.title })
        if (matchScore < minScore) continue

        if (!best || matchScore > best.matchScore) {
          // Prefer series metadata from the candidate when the provider omits it
          let seriesName = candidate.seriesName || null
          let seriesSequence = candidate.seriesSequence || null
          if (Array.isArray(hit.series) && hit.series.length) {
            seriesName = hit.series[0].series || hit.series[0].name || seriesName
            seriesSequence = hit.series[0].sequence != null ? String(hit.series[0].sequence) : seriesSequence
          }

          best = {
            matchScore,
            provider,
            title: hit.title.trim(),
            author: hit.author || candidate.author || null,
            seriesName,
            seriesSequence,
            cover: hit.cover || null,
            asin: hit.asin || null,
            isbn: hit.isbn || null,
            publishedYear: hit.publishedYear || null,
            description: hit.description || null
          }
        }
      }

      // Good enough — stop searching further queries/providers
      if (best && best.matchScore >= 0.85) {
        return best
      }
    }
  }

  return best
}

/**
 * Validate a free-form LLM suggestion (title + author) against providers.
 * @param {{ title: string, author?: string|null, rationale?: string|null, confidence?: number }} item
 * @param {Set<string>} ownedTitleKeys
 */
async function validateLlmPurchase(item, ownedTitleKeys) {
  const resolved = await resolvePurchaseCandidate(
    {
      title: item.title,
      author: item.author || null,
      seriesName: item.seriesName || null,
      seriesSequence: item.seriesSequence || null
    },
    ownedTitleKeys,
    // Standalone titles without series/seq score ~0.55–0.85 after exact-title boost
    { minScore: 0.55 }
  )
  if (!resolved) return null

  const llmConfidence = typeof item.confidence === 'number' ? item.confidence : 0.6
  // Cap by match quality so hallucinated-but-close names can't claim 0.8
  const score = Math.max(0.35, Math.min(0.8, 0.4 * llmConfidence + 0.5 * resolved.matchScore))

  return {
    libraryItemId: null,
    title: resolved.title,
    author: resolved.author,
    seriesName: resolved.seriesName,
    seriesSequence: resolved.seriesSequence,
    score,
    rationale: typeof item.rationale === 'string' ? item.rationale.slice(0, 300) : null,
    // Extra fields for possible future UI use (ignored by Suggestion model if not columns)
    _cover: resolved.cover,
    _provider: resolved.provider,
    _matchScore: resolved.matchScore
  }
}

/**
 * Resolve a series-gap placeholder into a real next book.
 * @param {import('./seriesGapDetector').SeriesGap & { author?: string|null }} gap
 * @param {Set<string>} ownedTitleKeys
 */
async function resolveSeriesGap(gap, ownedTitleKeys) {
  const resolved = await resolvePurchaseCandidate(
    {
      title: gap.suggestedTitle,
      author: gap.author || null,
      seriesName: gap.seriesName,
      seriesSequence: gap.nextSequence,
      lastBookTitle: gap.lastBookTitle
    },
    ownedTitleKeys,
    { minScore: 0.58 }
  )
  if (!resolved) {
    Logger.info(`[purchaseSuggestionResolver] Dropped gap "${gap.seriesName}" #${gap.nextSequence} — no provider match`)
    return null
  }

  return {
    libraryItemId: null,
    title: resolved.title,
    author: resolved.author,
    seriesName: resolved.seriesName || gap.seriesName,
    seriesSequence: resolved.seriesSequence || gap.nextSequence,
    score: Math.min(0.95, 0.7 + 0.25 * resolved.matchScore), // high, but scaled by match
    rationale: `Next in the ${gap.seriesName} series after "${gap.lastBookTitle}" (matched via ${resolved.provider}).`,
    _cover: resolved.cover,
    _provider: resolved.provider,
    _matchScore: resolved.matchScore
  }
}

module.exports = {
  normalizeTitleKey,
  scoreProviderHit,
  buildSearchQueries,
  resolvePurchaseCandidate,
  validateLlmPurchase,
  resolveSeriesGap
}
