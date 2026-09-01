const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')
const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')

describe('SuggestionController feedback', () => {
  beforeEach(async () => {
    global.ServerSettings = {}
    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
    await Database.buildModels()
    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'error')
    sinon.stub(Logger, 'warn')
    sinon.stub(Logger, 'debug')
  })
  afterEach(async () => {
    sinon.restore()
    await Database.sequelize.sync({ force: true })
  })

  it('SuggestionFeedback.recordFeedback with same userId+libraryItemId does not create duplicate row', async () => {
    const user = await Database.userModel.create({ username: 'testuser', passwordHash: 'hash' })
    const library = await Database.libraryModel.create({ name: 'Test Library', mediaType: 'book' })
    const folder = await Database.libraryFolderModel.create({ path: '/test', libraryId: library.id })
    const book = await Database.bookModel.create({ title: 'Book 1', audioFiles: [], tags: [], narrators: [], genres: [], chapters: [] })
    const item = await Database.libraryItemModel.create({ mediaId: book.id, mediaType: 'book', libraryId: library.id, libraryFolderId: folder.id })

    await Database.suggestionFeedbackModel.recordFeedback(user.id, { action: 'dismiss', libraryItemId: item.id })
    await Database.suggestionFeedbackModel.recordFeedback(user.id, { action: 'not-interested', libraryItemId: item.id })

    const count = await Database.suggestionFeedbackModel.count({ where: { userId: user.id, libraryItemId: item.id } })
    expect(count).to.equal(1)

    const row = await Database.suggestionFeedbackModel.findOne({ where: { userId: user.id, libraryItemId: item.id } })
    expect(row.action).to.equal('not-interested')
  })

  it('SuggestionFeedback.recordFeedback with same userId+asin does not create duplicate row', async () => {
    const user = await Database.userModel.create({ username: 'testuser2', passwordHash: 'hash' })

    await Database.suggestionFeedbackModel.recordFeedback(user.id, { action: 'dismiss', asin: 'B00TEST1' })
    await Database.suggestionFeedbackModel.recordFeedback(user.id, { action: 'not-interested', asin: 'B00TEST1' })

    const count = await Database.suggestionFeedbackModel.count({ where: { userId: user.id, asin: 'B00TEST1' } })
    expect(count).to.equal(1)

    const row = await Database.suggestionFeedbackModel.findOne({ where: { userId: user.id, asin: 'B00TEST1' } })
    expect(row.action).to.equal('not-interested')
  })

  it('SuggestionFeedback.recordFeedback with same userId+titleKey does not create duplicate row', async () => {
    const user = await Database.userModel.create({ username: 'testuser3', passwordHash: 'hash' })

    await Database.suggestionFeedbackModel.recordFeedback(user.id, { action: 'dismiss', titleKey: 'the great book' })
    await Database.suggestionFeedbackModel.recordFeedback(user.id, { action: 'not-interested', titleKey: 'the great book' })

    const count = await Database.suggestionFeedbackModel.count({ where: { userId: user.id, titleKey: 'the great book' } })
    expect(count).to.equal(1)

    const row = await Database.suggestionFeedbackModel.findOne({ where: { userId: user.id, titleKey: 'the great book' } })
    expect(row.action).to.equal('not-interested')
  })

  it('SuggestionFeedback.getSuppressions returns correct sets and excludes other users', async () => {
    const user1 = await Database.userModel.create({ username: 'user1', passwordHash: 'hash' })
    const user2 = await Database.userModel.create({ username: 'user2', passwordHash: 'hash' })
    const library = await Database.libraryModel.create({ name: 'Test Library', mediaType: 'book' })
    const folder = await Database.libraryFolderModel.create({ path: '/test', libraryId: library.id })
    const book = await Database.bookModel.create({ title: 'Book 1', audioFiles: [], tags: [], narrators: [], genres: [], chapters: [] })
    const item = await Database.libraryItemModel.create({ mediaId: book.id, mediaType: 'book', libraryId: library.id, libraryFolderId: folder.id })

    await Database.suggestionFeedbackModel.recordFeedback(user1.id, { action: 'dismiss', libraryItemId: item.id })
    await Database.suggestionFeedbackModel.recordFeedback(user1.id, { action: 'not-interested', asin: 'B00TEST1' })
    await Database.suggestionFeedbackModel.recordFeedback(user1.id, { action: 'already-listened', titleKey: 'the great book' })
    await Database.suggestionFeedbackModel.recordFeedback(user2.id, { action: 'dismiss', libraryItemId: item.id })

    const suppressions = await Database.suggestionFeedbackModel.getSuppressions(user1.id)
    expect(suppressions.libraryItemIds.has(item.id)).to.be.true
    expect(suppressions.asins.has('B00TEST1')).to.be.true
    expect(suppressions.titleKeys.has('the great book')).to.be.true

    const user2Suppressions = await Database.suggestionFeedbackModel.getSuppressions(user2.id)
    expect(user2Suppressions.libraryItemIds.has(item.id)).to.be.true
    expect(user2Suppressions.asins.size).to.equal(0)
    expect(user2Suppressions.titleKeys.size).to.equal(0)
  })

  it('scoreCandidates filters out suppressed libraryItemId', async () => {
    const user = await Database.userModel.create({ username: 'testuser4', passwordHash: 'hash' })
    const library = await Database.libraryModel.create({ name: 'Test Library', mediaType: 'book' })
    const folder = await Database.libraryFolderModel.create({ path: '/test', libraryId: library.id })
    const series = await Database.seriesModel.create({ name: 'Test Series' })
    const author = await Database.authorModel.create({ name: 'Test Author' })

    const book1 = await Database.bookModel.create({ title: 'Book 1', audioFiles: [], tags: [], narrators: [], genres: [], chapters: [] })
    await Database.bookSeriesModel.create({ bookId: book1.id, seriesId: series.id, sequence: '1' })
    await Database.bookAuthorModel.create({ bookId: book1.id, authorId: author.id })

    const book2 = await Database.bookModel.create({ title: 'Book 2', audioFiles: [], tags: [], narrators: [], genres: [], chapters: [] })
    await Database.bookSeriesModel.create({ bookId: book2.id, seriesId: series.id, sequence: '2' })
    await Database.bookAuthorModel.create({ bookId: book2.id, authorId: author.id })

    const li1 = await Database.libraryItemModel.create({ mediaId: book1.id, mediaType: 'book', libraryId: library.id, libraryFolderId: folder.id })
    const li2 = await Database.libraryItemModel.create({ mediaId: book2.id, mediaType: 'book', libraryId: library.id, libraryFolderId: folder.id })

    await Database.mediaProgressModel.create({ userId: user.id, mediaItemId: book1.id, isFinished: true, currentTime: 3600, duration: 3600 })

    await Database.suggestionFeedbackModel.recordFeedback(user.id, { action: 'dismiss', libraryItemId: li2.id })

    const controller = require('../../../server/controllers/SuggestionController')
    const candidates = await controller.scoreCandidates(user)

    const hasBook2 = candidates.some(c => c.libraryItemId === li2.id)
    expect(hasBook2).to.be.false
  })
})