const { expect } = require('chai')
const sinon = require('sinon')

const Database = require('../../../server/Database')
const CronManager = require('../../../server/managers/CronManager')

describe('CronManager suggestion refresh', () => {
  let cronManager
  let enqueueStub
  let findAllStub

  beforeEach(() => {
    Database.serverSettings = { aiEnabled: true }
    findAllStub = sinon.stub().resolves([
      { id: '1', username: 'a', isActive: true },
      { id: '2', username: 'b', isActive: true }
    ])
    sinon.stub(Database, 'userModel').get(() => ({ findAll: findAllStub }))

    // Mock enqueueSuggestionWorker
    enqueueStub = sinon.stub()
    sinon.stub(require('../../../server/utils/suggestionWorkerEnqueue'), 'enqueueSuggestionWorker').callsFake(enqueueStub)

    cronManager = new CronManager({}, {})
  })

  afterEach(() => {
    sinon.restore()
  })

  it('enqueues ONE request for all users (userId: null)', async () => {
    await cronManager.runSuggestionRefreshForAllUsers()

    expect(enqueueStub.calledOnce).to.be.true
    const enqueueArgs = enqueueStub.firstCall.args[0]
    expect(enqueueArgs).to.have.property('requestedAt')
    expect(enqueueArgs).to.have.property('userId', null)
    expect(enqueueArgs).to.have.property('reason', 'interval')
  })

  it('still proceeds when enqueue fails', async () => {
    enqueueStub.rejects(new Error('enqueue failed'))

    await cronManager.runSuggestionRefreshForAllUsers()
    // Should not throw, just log error
  })
})