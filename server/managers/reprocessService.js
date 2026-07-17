const Path = require('path')
const Logger = require('../Logger')
const Database = require('../Database')
const SocketAuthority = require('../SocketAuthority')
const { createSerializer } = require('./reprocessLogic')
const { quarantineStaleOutputs } = require('./reprocessHandoff')

/**
 * Shared enqueue service for reprocess jobs (T13.2): the stage-plan + job-create
 * logic, callable both from the HTTP endpoint (manual, ReprocessController) and
 * the auto-fix sweep (Epic 13) — no req/res involved.
 *
 * Serialization: all enqueue attempts run through one in-process serializer
 * (T12.1) so the active-job check + create can't interleave, with the
 * one-active-job DB unique index as the cross-path backstop. The actual file
 * copy happens later in ReprocessManager.stageJob (T12.10).
 */

// Shared handoff volume (mounted into both ABS and abs-book-processor)
const HANDOFF_NEW_DIR = '/book-processor-handoff/new'

const runSerializedEnqueue = createSerializer()

/**
 * Enqueue a reprocess job for a library item.
 *
 * @param {{ libraryItem: import('../models/LibraryItem'), userId: string, triggeredBy?: ('manual'|'auto') }} args
 * @returns {Promise<{ job?: import('../models/ReprocessJob'), conflictJobId?: (string|null), error?: string }>}
 *          `job` on success; `conflictJobId` when another job is active (409);
 *          `error` for an invalid request (400)
 */
function enqueueReprocessJob({ libraryItem, userId, triggeredBy = 'manual' }) {
  return runSerializedEnqueue(async () => {
    if (libraryItem.mediaType !== 'book') {
      return { error: 'Only book items can be reprocessed' }
    }

    // Serialize: refuse if another job is already active
    const existing = await Database.reprocessJobModel.findOne({ where: { status: Database.reprocessJobModel.ACTIVE_STATUSES } })
    if (existing) {
      return { conflictJobId: existing.id }
    }

    // No job is active, so anything still in complete/review/fix is a stale
    // leftover from an aborted run — quarantine it so it can never be applied
    // as (or block detection of) this job's output (T12.2).
    const staleEntries = await quarantineStaleOutputs()
    if (staleEntries.length) {
      Logger.warn(`[reprocessService] Quarantined ${staleEntries.length} stale pipeline output(s) before staging`)
    }

    const srcPath = libraryItem.path
    const baseName = Path.basename(srcPath)
    // For single-file items, stage into a folder named after the file (sans ext)
    const destName = libraryItem.isFile ? baseName.replace(/\.[^/.]+$/, '') : baseName
    const destDir = Path.join(HANDOFF_NEW_DIR, destName)

    // T12.10: only create the job row here — the (possibly multi-GB) copy into
    // the pipeline input runs in ReprocessManager.stageJob, off the caller.
    let job
    try {
      job = await Database.reprocessJobModel.create({
        userId,
        oldLibraryItemId: libraryItem.id,
        status: 'queued',
        triggeredBy,
        stage: 'pending staging',
        startedAt: new Date(),
        result: {
          stagedDir: destDir,
          sourcePath: srcPath,
          isFile: !!libraryItem.isFile,
          title: libraryItem.media?.title || null
        }
      })
    } catch (error) {
      if (error.name === 'SequelizeUniqueConstraintError') {
        // DB backstop (T12.1): another active job won a race the in-process
        // serializer doesn't cover.
        const active = await Database.reprocessJobModel.findOne({ where: { status: Database.reprocessJobModel.ACTIVE_STATUSES } })
        return { conflictJobId: active?.id || null }
      }
      throw error
    }

    Logger.info(`[reprocessService] Reprocess (${triggeredBy}) queued for "${libraryItem.media?.title || libraryItem.id}" (job ${job.id}) — staging to ${destDir} runs in the background`)
    SocketAuthority.adminEmitter('reprocess_jobs_updated', { jobId: job.id, status: job.status, oldLibraryItemId: job.oldLibraryItemId, newLibraryItemId: job.newLibraryItemId })
    return { job }
  })
}

module.exports = { enqueueReprocessJob }
