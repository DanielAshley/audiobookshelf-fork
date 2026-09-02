const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')
const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')
const SuggestionController = require('../../../server/controllers/SuggestionController')

describe('SuggestionController taste profile', () => {
  let clock
  const baseTime = new Date('2026-09-01T12:00:00Z').getTime()

  beforeEach(async () => {
    global.ServerSettings = {}
    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
    await Database.buildModels()
    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'error')
    sinon.stub(Logger, 'warn')
    sinon.stub(Logger, 'debug')
    // Set a fixed time for all tests
    clock = sinon.useFakeTimers(baseTime)
  })

  afterEach(async () => {
    sinon.restore()
    clock.restore()
    await Database.sequelize.sync({ force: true })
  })

  async function createTestBook(title, options = {}) {
    const library = options.library || await Database.libraryModel.create({ name: 'Test Library', mediaType: 'book' })
    const libraryFolder = options.libraryFolder || await Database.libraryFolderModel.create({ path: '/test', libraryId: library.id })
    const author = options.author || await Database.authorModel.create({ name: options.authorName || 'Test Author', libraryId: library.id })
    const book = await Database.bookModel.create({
      title,
      duration: 3600,
      audioFiles: [],
      tags: [],
      narrators: options.narrators || ['Test Narrator'],
      genres: options.genres || ['Fiction'],
      chapters: []
    })
    await Database.bookAuthorModel.create({ bookId: book.id, authorId: author.id })
    const libraryItem = await Database.libraryItemModel.create({
      mediaId: book.id,
      mediaType: 'book',
      libraryId: library.id,
      libraryFolderId: libraryFolder.id,
      createdAt: options.createdAt || new Date(baseTime) // allow explicit createdAt for recentlyAddedUnread tests
    })
    return { book, libraryItem, library, libraryFolder, author }
  }

  async function createProgress(userId, bookId, options = {}, timestampOffsetMs = 0) {
    const timestamp = new Date(baseTime + timestampOffsetMs)
    clock.setSystemTime(timestamp) // Set clock to desired time before creating
    const progress = await Database.mediaProgressModel.create({
      userId,
      mediaItemId: bookId,
      isFinished: options.isFinished || false,
      currentTime: options.currentTime || 0,
      extraData: { progress: options.progress ?? 0 }
    })
    // Reset clock back to base time for consistency
    clock.setSystemTime(baseTime)
    return progress
  }

  it('should tally finished genres with correct count and lastFinishedAt', async () => {
    const user = await Database.userModel.create({ username: 'testuser', isAdminOrUp: true, passwordHash: 'x', salt: 's' })
    
    // Create two finished books with same genre, at different times
    const { book: book1, libraryItem: libItem1 } = await createTestBook('Book 1', { genres: ['Fiction', 'Mystery'] })
    const { book: book2, libraryItem: libItem2 } = await createTestBook('Book 2', { genres: ['Fiction', 'Science'] })
    
    // First book finished 20 days ago (timestamp offset -20 days)
    await createProgress(user.id, book1.id, { isFinished: true, currentTime: 3600, progress: 1.0 }, -20 * 24 * 60 * 60 * 1000)
    // Second book finished 5 days ago (timestamp offset -5 days)
    await createProgress(user.id, book2.id, { isFinished: true, currentTime: 3600, progress: 1.0 }, -5 * 24 * 60 * 60 * 1000)

    const snapshot = await SuggestionController._buildSnapshot(user)
    
    // Should have Fiction with count 2 and lastFinishedAt = 5 days ago (more recent)
    const fictionEntry = snapshot.taste.finishedByGenre.find(g => g.genre === 'Fiction')
    expect(fictionEntry).to.exist
    expect(fictionEntry.count).to.equal(2)
    // The more recent finish is 5 days ago
    const expectedRecentDate = new Date(baseTime - 5 * 24 * 60 * 60 * 1000)
    expect(fictionEntry.lastFinishedAt).to.equal(expectedRecentDate.toISOString())
    
    // Mystery and Science should each have count 1
    const mysteryEntry = snapshot.taste.finishedByGenre.find(g => g.genre === 'Mystery')
    expect(mysteryEntry).to.exist
    expect(mysteryEntry.count).to.equal(1)
    
    const scienceEntry = snapshot.taste.finishedByGenre.find(g => g.genre === 'Science')
    expect(scienceEntry).to.exist
    expect(scienceEntry.count).to.equal(1)
  })

  it('should tally finished narrators correctly', async () => {
    const user = await Database.userModel.create({ username: 'testuser2', isAdminOrUp: true, passwordHash: 'x', salt: 's' })
    
    // Create one finished book with two narrators
    const { book } = await createTestBook('Narrator Test Book', { narrators: ['Narrator A', 'Narrator B'] })
    
    await createProgress(user.id, book.id, { isFinished: true, currentTime: 3600, progress: 1.0 })

    const snapshot = await SuggestionController._buildSnapshot(user)
    
    // Should have two narrator entries each with count 1
    const narratorA = snapshot.taste.finishedByNarrator.find(n => n.name === 'Narrator A')
    const narratorB = snapshot.taste.finishedByNarrator.find(n => n.name === 'Narrator B')
    
    expect(narratorA).to.exist
    expect(narratorA.count).to.equal(1)
    expect(narratorB).to.exist
    expect(narratorB.count).to.equal(1)
    expect(snapshot.taste.finishedByNarrator.length).to.equal(2)
  })

  it('should include DNF books with progress between 0.1 and 0.85 and not recently active', async () => {
    const user = await Database.userModel.create({ username: 'testuser3', isAdminOrUp: true, passwordHash: 'x', salt: 's' })
    
    // Create book with progress 0.4 (in DNF range)
    const { book, libraryItem: libItem } = await createTestBook('DNF Book')
    
    // Set progress 40 days ago (outside 30-day window)
    await createProgress(user.id, book.id, { isFinished: false, currentTime: 1440, progress: 0.4 }, -40 * 24 * 60 * 60 * 1000)

    const snapshot = await SuggestionController._buildSnapshot(user)
    
    // Should appear in DNF
    expect(snapshot.taste.dnf.length).to.equal(1)
    const dnfEntry = snapshot.taste.dnf[0]
    expect(dnfEntry.title).to.equal('DNF Book')
    expect(dnfEntry.progress).to.equal(0.4)
    const expectedDate = new Date(baseTime - 40 * 24 * 60 * 60 * 1000)
    expect(dnfEntry.updatedAt).to.equal(expectedDate.toISOString())
  })

  it('should exclude DNF books with progress <= 0.1 or >= 0.85', async () => {
    const user = await Database.userModel.create({ username: 'testuser4', isAdminOrUp: true, passwordHash: 'x', salt: 's' })
    
    // Create book with progress 0.05 (below floor)
    const { book: book1 } = await createTestBook('Low Progress Book')
    // Create book with progress 0.9 (above ceiling)
    const { book: book2 } = await createTestBook('High Progress Book')
    
    // Set both to 40 days ago
    await createProgress(user.id, book1.id, { isFinished: false, currentTime: 180, progress: 0.05 }, -40 * 24 * 60 * 60 * 1000)
    await createProgress(user.id, book2.id, { isFinished: false, currentTime: 3240, progress: 0.9 }, -40 * 24 * 60 * 60 * 1000)

    const snapshot = await SuggestionController._buildSnapshot(user)
    
    // Should NOT appear in DNF (both outside 0.1-0.85 range)
    expect(snapshot.taste.dnf.length).to.equal(0)
  })

  it('should exclude DNF books that are recently active (< 30 days)', async () => {
    const user = await Database.userModel.create({ username: 'testuser5', isAdminOrUp: true, passwordHash: 'x', salt: 's' })
    
    // Create book with progress 0.4 but updatedAt 2 days ago (recently active)
    const { book } = await createTestBook('Recently Active Book')
    
    // Set progress to 2 days ago (within 30-day window)
    await createProgress(user.id, book.id, { isFinished: false, currentTime: 1440, progress: 0.4 }, -2 * 24 * 60 * 60 * 1000)

    const snapshot = await SuggestionController._buildSnapshot(user)
    
    // Should NOT appear in DNF (recently active)
    expect(snapshot.taste.dnf.length).to.equal(0)
  })

  it('should include recently added unread books within 14 days', async () => {
    const user = await Database.userModel.create({ username: 'testuser6', isAdminOrUp: true, passwordHash: 'x', salt: 's' })
    
    // Create book added 3 days ago with no progress
    const threeDaysAgo = new Date(baseTime - 3 * 24 * 60 * 60 * 1000)
    const { book, libraryItem: libItem } = await createTestBook('New Unread Book', { createdAt: threeDaysAgo })
    // No progress created for this book

    const snapshot = await SuggestionController._buildSnapshot(user)
    
    // Should appear in recentlyAddedUnread
    expect(snapshot.taste.recentlyAddedUnread.length).to.equal(1)
    const unreadEntry = snapshot.taste.recentlyAddedUnread[0]
    expect(unreadEntry.title).to.equal('New Unread Book')
    expect(unreadEntry.addedAt).to.equal(threeDaysAgo.toISOString())
  })

  it('should exclude recently added unread books older than 14 days', async () => {
    const user = await Database.userModel.create({ username: 'testuser7', isAdminOrUp: true, passwordHash: 'x', salt: 's' })
    
    // Create book added 20 days ago with no progress
    const twentyDaysAgo = new Date(baseTime - 20 * 24 * 60 * 60 * 1000)
    const { book, libraryItem: libItem } = await createTestBook('Old Unread Book', { createdAt: twentyDaysAgo })
    // No progress created for this book

    const snapshot = await SuggestionController._buildSnapshot(user)
    
    // Should NOT appear in recentlyAddedUnread (older than 14 days)
    expect(snapshot.taste.recentlyAddedUnread.length).to.equal(0)
  })

  it('should reuse finishedAuthorWeights for taste.finishedByAuthor', async () => {
    const user = await Database.userModel.create({ username: 'testuser8', isAdminOrUp: true, passwordHash: 'x', salt: 's' })
    
    // Create finished book with author
    const { book } = await createTestBook('Author Test Book', { authorName: 'Test Author' })
    
    await createProgress(user.id, book.id, { isFinished: true, currentTime: 3600, progress: 1.0 })

    const snapshot = await SuggestionController._buildSnapshot(user)
    
    // taste.finishedByAuthor should equal finishedAuthorWeights
    expect(snapshot.taste.finishedByAuthor).to.deep.equal(snapshot.finishedAuthorWeights)
    expect(snapshot.taste.finishedByAuthor.length).to.be.greaterThan(0)
    expect(snapshot.taste.finishedByAuthor[0]).to.have.property('name')
    expect(snapshot.taste.finishedByAuthor[0]).to.have.property('count')
  })
})