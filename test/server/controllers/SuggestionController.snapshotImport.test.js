const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')
const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')
const SuggestionController = require('../../../server/controllers/SuggestionController')

describe('SuggestionController snapshot + import', () => {
  let clock

  beforeEach(async () => {
    global.ServerSettings = {}
    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
    await Database.buildModels()
    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'error')
    sinon.stub(Logger, 'warn')
    sinon.stub(Logger, 'debug')
    clock = sinon.useFakeTimers(new Date('2026-09-01T12:00:00Z').getTime())
  })

  afterEach(async () => {
    sinon.restore()
    clock.restore()
    await Database.sequelize.sync({ force: true })
  })

  function makeReq(user, query = {}, body = {}) {
    return { user, query, body }
  }

  function makeRes() {
    const res = { statusCode: 200, jsonBody: null }
    res.status = function (c) { this.statusCode = c; return this }
    res.json = function (b) { this.jsonBody = b; return this }
    res.sendStatus = function (c) { this.statusCode = c; return this }
    return res
  }

  async function seedBasicLibrary(userId) {
    const library = await Database.libraryModel.create({ name: 'Test Library', mediaType: 'book' })
    const libraryFolder = await Database.libraryFolderModel.create({ path: '/test', libraryId: library.id })
    const author = await Database.authorModel.create({ name: 'Test Author', libraryId: library.id })
    const book = await Database.bookModel.create({
      title: 'Test Book',
      asin: 'B0TEST123',
      duration: 3600,
      audioFiles: [],
      tags: [],
      narrators: ['Test Narrator'],
      genres: ['Fiction'],
      chapters: []
    })
    await Database.bookAuthorModel.create({ bookId: book.id, authorId: author.id })
    const libraryItem = await Database.libraryItemModel.create({
      mediaId: book.id,
      mediaType: 'book',
      libraryId: library.id,
      libraryFolderId: libraryFolder.id
    })
    const progress = await Database.mediaProgressModel.create({
      userId,
      mediaItemId: book.id,
      isFinished: true,
      currentTime: 3600,
      extraData: { progress: 1.0 },
      updatedAt: new Date()
    })
    return { library, libraryFolder, book, libraryItem, progress, author }
  }

  it('getSuggestionSnapshot returns 403 when not admin', async () => {
    const req = makeReq({ id: 1, username: 'regular', isAdminOrUp: false })
    const res = makeRes()
    await SuggestionController.getSuggestionSnapshot(req, res)
    expect(res.statusCode).to.equal(403)
  })

  it('getSuggestionSnapshot returns schema and top-level arrays for admin', async () => {
    const req = makeReq({ id: 1, username: 'admin', isAdminOrUp: true })
    const res = makeRes()
    await SuggestionController.getSuggestionSnapshot(req, res)
    expect(res.statusCode).to.equal(200)
    expect(res.jsonBody).to.have.property('schemaVersion', 1)
    expect(res.jsonBody).to.have.property('user').that.deep.equals({ id: 1, username: 'admin' })
    expect(res.jsonBody).to.have.property('owned').that.is.an('array')
    expect(res.jsonBody).to.have.property('progress').that.is.an('array')
    expect(res.jsonBody).to.have.property('seriesGaps').that.is.an('array')
    expect(res.jsonBody).to.have.property('deterministicNextBook').that.is.an('array')
    expect(res.jsonBody).to.have.property('suppressions').that.is.an('array')
    expect(res.jsonBody).to.have.property('finishedAuthorWeights').that.is.an('array')
    expect(res.jsonBody).to.have.property('recentlyFinished').that.is.an('array')
  })

  it('importSuggestions dryRun rejects bogus nextBook libraryItemId', async () => {
    const user = await Database.userModel.create({ username: 'admin', isAdminOrUp: true, passwordHash: 'x', salt: 's' })
    const req = makeReq({ id: user.id, username: 'admin', isAdminOrUp: true }, { dryRun: '1' }, {
      schemaVersion: 1,
      userId: user.id,
      nextBook: [{ libraryItemId: '9999', title: 'Bogus', author: 'Author', seriesName: null, seriesSequence: null, score: 0.5, rationale: 'test' }],
      purchase: []
    })
    const res = makeRes()
    await SuggestionController.importSuggestions(req, res)
    expect(res.statusCode).to.equal(200)
    expect(res.jsonBody.dryRun).to.be.true
    expect(res.jsonBody.accepted.nextBook).to.equal(0)
    expect(res.jsonBody.rejected.nextBook).to.have.length(1)
    expect(res.jsonBody.rejected.nextBook[0].reason).to.equal('libraryItemId not found or not a book')
    const suggestions = await Database.suggestionModel.findAll({ where: { userId: user.id } })
    expect(suggestions).to.have.length(0)
  })

  it('importSuggestions dryRun rejects purchase with suppressed ASIN', async () => {
    const user = await Database.userModel.create({ username: 'admin', isAdminOrUp: true, passwordHash: 'x', salt: 's' })
    await Database.suggestionFeedbackModel.create({ userId: user.id, action: 'dismiss', asin: 'B0SUPPRESSED', titleKey: null, libraryItemId: null })
    const req = makeReq({ id: user.id, username: 'admin', isAdminOrUp: true }, { dryRun: '1' }, {
      schemaVersion: 1,
      userId: user.id,
      nextBook: [],
      purchase: [{ title: 'Suppressed Book', author: 'Author', seriesName: null, seriesSequence: null, score: 0.5, rationale: 'test', coverUrl: null, asin: 'B0SUPPRESSED' }]
    })
    const res = makeRes()
    await SuggestionController.importSuggestions(req, res)
    expect(res.statusCode).to.equal(200)
    expect(res.jsonBody.dryRun).to.be.true
    expect(res.jsonBody.accepted.purchase).to.equal(0)
    expect(res.jsonBody.rejected.purchase).to.have.length(1)
    expect(res.jsonBody.rejected.purchase[0].reason).to.equal('suppressed')
    const suggestions = await Database.suggestionModel.findAll({ where: { userId: user.id } })
    expect(suggestions).to.have.length(0)
  })

  it('importSuggestions happy path writes both types', async () => {
    const user = await Database.userModel.create({ username: 'admin', isAdminOrUp: true, passwordHash: 'x', salt: 's' })
    const { book, libraryItem } = await seedBasicLibrary(user.id)
    const req = makeReq({ id: user.id, username: 'admin', isAdminOrUp: true }, {}, {
      schemaVersion: 1,
      userId: user.id,
      nextBook: [{ libraryItemId: libraryItem.id, title: book.title, author: 'Test Author', seriesName: null, seriesSequence: null, score: 0.8, rationale: 'next in series' }],
      purchase: [{ title: 'New Purchase', author: 'New Author', seriesName: null, seriesSequence: null, score: 0.7, rationale: 'looks good', coverUrl: null, asin: 'B0NEWPURCHASE' }]
    })
    const res = makeRes()
    await SuggestionController.importSuggestions(req, res)
    expect(res.statusCode).to.equal(200)
    expect(res.jsonBody.dryRun).to.be.false
    expect(res.jsonBody.accepted.nextBook).to.equal(1)
    expect(res.jsonBody.accepted.purchase).to.equal(1)
    const suggestions = await Database.suggestionModel.findAll({ where: { userId: user.id } })
    expect(suggestions).to.have.length(2)
    const types = suggestions.map(s => s.type).sort()
    expect(types).to.deep.equal(['next-book', 'purchase'])
    const nextBookRow = suggestions.find(s => s.type === 'next-book')
    expect(nextBookRow.libraryItemId).to.equal(libraryItem.id)
    const purchaseRow = suggestions.find(s => s.type === 'purchase')
    expect(purchaseRow.asin).to.equal('B0NEWPURCHASE')
    expect(purchaseRow.libraryItemId).to.be.null
  })

  it('importSuggestions rejects purchase with missing ASIN', async () => {
    const user = await Database.userModel.create({ username: 'admin', isAdminOrUp: true, passwordHash: 'x', salt: 's' })
    const req = makeReq({ id: user.id, username: 'admin', isAdminOrUp: true }, { dryRun: '1' }, {
      schemaVersion: 1,
      userId: user.id,
      nextBook: [],
      purchase: [{ title: 'No ASIN Book', author: 'Author', seriesName: null, seriesSequence: null, score: 0.5, rationale: 'test', coverUrl: null, asin: '' }]
    })
    const res = makeRes()
    await SuggestionController.importSuggestions(req, res)
    expect(res.statusCode).to.equal(200)
    expect(res.jsonBody.rejected.purchase).to.have.length(1)
    expect(res.jsonBody.rejected.purchase[0].reason).to.equal('missing asin')
  })

  it('importSuggestions rejects on unsupported schemaVersion', async () => {
    const user = await Database.userModel.create({ username: 'admin', isAdminOrUp: true, passwordHash: 'x', salt: 's' })
    const req = makeReq({ id: user.id, username: 'admin', isAdminOrUp: true }, {}, {
      schemaVersion: 2,
      userId: user.id,
      nextBook: [],
      purchase: []
    })
    const res = makeRes()
    await SuggestionController.importSuggestions(req, res)
    expect(res.statusCode).to.equal(400)
    expect(res.jsonBody.error).to.equal('Unsupported schemaVersion')
  })

  it('importSuggestions rejects on missing userId', async () => {
    const req = makeReq({ id: 1, username: 'admin', isAdminOrUp: true }, {}, {
      schemaVersion: 1,
      userId: null,
      nextBook: [],
      purchase: []
    })
    const res = makeRes()
    await SuggestionController.importSuggestions(req, res)
    expect(res.statusCode).to.equal(400)
    expect(res.jsonBody.error).to.equal('userId required')
  })

  it('importSuggestions returns 404 for non-existent userId', async () => {
    const req = makeReq({ id: 1, username: 'admin', isAdminOrUp: true }, {}, {
      schemaVersion: 1,
      userId: 999999,
      nextBook: [],
      purchase: []
    })
    const res = makeRes()
    await SuggestionController.importSuggestions(req, res)
    expect(res.statusCode).to.equal(404)
    expect(res.jsonBody.error).to.equal('User not found')
  })
})