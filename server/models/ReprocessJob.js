const { DataTypes, Model } = require('sequelize')
const Logger = require('../Logger')

/**
 * A "re-process this book through the book-processor pipeline" job (Epic 11).
 *
 * The user triggers one from a library item; the job is staged into the
 * abs-book-processor handoff volume, driven autonomously through the pipeline,
 * and — on a confident result — applied as delete-of-old + recreate (a NEW
 * library item). See docs/reprocess-pipeline.md.
 */
class ReprocessJob extends Model {
  constructor(values, options) {
    super(values, options)

    /** @type {string} UUID primary key */
    this.id
    /** @type {string} FK → User.id (who triggered it) */
    this.userId
    /** @type {string} FK → LibraryItem.id being reprocessed */
    this.oldLibraryItemId
    /** @type {string|null} FK → LibraryItem.id of the corrected replacement (set on completion) */
    this.newLibraryItemId
    /** @type {'queued'|'staging'|'processing'|'review'|'fix'|'completing'|'complete'|'failed'} */
    this.status
    /** @type {'manual'|'auto'} Whether a user clicked Re-process or the auto-fix sweep enqueued it (T13.3) */
    this.triggeredBy
    /** @type {string|null} Free-text current stage (e.g. 'convert', 'transcribe', 'identify') */
    this.stage
    /** @type {object|null} Matched metadata / pipeline result payload */
    this.result
    /** @type {string|null} Error message when status='failed' */
    this.error
    /** @type {string|null} Path/reference to the captured pipeline log/output for this job */
    this.logPath
    /** @type {Date|null} */
    this.startedAt
    /** @type {Date|null} */
    this.finishedAt
    /** @type {Date} */
    this.createdAt
    /** @type {Date} */
    this.updatedAt
  }

  static STATUSES = ['queued', 'staging', 'processing', 'review', 'fix', 'completing', 'complete', 'failed']

  /**
   * A job actually occupying the book-processor pipeline. AT MOST ONE may exist
   * at a time (enforced by the one-in-pipeline DB index) because output
   * correlation relies on a single book being in flight. `queued` is NOT here
   * (it is the waiting line — many may exist). `review`/`fix` are NOT here
   * either: when a book lands in review/fix its output is moved OUT of the
   * pipeline dirs into parked/ (see ReprocessManager.parkOutput), so those jobs
   * are PARKED awaiting a human and no longer occupy the slot — the queue keeps
   * draining past them, and any number may be parked at once.
   */
  static IN_PIPELINE_STATUSES = ['staging', 'processing', 'completing']

  /**
   * Every non-terminal status: waiting in line (`queued`), in the pipeline, or
   * PARKED awaiting a human (`review`/`fix`). Listed explicitly — it must keep
   * review/fix even though they were removed from IN_PIPELINE_STATUSES, so a
   * parked book is still deduped (not re-enqueued by the sweep) and still shows
   * the "being reprocessed" indicator. Only complete/failed are terminal.
   */
  static NON_TERMINAL_STATUSES = ['queued', 'staging', 'processing', 'review', 'fix', 'completing']

  static TRIGGERED_BY = ['manual', 'auto']

  /**
   * Ensure the `triggeredBy` column exists (T13.3). This fork's server version
   * is pinned to upstream's, so version-gated migrations never fire on the live
   * DB — like the T12.1 index, the column is ensured idempotently on every boot
   * (sync() creates it on fresh DBs; this covers pre-existing tables). The
   * v2.35.3 migration file performs the same change for migration-driven paths.
   *
   * @param {import('sequelize').Sequelize} sequelize
   */
  static async ensureTriggeredByColumn(sequelize) {
    try {
      const [columns] = await sequelize.query(`PRAGMA table_info(reprocessJobs)`)
      if (columns.length && !columns.some((c) => c.name === 'triggeredBy')) {
        await sequelize.query(`ALTER TABLE reprocessJobs ADD COLUMN triggeredBy TEXT NOT NULL DEFAULT 'manual'`)
        Logger.info('[ReprocessJob] Added triggeredBy column to reprocessJobs')
      }
    } catch (error) {
      Logger.warn(`[ReprocessJob] Could not ensure the triggeredBy column: ${error.message}`)
    }
  }

  /**
   * Enforce the one-IN-PIPELINE-job invariant at the DB level (T12.1): a unique
   * partial index over a constant expression, so a second row entering an
   * in-pipeline status fails with a unique-constraint error no matter which
   * code path attempts it. `queued` is excluded, so the waiting line (the
   * reprocess queue) may hold many jobs. Idempotent; called on every boot.
   *
   * The index is dropped and recreated so its predicate always matches the
   * current IN_PIPELINE_STATUSES (a prior build of this fork indexed `queued`
   * too — leaving that stale index would wrongly cap the queue at one).
   *
   * If existing rows already violate the invariant (legacy stuck jobs), the
   * index cannot be created — warn and skip rather than fail the boot; the
   * in-process enqueue serializer still guards the normal path.
   *
   * @param {import('sequelize').Sequelize} sequelize
   */
  static async ensureSingleActiveJobIndex(sequelize) {
    const statuses = ReprocessJob.IN_PIPELINE_STATUSES.map((s) => `'${s}'`).join(', ')
    try {
      await sequelize.query(`DROP INDEX IF EXISTS reprocessJobs_one_active`)
      await sequelize.query(`CREATE UNIQUE INDEX reprocessJobs_one_active ON reprocessJobs ((1)) WHERE status IN (${statuses})`)
    } catch (error) {
      Logger.warn(`[ReprocessJob] Could not create the one-in-pipeline-job unique index (multiple in-pipeline jobs already exist?): ${error.message}`)
    }
  }

  /**
   * @param {import('../Database').sequelize} sequelize
   */
  static init(sequelize) {
    super.init(
      {
        id: {
          type: DataTypes.UUID,
          defaultValue: DataTypes.UUIDV4,
          primaryKey: true
        },
        userId: {
          type: DataTypes.UUID,
          allowNull: false
        },
        oldLibraryItemId: {
          type: DataTypes.UUID,
          allowNull: false
        },
        newLibraryItemId: {
          type: DataTypes.UUID,
          allowNull: true
        },
        status: {
          type: DataTypes.STRING,
          allowNull: false,
          defaultValue: 'queued',
          validate: { isIn: [ReprocessJob.STATUSES] }
        },
        triggeredBy: {
          type: DataTypes.STRING,
          allowNull: false,
          defaultValue: 'manual',
          validate: { isIn: [ReprocessJob.TRIGGERED_BY] }
        },
        stage: DataTypes.STRING,
        result: DataTypes.JSON,
        error: DataTypes.TEXT,
        logPath: DataTypes.STRING,
        startedAt: DataTypes.DATE,
        finishedAt: DataTypes.DATE
      },
      {
        sequelize,
        modelName: 'reprocessJob',
        indexes: [{ fields: ['userId'] }, { fields: ['status'] }, { fields: ['oldLibraryItemId'] }]
      }
    )
  }
}

module.exports = ReprocessJob
