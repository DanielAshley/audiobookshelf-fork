const chai = require('chai')
const sinon = require('sinon')
const { expect } = chai

const { DataTypes } = require('sequelize')

const { up, down } = require('../../../server/migrations/v2.35.3-add-reprocess-triggered-by')

describe('Migration v2.35.3-add-reprocess-triggered-by', () => {
  let queryInterface, logger

  beforeEach(() => {
    queryInterface = {
      addColumn: sinon.stub().resolves(),
      removeColumn: sinon.stub().resolves(),
      tableExists: sinon.stub().resolves(true),
      describeTable: sinon.stub().resolves({}),
      sequelize: {
        Sequelize: {
          DataTypes: {
            STRING: DataTypes.STRING
          }
        }
      }
    }

    logger = {
      info: sinon.stub(),
      error: sinon.stub()
    }
  })

  describe('up', () => {
    it('adds the triggeredBy column with a manual default', async () => {
      await up({ context: { queryInterface, logger } })

      expect(queryInterface.addColumn.calledOnce).to.be.true
      expect(
        queryInterface.addColumn.calledWith('reprocessJobs', 'triggeredBy', {
          type: DataTypes.STRING,
          allowNull: false,
          defaultValue: 'manual'
        })
      ).to.be.true
    })

    it('skips when the column already exists', async () => {
      queryInterface.describeTable.resolves({ triggeredBy: { type: 'VARCHAR(255)' } })
      await up({ context: { queryInterface, logger } })
      expect(queryInterface.addColumn.called).to.be.false
    })

    it('skips when the table does not exist (fresh DB — sync creates it with the column)', async () => {
      queryInterface.tableExists.resolves(false)
      await up({ context: { queryInterface, logger } })
      expect(queryInterface.addColumn.called).to.be.false
    })
  })

  describe('down', () => {
    it('removes the column when present', async () => {
      queryInterface.describeTable.resolves({ triggeredBy: { type: 'VARCHAR(255)' } })
      await down({ context: { queryInterface, logger } })
      expect(queryInterface.removeColumn.calledWith('reprocessJobs', 'triggeredBy')).to.be.true
    })

    it('skips when the column is absent', async () => {
      await down({ context: { queryInterface, logger } })
      expect(queryInterface.removeColumn.called).to.be.false
    })
  })
})
