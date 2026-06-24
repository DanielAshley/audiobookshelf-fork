/**
 * @typedef MigrationContext
 * @property {import('sequelize').QueryInterface} queryInterface - a Sequelize QueryInterface object.
 * @property {import('../Logger')} logger - a Logger object.
 *
 * @typedef MigrationOptions
 * @property {MigrationContext} context - an object containing the migration context.
 */

const migrationVersion = '2.35.2'
const migrationName = `${migrationVersion}-create-reprocess-jobs-table`
const loggerPrefix = `[${migrationVersion} migration]`

/**
 * Creates the reprocessJobs table for Epic 11 (re-process a book through the
 * book-processor pipeline). Idempotent — skips if the table already exists (it
 * is also created by sequelize.sync() from the model on boot).
 *
 * @param {MigrationOptions} options
 */
async function up({ context: { queryInterface, logger } }) {
  logger.info(`${loggerPrefix} UPGRADE BEGIN: ${migrationName}`)

  const { Sequelize } = queryInterface.sequelize

  if (await queryInterface.tableExists('reprocessJobs')) {
    logger.info(`${loggerPrefix} reprocessJobs table already exists — skipping`)
  } else {
    logger.info(`${loggerPrefix} Creating reprocessJobs table`)
    await queryInterface.createTable('reprocessJobs', {
      id: {
        type: Sequelize.DataTypes.UUID,
        defaultValue: Sequelize.DataTypes.UUIDV4,
        primaryKey: true,
        allowNull: false
      },
      userId: {
        type: Sequelize.DataTypes.UUID,
        allowNull: false
      },
      oldLibraryItemId: {
        type: Sequelize.DataTypes.UUID,
        allowNull: false
      },
      newLibraryItemId: {
        type: Sequelize.DataTypes.UUID,
        allowNull: true
      },
      status: {
        type: Sequelize.DataTypes.STRING,
        allowNull: false,
        defaultValue: 'queued'
      },
      stage: {
        type: Sequelize.DataTypes.STRING,
        allowNull: true
      },
      result: {
        type: Sequelize.DataTypes.JSON,
        allowNull: true
      },
      error: {
        type: Sequelize.DataTypes.TEXT,
        allowNull: true
      },
      logPath: {
        type: Sequelize.DataTypes.STRING,
        allowNull: true
      },
      startedAt: {
        type: Sequelize.DataTypes.DATE,
        allowNull: true
      },
      finishedAt: {
        type: Sequelize.DataTypes.DATE,
        allowNull: true
      },
      createdAt: {
        type: Sequelize.DataTypes.DATE,
        allowNull: false
      },
      updatedAt: {
        type: Sequelize.DataTypes.DATE,
        allowNull: false
      }
    })
    await queryInterface.addIndex('reprocessJobs', ['userId'], { name: 'reprocessJobs_userId' })
    await queryInterface.addIndex('reprocessJobs', ['status'], { name: 'reprocessJobs_status' })
    await queryInterface.addIndex('reprocessJobs', ['oldLibraryItemId'], { name: 'reprocessJobs_oldLibraryItemId' })
    logger.info(`${loggerPrefix} reprocessJobs table created with indexes`)
  }

  logger.info(`${loggerPrefix} UPGRADE END: ${migrationName}`)
}

/**
 * Drops the reprocessJobs table.
 *
 * @param {MigrationOptions} options
 */
async function down({ context: { queryInterface, logger } }) {
  logger.info(`${loggerPrefix} DOWNGRADE BEGIN: ${migrationName}`)

  if (await queryInterface.tableExists('reprocessJobs')) {
    logger.info(`${loggerPrefix} Dropping reprocessJobs table`)
    await queryInterface.dropTable('reprocessJobs')
  } else {
    logger.info(`${loggerPrefix} reprocessJobs table does not exist — skipping`)
  }

  logger.info(`${loggerPrefix} DOWNGRADE END: ${migrationName}`)
}

module.exports = { up, down }
