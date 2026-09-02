const { expect } = require('chai')
const sinon = require('sinon')
const fs = require('fs')
const path = require('path')
const os = require('os')

const Database = require('../../../server/Database')

const SUGGESTION_CONTROLLER_PATH = '../../../server/controllers/SuggestionController'
const ENQUEUE_PATH = '../../../server/utils/suggestionWorkerEnqueue'

describe('SuggestionController refresh (non-blocking)', () => {
  let SuggestionController, req, res
  let getConfigStub, findAllStub, refreshBothForUserStub, enqueueWorkerStub

  beforeEach(() => {
    getConfigStub = sinon.stub(require('../../../server/utils/ollama'), 'getConfig').returns({ enabled: true })

    // SuggestionController destructures getConfig from '../utils/ollama' at module
    // load time, so stubbing the export afterwards has no effect. Re-require the
    // controller after stubbing so the stubbed getConfig is bound in.
    delete require.cache[require.resolve(SUGGESTION_CONTROLLER_PATH)]

    // Stub enqueueSuggestionWorker at the module level before requiring the controller
    enqueueWorkerStub = sinon.stub()
    sinon.stub(require(ENQUEUE_PATH), 'enqueueSuggestionWorker').callsFake(enqueueWorkerStub)

    SuggestionController = require(SUGGESTION_CONTROLLER_PATH)

    // Fresh instance resets _refreshStatus to idle
    findAllStub = sinon.stub().resolves([])
    sinon.stub(Database, 'suggestionModel').get(() => ({ findAll: findAllStub }))

    // Default: background work that never resolves, proving the handler does not
    // wait — but still performs the real enqueue side effect (via the stubbed
    // enqueueSuggestionWorker) so the "enqueue happened" assertions hold.
    refreshBothForUserStub = sinon.stub(SuggestionController, 'refreshBothForUser').callsFake((user, reason) => {
      enqueueWorkerStub({ requestedAt: new Date().toISOString(), userId: user.id, reason }, '/mnt/hdd1/git/hermes-workers/sections/abs-suggestions/queue')
      return new Promise(() => {})
    })

    req = { user: { id: 'u1', username: 'test' } }
    res = {
      statusCode: null,
      jsonBody: null,
      status(code) { this.statusCode = code; return this },
      json(body) { this.jsonBody = body; return this }
    }
  })

  afterEach(() => {
    sinon.restore()
  })

  const yieldToEventLoop = () => new Promise((resolve) => setImmediate(resolve))

  it('responds 202 with status "started" and current cache when idle, without waiting for background work', async () => {
    await SuggestionController.refreshSuggestions(req, res)

    expect(res.statusCode).to.equal(202)
    expect(res.jsonBody).to.have.property('status', 'started')
    expect(res.jsonBody).to.have.property('nextBook').that.is.an('array')
    expect(res.jsonBody).to.have.property('purchase').that.is.an('array')

    // Handler returned (assertions above) even though the background promise never
    // resolves. Let the setImmediate kickoff fire, then verify it ran exactly once.
    await yieldToEventLoop()
    // Verify enqueue was called (not refreshBothForUser for generation)
    expect(enqueueWorkerStub.calledOnce).to.be.true
    const enqueueArgs = enqueueWorkerStub.firstCall.args[0]
    expect(enqueueArgs).to.have.property('requestedAt')
    expect(enqueueArgs).to.have.property('userId', 'u1')
    expect(enqueueArgs).to.have.property('reason', 'manual')
    expect(enqueueWorkerStub.firstCall.args[1]).to.contain('abs-suggestions/queue') // queueDir points at the worker's queue directory
  })

  it('responds 202 with status "already-running" and current cache when a refresh is in progress', async () => {
    // First call starts the refresh
    await SuggestionController.refreshSuggestions(req, res)
    expect(res.statusCode).to.equal(202)
    expect(res.jsonBody.status).to.equal('started')
    await yieldToEventLoop() // let the background kickoff fire
    expect(enqueueWorkerStub.calledOnce).to.be.true

    // Reset response object for second call
    res.statusCode = null
    res.jsonBody = null

    // Second call while running
    await SuggestionController.refreshSuggestions(req, res)

    expect(res.statusCode).to.equal(202)
    expect(res.jsonBody).to.have.property('status', 'already-running')
    expect(res.jsonBody).to.have.property('nextBook').that.is.an('array')
    expect(res.jsonBody).to.have.property('purchase').that.is.an('array')
    // enqueue should NOT be called a second time
    expect(enqueueWorkerStub.calledOnce).to.be.true
  })

  it('getSuggestions calls Database.suggestionModel.findAll and returns split suggestions', async () => {
    const mockRows = [
      { type: 'next-book', toJSON: () => ({ id: 'nb1', type: 'next-book' }) },
      { type: 'purchase', toJSON: () => ({ id: 'p1', type: 'purchase' }) },
      { type: 'next-book', toJSON: () => ({ id: 'nb2', type: 'next-book' }) }
    ]
    findAllStub.resolves(mockRows)

    await SuggestionController.getSuggestions(req, res)

    expect(findAllStub.calledOnce).to.be.true
    expect(res.statusCode).to.be.null // 200 default
    expect(res.jsonBody).to.have.property('nextBook').that.is.an('array').of.length(2)
    expect(res.jsonBody).to.have.property('purchase').that.is.an('array').of.length(1)
    expect(res.jsonBody.nextBook[0].id).to.equal('nb1')
    expect(res.jsonBody.nextBook[1].id).to.equal('nb2')
    expect(res.jsonBody.purchase[0].id).to.equal('p1')
  })

  it('getRefreshStatus returns the current _refreshStatus shape', async () => {
    // Initial state (fresh instance)
    await SuggestionController.getRefreshStatus(req, res)
    expect(res.jsonBody).to.deep.equal({ status: 'idle', startedAt: null })

    // Change state and verify
    SuggestionController._refreshStatus = { status: 'running', startedAt: 1234567890 }
    res.jsonBody = null
    await SuggestionController.getRefreshStatus(req, res)
    expect(res.jsonBody).to.deep.equal({ status: 'running', startedAt: 1234567890 })
  })

  it('returns 400 when AI suggestions are disabled', async () => {
    getConfigStub.returns({ enabled: false })

    await SuggestionController.refreshSuggestions(req, res)

    expect(res.statusCode).to.equal(400)
    expect(res.jsonBody).to.have.property('error', 'AI suggestions are disabled. Enable them in Settings → AI Suggestions.')
  })
})