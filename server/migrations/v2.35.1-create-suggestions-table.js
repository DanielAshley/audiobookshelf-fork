/**
 * @typedef MigrationContext
 * @property {import('sequelize').QueryInterface} queryInterface - a Sequelize QueryInterface object.
 * @property {import('../Logger')} logger - a Logger object.
 *
 * @typedef MigrationOptions
 * @property {MigrationContext} context - an object containing the migration context.
 */

const migrationVersion = '2.35.1'
const migrationName = `${migrationVersion}-create-suggestions-table`
const loggerPrefix = `[${migrationVersion} migration]`

/**
 * Creates the suggestions table for AI-generated next-book and purchase suggestions.
 *
 * @param {MigrationOptions} options
 */
async function up({ context: { queryInterface, logger } }) {
  logger.info(`${loggerPrefix} UPGRADE BEGIN: ${migrationName}`)

  const { Sequelize } = queryInterface.sequelize

  if (await queryInterface.tableExists('suggestions')) {
    logger.info(`${loggerPrefix} suggestions table already exists — skipping`)
  } else {
    logger.info(`${loggerPrefix} Creating suggestions table`)
    await queryInterface.createTable('suggestions', {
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
      type: {
        type: Sequelize.DataTypes.STRING,
        allowNull: false
      },
      libraryItemId: {
        type: Sequelize.DataTypes.UUID,
        allowNull: true
      },
      title: {
        type: Sequelize.DataTypes.STRING,
        allowNull: true
      },
      author: {
        type: Sequelize.DataTypes.STRING,
        allowNull: true
      },
      seriesName: {
        type: Sequelize.DataTypes.STRING,
        allowNull: true
      },
      seriesSequence: {
        type: Sequelize.DataTypes.STRING,
        allowNull: true
      },
      score: {
        type: Sequelize.DataTypes.FLOAT,
        allowNull: false,
        defaultValue: 0
      },
      rationale: {
        type: Sequelize.DataTypes.TEXT,
        allowNull: true
      },
      generatedAt: {
        type: Sequelize.DataTypes.DATE,
        allowNull: false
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
    await queryInterface.addIndex('suggestions', ['userId'], { name: 'suggestions_userId' })
    await queryInterface.addIndex('suggestions', ['userId', 'type'], { name: 'suggestions_userId_type' })
    await queryInterface.addIndex('suggestions', ['libraryItemId'], { name: 'suggestions_libraryItemId' })
    logger.info(`${loggerPrefix} suggestions table created with indexes`)
  }

  logger.info(`${loggerPrefix} UPGRADE END: ${migrationName}`)
}

/**
 * Drops the suggestions table.
 *
 * @param {MigrationOptions} options
 */
async function down({ context: { queryInterface, logger } }) {
  logger.info(`${loggerPrefix} DOWNGRADE BEGIN: ${migrationName}`)

  if (await queryInterface.tableExists('suggestions')) {
    logger.info(`${loggerPrefix} Dropping suggestions table`)
    await queryInterface.dropTable('suggestions')
  } else {
    logger.info(`${loggerPrefix} suggestions table does not exist — skipping`)
  }

  logger.info(`${loggerPrefix} DOWNGRADE END: ${migrationName}`)
}

module.exports = { up, down }
