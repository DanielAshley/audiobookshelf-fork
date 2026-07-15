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

  /** A job in any of these statuses is "active" — at most one may exist at a time */
  static ACTIVE_STATUSES = ['queued', 'staging', 'processing', 'review', 'fix', 'completing']

  /**
   * Enforce the one-active-job invariant at the DB level (T12.1): a unique
   * partial index over a constant expression, so a second INSERT (or UPDATE)
   * into an active status fails with a unique-constraint error no matter which
   * code path attempts it. Idempotent; called on every boot after model sync.
   *
   * If existing rows already violate the invariant (legacy stuck jobs), the
   * index cannot be created — warn and skip rather than fail the boot; the
   * in-process enqueue serializer still guards the normal path.
   *
   * @param {import('sequelize').Sequelize} sequelize
   */
  static async ensureSingleActiveJobIndex(sequelize) {
    const statuses = ReprocessJob.ACTIVE_STATUSES.map((s) => `'${s}'`).join(', ')
    try {
      await sequelize.query(`CREATE UNIQUE INDEX IF NOT EXISTS reprocessJobs_one_active ON reprocessJobs ((1)) WHERE status IN (${statuses})`)
    } catch (error) {
      Logger.warn(`[ReprocessJob] Could not create the one-active-job unique index (multiple active jobs already exist?): ${error.message}`)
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
