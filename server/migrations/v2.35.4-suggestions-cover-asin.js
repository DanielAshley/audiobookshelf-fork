/**
 * @typedef MigrationContext
 * @property {import('sequelize').QueryInterface} queryInterface
 * @property {import('../Logger')} logger
 *
 * @typedef MigrationOptions
 * @property {MigrationContext} context
 */

const migrationVersion = '2.35.4'
const migrationName = `${migrationVersion}-suggestions-cover-asin`
const loggerPrefix = `[${migrationVersion} migration]`

/**
 * Add coverUrl + asin to suggestions so purchase cards can show provider art
 * and deep-link by ASIN (Audible US).
 *
 * @param {MigrationOptions} options
 */
async function up({ context: { queryInterface, logger } }) {
  logger.info(`${loggerPrefix} UPGRADE BEGIN: ${migrationName}`)

  if (!(await queryInterface.tableExists('suggestions'))) {
    logger.info(`${loggerPrefix} suggestions table missing — skipping`)
    logger.info(`${loggerPrefix} UPGRADE END: ${migrationName}`)
    return
  }

  const table = await queryInterface.describeTable('suggestions')
  if (!table.coverUrl) {
    logger.info(`${loggerPrefix} Adding suggestions.coverUrl`)
    await queryInterface.addColumn('suggestions', 'coverUrl', {
      type: queryInterface.sequelize.Sequelize.DataTypes.TEXT,
      allowNull: true
    })
  } else {
    logger.info(`${loggerPrefix} suggestions.coverUrl already exists`)
  }

  if (!table.asin) {
    logger.info(`${loggerPrefix} Adding suggestions.asin`)
    await queryInterface.addColumn('suggestions', 'asin', {
      type: queryInterface.sequelize.Sequelize.DataTypes.STRING,
      allowNull: true
    })
  } else {
    logger.info(`${loggerPrefix} suggestions.asin already exists`)
  }

  logger.info(`${loggerPrefix} UPGRADE END: ${migrationName}`)
}

/**
 * @param {MigrationOptions} options
 */
async function down({ context: { queryInterface, logger } }) {
  logger.info(`${loggerPrefix} DOWNGRADE BEGIN: ${migrationName}`)

  if (!(await queryInterface.tableExists('suggestions'))) {
    logger.info(`${loggerPrefix} suggestions table missing — skipping`)
    logger.info(`${loggerPrefix} DOWNGRADE END: ${migrationName}`)
    return
  }

  const table = await queryInterface.describeTable('suggestions')
  if (table.coverUrl) {
    await queryInterface.removeColumn('suggestions', 'coverUrl')
  }
  if (table.asin) {
    await queryInterface.removeColumn('suggestions', 'asin')
  }

  logger.info(`${loggerPrefix} DOWNGRADE END: ${migrationName}`)
}

module.exports = { up, down }
