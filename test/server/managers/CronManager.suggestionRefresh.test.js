const { expect } = require('chai')
const sinon = require('sinon')

const Database = require('../../../server/Database')
const SuggestionController = require('../../../server/controllers/SuggestionController')
const CronManager = require('../../../server/managers/CronManager')

describe('CronManager suggestion refresh', () => {
  let cronManager
  let refreshBothForUserStub
  let findAllStub

  beforeEach(() => {
    Database.serverSettings = { aiEnabled: true }
    findAllStub = sinon.stub().resolves([
      { id: '1', username: 'a', isActive: true },
      { id: '2', username: 'b', isActive: true }
    ])
    sinon.stub(Database, 'userModel').get(() => ({ findAll: findAllStub }))
    refreshBothForUserStub = sinon.stub(SuggestionController, 'refreshBothForUser').resolves({ nextBook: [], purchase: [] })
    cronManager = new CronManager({}, {})
  })

  afterEach(() => {
    sinon.restore()
  })

  it('calls refreshBothForUser for every active user', async () => {
    await cronManager.runSuggestionRefreshForAllUsers()

    expect(refreshBothForUserStub.calledTwice).to.be.true
    expect(refreshBothForUserStub.firstCall.args[0].id).to.equal('1')
    expect(refreshBothForUserStub.secondCall.args[0].id).to.equal('2')
  })

  it('still refreshes remaining users when one user fails', async () => {
    refreshBothForUserStub.onFirstCall().rejects(new Error('boom'))

    await cronManager.runSuggestionRefreshForAllUsers()

    expect(refreshBothForUserStub.calledTwice).to.be.true
  })
})