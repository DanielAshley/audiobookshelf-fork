const Path = require('path')
const fs = require('../libs/fsExtra')
const Logger = require('../Logger')

/**
 * Handoff-volume hygiene for the reprocess pipeline (T12.2).
 *
 * The complete/, review/ and fix/ dirs are dedicated scratch dirs: because jobs
 * are serialized, any entry present in them when a NEW job is enqueued is a
 * stale leftover from an aborted/crashed run — it must never be treated as the
 * new job's output (the apply step deletes the old library item based on it).
 * Instead of deleting leftovers (they may be the only copy of a previous run's
 * corrected files), they are moved into a stale/ quarantine dir for manual
 * inspection.
 */

const HANDOFF = '/book-processor-handoff'
const OUTPUT_SUBDIRS = ['complete', 'review', 'fix']
const STALE_SUBDIR = 'stale'

/**
 * Move one handoff entry into the quarantine dir (never deletes). The
 * destination is timestamped so repeated quarantines of same-named entries
 * don't collide.
 *
 * @param {string} srcPath - absolute path of the entry to quarantine
 * @param {string} [handoffPath] - handoff volume root (injectable for tests)
 * @returns {Promise<string|null>} the quarantined path, or null on failure
 */
async function quarantineEntry(srcPath, handoffPath = HANDOFF) {
  const destPath = Path.join(handoffPath, STALE_SUBDIR, `${Date.now()}-${Path.basename(srcPath)}`)
  try {
    await fs.ensureDir(Path.join(handoffPath, STALE_SUBDIR))
    await fs.move(srcPath, destPath, { overwrite: true })
    return destPath
  } catch (error) {
    Logger.error(`[reprocessHandoff] Failed to quarantine "${srcPath}" to "${destPath}": ${error.message}`)
    return null
  }
}

/**
 * Quarantine every leftover entry in the pipeline output dirs (complete/,
 * review/, fix/). Called before staging a new job, when no job is active —
 * anything found is stale by definition.
 *
 * @param {string} [handoffPath] - handoff volume root (injectable for tests)
 * @returns {Promise<string[]>} paths that were quarantined
 */
async function quarantineStaleOutputs(handoffPath = HANDOFF) {
  const quarantined = []
  for (const subdir of OUTPUT_SUBDIRS) {
    let entries = []
    try {
      entries = await fs.readdir(Path.join(handoffPath, subdir))
    } catch {
      continue // dir missing — nothing to do
    }
    for (const name of entries.filter((e) => !e.startsWith('.'))) {
      const srcPath = Path.join(handoffPath, subdir, name)
      const destPath = await quarantineEntry(srcPath, handoffPath)
      if (destPath) {
        Logger.warn(`[reprocessHandoff] Quarantined stale pipeline output "${srcPath}" → "${destPath}"`)
        quarantined.push(srcPath)
      }
    }
  }
  return quarantined
}

module.exports = { quarantineEntry, quarantineStaleOutputs, OUTPUT_SUBDIRS, STALE_SUBDIR }
