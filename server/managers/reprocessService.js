const Path = require('path')
const Logger = require('../Logger')
const Database = require('../Database')
const SocketAuthority = require('../SocketAuthority')
const { createSerializer } = require('./reprocessLogic')

/**
 * Shared enqueue service for reprocess jobs (T13.2): the stage-plan + job-create
 * logic, callable both from the HTTP endpoint (manual, ReprocessController) and
 * the auto-fix sweep (Epic 13) — no req/res involved.
 *
 * Serialization: all enqueue attempts run through one in-process serializer
 * (T12.1) so the dedup check + create can't interleave. Jobs are created as
 * `queued` (the waiting line); ReprocessManager drains the queue one book at a
 * time. The actual file copy happens later in ReprocessManager.stageJob.
 */

// Shared handoff volume (mounted into both ABS and abs-book-processor)
const HANDOFF_NEW_DIR = '/book-processor-handoff/new'

const runSerializedEnqueue = createSerializer()

/**
 * Enqueue a reprocess job for a library item.
 *
 * Jobs are QUEUED: the row is created with status `queued` (the waiting line)
 * and ReprocessManager stages the oldest queued job whenever the pipeline is
 * idle — one book in the pipeline at a time (T12.1 correlation), but any number
 * may wait. An item that already has a non-terminal job is not re-queued.
 *
 * @param {{ libraryItem: import('../models/LibraryItem'), userId: string, triggeredBy?: ('manual'|'auto') }} args
 * @returns {Promise<{ job?: import('../models/ReprocessJob'), alreadyQueued?: boolean, error?: string }>}
 *          `job` on success (created or the existing one when `alreadyQueued`);
 *          `error` for an invalid request (400)
 */
function enqueueReprocessJob({ libraryItem, userId, triggeredBy = 'manual' }) {
  return runSerializedEnqueue(async () => {
    if (libraryItem.mediaType !== 'book') {
      return { error: 'Only book items can be reprocessed' }
    }

    // Dedup: this item is already waiting in the queue or in the pipeline —
    // return that job instead of stacking a second one for the same book.
    const existingForItem = await Database.reprocessJobModel.findOne({
      where: { oldLibraryItemId: libraryItem.id, status: Database.reprocessJobModel.NON_TERMINAL_STATUSES }
    })
    if (existingForItem) {
      return { job: existingForItem, alreadyQueued: true }
    }

    const srcPath = libraryItem.path
    const baseName = Path.basename(srcPath)
    // For single-file items, stage into a folder named after the file (sans ext)
    const destName = libraryItem.isFile ? baseName.replace(/\.[^/.]+$/, '') : baseName
    const destDir = Path.join(HANDOFF_NEW_DIR, destName)

    // Only create the queued row here (T12.10). The (multi-GB) copy AND the
    // stale-output quarantine happen later in ReprocessManager.stageJob, when
    // this job actually enters the pipeline. startedAt is left null while
    // queued so the stuck-job age clock only runs once staging begins (T12.6).
    const job = await Database.reprocessJobModel.create({
      userId,
      oldLibraryItemId: libraryItem.id,
      status: 'queued',
      triggeredBy,
      stage: 'queued',
      result: {
        stagedDir: destDir,
        sourcePath: srcPath,
        isFile: !!libraryItem.isFile,
        title: libraryItem.media?.title || null
      }
    })

    Logger.info(`[reprocessService] Reprocess (${triggeredBy}) queued for "${libraryItem.media?.title || libraryItem.id}" (job ${job.id})`)
    SocketAuthority.adminEmitter('reprocess_jobs_updated', { jobId: job.id, status: job.status, oldLibraryItemId: job.oldLibraryItemId, newLibraryItemId: job.newLibraryItemId })
    return { job }
  })
}

module.exports = { enqueueReprocessJob }
