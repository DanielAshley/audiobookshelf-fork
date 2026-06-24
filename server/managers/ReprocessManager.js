const Path = require('path')
const fs = require('../libs/fsExtra')
const Logger = require('../Logger')
const Database = require('../Database')
const SocketAuthority = require('../SocketAuthority')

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
const POLL_INTERVAL_MS = 20000
const LOG_TAIL_LINES = 60

class ReprocessManager {
  constructor() {
    this.interval = null
    this.ticking = false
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
      // Only "in-flight" jobs need driving. completing/review/fix/complete/failed are
      // handed off to T11.7 / manual fallback and are left alone here.
      const job = await Database.reprocessJobModel.findOne({
        where: { status: ['queued', 'staging', 'processing'] },
        order: [['createdAt', 'ASC']]
      })
      if (job) await this.advance(job)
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

    let status = job.status
    let stage = job.stage
    const result = { ...(job.result || {}) }
    let reachedTerminal = false

    if (completeEntries.length) {
      status = 'completing'
      stage = 'complete'
      result.completePath = Path.join(HANDOFF, 'complete', completeEntries[0])
      reachedTerminal = true
    } else if (reviewEntries.length) {
      status = 'review'
      stage = 'review'
      result.reviewPath = Path.join(HANDOFF, 'review', reviewEntries[0])
      reachedTerminal = true
    } else if (fixEntries.length) {
      status = 'fix'
      stage = 'fix'
      result.fixPath = Path.join(HANDOFF, 'fix', fixEntries[0])
      reachedTerminal = true
    } else if (!newEntries.length) {
      status = 'processing'
      stage = 'processing'
    } else {
      status = 'staging'
      stage = 'staged'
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
      SocketAuthority.adminEmitter('reprocess_jobs_updated', { jobId: job.id, status })
      if (updates.status) {
        Logger.info(`[ReprocessManager] Job ${job.id} (item ${job.oldLibraryItemId}): ${prevStatus} → ${status}${stage ? ` [${stage}]` : ''}`)
      }
    }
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

  /** Last `n` lines of the shared pipeline log, for capture/monitoring. */
  async tailLog(n) {
    try {
      const text = await fs.readFile(Path.join(HANDOFF, 'audiobooks.log'), 'utf8')
      return text.split('\n').slice(-n).join('\n')
    } catch {
      return null
    }
  }
}

module.exports = new ReprocessManager()
