/**
 * @typedef MigrationContext
 * @property {import('sequelize').QueryInterface} queryInterface - a Sequelize QueryInterface object.
 * @property {import('../Logger')} logger - a Logger object.
 *
 * @typedef MigrationOptions
 * @property {MigrationContext} context - an object containing the migration context.
 */

const migrationVersion = '2.35.3'
const migrationName = `${migrationVersion}-add-reprocess-triggered-by`
const loggerPrefix = `[${migrationVersion} migration]`

/**
 * Adds the `triggeredBy` column ('manual' | 'auto', default 'manual') to
 * reprocessJobs for Epic 13 (automatic multi-file book repair). Idempotent —
 * skips when the table is missing (created by sync with the column) or the
 * column already exists (also ensured on boot by
 * ReprocessJob.ensureTriggeredByColumn, since this fork's version pinning
 * keeps version-gated migrations from firing).
 *
 * @param {MigrationOptions} options
 */
async function up({ context: { queryInterface, logger } }) {
  logger.info(`${loggerPrefix} UPGRADE BEGIN: ${migrationName}`)

  if (!(await queryInterface.tableExists('reprocessJobs'))) {
    logger.info(`${loggerPrefix} reprocessJobs table does not exist — skipping (sync creates it with the column)`)
  } else {
    const columns = await queryInterface.describeTable('reprocessJobs')
    if (columns.triggeredBy) {
      logger.info(`${loggerPrefix} triggeredBy column already exists — skipping`)
    } else {
      logger.info(`${loggerPrefix} Adding triggeredBy column to reprocessJobs`)
      const { Sequelize } = queryInterface.sequelize
      await queryInterface.addColumn('reprocessJobs', 'triggeredBy', {
        type: Sequelize.DataTypes.STRING,
        allowNull: false,
        defaultValue: 'manual'
      })
    }
  }

  logger.info(`${loggerPrefix} UPGRADE END: ${migrationName}`)
}

/**
 * Removes the `triggeredBy` column.
 *
 * @param {MigrationOptions} options
 */
async function down({ context: { queryInterface, logger } }) {
  logger.info(`${loggerPrefix} DOWNGRADE BEGIN: ${migrationName}`)

  if ((await queryInterface.tableExists('reprocessJobs')) && (await queryInterface.describeTable('reprocessJobs')).triggeredBy) {
    await queryInterface.removeColumn('reprocessJobs', 'triggeredBy')
    logger.info(`${loggerPrefix} Removed triggeredBy column`)
  } else {
    logger.info(`${loggerPrefix} triggeredBy column does not exist — skipping`)
  }

  logger.info(`${loggerPrefix} DOWNGRADE END: ${migrationName}`)
}

module.exports = { up, down }
