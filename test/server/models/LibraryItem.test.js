const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')

const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')

describe('LibraryItem.getExpandedBooksByIds (T12.8 batched AI-shelf hydration)', () => {
  let libraryItem1, libraryItem2, author1, series1

  beforeEach(async () => {
    global.ServerSettings = {}
    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
    await Database.buildModels()
    sinon.stub(Logger, 'info')

    const library = await Database.libraryModel.create({ name: 'Test Library', mediaType: 'book' })
    const folder = await Database.libraryFolderModel.create({ path: '/test', libraryId: library.id })

    author1 = await Database.authorModel.create({ name: 'Author One', libraryId: library.id })
    series1 = await Database.seriesModel.create({ name: 'Series One', libraryId: library.id })

    const book1 = await Database.bookModel.create({ title: 'Book 1', audioFiles: [], tags: [], narrators: [], genres: [], chapters: [] })
    await Database.bookAuthorModel.create({ bookId: book1.id, authorId: author1.id })
    await Database.bookSeriesModel.create({ bookId: book1.id, seriesId: series1.id, sequence: '1' })
    libraryItem1 = await Database.libraryItemModel.create({ mediaId: book1.id, mediaType: 'book', libraryId: library.id, libraryFolderId: folder.id })

    const book2 = await Database.bookModel.create({ title: 'Book 2', audioFiles: [], tags: [], narrators: [], genres: [], chapters: [] })
    libraryItem2 = await Database.libraryItemModel.create({ mediaId: book2.id, mediaType: 'book', libraryId: library.id, libraryFolderId: folder.id })
  })

  afterEach(async () => {
    sinon.restore()
    await Database.sequelize.sync({ force: true })
  })

  it('hydrates multiple items in one call with media, authors and series attached', async () => {
    const items = await Database.libraryItemModel.getExpandedBooksByIds([libraryItem1.id, libraryItem2.id])
    expect(items).to.have.length(2)

    const item1 = items.find((li) => li.id === libraryItem1.id)
    expect(item1.media.title).to.equal('Book 1')
    expect(item1.media.authors.map((a) => a.name)).to.deep.equal(['Author One'])
    expect(item1.media.series.map((s) => s.name)).to.deep.equal(['Series One'])
    expect(item1.media.series[0].bookSeries.sequence).to.equal('1')

    const item2 = items.find((li) => li.id === libraryItem2.id)
    expect(item2.media.title).to.equal('Book 2')
    expect(item2.media.authors).to.deep.equal([])
  })

  it('issues a single SELECT on libraryItems (no per-id round trips)', async () => {
    const queries = []
    Database.sequelize.options.logging = (sql) => queries.push(sql)
    await Database.libraryItemModel.getExpandedBooksByIds([libraryItem1.id, libraryItem2.id])
    Database.sequelize.options.logging = false
    const itemSelects = queries.filter((q) => q.includes('FROM `libraryItems`'))
    expect(itemSelects).to.have.length(1)
  })

  it('matches the shape getExpandedById returns for the same item', async () => {
    const single = await Database.libraryItemModel.getExpandedById(libraryItem1.id)
    const [batched] = await Database.libraryItemModel.getExpandedBooksByIds([libraryItem1.id])
    expect(batched.id).to.equal(single.id)
    expect(batched.media.title).to.equal(single.media.title)
    expect(batched.media.authors.map((a) => a.id)).to.deep.equal(single.media.authors.map((a) => a.id))
    expect(batched.media.series.map((s) => s.id)).to.deep.equal(single.media.series.map((s) => s.id))
  })

  it('returns [] for empty/missing input and skips non-book ids', async () => {
    expect(await Database.libraryItemModel.getExpandedBooksByIds([])).to.deep.equal([])
    expect(await Database.libraryItemModel.getExpandedBooksByIds(null)).to.deep.equal([])
    const items = await Database.libraryItemModel.getExpandedBooksByIds(['00000000-0000-4000-8000-000000000000'])
    expect(items).to.deep.equal([])
  })
})
