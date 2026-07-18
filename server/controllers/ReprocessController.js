const fs = require('../libs/fsExtra')
const Logger = require('../Logger')
const Database = require('../Database')
const SocketAuthority = require('../SocketAuthority')
const Watcher = require('../Watcher')
const LibraryItemScanner = require('../scanner/LibraryItemScanner')
const { enqueueReprocessJob } = require('../managers/reprocessService')
const { restoreInPlaceBackup, IN_PLACE_BACKUP_SUFFIX } = require('../managers/reprocessHandoff')

/**
 * Epic 11 — re-process a book through the book-processor pipeline.
 *
 * The enqueue endpoint is a thin HTTP wrapper over the shared
 * `reprocessService.enqueueReprocessJob` (T13.2), which serializes the
 * active-job check + job create (T12.1); the file copy itself runs later in
 * ReprocessManager.stageJob (T12.10). One job runs at a time. See
 * docs/reprocess-pipeline.md.
 */

class ReprocessController {
  /**
   * POST /api/items/:id/reprocess
   * Create a queued ReprocessJob for the item (staging runs in the background).
   * Admin only.
   *
   * @param {import('express').Request} req — req.libraryItem set by LibraryItemController.middleware
   * @param {import('express').Response} res
   */
  async enqueue(req, res) {
    if (!req.user?.isAdminOrUp) {
      Logger.warn(`[ReprocessController] Non-admin "${req.user?.username}" attempted to reprocess an item`)
      return res.sendStatus(403)
    }

    try {
      const result = await enqueueReprocessJob({ libraryItem: req.libraryItem, userId: req.user.id })
      if (result.error) return res.status(400).send(result.error)
      // Queued behind any active job — the manager drains one book at a time.
      // `alreadyQueued` means this book was already waiting/in-flight (dedup).
      res.json({ job: result.job, queued: result.job?.status === 'queued', alreadyQueued: !!result.alreadyQueued })
    } catch (error) {
      Logger.error(`[ReprocessController] Failed to create reprocess job for "${req.libraryItem?.id}":`, error)
      res.status(500).json({ error: 'Failed to create reprocess job' })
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
    try {
      const jobs = await Database.reprocessJobModel.findAll({
        order: [['createdAt', 'DESC']],
        limit: 50
      })
      res.json({ jobs })
    } catch (error) {
      Logger.error('[ReprocessController] Failed to list reprocess jobs:', error)
      res.status(500).json({ error: 'Failed to list reprocess jobs' })
    }
  }

  /**
   * GET /api/reprocess-jobs/active
   * Lightweight list of currently-active jobs (item id + status) used to seed
   * the client's live "this book is being reprocessed" indicator on load. Admin
   * only. (Live updates thereafter arrive via the `reprocess_jobs_updated`
   * socket event, which carries the same item ids.)
   */
  async listActive(req, res) {
    if (!req.user?.isAdminOrUp) return res.sendStatus(403)
    try {
      // NON_TERMINAL_STATUSES (queued + in-pipeline) — a queued book is still
      // "being reprocessed" from the client indicator's point of view.
      const jobs = await Database.reprocessJobModel.findAll({
        where: { status: Database.reprocessJobModel.NON_TERMINAL_STATUSES },
        attributes: ['id', 'oldLibraryItemId', 'status', 'stage', 'triggeredBy'],
        order: [['createdAt', 'ASC']]
      })
      res.json({ jobs })
    } catch (error) {
      // This endpoint fires on every client socket connect — an unhandled
      // rejection here would be an unhandled promise rejection at the process
      // level, not just a failed request, so it MUST be caught.
      Logger.error('[ReprocessController] Failed to list active reprocess jobs:', error)
      res.status(500).json({ error: 'Failed to list active reprocess jobs' })
    }
  }

  /** Remove a job's leftover handoff folders (staged input + parked review/fix output), if recorded. */
  async cleanupHandoff(job) {
    for (const p of [job.result?.stagedDir, job.result?.parkedPath, job.result?.reviewPath, job.result?.fixPath, job.result?.completePath]) {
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
    try {
      const job = await Database.reprocessJobModel.findByPk(req.params.id)
      if (!job) return res.sendStatus(404)
      await this.cleanupHandoff(job)
      await job.update({ status: 'complete', stage: 'resolved', newLibraryItemId: job.oldLibraryItemId, finishedAt: new Date(), error: null })
      Logger.info(`[ReprocessController] Job ${job.id} resolved manually by "${req.user.username}"`)
      SocketAuthority.adminEmitter('reprocess_jobs_updated', { jobId: job.id, status: 'complete', oldLibraryItemId: job.oldLibraryItemId, newLibraryItemId: job.newLibraryItemId })
      res.json({ job })
    } catch (error) {
      Logger.error(`[ReprocessController] Failed to resolve job ${req.params.id}:`, error)
      res.status(500).json({ error: 'Failed to resolve reprocess job' })
    }
  }

  /**
   * If a force-stop (e.g. a maintenance-window cancel, or a crash) interrupted
   * an in-place apply between the set-aside copy and the final validated
   * commit, the original folder is still parked at `<path>.abs-reprocess-old`
   * (see reprocessHandoff.placeCorrectedBook). Restore it so cancelling a job
   * never leaves the library pointing at an unvalidated in-place replace.
   *
   * @param {import('../models/ReprocessJob')} job
   */
  async restoreInPlaceBackupIfPresent(job) {
    const oldItem = await Database.libraryItemModel.getExpandedById(job.oldLibraryItemId).catch(() => null)
    if (!oldItem?.path) return
    const backupPath = `${oldItem.path}${IN_PLACE_BACKUP_SUFFIX}`
    if (!(await fs.pathExists(backupPath))) return

    Watcher.addIgnoreDir(oldItem.path)
    Watcher.addIgnoreDir(backupPath)
    try {
      await restoreInPlaceBackup({ newBookPath: oldItem.path, backupPath })
      await LibraryItemScanner.scanLibraryItem(oldItem.id).catch(() => {})
      Logger.info(`[ReprocessController] Job ${job.id}: restored original folder from in-place backup during cancel`)
    } catch (err) {
      Logger.error(`[ReprocessController] Job ${job.id}: failed to restore in-place backup during cancel: ${err.message}`)
    } finally {
      Watcher.removeIgnoreDir(oldItem.path)
      Watcher.removeIgnoreDir(backupPath)
    }
  }

  /**
   * POST /api/reprocess-jobs/:id/cancel
   * Dismiss/abandon a job (review/fix/failed/stuck/in-flight), cleaning its
   * handoff and — if a force-stop caught it mid-in-place-apply — restoring the
   * original folder. Admin only.
   */
  async cancel(req, res) {
    if (!req.user?.isAdminOrUp) return res.sendStatus(403)
    try {
      const job = await Database.reprocessJobModel.findByPk(req.params.id)
      if (!job) return res.sendStatus(404)
      await this.restoreInPlaceBackupIfPresent(job)
      await this.cleanupHandoff(job)
      // Optional caller-supplied reason (e.g. the "Delete Book" recovery action
      // records that the original book was deleted, not a plain user cancel).
      const reason = typeof req.body?.reason === 'string' && req.body.reason.trim() ? req.body.reason.trim() : 'Cancelled by user'
      await job.update({ status: 'failed', stage: 'cancelled', error: reason, finishedAt: new Date() })
      Logger.info(`[ReprocessController] Job ${job.id} cancelled by "${req.user.username}"`)
      SocketAuthority.adminEmitter('reprocess_jobs_updated', { jobId: job.id, status: 'failed', oldLibraryItemId: job.oldLibraryItemId, newLibraryItemId: job.newLibraryItemId })
      res.json({ job })
    } catch (error) {
      Logger.error(`[ReprocessController] Failed to cancel job ${req.params.id}:`, error)
      res.status(500).json({ error: 'Failed to cancel reprocess job' })
    }
  }
}

module.exports = new ReprocessController()
