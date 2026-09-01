const chai = require('chai')
const sinon = require('sinon')
const { expect } = chai

const ollama = require('../../../server/utils/ollama')

describe('ollama.js', () => {
  let axiosPostStub, axiosGetStub, originalEnv

  beforeEach(() => {
    originalEnv = { ...process.env }
    // Reset module cache
    delete require.cache[require.resolve('../../../server/utils/ollama')]
    // Stub axios
    axiosPostStub = sinon.stub(require('axios'), 'post')
    axiosGetStub = sinon.stub(require('axios'), 'get')
  })

  afterEach(() => {
    process.env = originalEnv
    sinon.restore()
  })

  describe('getConfig', () => {
    it('reads queue env vars', () => {
      process.env.OLLAMA_QUEUE_URL = 'http://queue.example:8080'
      process.env.OLLAMA_QUEUE_CLIENT_ID = 'custom-client'
      process.env.OLLAMA_QUEUE_PRIORITY = '5'

      const config = ollama.getConfig()
      expect(config.queueUrl).to.equal('http://queue.example:8080')
      expect(config.queueClientId).to.equal('custom-client')
      expect(config.queuePriority).to.equal(5)
    })

    it('defaults queueClientId and queuePriority', () => {
      process.env.OLLAMA_QUEUE_URL = 'http://queue.example:8080'
      delete process.env.OLLAMA_QUEUE_CLIENT_ID
      delete process.env.OLLAMA_QUEUE_PRIORITY

      const config = ollama.getConfig()
      expect(config.queueClientId).to.equal('abs-suggestions')
      expect(config.queuePriority).to.equal(0)
    })

    it('returns null queueUrl when not set', () => {
      delete process.env.OLLAMA_QUEUE_URL
      const config = ollama.getConfig()
      expect(config.queueUrl).to.be.null
    })
  })

  describe('isReachable', () => {
    it('checks queue health when queueUrl is set', async () => {
      process.env.OLLAMA_QUEUE_URL = 'http://queue.example:8080'
      process.env.OLLAMA_BASE_URL = 'http://ollama.example:11434'
      process.env.OLLAMA_MODEL = 'test-model'

      axiosGetStub
        .onFirstCall().resolves({ status: 200 }) // queue /status
        .onSecondCall().resolves({ data: { models: [{ name: 'test-model:latest' }] } }) // baseUrl /api/tags

      const result = await ollama.isReachable()
      expect(result.reachable).to.be.true
      expect(axiosGetStub.firstCall.args[0]).to.equal('http://queue.example:8080/status')
    })

    it('returns false when queue is down', async () => {
      process.env.OLLAMA_QUEUE_URL = 'http://queue.example:8080'
      axiosGetStub.rejects(new Error('ECONNREFUSED'))

      const result = await ollama.isReachable()
      expect(result.reachable).to.be.false
      expect(result.reason).to.include('queue unreachable')
    })

    it('falls back to baseUrl check when no queue', async () => {
      delete process.env.OLLAMA_QUEUE_URL
      process.env.OLLAMA_BASE_URL = 'http://ollama.example:11434'
      axiosGetStub.resolves({ data: { models: [] } })

      const result = await ollama.isReachable()
      expect(result.reachable).to.be.true
      expect(axiosGetStub.firstCall.args[0]).to.equal('http://ollama.example:11434/api/tags')
    })
  })

  describe('promptJSON', () => {
    const baseBody = {
      model: 'test-model',
      prompt: 'test prompt',
      format: 'json',
      stream: false,
      think: false,
      options: { num_predict: 800 }
    }

    it('uses queue path when OLLAMA_QUEUE_URL is set', async () => {
      process.env.OLLAMA_QUEUE_URL = 'http://queue.example:8080'
      process.env.OLLAMA_MODEL = 'test-model'

      // Mock enqueue response
      axiosPostStub.onFirstCall().resolves({ data: { job_id: 'job-123' } })
      // Mock poll responses
      axiosGetStub
        .onFirstCall().resolves({ data: { state: 'pending' } })
        .onSecondCall().resolves({ data: { state: 'running' } })
        .onThirdCall().resolves({ data: { state: 'done', result: { response: '{"result": "ok"}' } } })

      const result = await ollama.promptJSON('test prompt')
      expect(result).to.deep.equal({ result: 'ok' })

      // Verify enqueue was called with correct params
      expect(axiosPostStub.firstCall.args[0]).to.equal('http://queue.example:8080/enqueue')
      expect(axiosPostStub.firstCall.args[1]).to.deep.include({
        endpoint: '/api/generate',
        priority: 0,
        client_id: 'abs-suggestions'
      })

      // Verify axios.post was NOT called to :11434 directly
      const directPostCalls = axiosPostStub.getCalls().filter(c => c.args[0].includes(':11434'))
      expect(directPostCalls.length).to.equal(0)
    })

    it('returns null when queue job fails', async () => {
      process.env.OLLAMA_QUEUE_URL = 'http://queue.example:8080'
      process.env.OLLAMA_MODEL = 'test-model'

      axiosPostStub.resolves({ data: { job_id: 'job-123' } })
      axiosGetStub.resolves({ data: { state: 'failed', reason: 'model error' } })

      const result = await ollama.promptJSON('test prompt')
      expect(result).to.be.null
    })

    it('returns null when queue job is cancelled', async () => {
      process.env.OLLAMA_QUEUE_URL = 'http://queue.example:8080'
      process.env.OLLAMA_MODEL = 'test-model'

      axiosPostStub.resolves({ data: { job_id: 'job-123' } })
      axiosGetStub.resolves({ data: { state: 'cancelled' } })

      const result = await ollama.promptJSON('test prompt')
      expect(result).to.be.null
    })

    it('returns null when queue is unreachable (no raw bypass)', async () => {
      process.env.OLLAMA_QUEUE_URL = 'http://queue.example:8080'
      process.env.OLLAMA_MODEL = 'test-model'

      axiosPostStub.rejects({ code: 'ECONNREFUSED' })

      const result = await ollama.promptJSON('test prompt')
      expect(result).to.be.null

      // Should NOT fall back to direct :11434 call
      const directPostCalls = axiosPostStub.getCalls().filter(c => c.args[0].includes(':11434'))
      expect(directPostCalls.length).to.equal(0)
    })

    it('uses direct path when queue URL is not set', async () => {
      delete process.env.OLLAMA_QUEUE_URL
      process.env.OLLAMA_BASE_URL = 'http://ollama.example:11434'
      process.env.OLLAMA_MODEL = 'test-model'

      axiosPostStub.resolves({ data: { response: '{"result": "ok"}' } })

      const result = await ollama.promptJSON('test prompt')
      expect(result).to.deep.equal({ result: 'ok' })

      // Verify direct call to :11434
      expect(axiosPostStub.firstCall.args[0]).to.equal('http://ollama.example:11434/api/generate')
    })

    it('respects timeoutMs option', async () => {
      process.env.OLLAMA_QUEUE_URL = 'http://queue.example:8080'
      process.env.OLLAMA_MODEL = 'test-model'

      axiosPostStub.resolves({ data: { job_id: 'job-123' } })
      // Poll returns pending indefinitely - should timeout
      axiosGetStub.resolves({ data: { state: 'pending' } })

      const result = await ollama.promptJSON('test prompt', { timeoutMs: 100 })
      expect(result).to.be.null
    })

    it('returns null when no model configured', async () => {
      delete process.env.OLLAMA_MODEL
      delete process.env.OLLAMA_QUEUE_URL

      const result = await ollama.promptJSON('test prompt')
      expect(result).to.be.null
    })

    it('returns null when AI features disabled', async () => {
      process.env.OLLAMA_MODEL = 'test-model'
      process.env.OLLAMA_QUEUE_URL = 'http://queue.example:8080'

      // Mock Database.serverSettings.aiEnabled = false
      const Database = require('../../../server/Database')
      Database.serverSettings = { aiEnabled: false, ollamaUrl: '', ollamaModel: '' }

      const result = await ollama.promptJSON('test prompt')
      expect(result).to.be.null
    })
  })

  describe('parseJsonLoose', () => {
    it('parses valid JSON', () => {
      expect(ollama.parseJsonLoose('{"a": 1}')).to.deep.equal({ a: 1 })
    })

    it('strips markdown fences', () => {
      expect(ollama.parseJsonLoose('```json\n{"a": 1}\n```')).to.deep.equal({ a: 1 })
    })

    it('extracts array from text', () => {
      expect(ollama.parseJsonLoose('text [1, 2, 3] more text')).to.deep.equal([1, 2, 3])
    })

    it('extracts object from text', () => {
      expect(ollama.parseJsonLoose('text {"a": 1} more text')).to.deep.equal({ a: 1 })
    })

    it('truncates at last complete brace', () => {
      expect(ollama.parseJsonLoose('{"a": 1')).to.be.null
    })

    it('returns null for invalid', () => {
      expect(ollama.parseJsonLoose('not json')).to.be.null
    })
  })
})