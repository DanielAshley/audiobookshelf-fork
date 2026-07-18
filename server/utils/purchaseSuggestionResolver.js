/**
 * Resolve / validate purchase suggestions against real metadata providers.
 *
 * Policy for this fork:
 *  - Prefer **Audible.com (US)** only for catalog validation
 *  - Prefer **English** language editions
 *  - Drop titles/ASINs already owned
 *  - Series-gap placeholders and LLM hallucinations must match a real catalog hit
 */

const BookFinder = require('../finders/BookFinder')
const Logger = require('../Logger')
const { levenshteinSimilarity, isValidASIN } = require('./index')

/** Audible USA only — user preference for Suggested Purchases fine-tuning. */
const PROVIDERS = ['audible']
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
 * @param {string|null|undefined} asin
 * @returns {string}
 */
function normalizeAsin(asin) {
  return String(asin || '')
    .trim()
    .toUpperCase()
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
 * English-only filter for Audible US editions.
 * Unknown language is allowed (many API rows omit it).
 * @param {object} hit
 * @returns {boolean}
 */
function isEnglishEdition(hit) {
  const lang = hit?.language
  if (!lang) return true
  const l = String(lang).toLowerCase().trim()
  return l === 'english' || l === 'en' || l.startsWith('en-') || l.startsWith('en_') || l.startsWith('english')
}

/**
 * @typedef {object} OwnedSets
 * @property {Set<string>} titles — normalizeTitleKey values
 * @property {Set<string>} asins — uppercase ASINs
 */

/**
 * @param {object} hit
 * @param {OwnedSets|Set<string>} owned — Set for title-only legacy, or {titles, asins}
 */
function isOwnedHit(hit, owned) {
  const titles = owned?.titles instanceof Set ? owned.titles : owned instanceof Set ? owned : new Set()
  const asins = owned?.asins instanceof Set ? owned.asins : new Set()

  const asin = normalizeAsin(hit?.asin)
  if (asin && asins.has(asin)) return true
  const key = normalizeTitleKey(hit?.title)
  if (key && titles.has(key)) return true
  return false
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
    // wrong volume is common when searching "Series Book N" — but only penalize
    // titles that carry some number; unnumbered titles (e.g. "System Collapse"
    // for Murderbot #7) are not evidence of a wrong volume
    else if (/\d/.test(hitTitle) || /\d/.test(hit.subtitle || '')) score -= 0.2
  }

  // Author
  score += 0.2 * authorOverlap(candidate.author, hit.author)

  // Soft penalty for dramatized adaptations as the primary suggestion
  if (/dramatized adaptation/i.test(hitTitle)) score -= 0.05

  // Prefer English when language is known
  if (hit.language && !isEnglishEdition(hit)) score -= 0.35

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
 * @param {OwnedSets|Set<string>} owned
 * @param {{ providers?: string[], minScore?: number }} [options]
 * @returns {Promise<object|null>}
 */
async function resolvePurchaseCandidate(candidate, owned, options = {}) {
  const providers = options.providers || PROVIDERS
  const minScore = options.minScore ?? MIN_ACCEPT_SCORE
  const queries = buildSearchQueries(candidate)
  if (!queries.length) return null

  let best = null

  for (const q of queries) {
    for (const provider of providers) {
      let results = []
      try {
        // provider "audible" → Audible.com (US)
        results = await BookFinder.search(null, provider, q.title, q.author || '', null, null, { maxFuzzySearches: 0 })
      } catch (err) {
        Logger.debug(`[purchaseSuggestionResolver] ${provider} search failed for "${q.title}": ${err.message}`)
        continue
      }
      if (!Array.isArray(results) || !results.length) continue

      for (const hit of results.slice(0, 8)) {
        if (!hit?.title) continue
        if (!isEnglishEdition(hit)) {
          Logger.debug(`[purchaseSuggestionResolver] Skip non-English "${hit.title}" (${hit.language})`)
          continue
        }
        if (isOwnedHit(hit, owned)) continue

        const matchScore = scoreProviderHit(hit, { ...candidate, title: candidate.title || q.title })
        if (matchScore < minScore) continue

        if (!best || matchScore > best.matchScore) {
          let seriesName = candidate.seriesName || null
          let seriesSequence = candidate.seriesSequence || null
          if (Array.isArray(hit.series) && hit.series.length) {
            seriesName = hit.series[0].series || hit.series[0].name || seriesName
            seriesSequence = hit.series[0].sequence != null ? String(hit.series[0].sequence) : seriesSequence
          }

          const asin = hit.asin && isValidASIN(String(hit.asin).toUpperCase()) ? String(hit.asin).toUpperCase() : hit.asin || null

          best = {
            matchScore,
            provider,
            title: hit.title.trim(),
            author: hit.author || candidate.author || null,
            seriesName,
            seriesSequence,
            cover: hit.cover || null,
            coverUrl: hit.cover || null,
            asin,
            isbn: hit.isbn || null,
            publishedYear: hit.publishedYear || null,
            description: hit.description || null,
            language: hit.language || null
          }
        }
      }

      if (best && best.matchScore >= 0.85) {
        return best
      }
    }
  }

  return best
}

/**
 * Boost score when the hit's author is one the user already finishes.
 * @param {number} score
 * @param {string|null} author
 * @param {Map<string, number>|Set<string>|null} finishedAuthorWeights — name→count or set of names
 */
function applyFinishedAuthorBoost(score, author, finishedAuthorWeights) {
  if (!author || !finishedAuthorWeights) return score
  const names = String(author)
    .toLowerCase()
    .split(/[,&/]/)
    .map((s) => s.trim())
    .filter(Boolean)
  let boost = 0
  for (const name of names) {
    if (finishedAuthorWeights instanceof Map) {
      for (const [fav, count] of finishedAuthorWeights) {
        if (name.includes(fav) || fav.includes(name) || levenshteinSimilarity(name, fav) >= 0.85) {
          // More finishes → stronger preference (capped)
          boost = Math.max(boost, Math.min(0.12, 0.04 * (count || 1)))
        }
      }
    } else if (finishedAuthorWeights instanceof Set) {
      for (const fav of finishedAuthorWeights) {
        if (name.includes(fav) || fav.includes(name) || levenshteinSimilarity(name, fav) >= 0.85) {
          boost = Math.max(boost, 0.08)
        }
      }
    }
  }
  return Math.min(0.98, score + boost)
}

/**
 * Validate a free-form LLM suggestion against Audible US (English).
 * @param {object} item
 * @param {OwnedSets|Set<string>} owned
 * @param {{ finishedAuthorWeights?: Map<string, number> }} [ctx]
 */
async function validateLlmPurchase(item, owned, ctx = {}) {
  const resolved = await resolvePurchaseCandidate(
    {
      title: item.title,
      author: item.author || null,
      seriesName: item.seriesName || null,
      seriesSequence: item.seriesSequence || null
    },
    owned,
    { minScore: 0.55 }
  )
  if (!resolved) return null

  // Also reject if resolved ASIN is owned
  if (resolved.asin && owned?.asins instanceof Set && owned.asins.has(normalizeAsin(resolved.asin))) {
    return null
  }

  const llmConfidence = typeof item.confidence === 'number' ? item.confidence : 0.6
  let score = Math.max(0.35, Math.min(0.8, 0.4 * llmConfidence + 0.5 * resolved.matchScore))
  score = applyFinishedAuthorBoost(score, resolved.author, ctx.finishedAuthorWeights || null)

  return {
    libraryItemId: null,
    title: resolved.title,
    author: resolved.author,
    seriesName: resolved.seriesName,
    seriesSequence: resolved.seriesSequence,
    score,
    rationale: typeof item.rationale === 'string' ? item.rationale.slice(0, 300) : null,
    coverUrl: resolved.coverUrl || resolved.cover || null,
    asin: resolved.asin || null,
    _provider: resolved.provider,
    _matchScore: resolved.matchScore
  }
}

/**
 * Resolve a series-gap placeholder into a real next book on Audible US.
 * @param {import('./seriesGapDetector').SeriesGap & { author?: string|null }} gap
 * @param {OwnedSets|Set<string>} owned
 * @param {{ finishedAuthorWeights?: Map<string, number> }} [ctx]
 */
async function resolveSeriesGap(gap, owned, ctx = {}) {
  const resolved = await resolvePurchaseCandidate(
    {
      title: gap.suggestedTitle,
      author: gap.author || null,
      seriesName: gap.seriesName,
      seriesSequence: gap.nextSequence,
      lastBookTitle: gap.lastBookTitle
    },
    owned,
    { minScore: 0.58 }
  )
  if (!resolved) {
    Logger.info(`[purchaseSuggestionResolver] Dropped gap "${gap.seriesName}" #${gap.nextSequence} — no Audible US English match`)
    return null
  }

  if (resolved.asin && owned?.asins instanceof Set && owned.asins.has(normalizeAsin(resolved.asin))) {
    Logger.info(`[purchaseSuggestionResolver] Dropped gap "${gap.seriesName}" #${gap.nextSequence} — ASIN already owned`)
    return null
  }

  let score = Math.min(0.95, 0.7 + 0.25 * resolved.matchScore)
  score = applyFinishedAuthorBoost(score, resolved.author, ctx.finishedAuthorWeights || null)

  return {
    libraryItemId: null,
    title: resolved.title,
    author: resolved.author,
    seriesName: resolved.seriesName || gap.seriesName,
    seriesSequence: resolved.seriesSequence || gap.nextSequence,
    score,
    rationale: `Next in the ${gap.seriesName} series after "${gap.lastBookTitle}" (Audible US).`,
    coverUrl: resolved.coverUrl || resolved.cover || null,
    asin: resolved.asin || null,
    _provider: resolved.provider,
    _matchScore: resolved.matchScore
  }
}

module.exports = {
  PROVIDERS,
  normalizeTitleKey,
  normalizeAsin,
  isEnglishEdition,
  isOwnedHit,
  scoreProviderHit,
  buildSearchQueries,
  resolvePurchaseCandidate,
  validateLlmPurchase,
  resolveSeriesGap,
  applyFinishedAuthorBoost
}
