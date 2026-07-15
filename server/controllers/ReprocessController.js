const Path = require('path')
const fs = require('../libs/fsExtra')
const Logger = require('../Logger')
const Database = require('../Database')
const SocketAuthority = require('../SocketAuthority')
const { createSerializer } = require('../managers/reprocessLogic')
const { quarantineStaleOutputs } = require('../managers/reprocessHandoff')

/**
 * Epic 11 — re-process a book through the book-processor pipeline.
 *
 * The enqueue endpoint copies the item's files into the shared handoff input dir
 * (so the abs-book-processor watcher picks it up) and creates a ReprocessJob row.
 * One job runs at a time (serialized). The autonomous orchestration (T11.6) and
 * the delete+recreate apply step (T11.7) build on this. See docs/reprocess-pipeline.md.
 */

// Shared handoff volume (mounted into both ABS and abs-book-processor)
const HANDOFF_NEW_DIR = '/book-processor-handoff/new'

class ReprocessController {
  constructor() {
    // T12.1: serialize enqueue requests so the active-job check + job create is
    // atomic within this process (double-clicks / concurrent requests can't both
    // pass the check). The DB unique partial index `reprocessJobs_one_active`
    // is the cross-path backstop.
    this.runSerializedEnqueue = createSerializer()
  }

  /**
   * POST /api/items/:id/reprocess
   * Stage the item into the pipeline and create a queued ReprocessJob. Admin only.
   *
   * @param {import('express').Request} req — req.libraryItem set by LibraryItemController.middleware
   * @param {import('express').Response} res
   */
  enqueue(req, res) {
    return this.runSerializedEnqueue(() => this.enqueueImpl(req, res))
  }

  /**
   * The actual enqueue body — only ever runs serialized via `enqueue`.
   *
   * @param {import('express').Request} req
   * @param {import('express').Response} res
   */
  async enqueueImpl(req, res) {
    if (!req.user?.isAdminOrUp) {
      Logger.warn(`[ReprocessController] Non-admin "${req.user?.username}" attempted to reprocess an item`)
      return res.sendStatus(403)
    }

    const libraryItem = req.libraryItem
    if (libraryItem.mediaType !== 'book') {
      return res.status(400).send('Only book items can be reprocessed')
    }

    // Serialize: refuse if another job is already active
    const existing = await Database.reprocessJobModel.findOne({ where: { status: Database.reprocessJobModel.ACTIVE_STATUSES } })
    if (existing) {
      return res.status(409).json({ error: 'A reprocess job is already in progress', jobId: existing.id })
    }

    // No job is active, so anything still in complete/review/fix is a stale
    // leftover from an aborted run — quarantine it so it can never be applied
    // as (or block detection of) this job's output (T12.2).
    const staleEntries = await quarantineStaleOutputs()
    if (staleEntries.length) {
      Logger.warn(`[ReprocessController] Quarantined ${staleEntries.length} stale pipeline output(s) before staging`)
    }

    const srcPath = libraryItem.path
    const baseName = Path.basename(srcPath)
    // For single-file items, stage into a folder named after the file (sans ext)
    const destName = libraryItem.isFile ? baseName.replace(/\.[^/.]+$/, '') : baseName
    const destDir = Path.join(HANDOFF_NEW_DIR, destName)

    try {
      await fs.ensureDir(HANDOFF_NEW_DIR)
      // Don't clobber an unexpected leftover with the same name
      if (await fs.pathExists(destDir)) await fs.remove(destDir)
      if (libraryItem.isFile) {
        await fs.ensureDir(destDir)
        await fs.copy(srcPath, Path.join(destDir, baseName))
      } else {
        await fs.copy(srcPath, destDir)
      }
      // Strip prior book-processor sidecars from the staged copy so the pipeline
      // re-identifies from scratch instead of reusing stale metadata (T11.12).
      await this.stripPriorSidecars(destDir)
      // Stamp the ABS item id so the corrected output can be correlated back
      // (defense-in-depth; serialization is the primary correlation — see T11.1).
      await fs.writeFile(Path.join(destDir, '.abs-item-id'), libraryItem.id)
    } catch (error) {
      Logger.error(`[ReprocessController] Failed to stage "${libraryItem.id}" into ${destDir}:`, error)
      await fs.remove(destDir).catch(() => {})
      return res.status(500).json({ error: 'Failed to stage book into the pipeline' })
    }

    let job
    try {
      job = await Database.reprocessJobModel.create({
        userId: req.user.id,
        oldLibraryItemId: libraryItem.id,
        status: 'queued',
        stage: 'staged',
        startedAt: new Date(),
        result: {
          stagedDir: destDir,
          sourcePath: srcPath,
          title: libraryItem.media?.title || null
        }
      })
    } catch (error) {
      if (error.name === 'SequelizeUniqueConstraintError') {
        // DB backstop (T12.1): another active job won the race via a path the
        // in-process serializer doesn't cover. Clean our staged copy unless it
        // is the same folder the winning job staged.
        const active = await Database.reprocessJobModel.findOne({ where: { status: Database.reprocessJobModel.ACTIVE_STATUSES } })
        if (active?.result?.stagedDir !== destDir) await fs.remove(destDir).catch(() => {})
        return res.status(409).json({ error: 'A reprocess job is already in progress', jobId: active?.id || null })
      }
      Logger.error(`[ReprocessController] Failed to create reprocess job for "${libraryItem.id}":`, error)
      await fs.remove(destDir).catch(() => {})
      return res.status(500).json({ error: 'Failed to create reprocess job' })
    }

    Logger.info(`[ReprocessController] Reprocess queued for "${libraryItem.media?.title || libraryItem.id}" (job ${job.id}) — staged to ${destDir}`)
    SocketAuthority.adminEmitter('reprocess_jobs_updated', { jobId: job.id })
    res.json({ job })
  }

  /**
   * Remove prior book-processor sidecars from a staged copy (keeps audio + cover).
   * The pipeline treats an existing metadata.json as an override, which would make
   * a re-process reuse the (possibly wrong) metadata — so strip it before handoff.
   *
   * @param {string} dir
   */
  async stripPriorSidecars(dir) {
    // book-processor sidecars only — leave ABS's own files (metadata.abs/desc.txt/…) alone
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
      Logger.warn(`[ReprocessController] Failed to strip prior sidecars in ${dir}: ${error.message}`)
    }
  }

  /**
   * GET /api/reprocess-jobs
   * List recent reprocess jobs for the monitor page. Admin only. (Epic 11 / T11.8)
   *
   * @param {import('express').Request} req
   * @param {import('express').Response} res
   */
  async list(req, res) {
    if (!req.user?.isAdminOrUp) return res.sendStatus(403)
    const jobs = await Database.reprocessJobModel.findAll({
      order: [['createdAt', 'DESC']],
      limit: 50
    })
    res.json({ jobs })
  }

  /** Remove a job's leftover handoff folders (staged input + review/fix output), if recorded. */
  async cleanupHandoff(job) {
    for (const p of [job.result?.stagedDir, job.result?.reviewPath, job.result?.fixPath, job.result?.completePath]) {
      if (p) await fs.remove(p).catch(() => {})
    }
  }

  /**
   * POST /api/reprocess-jobs/:id/resolve
   * Close a review/fix job after the user manually matched the old item via the
   * existing Quick Match (T11.9). Admin only. (Same-path "in place" resolution —
   * the manual match was applied to the existing item.)
   */
  async resolve(req, res) {
    if (!req.user?.isAdminOrUp) return res.sendStatus(403)
    const job = await Database.reprocessJobModel.findByPk(req.params.id)
    if (!job) return res.sendStatus(404)
    await this.cleanupHandoff(job)
    await job.update({ status: 'complete', stage: 'resolved', newLibraryItemId: job.oldLibraryItemId, finishedAt: new Date(), error: null })
    Logger.info(`[ReprocessController] Job ${job.id} resolved manually by "${req.user.username}"`)
    SocketAuthority.adminEmitter('reprocess_jobs_updated', { jobId: job.id, status: 'complete' })
    res.json({ job })
  }

  /**
   * POST /api/reprocess-jobs/:id/cancel
   * Dismiss/abandon a job (review/fix/failed/stuck), cleaning its handoff. Admin only.
   */
  async cancel(req, res) {
    if (!req.user?.isAdminOrUp) return res.sendStatus(403)
    const job = await Database.reprocessJobModel.findByPk(req.params.id)
    if (!job) return res.sendStatus(404)
    await this.cleanupHandoff(job)
    await job.update({ status: 'failed', stage: 'cancelled', error: 'Cancelled by user', finishedAt: new Date() })
    Logger.info(`[ReprocessController] Job ${job.id} cancelled by "${req.user.username}"`)
    SocketAuthority.adminEmitter('reprocess_jobs_updated', { jobId: job.id, status: 'failed' })
    res.json({ job })
  }
}

module.exports = new ReprocessController()
