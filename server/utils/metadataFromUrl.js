/**
 * Fetch a public book page URL and extract metadata (title/author/cover/etc).
 *
 * Strategy:
 *  1. HTTP GET with SSRF filter (same posture as cover/podcast downloads)
 *  2. Deterministic scrape of Open Graph / Twitter / standard meta tags + JSON-LD Book
 *  3. Optional Ollama pass over stripped page text to fill/clean fields when AI is enabled
 *
 * Used by the reprocess review UI "From URL" provider option (and any other
 * user-initiated "I found the right page" flow).
 */

const axios = require('axios')
const ssrfFilter = require('./ssrfRequestFilter')
const Logger = require('../Logger')
const htmlSanitizer = require('./htmlSanitizer')
const ollama = require('./ollama')

const USER_AGENT = 'audiobookshelf (+https://audiobookshelf.org)'
const FETCH_TIMEOUT_MS = 20000
const MAX_HTML_BYTES = 2 * 1024 * 1024 // 2 MB — enough for product pages, blocks huge dumps
const MAX_TEXT_FOR_AI = 12000

/**
 * @typedef {Object} BookMetadataFromUrl
 * @property {string} [title]
 * @property {string} [subtitle]
 * @property {string} [author]
 * @property {string} [narrator]
 * @property {string} [description]
 * @property {string} [cover]
 * @property {string} [publisher]
 * @property {string} [publishedYear]
 * @property {string} [asin]
 * @property {string} [isbn]
 * @property {string} [series]
 * @property {string} [sequence]
 * @property {string} sourceUrl
 * @property {string[]} sources - which extractors contributed (og, jsonld, ai, …)
 */

/**
 * @param {string} url
 * @returns {Promise<{ html: string, finalUrl: string }>}
 */
async function fetchHtml(url) {
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    throw new Error('Invalid URL')
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('URL must be http or https')
  }

  const response = await axios({
    url,
    method: 'GET',
    responseType: 'text',
    maxContentLength: MAX_HTML_BYTES,
    maxBodyLength: MAX_HTML_BYTES,
    timeout: FETCH_TIMEOUT_MS,
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8'
    },
    // Follow a few redirects manually only when SSRF filter is disabled; with
    // ssrf-req-filter, axios still follows same-host redirects safely enough for product pages.
    maxRedirects: 5,
    httpAgent: global.DisableSsrfRequestFilter?.(url) ? null : ssrfFilter(url),
    httpsAgent: global.DisableSsrfRequestFilter?.(url) ? null : ssrfFilter(url),
    validateStatus: (s) => s >= 200 && s < 400
  })

  const contentType = String(response.headers?.['content-type'] || '')
  if (contentType && !/html|xml|text\/plain/i.test(contentType)) {
    throw new Error(`URL did not return HTML (content-type: ${contentType})`)
  }

  const html = typeof response.data === 'string' ? response.data : String(response.data || '')
  if (!html.trim()) throw new Error('Empty response body')

  return {
    html: html.slice(0, MAX_HTML_BYTES),
    finalUrl: response.request?.res?.responseUrl || url
  }
}

/**
 * Pull a meta content value for property/name (attribute order tolerant).
 * @param {string} html
 * @param {string} key
 * @returns {string|null}
 */
function metaContent(html, key) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const patterns = [
    new RegExp(`<meta[^>]+(?:property|name)\\s*=\\s*["']${escaped}["'][^>]+content\\s*=\\s*["']([^"']+)["'][^>]*>`, 'i'),
    new RegExp(`<meta[^>]+content\\s*=\\s*["']([^"']+)["'][^>]+(?:property|name)\\s*=\\s*["']${escaped}["'][^>]*>`, 'i')
  ]
  for (const re of patterns) {
    const m = html.match(re)
    if (m?.[1]) return decodeHtmlEntities(m[1].trim())
  }
  return null
}

function decodeHtmlEntities(str) {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
}

function extractTitleTag(html) {
  const m = html.match(/<title[^>]*>([^<]+)<\/title>/i)
  return m?.[1] ? decodeHtmlEntities(m[1].trim()) : null
}

/**
 * Parse application/ld+json blocks looking for Book / Product / CreativeWork.
 * @param {string} html
 * @returns {object}
 */
function extractJsonLd(html) {
  const out = {}
  const re = /<script[^>]+type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi
  let match
  while ((match = re.exec(html))) {
    let data
    try {
      data = JSON.parse(match[1].trim())
    } catch {
      continue
    }
    const nodes = Array.isArray(data) ? data : data['@graph'] && Array.isArray(data['@graph']) ? data['@graph'] : [data]
    for (const node of nodes) {
      if (!node || typeof node !== 'object') continue
      const type = Array.isArray(node['@type']) ? node['@type'].join(',') : String(node['@type'] || '')
      if (!/book|product|creativework|audiobook/i.test(type) && !node.name) continue

      if (node.name && !out.title) out.title = String(node.name)
      if (node.headline && !out.title) out.title = String(node.headline)
      if (node.alternativeHeadline && !out.subtitle) out.subtitle = String(node.alternativeHeadline)
      if (node.description && !out.description) out.description = String(node.description)

      const author = node.author || node.creator
      if (author && !out.author) {
        if (typeof author === 'string') out.author = author
        else if (Array.isArray(author)) {
          out.author = author
            .map((a) => (typeof a === 'string' ? a : a?.name))
            .filter(Boolean)
            .join(', ')
        } else if (author.name) out.author = String(author.name)
      }

      const image = node.image
      if (image && !out.cover) {
        if (typeof image === 'string') out.cover = image
        else if (Array.isArray(image)) out.cover = typeof image[0] === 'string' ? image[0] : image[0]?.url
        else if (image.url) out.cover = String(image.url)
      }

      if (node.publisher && !out.publisher) {
        out.publisher = typeof node.publisher === 'string' ? node.publisher : node.publisher?.name
      }
      if (node.datePublished && !out.publishedYear) {
        const y = String(node.datePublished).match(/(\d{4})/)
        if (y) out.publishedYear = y[1]
      }
      if (node.isbn && !out.isbn) out.isbn = String(node.isbn)
      if (node.bookEdition && !out.subtitle) out.subtitle = String(node.bookEdition)

      // Prefer Book-typed nodes; keep scanning for better fields
      if (/book|audiobook/i.test(type) && out.title) break
    }
  }
  return out
}

/**
 * Deterministic HTML scrape (no AI).
 * @param {string} html
 * @param {string} pageUrl
 * @returns {BookMetadataFromUrl}
 */
function scrapeHtml(html, pageUrl) {
  const sources = []
  const meta = {
    title: metaContent(html, 'og:title') || metaContent(html, 'twitter:title') || extractTitleTag(html),
    description: metaContent(html, 'og:description') || metaContent(html, 'twitter:description') || metaContent(html, 'description'),
    cover: metaContent(html, 'og:image') || metaContent(html, 'twitter:image') || metaContent(html, 'twitter:image:src'),
    author: metaContent(html, 'books:author') || metaContent(html, 'author') || metaContent(html, 'article:author'),
    sourceUrl: pageUrl,
    sources: []
  }
  if (meta.title || meta.cover || meta.description) sources.push('meta')

  const ld = extractJsonLd(html)
  if (Object.keys(ld).length) {
    sources.push('jsonld')
    for (const [k, v] of Object.entries(ld)) {
      if (v && !meta[k]) meta[k] = v
    }
  }

  // Absolute-ify relative cover URLs
  if (meta.cover) {
    try {
      meta.cover = new URL(meta.cover, pageUrl).toString()
    } catch {
      // leave as-is
    }
  }

  // Audible ASIN from URL path
  const asinMatch = pageUrl.match(/\/(?:pd|pd\/[^/]+|asin)\/([A-Z0-9]{10})(?:[/?]|$)/i) || pageUrl.match(/[?&]asin=([A-Z0-9]{10})/i)
  if (asinMatch) meta.asin = asinMatch[1].toUpperCase()

  // Goodreads / Amazon-ish year from title " (2024)"
  if (!meta.publishedYear && meta.title) {
    const y = meta.title.match(/\((\d{4})\)\s*$/)
    if (y) meta.publishedYear = y[1]
  }

  meta.sources = sources
  // Sanitize free-text fields that may contain markup
  if (meta.description) meta.description = htmlSanitizer.sanitize(meta.description)
  return meta
}

/**
 * Strip tags to plain text for the AI prompt (length-capped).
 * @param {string} html
 * @returns {string}
 */
function htmlToPlainText(html) {
  let t = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
  t = htmlSanitizer.stripAllTags(t, true)
  t = t.replace(/\s+/g, ' ').trim()
  return t.slice(0, MAX_TEXT_FOR_AI)
}

/**
 * Optional Ollama refinement — only runs when AI is enabled and reachable.
 * Merges non-empty fields into `base` without wiping solid scrape results.
 *
 * @param {BookMetadataFromUrl} base
 * @param {string} plainText
 * @param {string} pageUrl
 * @returns {Promise<BookMetadataFromUrl>}
 */
async function enrichWithAi(base, plainText, pageUrl) {
  if (!plainText || plainText.length < 80) return base

  const prompt = `You extract audiobook/book metadata from a web page.
Return ONLY a JSON object with these optional string fields (omit unknowns):
title, subtitle, author, narrator, description, cover (absolute image URL if present in the text), publisher, publishedYear (4-digit year), asin, isbn, series, sequence.

Rules:
- Prefer the main book/audiobook being sold or described, not site chrome.
- author is the writer; narrator is the performer if mentioned.
- description: 1-3 short paragraphs, plain text, no HTML.
- cover must be an absolute http(s) URL if you include it.
- Do not invent ASINs or ISBNs.

Page URL: ${pageUrl}

Page text:
${plainText}`

  const parsed = await ollama.promptJSON(prompt, {
    system: 'You are a careful metadata extraction assistant for a self-hosted audiobook library.',
    timeoutMs: 60000
  })
  if (!parsed || typeof parsed !== 'object') return base

  const merged = { ...base, sources: [...(base.sources || [])] }
  const fields = ['title', 'subtitle', 'author', 'narrator', 'description', 'cover', 'publisher', 'publishedYear', 'asin', 'isbn', 'series', 'sequence']
  let used = false
  for (const key of fields) {
    const val = parsed[key]
    if (typeof val !== 'string') continue
    const cleaned = val.trim()
    if (!cleaned) continue
    // Prefer AI only to fill blanks, except description (AI often cleans HTML better)
    if (!merged[key] || (key === 'description' && cleaned.length > String(merged[key] || '').length / 2)) {
      merged[key] = key === 'description' ? htmlSanitizer.sanitize(cleaned) : cleaned
      used = true
    }
  }
  if (merged.cover) {
    try {
      merged.cover = new URL(merged.cover, pageUrl).toString()
    } catch {
      // drop bad cover
      if (!String(merged.cover).startsWith('http')) delete merged.cover
    }
  }
  if (used) merged.sources = [...new Set([...(merged.sources || []), 'ai'])]
  return merged
}

/**
 * Full pipeline: fetch → scrape → optional AI.
 *
 * @param {string} url
 * @param {{ useAi?: boolean }} [options]
 * @returns {Promise<BookMetadataFromUrl>}
 */
async function metadataFromUrl(url, options = {}) {
  const useAi = options.useAi !== false
  Logger.info(`[metadataFromUrl] Fetching ${url}`)
  const { html, finalUrl } = await fetchHtml(url)
  let meta = scrapeHtml(html, finalUrl)

  if (useAi) {
    try {
      const plain = htmlToPlainText(html)
      meta = await enrichWithAi(meta, plain, finalUrl)
    } catch (err) {
      Logger.warn(`[metadataFromUrl] AI enrich failed (continuing with scrape): ${err.message}`)
    }
  }

  if (!meta.title && !meta.cover && !meta.author) {
    throw new Error('Could not extract book metadata from that URL')
  }

  Logger.info(`[metadataFromUrl] Extracted title="${meta.title || ''}" author="${meta.author || ''}" cover=${meta.cover ? 'yes' : 'no'} sources=${(meta.sources || []).join(',')}`)
  return meta
}

/**
 * Shape into the same loose "search result" object the reprocess UI expects.
 * @param {BookMetadataFromUrl} meta
 */
function toSearchResult(meta) {
  const result = {
    title: meta.title || '',
    author: meta.author || '',
    cover: meta.cover || null,
    description: meta.description || null,
    publisher: meta.publisher || null,
    publishedYear: meta.publishedYear || null,
    asin: meta.asin || null,
    isbn: meta.isbn || null,
    subtitle: meta.subtitle || null,
    narrator: meta.narrator || null,
    provider: 'url',
    sourceUrl: meta.sourceUrl,
    sources: meta.sources || []
  }
  if (meta.series) {
    result.series = [{ series: meta.series, sequence: meta.sequence || '' }]
  }
  return result
}

module.exports = {
  metadataFromUrl,
  toSearchResult,
  // exported for unit testing
  scrapeHtml,
  extractJsonLd,
  htmlToPlainText
}
