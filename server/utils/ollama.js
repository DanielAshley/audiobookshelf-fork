/**
 * Ollama client utility for ABS AI features (suggestions, next-book, purchases).
 *
 * Configuration (in priority order):
 *  1. ServerSettings: aiEnabled, ollamaUrl, ollamaModel (set via UI/API in T4.2)
 *  2. Env vars: OLLAMA_BASE_URL, OLLAMA_MODEL (mirrors book-processor conventions)
 *  3. Hardcoded defaults: http://localhost:11434, no model (will error clearly)
 *
 * All public functions degrade gracefully — they never throw; callers receive
 * null / { error } on failure so AI features are always opt-in.
 */

const axios = require('axios')
const Logger = require('../Logger')

const DEFAULT_BASE_URL = 'http://localhost:11434'
const REQUEST_TIMEOUT_MS = 30000 // 30 s — generous for local LLM inference

/**
 * Resolve current Ollama config from settings → env → defaults.
 * Database is optional here (early-boot safety).
 *
 * @returns {{ baseUrl: string, model: string|null, enabled: boolean }}
 */
function getConfig() {
  let baseUrl = process.env.OLLAMA_BASE_URL || DEFAULT_BASE_URL
  let model = process.env.OLLAMA_MODEL || null
  let enabled = true

  try {
    const Database = require('../Database')
    const settings = Database.serverSettings
    if (settings) {
      if (settings.aiEnabled === false) enabled = false
      if (settings.ollamaUrl) baseUrl = settings.ollamaUrl
      if (settings.ollamaModel) model = settings.ollamaModel
    }
  } catch {
    // Database not yet initialised — fall back to env/defaults
  }

  return { baseUrl: baseUrl.replace(/\/$/, ''), model, enabled }
}

/**
 * Check whether the Ollama server is reachable and the configured model is available.
 *
 * @returns {Promise<{ reachable: boolean, reason: string }>}
 */
async function isReachable() {
  const { baseUrl, model } = getConfig()
  try {
    const response = await axios.get(`${baseUrl}/api/tags`, { timeout: 5000 })
    const models = (response.data?.models || []).map((m) => m.name)
    if (model && !models.some((m) => m === model || m.startsWith(model + ':'))) {
      return { reachable: true, reason: `Ollama reachable at ${baseUrl} but model "${model}" not found (available: ${models.join(', ') || 'none'})` }
    }
    return { reachable: true, reason: `Ollama reachable at ${baseUrl}${model ? `, model "${model}" present` : ''}` }
  } catch (err) {
    return { reachable: false, reason: `Ollama unreachable at ${baseUrl}: ${err.message}` }
  }
}

/**
 * Fetch the list of model names from an Ollama server.
 * Never throws — returns { success, models, error }. Used by the settings UI to
 * validate the URL (T4.7) and populate the model dropdown (T4.8).
 *
 * @param {string} [baseUrl] - Override the configured URL (e.g. the value being edited)
 * @returns {Promise<{ success: boolean, models: string[], error: string|null }>}
 */
async function listModels(baseUrl) {
  const url = (baseUrl || getConfig().baseUrl || DEFAULT_BASE_URL).replace(/\/$/, '')
  try {
    const response = await axios.get(`${url}/api/tags`, { timeout: 5000 })
    const models = (response.data?.models || []).map((m) => m.name).filter(Boolean)
    return { success: true, models, error: null }
  } catch (err) {
    return { success: false, models: [], error: err.message }
  }
}

/**
 * Send a prompt to Ollama and return parsed JSON.
 * Uses the /api/generate endpoint with format:"json" for reliable JSON output.
 *
 * @param {string} prompt - The full prompt text (include JSON schema/examples in the prompt itself)
 * @param {object} [options]
 * @param {string} [options.model] - Override the configured model for this call
 * @param {number} [options.timeoutMs] - Override default timeout
 * @param {string} [options.system] - Optional system prompt
 * @returns {Promise<object|null>} Parsed JSON object, or null on any error
 */
async function promptJSON(prompt, options = {}) {
  const config = getConfig()

  if (!config.enabled) {
    Logger.debug('[Ollama] AI features disabled — skipping prompt')
    return null
  }

  const model = options.model || config.model
  if (!model) {
    Logger.warn('[Ollama] No model configured (set OLLAMA_MODEL or aiEnabled server setting)')
    return null
  }

  const numPredict = Number.isFinite(options.numPredict) ? options.numPredict : 800
  const body = {
    model,
    prompt,
    format: 'json',
    stream: false,
    // Disable "thinking" for structured/JSON calls: reasoning models (e.g. qwen3)
    // otherwise spend the token budget on chain-of-thought and return an empty
    // `response`. Safe no-op on non-thinking models. (Fixes empty rationales — T5.7.)
    think: false,
    options: { num_predict: numPredict }
  }
  if (options.system) body.system = options.system

  try {
    const response = await axios.post(`${config.baseUrl}/api/generate`, body, {
      timeout: options.timeoutMs || REQUEST_TIMEOUT_MS
    })

    const raw = response.data?.response
    if (!raw) {
      Logger.warn('[Ollama] Empty response from model')
      return null
    }

    const parsed = parseJsonLoose(raw)
    if (parsed == null) {
      Logger.warn(`[Ollama] Model response was not valid JSON: ${String(raw).slice(0, 200)}`)
      return null
    }
    return parsed
  } catch (err) {
    if (err.code === 'ECONNREFUSED' || err.code === 'ENOTFOUND' || err.code === 'ECONNRESET') {
      Logger.debug(`[Ollama] Server unreachable (${err.code}) — skipping AI step`)
    } else if (err.code === 'ECONNABORTED' || err.message?.includes('timeout')) {
      Logger.warn(`[Ollama] Request timed out after ${options.timeoutMs || REQUEST_TIMEOUT_MS}ms`)
    } else {
      Logger.warn(`[Ollama] Request failed: ${err.message}`)
    }
    return null
  }
}

/**
 * Parse model JSON, tolerating markdown fences and truncated-but-salvageable payloads.
 * @param {string} raw
 * @returns {object|array|null}
 */
function parseJsonLoose(raw) {
  if (raw == null) return null
  let text = String(raw).trim()
  if (!text) return null

  // Strip ```json ... ``` fences if the model ignored format:json
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fence) text = fence[1].trim()

  const attempts = [text]
  // Prefer array extract for recommendation lists
  const arr = text.match(/\[[\s\S]*\]/)
  if (arr) attempts.push(arr[0])
  const obj = text.match(/\{[\s\S]*\}/)
  if (obj) attempts.push(obj[0])

  for (const candidate of attempts) {
    try {
      return JSON.parse(candidate)
    } catch {
      // continue
    }
  }

  // Last resort: truncate to last complete } or ] for cut-off responses
  for (const endChar of ['}', ']']) {
    const idx = text.lastIndexOf(endChar)
    if (idx > 0) {
      try {
        return JSON.parse(text.slice(0, idx + 1))
      } catch {
        // continue
      }
    }
  }
  return null
}

module.exports = { getConfig, isReachable, listModels, promptJSON, parseJsonLoose }
