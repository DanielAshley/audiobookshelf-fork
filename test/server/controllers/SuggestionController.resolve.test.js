const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')
const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')
const BookFinder = require('../../../server/finders/BookFinder')
const SuggestionController = require('../../../server/controllers/SuggestionController')

describe('SuggestionController resolve', () => {
  beforeEach(async () => {
    global.ServerSettings = {}
    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
    await Database.buildModels()
    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'error')
    sinon.stub(Logger, 'debug')
    sinon.stub(Logger, 'warn')
  })

  afterEach(async () => {
    sinon.restore()
    await Database.sequelize.sync({ force: true })
  })

  function makeReq(user, body = {}) {
    return { user, body }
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

  it('resolveCandidate returns 403 when not admin', async () => {
    const req = makeReq({ id: 1, username: 'regular', isAdminOrUp: false }, { userId: 1, kind: 'gap', query: {} })
    const res = makeRes()
    await SuggestionController.resolveCandidate(req, res)
    expect(res.statusCode).to.equal(403)
  })

  it('resolveCandidate returns 400 for invalid kind', async () => {
    const req = makeReq({ id: 1, username: 'admin', isAdminOrUp: true }, { userId: 1, kind: 'bogus', query: {} })
    const res = makeRes()
    await SuggestionController.resolveCandidate(req, res)
    expect(res.statusCode).to.equal(400)
    expect(res.jsonBody.error).to.equal('kind must be "gap" or "search"')
  })

  it('resolveCandidate returns 400 for missing userId', async () => {
    const req = makeReq({ id: 1, username: 'admin', isAdminOrUp: true }, { kind: 'gap', query: {} })
    const res = makeRes()
    await SuggestionController.resolveCandidate(req, res)
    expect(res.statusCode).to.equal(400)
    expect(res.jsonBody.error).to.equal('userId required')
  })

  it('resolveCandidate returns 400 for missing query', async () => {
    const req = makeReq({ id: 1, username: 'admin', isAdminOrUp: true }, { userId: 1, kind: 'gap', query: null })
    const res = makeRes()
    await SuggestionController.resolveCandidate(req, res)
    expect(res.statusCode).to.equal(400)
    expect(res.jsonBody.error).to.equal('query required')
  })

  it('resolveCandidate returns 404 for nonexistent userId', async () => {
    const req = makeReq({ id: 1, username: 'admin', isAdminOrUp: true }, { userId: 999999, kind: 'gap', query: { seriesName: 'Test', nextSequence: '2', lastBookTitle: 'Book One', author: 'Author' } })
    const res = makeRes()
    await SuggestionController.resolveCandidate(req, res)
    expect(res.statusCode).to.equal(404)
    expect(res.jsonBody.error).to.equal('User not found')
  })

  it('resolveCandidate kind:gap happy path resolves to real ASIN', async () => {
    const user = await Database.userModel.create({ username: 'admin', isAdminOrUp: true, passwordHash: 'x', salt: 's' })
    const req = makeReq({ id: user.id, username: 'admin', isAdminOrUp: true }, {
      userId: user.id,
      kind: 'gap',
      query: { seriesName: 'Test Series', nextSequence: '2', lastBookTitle: 'Book One', author: 'Real Author', suggestedTitle: 'Test Series Book 2' }
    })
    const res = makeRes()

    sinon.stub(BookFinder, 'search').resolves([
      { title: 'Test Series Book 2', author: 'Real Author', asin: 'B0REALASIN1', language: 'english', cover: 'https://example.com/cover.jpg', series: [{ series: 'Test Series', sequence: '2' }] }
    ])

    await SuggestionController.resolveCandidate(req, res)

    expect(res.statusCode).to.equal(200)
    expect(res.jsonBody.resolved).to.be.true
    expect(res.jsonBody.asin).to.equal('B0REALASIN1')
    expect(res.jsonBody.title).to.equal('Test Series Book 2')
    expect(res.jsonBody.author).to.equal('Real Author')
    expect(res.jsonBody.seriesName).to.equal('Test Series')
    expect(res.jsonBody.seriesSequence).to.equal('2')
    expect(res.jsonBody.source).to.equal('audible')
  })

  it('resolveCandidate kind:search happy path resolves to real ASIN', async () => {
    const user = await Database.userModel.create({ username: 'admin', isAdminOrUp: true, passwordHash: 'x', salt: 's' })
    const req = makeReq({ id: user.id, username: 'admin', isAdminOrUp: true }, {
      userId: user.id,
      kind: 'search',
      query: { title: 'Some Proposed Title', author: 'Real Author' }
    })
    const res = makeRes()

    sinon.stub(BookFinder, 'search').resolves([
      { title: 'Some Proposed Title', author: 'Real Author', asin: 'B0SEARCHASIN', language: 'english', cover: 'https://example.com/cover2.jpg', series: [] }
    ])

    await SuggestionController.resolveCandidate(req, res)

    expect(res.statusCode).to.equal(200)
    expect(res.jsonBody.resolved).to.be.true
    expect(res.jsonBody.asin).to.equal('B0SEARCHASIN')
    expect(res.jsonBody.title).to.equal('Some Proposed Title')
    expect(res.jsonBody.author).to.equal('Real Author')
    expect(res.jsonBody.source).to.equal('audible')
  })

  it('resolveCandidate returns resolved:false when BookFinder returns empty array', async () => {
    const user = await Database.userModel.create({ username: 'admin', isAdminOrUp: true, passwordHash: 'x', salt: 's' })
    const req = makeReq({ id: user.id, username: 'admin', isAdminOrUp: true }, {
      userId: user.id,
      kind: 'gap',
      query: { seriesName: 'Test Series', nextSequence: '2', lastBookTitle: 'Book One', author: 'Real Author' }
    })
    const res = makeRes()

    sinon.stub(BookFinder, 'search').resolves([])

    await SuggestionController.resolveCandidate(req, res)

    expect(res.statusCode).to.equal(200)
    expect(res.jsonBody.resolved).to.be.false
    expect(res.jsonBody.reason).to.equal('no Audible US English match, or owned')
  })

  it('resolveCandidate rejects owned ASIN from library', async () => {
    const user = await Database.userModel.create({ username: 'admin', isAdminOrUp: true, passwordHash: 'x', salt: 's' })
    const { book, libraryItem } = await seedBasicLibrary(user.id) // book has asin B0TEST123

    const req = makeReq({ id: user.id, username: 'admin', isAdminOrUp: true }, {
      userId: user.id,
      kind: 'gap',
      query: { seriesName: 'Test Series', nextSequence: '2', lastBookTitle: 'Book One', author: 'Real Author' }
    })
    const res = makeRes()

    // Stub BookFinder to return the ASIN we already own
    sinon.stub(BookFinder, 'search').resolves([
      { title: 'Test Book', author: 'Test Author', asin: 'B0TEST123', language: 'english', cover: 'https://example.com/cover.jpg', series: [{ series: 'Test Series', sequence: '2' }] }
    ])

    await SuggestionController.resolveCandidate(req, res)

    expect(res.statusCode).to.equal(200)
    expect(res.jsonBody.resolved).to.be.false
    expect(res.jsonBody.reason).to.equal('no Audible US English match, or owned')
  })

  it('rejects a hit whose ASIN is suppressed (not just owned) without crashing', async () => {
    const user = await Database.userModel.create({ username: 'admin', isAdminOrUp: true, passwordHash: 'x', salt: 's' })
    await Database.suggestionFeedbackModel.create({ userId: user.id, action: 'dismiss', asin: 'B0SUPPRESSED', titleKey: null, libraryItemId: null })

    const req = makeReq({ id: user.id, username: 'admin', isAdminOrUp: true }, {
      userId: user.id,
      kind: 'gap',
      query: { seriesName: 'Test Series', nextSequence: '2', lastBookTitle: 'Book One', author: 'Real Author' }
    })
    const res = makeRes()

    sinon.stub(BookFinder, 'search').resolves([
      { title: 'Test Series Book 2', author: 'Real Author', asin: 'B0SUPPRESSED', language: 'english', cover: null, series: [{ series: 'Test Series', sequence: '2' }] }
    ])

    await SuggestionController.resolveCandidate(req, res)

    expect(res.statusCode).to.equal(200)
    expect(res.jsonBody.resolved).to.be.false
  })
})