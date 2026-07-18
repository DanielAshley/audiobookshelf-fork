const Path = require('path')
const fs = require('../libs/fsExtra')
const Logger = require('../Logger')
const Database = require('../Database')
const SocketAuthority = require('../SocketAuthority')
const LibraryItemScanner = require('../scanner/LibraryItemScanner')
const Watcher = require('../Watcher')
const { decideStatus, computeApplyPaths, checkOutputMarker, checkJobTimeout, isPathWithin, validateCorrectedItem } = require('./reprocessLogic')
const { quarantineEntry, quarantineStaleOutputs, pathsPhysicallyEqual, placeCorrectedBook, restoreInPlaceBackup, readLastLines, stageBookForPipeline, IN_PLACE_BACKUP_SUFFIX } = require('./reprocessHandoff')
const { enqueueReprocessJob } = require('./reprocessService')
const { findBrokenBookItems, findCoverlessBookItems } = require('../utils/brokenBookDetector')

/**
 * Epic 11 — autonomous orchestration of reprocess jobs.
 *
 * Polls the shared handoff volume and advances each ReprocessJob's status/stage
 * without user intervention. Because jobs are serialized (one at a time) and the
 * handoff complete/review/fix dirs are dedicated scratch dirs, any entry that
 * appears in them belongs to the active job.
 *
 * Stage detection (no pipeline API needed):
 *   - book still in new/                  → staging (awaiting pickup)
 *   - new/ empty, no terminal output yet  → processing (convert/transcribe/identify)
 *   - entry in complete/                  → completing  (hand off to T11.7 apply)
 *   - entry in review/ | fix/             → review | fix (await manual fallback, T11.9)
 *
 * See docs/reprocess-pipeline.md.
 */

const HANDOFF = '/book-processor-handoff'
// review/fix outputs are moved here (out of the pipeline dirs) so parked jobs
// don't hold the single pipeline slot — see parkOutput.
const PARKED_SUBDIR = 'parked'
const POLL_INTERVAL_MS = 20000
const LOG_TAIL_LINES = 60
// Idle auto-fix sweeps are throttled: the detector query need not run every 20s tick
const AUTO_SWEEP_INTERVAL_MS = 2 * 60 * 1000

class ReprocessManager {
  constructor() {
    this.interval = null
    this.ticking = false
    this.nextAutoSweepAt = 0
  }

  /**
   * Ask for an auto-fix sweep on the next tick, bypassing the idle throttle
   * (used by the post-scan hook, T13.7).
   */
  requestAutoSweep() {
    this.nextAutoSweepAt = 0
  }

  init() {
    if (this.interval) return
    this.interval = setInterval(() => {
      this.tick().catch((err) => Logger.error('[ReprocessManager] tick error:', err))
    }, POLL_INTERVAL_MS)
    Logger.info(`[ReprocessManager] Started (polling every ${POLL_INTERVAL_MS / 1000}s)`)
  }

  async tick() {
    if (this.ticking) return
    this.ticking = true
    try {
      // Is a book currently occupying the pipeline? staging/processing/completing
      // are driven here; review/fix are parked for the manual fallback and hold
      // the slot (nothing new starts until they are resolved/cancelled).
      const pipelineJob = await Database.reprocessJobModel.findOne({
        where: { status: ['staging', 'processing', 'completing'] },
        order: [['createdAt', 'ASC']]
      })

      if (pipelineJob) {
        // Stuck-job recovery (T12.6): a wedged in-pipeline job would otherwise
        // block the whole queue forever (and re-run the apply every tick).
        const timeout = checkJobTimeout({
          status: pipelineJob.status,
          startedAtMs: pipelineJob.startedAt?.getTime(),
          applyAttempts: pipelineJob.result?.applyAttempts,
          nowMs: Date.now()
        })
        if (timeout.expired) return await this.failStuckJob(pipelineJob, timeout.reason)

        if (pipelineJob.status === 'completing') {
          // Count the attempt BEFORE applying so a crash mid-apply is still bounded
          await pipelineJob.update({ result: { ...(pipelineJob.result || {}), applyAttempts: (pipelineJob.result?.applyAttempts || 0) + 1 } })
          await this.applyCompleted(pipelineJob)
        } else await this.advance(pipelineJob)
        return
      }

      // No book is IN the pipeline. review/fix jobs are PARKED (their output was
      // moved out of the pipeline dirs into parked/ — see parkOutput), so they
      // no longer hold the slot and the queue keeps draining past them. A human
      // resolves them whenever; they never block new work.

      // Stage the oldest queued job (the head of the reprocess queue), else run
      // the auto-fix sweep which may enqueue more work.
      const nextQueued = await Database.reprocessJobModel.findOne({
        where: { status: 'queued' },
        order: [['createdAt', 'ASC']]
      })
      if (nextQueued) {
        await this.stageJob(nextQueued)
        return
      }

      await this.maybeAutoEnqueue()
    } finally {
      this.ticking = false
    }
  }

  async advance(job) {
    const [newEntries, completeEntries, reviewEntries, fixEntries] = await Promise.all([
      this.listEntries('new'),
      this.listEntries('complete'),
      this.listEntries('review'),
      this.listEntries('fix')
    ])

    const decision = decideStatus({
      newCount: newEntries.length,
      completeCount: completeEntries.length,
      reviewCount: reviewEntries.length,
      fixCount: fixEntries.length
    })
    const status = decision.status
    const stage = decision.stage
    const reachedTerminal = decision.terminal
    const result = { ...(job.result || {}) }
    if (decision.kind === 'complete') {
      result.completePath = Path.join(HANDOFF, 'complete', completeEntries[0])
    } else if (decision.kind === 'review' || decision.kind === 'fix') {
      // Book landed in review/fix — its pipeline work is done, it just needs a
      // human. Move the output OUT of the pipeline dir into parked/<jobId> so it
      // stops occupying the slot (queue keeps draining) and review/fix is left
      // clear for the next book. Only one book is ever in the pipeline, so this
      // entry is unambiguously this job's.
      const srcName = decision.kind === 'review' ? reviewEntries[0] : fixEntries[0]
      const parkedPath = await this.parkOutput(job.id, Path.join(HANDOFF, decision.kind, srcName))
      result.parkedPath = parkedPath
      result.parkedKind = decision.kind
      // Back-compat fields the monitor reads:
      if (decision.kind === 'review') result.reviewPath = parkedPath || Path.join(HANDOFF, 'review', srcName)
      else result.fixPath = parkedPath || Path.join(HANDOFF, 'fix', srcName)
    }

    const updates = {}
    if (status !== job.status) updates.status = status
    if (stage !== job.stage) updates.stage = stage
    if (!job.logPath) updates.logPath = Path.join(HANDOFF, 'audiobooks.log')

    if (reachedTerminal) {
      result.logTail = await this.tailLog(LOG_TAIL_LINES)
      // review/fix are terminal here; completing hands off to T11.7 (which sets finishedAt)
      if (status !== 'completing') updates.finishedAt = new Date()
    }
    if (JSON.stringify(result) !== JSON.stringify(job.result || {})) updates.result = result

    if (Object.keys(updates).length) {
      const prevStatus = job.status
      await job.update(updates)
      // Live-update the monitor page (T11.8)
      SocketAuthority.adminEmitter('reprocess_jobs_updated', { jobId: job.id, status, oldLibraryItemId: job.oldLibraryItemId, newLibraryItemId: job.newLibraryItemId })
      if (updates.status) {
        Logger.info(`[ReprocessManager] Job ${job.id} (item ${job.oldLibraryItemId}): ${prevStatus} → ${status}${stage ? ` [${stage}]` : ''}`)
      }
    }
  }

  /**
   * Apply a finished pipeline result (T11.7): delete + recreate. Move the corrected
   * output tree into the ABS library, scan it into a NEW item, then delete the old
   * item + folder. The new item is created BEFORE the old is removed, so a failure
   * never leaves the book missing. On any error the old item is left intact.
   */
  async applyCompleted(job) {
    const fail = async (msg, err) => {
      Logger.error(`[ReprocessManager] Job ${job.id} apply failed: ${msg}`, err || '')
      // Quarantine (never delete) the complete/ scratch so a failed apply doesn't
      // block the next job's detection but the output stays inspectable (T12.2)
      if (job.result?.completePath && (await fs.pathExists(job.result.completePath))) {
        await quarantineEntry(job.result.completePath)
      }
      await job.update({ status: 'failed', error: msg, finishedAt: new Date() })
      SocketAuthority.adminEmitter('reprocess_jobs_updated', { jobId: job.id, status: 'failed', oldLibraryItemId: job.oldLibraryItemId, newLibraryItemId: job.newLibraryItemId })
    }

    const completePath = job.result?.completePath // HANDOFF/complete/<Author>
    if (!completePath || !(await fs.pathExists(completePath))) return fail('No complete/ output found to apply')

    const bookDir = await this.findBookDir(completePath)
    if (!bookDir) return fail('No audio file found in the pipeline output')

    // Correlation safety (T12.2): the output MUST carry this job's marker — a
    // missing marker is a hard fail, never a pass (stale/foreign output would
    // otherwise drive the delete of this job's item).
    let markerId = null
    try {
      markerId = (await fs.readFile(Path.join(bookDir, '.abs-item-id'), 'utf8')).trim()
    } catch {}
    const marker = checkOutputMarker({ markerId, expectedItemId: job.oldLibraryItemId })
    if (!marker.ok) return fail(marker.reason)

    const oldItem = await Database.libraryItemModel.getExpandedById(job.oldLibraryItemId)
    if (!oldItem) return fail('Old library item no longer exists')
    const oldPath = oldItem.path

    const library = await Database.libraryModel.findByPk(oldItem.libraryId, { include: Database.libraryFolderModel })
    const folder = (library?.libraryFolders || []).find((f) => f.id === oldItem.libraryFolderId) || library?.libraryFolders?.[0]
    if (!library || !folder) return fail('Could not resolve the library/folder for the old item')
    const libraryRoot = folder.path

    // Move the corrected top-level (author) tree into the library root.
    // samePath by string compare is not enough: on a symlinked or
    // case-insensitive library mount the same physical folder can have two
    // different spellings — check device+inode identity too, BEFORE the copy,
    // so a physically-same path routes to the in-place branch instead of
    // delete+recreate deleting the files it just wrote (T12.3).
    const { newBookPath, samePath: sameByString } = computeApplyPaths({ completePath, bookDir, libraryRoot, oldPath })
    const samePath = sameByString || (await pathsPhysicallyEqual(oldPath, newBookPath))
    if (samePath && !sameByString) {
      Logger.info(`[ReprocessManager] Job ${job.id}: "${oldPath}" and "${newBookPath}" are the same physical folder (symlink/case-insensitive mount) — applying in place`)
    }

    // Watcher quiescing (T12.7): the copy + old-folder removal below happen in
    // the live library root — ignore both paths for the duration so the folder
    // watcher can't fire scanFilesChanged concurrently with our own scan
    // (duplicate item / in-place rescan collision). removeIgnoreDir keeps the
    // ignore for a further 5s, absorbing the watcher's delayed events.
    Watcher.addIgnoreDir(newBookPath)
    Watcher.addIgnoreDir(oldPath)
    Watcher.addIgnoreDir(`${newBookPath}${IN_PLACE_BACKUP_SUFFIX}`) // in-place set-aside lives beside the target
    try {
      await this.applyPlacementAndScan(job, { fail, completePath, bookDir, oldItem, oldPath, library, folder, newBookPath, samePath })
    } finally {
      Watcher.removeIgnoreDir(newBookPath)
      Watcher.removeIgnoreDir(oldPath)
      Watcher.removeIgnoreDir(`${newBookPath}${IN_PLACE_BACKUP_SUFFIX}`)
    }
  }

  /**
   * The destructive half of applyCompleted — runs with the watcher ignoring
   * the target paths (T12.7).
   */
  async applyPlacementAndScan(job, { fail, completePath, bookDir, oldItem, oldPath, library, folder, newBookPath, samePath }) {
    // Place only the corrected BOOK dir (T12.5) — an existing author folder's
    // sibling books are never merged into/overwritten; a pre-existing
    // destination (different-path apply) is a collision → fail, old item intact.
    let placement
    try {
      placement = await placeCorrectedBook({ bookDir, newBookPath, inPlace: samePath })
      if (!placement.ok) return fail(placement.reason)
    } catch (err) {
      return fail('Failed to place corrected files into the library', err)
    }
    await fs.remove(Path.join(newBookPath, '.abs-item-id')).catch(() => {}) // drop our internal marker from the live copy

    if (samePath) {
      // Corrected metadata maps to the SAME folder — delete+recreate is
      // impossible, so the folder was REPLACED (original set aside at
      // placement.backupPath) and the existing item is rescanned in place,
      // keeping the item id (and its progress). The original is only
      // discarded once the corrected item validates (T12.4 for in-place);
      // any failure restores it.
      const rollback = async (msg, err) => {
        await restoreInPlaceBackup({ newBookPath, backupPath: placement.backupPath }).catch((restoreErr) => {
          Logger.error(`[ReprocessManager] Job ${job.id}: FAILED to restore the original folder from "${placement.backupPath}": ${restoreErr.message}`)
        })
        await LibraryItemScanner.scanLibraryItem(oldItem.id).catch(() => {})
        return fail(msg, err)
      }
      try {
        await LibraryItemScanner.scanLibraryItem(oldItem.id)
      } catch (err) {
        return rollback('In-place rescan of the corrected item failed', err)
      }
      const expanded = await Database.libraryItemModel.getExpandedById(oldItem.id)
      const correctedAudioFiles = expanded?.media?.audioFiles || []
      const validation = validateCorrectedItem({
        audioFileCount: correctedAudioFiles.length,
        totalDuration: correctedAudioFiles.reduce((total, af) => total + (af.duration || 0), 0)
      })
      if (!validation.ok) {
        return rollback(`${validation.reason} — restored the original files`)
      }
      await fs.remove(placement.backupPath).catch(() => {})
      await fs.remove(completePath).catch(() => {})
      await job.update({ status: 'complete', stage: 'complete', newLibraryItemId: oldItem.id, finishedAt: new Date(), error: null, result: { ...(job.result || {}), inPlace: true } })
      SocketAuthority.adminEmitter('reprocess_jobs_updated', { jobId: job.id, status: 'complete', oldLibraryItemId: job.oldLibraryItemId, newLibraryItemId: job.newLibraryItemId })
      Logger.info(`[ReprocessManager] Job ${job.id}: applied in place (path unchanged) — replaced folder and rescanned item ${oldItem.id} at ${newBookPath}`)
      return
    }

    // Different path → delete + recreate. Create the new item BEFORE removing the old.
    let newItem = null
    try {
      newItem = await LibraryItemScanner.scanPotentialNewLibraryItem(newBookPath, library, folder, false)
    } catch (err) {
      return fail('Scan of the corrected item failed', err)
    }
    if (!newItem) return fail('Scan produced no new library item')

    // T12.4: never destroy the original until the corrected item is proven to
    // be a playable book. On failure, undo the half-applied copy (drop the new
    // item + its copied files) — the old item and files stay untouched.
    const expandedNew = await Database.libraryItemModel.getExpandedById(newItem.id)
    const newAudioFiles = expandedNew?.media?.audioFiles || []
    const validation = validateCorrectedItem({
      audioFileCount: newAudioFiles.length,
      totalDuration: newAudioFiles.reduce((total, af) => total + (af.duration || 0), 0)
    })
    if (!validation.ok) {
      await Database.libraryItemModel.removeById(newItem.id).catch(() => {})
      await fs.remove(newBookPath).catch(() => {})
      return fail(`${validation.reason} — refusing to replace the original`)
    }

    try {
      await Database.libraryItemModel.removeById(oldItem.id)
      // Final guard (T12.3): never remove the old folder if the just-written
      // tree physically lives at or under it (symlinked ancestor, resolution
      // surprises) — removing it would delete the new item's files.
      if (oldPath) {
        const realOld = await fs.realpath(oldPath).catch(() => null)
        const realNew = await fs.realpath(newBookPath).catch(() => null)
        if (!realOld || !realNew || isPathWithin(realNew, realOld)) {
          Logger.warn(`[ReprocessManager] Job ${job.id}: NOT removing old folder "${oldPath}" — the corrected tree resolves into it (or paths could not be resolved)`)
        } else {
          await fs.remove(oldPath).catch(() => {})
        }
      }
    } catch (err) {
      Logger.warn(`[ReprocessManager] Job ${job.id}: new item ${newItem.id} created but old item cleanup failed: ${err.message}`)
    }

    await fs.remove(completePath).catch(() => {}) // drain the handoff scratch
    await job.update({ status: 'complete', stage: 'complete', newLibraryItemId: newItem.id, finishedAt: new Date(), error: null })
    SocketAuthority.adminEmitter('reprocess_jobs_updated', { jobId: job.id, status: 'complete', oldLibraryItemId: job.oldLibraryItemId, newLibraryItemId: job.newLibraryItemId })
    Logger.info(`[ReprocessManager] Job ${job.id}: applied — old item ${oldItem.id} replaced by new item ${newItem.id} at ${newBookPath}`)
  }

  /**
   * Auto-fix sweep (T13.6, Epic 13): when enabled and the queue is empty,
   * enqueue every eligible book onto the reprocess queue as `triggeredBy='auto'`
   * (root user). Two independent detectors, each behind its own setting:
   *   - `autoFixMultiFileBooks`: books with 2+ audio files in one directory.
   *   - `autoFixMissingCovers`:  books with no cover and no embedded art (a
   *     re-process is the only way to get a cover).
   * Jobs are QUEUED and drain one at a time; enqueue dedups so a book already
   * queued/in-flight is never stacked. Runs only when the queue is idle (called
   * from tick's idle branch), throttled so the detector queries don't run every
   * tick. Both settings off → strictly nothing happens.
   */
  async maybeAutoEnqueue() {
    const doMultiFile = !!Database.serverSettings?.autoFixMultiFileBooks
    const doCovers = !!Database.serverSettings?.autoFixMissingCovers
    if (!doMultiFile && !doCovers) return
    if (Date.now() < this.nextAutoSweepAt) return
    this.nextAutoSweepAt = Date.now() + AUTO_SWEEP_INTERVAL_MS

    // Merge both detectors, de-duped by item id, oldest first (createdAt).
    const byId = new Map()
    if (doMultiFile) for (const li of await findBrokenBookItems()) byId.set(li.id, { item: li, reason: 'multi-file' })
    if (doCovers) for (const li of await findCoverlessBookItems()) if (!byId.has(li.id)) byId.set(li.id, { item: li, reason: 'missing-cover' })
    const candidates = [...byId.values()].sort((a, b) => new Date(a.item.createdAt) - new Date(b.item.createdAt))
    if (!candidates.length) return

    const rootUser = await Database.userModel.findOne({ where: { type: 'root' } })
    if (!rootUser) {
      Logger.error('[ReprocessManager] Auto-fix: no root user found to attribute jobs to — skipping')
      return
    }

    Logger.info(`[ReprocessManager] Auto-fix sweep: ${candidates.length} eligible book(s) — filling the reprocess queue`)
    let queued = 0
    for (const { item: candidate, reason } of candidates) {
      const item = await Database.libraryItemModel.getExpandedById(candidate.id)
      if (!item) continue
      const result = await enqueueReprocessJob({ libraryItem: item, userId: rootUser.id, triggeredBy: 'auto' })
      if (result.job && !result.alreadyQueued) {
        queued++
        Logger.info(`[ReprocessManager] Auto-fix queued "${item.media?.title || item.id}" (${reason}) — job ${result.job.id}`)
      } else if (result.error) {
        Logger.error(`[ReprocessManager] Auto-fix enqueue failed for ${item.id}: ${result.error}`)
      }
    }
    if (queued) Logger.info(`[ReprocessManager] Auto-fix sweep queued ${queued} new job(s)`)
  }

  /**
   * Stage the head-of-queue job's book into the pipeline input dir (T12.10),
   * moving it from `queued` (waiting line) into the pipeline. Called only when
   * the pipeline is idle, so this is the single point where a book enters the
   * pipeline: it quarantines any stale output first (T12.2 — nothing else is
   * in flight, so leftovers in complete/review/fix are stale) and stamps
   * startedAt (the stuck-job age clock starts now, not while queued). Success
   * → `staging`; failure marks it failed with the partial copy removed.
   */
  async stageJob(job) {
    const { sourcePath, stagedDir, isFile } = job.result || {}
    if (!sourcePath || !stagedDir) return this.failStuckJob(job, 'Job is missing staging info')

    // Pipeline is idle: anything left in complete/review/fix is stale from an
    // aborted run — quarantine so it can't be applied as (or block detection
    // of) this job's output (T12.2).
    const staleEntries = await quarantineStaleOutputs()
    if (staleEntries.length) {
      Logger.warn(`[ReprocessManager] Quarantined ${staleEntries.length} stale pipeline output(s) before staging job ${job.id}`)
    }

    Logger.info(`[ReprocessManager] Job ${job.id}: staging "${sourcePath}" → "${stagedDir}"`)
    const staged = await stageBookForPipeline({ sourcePath, stagedDir, isFile: !!isFile, itemId: job.oldLibraryItemId })
    if (!staged.ok) {
      await job.update({ status: 'failed', error: staged.reason, finishedAt: new Date() })
      SocketAuthority.adminEmitter('reprocess_jobs_updated', { jobId: job.id, status: 'failed', oldLibraryItemId: job.oldLibraryItemId, newLibraryItemId: job.newLibraryItemId })
      return
    }
    await job.update({ status: 'staging', stage: 'staged', startedAt: new Date() })
    SocketAuthority.adminEmitter('reprocess_jobs_updated', { jobId: job.id, status: 'staging', oldLibraryItemId: job.oldLibraryItemId, newLibraryItemId: job.newLibraryItemId })
    Logger.info(`[ReprocessManager] Job ${job.id}: staged into the pipeline input`)
  }

  /**
   * Auto-fail a stuck job (T12.6), quarantining anything it left in the
   * handoff dirs (staged input in new/, any recorded outputs) so the next job
   * starts from clean scratch dirs. The library item is untouched.
   */
  async failStuckJob(job, reason) {
    Logger.error(`[ReprocessManager] Job ${job.id} auto-failed as stuck: ${reason}`)
    for (const p of [job.result?.stagedDir, job.result?.completePath, job.result?.parkedPath, job.result?.reviewPath, job.result?.fixPath]) {
      if (p && (await fs.pathExists(p))) await quarantineEntry(p)
    }
    await job.update({ status: 'failed', error: reason, finishedAt: new Date() })
    SocketAuthority.adminEmitter('reprocess_jobs_updated', { jobId: job.id, status: 'failed', oldLibraryItemId: job.oldLibraryItemId, newLibraryItemId: job.newLibraryItemId })
  }

  /** Find the deepest directory under `root` that directly contains an audio file. */
  async findBookDir(root) {
    const AUDIO = /\.(m4b|m4a|mp3|flac|ogg|opus|aac|wav)$/i
    const stack = [root]
    while (stack.length) {
      const dir = stack.pop()
      let entries = []
      try {
        entries = await fs.readdir(dir, { withFileTypes: true })
      } catch {
        continue
      }
      if (entries.some((e) => e.isFile() && AUDIO.test(e.name))) return dir
      for (const e of entries) if (e.isDirectory()) stack.push(Path.join(dir, e.name))
    }
    return null
  }

  /** List non-hidden entries in a handoff subdir; [] if missing. */
  async listEntries(subdir) {
    try {
      const entries = await fs.readdir(Path.join(HANDOFF, subdir))
      return entries.filter((e) => !e.startsWith('.'))
    } catch {
      return []
    }
  }

  /**
   * Move a review/fix output OUT of the pipeline dir into parked/<jobId> so the
   * job stops occupying the single pipeline slot (the queue keeps draining) and
   * its output can't be mistaken for — or quarantined with — the next book's.
   * Same top-level handoff mount, so this is an atomic rename. Returns the new
   * path, or null on failure (caller leaves the legacy in-dir path recorded).
   *
   * @param {string} jobId
   * @param {string} srcPath - absolute path of the review/fix output
   * @returns {Promise<string|null>}
   */
  async parkOutput(jobId, srcPath) {
    try {
      const parkedDir = Path.join(HANDOFF, PARKED_SUBDIR, String(jobId))
      await fs.remove(parkedDir).catch(() => {}) // clear any leftover from a retry
      await fs.ensureDir(parkedDir)
      const dest = Path.join(parkedDir, Path.basename(srcPath))
      await fs.move(srcPath, dest)
      Logger.info(`[ReprocessManager] Parked ${Path.basename(srcPath)} for job ${jobId} → ${dest} (queue continues)`)
      return dest
    } catch (error) {
      Logger.error(`[ReprocessManager] Failed to park output for job ${jobId} ("${srcPath}"): ${error.message}`)
      return null
    }
  }

  /**
   * Last `n` lines of the shared pipeline log, for capture/monitoring.
   * Bounded read (T12.9): only the file's final ~64KB is ever loaded — the log
   * is unbounded/append-only, so a whole-file read would grow without limit.
   */
  tailLog(n) {
    return readLastLines(Path.join(HANDOFF, 'audiobooks.log'), n)
  }
}

module.exports = new ReprocessManager()
