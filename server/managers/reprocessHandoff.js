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
// Scratch dir for building a staged copy before it is atomically renamed into
// new/ (see stageBookForPipeline) — under the SAME top-level handoff mount as
// new/, so the rename is a same-filesystem move, not a copy.
const STAGING_SUBDIR = '.staging'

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

/** Suffix of the set-aside original during an in-place apply (rollback-able) */
const IN_PLACE_BACKUP_SUFFIX = '.abs-reprocess-old'

/**
 * Place the corrected BOOK directory into the library (T12.5). Copies only the
 * book subtree — never the whole author tree — so an existing author folder's
 * sibling books are never merged into or overwritten. For a different-path
 * apply, an already-existing destination is a collision and the placement is
 * refused.
 *
 * The in-place branch (same folder, corrected metadata) REPLACES the folder
 * rather than merging into it — a merge leaves pre-existing files (e.g. the
 * duplicate copy the pipeline just collapsed) inside the corrected folder.
 * The original folder is set aside at `backupPath`; the caller deletes it only
 * after the corrected item validates, or restores it via
 * restoreInPlaceBackup() on failure.
 *
 * @param {{ bookDir: string, newBookPath: string, inPlace: boolean }} args
 * @returns {Promise<{ ok: boolean, reason: (string|null), backupPath?: string }>}
 */
async function placeCorrectedBook({ bookDir, newBookPath, inPlace }) {
  if (inPlace) {
    const backupPath = `${newBookPath}${IN_PLACE_BACKUP_SUFFIX}`
    await fs.remove(backupPath).catch(() => {}) // stale leftover from a crashed apply
    await fs.move(newBookPath, backupPath)
    try {
      await fs.copy(bookDir, newBookPath)
    } catch (error) {
      // Half-written copy — put the original back before failing
      await fs.remove(newBookPath).catch(() => {})
      await fs.move(backupPath, newBookPath, { overwrite: true }).catch(() => {})
      throw error
    }
    return { ok: true, reason: null, backupPath }
  }
  if (await fs.pathExists(newBookPath)) {
    return { ok: false, reason: `Destination already exists: ${newBookPath}` }
  }
  await fs.ensureDir(Path.dirname(newBookPath))
  await fs.copy(bookDir, newBookPath, { overwrite: false, errorOnExist: true })
  return { ok: true, reason: null }
}

/**
 * Undo an in-place placement: drop the (bad) corrected copy and move the
 * set-aside original back. Used when the rescanned corrected item fails
 * validation — the job fails but the library keeps the original files.
 *
 * @param {{ newBookPath: string, backupPath: string }} args
 */
async function restoreInPlaceBackup({ newBookPath, backupPath }) {
  await fs.remove(newBookPath)
  await fs.move(backupPath, newBookPath, { overwrite: true })
}

/**
 * Do two paths refer to the same physical directory/file? Compares device +
 * inode (follows symlinks), so it is true across symlinked roots and
 * case-insensitive mounts where a string comparison lies (T12.3). Missing
 * paths are never "equal".
 *
 * @param {string} pathA
 * @param {string} pathB
 * @returns {Promise<boolean>}
 */
async function pathsPhysicallyEqual(pathA, pathB) {
  try {
    const [statA, statB] = await Promise.all([fs.stat(pathA), fs.stat(pathB)])
    return statA.dev === statB.dev && statA.ino === statB.ino
  } catch {
    return false
  }
}

/**
 * Stage a book's files into the pipeline input dir (T12.10) — the copy that
 * used to run inside the HTTP enqueue request. Copies the source (folder, or
 * single file wrapped in a folder), strips prior book-processor sidecars so
 * the pipeline re-identifies from scratch (T11.12), and stamps the
 * `.abs-item-id` correlation marker (T12.2).
 *
 * The whole build happens in a scratch dir OUTSIDE new/ (T-race-01): a
 * multi-hundred-MB copy takes many seconds, and book-processor's own watcher
 * declares a folder "ready" once its size stops changing between polls — a
 * heuristic that can't tell a genuinely-finished folder from one that's merely
 * paused mid-copy. Building the folder in `.staging/` first and only then
 * atomically RENAMING it into new/ (both live under the same top-level
 * handoff mount, so the rename is a single filesystem operation, not a copy)
 * means book-processor's watcher can never observe a partial state — the
 * name doesn't exist in new/ until the fully-built, marker-stamped folder
 * appears there in one step. On failure the scratch copy is removed (it is
 * our own scratch, not user data).
 *
 * @param {{ sourcePath: string, stagedDir: string, isFile: boolean, itemId: string }} args
 * @returns {Promise<{ ok: boolean, reason: (string|null) }>}
 */
async function stageBookForPipeline({ sourcePath, stagedDir, isFile, itemId }) {
  // Sibling of new/'s parent (the handoff root) — same top-level mount as
  // stagedDir, whatever that root is (production HANDOFF, or a test temp dir).
  const stagingRoot = Path.join(Path.dirname(Path.dirname(stagedDir)), STAGING_SUBDIR)
  const buildDir = Path.join(stagingRoot, `${Path.basename(stagedDir)}-${process.pid}-${Date.now()}`)
  try {
    // Only one staging attempt is ever in flight (called only while the
    // pipeline is idle), so any pre-existing entry here is disposable scratch
    // orphaned by a crash mid-build — never applied, safe to wipe outright.
    await fs.remove(stagingRoot).catch(() => {})
    await fs.ensureDir(stagingRoot)
    if (isFile) {
      await fs.ensureDir(buildDir)
      await fs.copy(sourcePath, Path.join(buildDir, Path.basename(sourcePath)))
    } else {
      await fs.copy(sourcePath, buildDir)
    }
    await stripPriorSidecars(buildDir)
    await fs.writeFile(Path.join(buildDir, '.abs-item-id'), itemId)

    await fs.ensureDir(Path.dirname(stagedDir))
    // Don't merge into an unexpected leftover with the same name
    if (await fs.pathExists(stagedDir)) await fs.remove(stagedDir)
    await fs.move(buildDir, stagedDir) // same-filesystem rename — atomic, no partial-state window
    return { ok: true, reason: null }
  } catch (error) {
    Logger.error(`[reprocessHandoff] Failed to stage "${sourcePath}" into "${stagedDir}": ${error.message}`)
    await fs.remove(buildDir).catch(() => {})
    await fs.remove(stagedDir).catch(() => {})
    return { ok: false, reason: `Failed to stage book into the pipeline: ${error.message}` }
  }
}

/**
 * Remove prior book-processor sidecars from a staged copy (keeps audio + cover).
 * The pipeline treats an existing metadata.json as an override, which would make
 * a re-process reuse the (possibly wrong) metadata — so strip it before handoff
 * (T11.12). ABS's own files (metadata.abs, desc.txt, …) are left alone.
 *
 * @param {string} dir
 */
async function stripPriorSidecars(dir) {
  const SIDECAR_NAMES = new Set(['metadata.json', 'metadata.txt'])
  try {
    const entries = await fs.readdir(dir)
    for (const name of entries) {
      const lower = name.toLowerCase()
      if (SIDECAR_NAMES.has(lower) || lower.includes('processing_log')) {
        await fs.remove(Path.join(dir, name)).catch(() => {})
      }
    }
  } catch (error) {
    Logger.warn(`[reprocessHandoff] Failed to strip prior sidecars in ${dir}: ${error.message}`)
  }
}

/**
 * Read only the LAST `lineCount` lines of a file, bounded to the final
 * `maxBytes` (T12.9) — the pipeline log is unbounded and append-only, so a
 * whole-file read grows without limit over the deployment's lifetime.
 *
 * @param {string} filePath
 * @param {number} lineCount
 * @param {number} [maxBytes]
 * @returns {Promise<string|null>} the tail, or null when unreadable
 */
async function readLastLines(filePath, lineCount, maxBytes = 64 * 1024) {
  try {
    const { size } = await fs.stat(filePath)
    const start = Math.max(0, size - maxBytes)
    let text = ''
    for await (const chunk of fs.createReadStream(filePath, { start, encoding: 'utf8' })) text += chunk
    let lines = text.split('\n')
    // When reading from mid-file the first line is almost certainly partial — drop it
    if (start > 0 && lines.length) lines = lines.slice(1)
    return lines.slice(-lineCount).join('\n')
  } catch {
    return null
  }
}

module.exports = { quarantineEntry, quarantineStaleOutputs, pathsPhysicallyEqual, placeCorrectedBook, restoreInPlaceBackup, readLastLines, stageBookForPipeline, stripPriorSidecars, IN_PLACE_BACKUP_SUFFIX, OUTPUT_SUBDIRS, STALE_SUBDIR }
