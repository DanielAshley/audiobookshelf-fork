const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')

const Database = require('../../../server/Database')
const SocketAuthority = require('../../../server/SocketAuthority')
const Logger = require('../../../server/Logger')
const ReprocessManager = require('../../../server/managers/ReprocessManager')

describe('ReprocessManager.maybeAutoEnqueue (T13.6 auto-fix sweep)', () => {
  let library, folder, rootUser

  const audioFile = (i) => ({ index: i, ino: String(i), duration: 100, metadata: { filename: `f${i}.mp3` } })

  const makeItem = async (title, numAudioFiles) => {
    const book = await Database.bookModel.create({ title, audioFiles: Array.from({ length: numAudioFiles }, (_, i) => audioFile(i)), tags: [], narrators: [], genres: [], chapters: [] })
    return Database.libraryItemModel.create({
      mediaId: book.id,
      mediaType: 'book',
      libraryId: library.id,
      libraryFolderId: folder.id,
      path: `/audiobooks/Author/${title}`
    })
  }

  beforeEach(async () => {
    global.ServerSettings = {}
    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
    await Database.buildModels()
    await Database.reprocessJobModel.ensureSingleActiveJobIndex(Database.sequelize)

    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'warn')
    sinon.stub(Logger, 'error')
    sinon.stub(SocketAuthority, 'adminEmitter')

    library = await Database.libraryModel.create({ name: 'L', mediaType: 'book' })
    folder = await Database.libraryFolderModel.create({ path: '/audiobooks', libraryId: library.id })
    rootUser = await Database.userModel.create({ username: 'root', type: 'root', pash: 'x', token: 'x' })

    Database.serverSettings = { autoFixMultiFileBooks: true }
    ReprocessManager.nextAutoSweepAt = 0
  })

  afterEach(async () => {
    sinon.restore()
    Database.serverSettings = null
    await Database.sequelize.sync({ force: true })
  })

  it('does strictly nothing when the setting is off', async () => {
    Database.serverSettings = { autoFixMultiFileBooks: false }
    await makeItem('Broken', 3)
    await ReprocessManager.maybeAutoEnqueue()
    expect(await Database.reprocessJobModel.count()).to.equal(0)
  })

  it('enqueues the oldest eligible broken book as an auto job attributed to root', async () => {
    await makeItem('Fine', 1)
    const broken = await makeItem('Broken', 3)
    await ReprocessManager.maybeAutoEnqueue()

    const jobs = await Database.reprocessJobModel.findAll()
    expect(jobs).to.have.length(1)
    expect(jobs[0].oldLibraryItemId).to.equal(broken.id)
    expect(jobs[0].triggeredBy).to.equal('auto')
    expect(jobs[0].userId).to.equal(rootUser.id)
    expect(jobs[0].status).to.equal('queued')
    expect(jobs[0].result.stagedDir).to.equal('/book-processor-handoff/new/Broken')
  })

  it('enqueues nothing when no broken books exist', async () => {
    await makeItem('Fine', 1)
    await ReprocessManager.maybeAutoEnqueue()
    expect(await Database.reprocessJobModel.count()).to.equal(0)
  })

  it('queues ALL eligible broken books in one sweep, oldest first', async () => {
    const brokenA = await makeItem('Broken A', 2)
    const brokenB = await makeItem('Broken B', 2)
    await ReprocessManager.maybeAutoEnqueue()

    const jobs = await Database.reprocessJobModel.findAll({ order: [['createdAt', 'ASC']] })
    expect(jobs).to.have.length(2)
    expect(jobs[0].oldLibraryItemId).to.equal(brokenA.id)
    expect(jobs[1].oldLibraryItemId).to.equal(brokenB.id)
    expect(jobs.every((j) => j.status === 'queued' && j.triggeredBy === 'auto')).to.equal(true)
  })

  it('a re-sweep does not duplicate already-queued books (dedup)', async () => {
    await makeItem('Broken A', 2)
    await makeItem('Broken B', 2)
    await ReprocessManager.maybeAutoEnqueue()
    expect(await Database.reprocessJobModel.count()).to.equal(2)

    ReprocessManager.nextAutoSweepAt = 0 // bypass throttle for the second sweep
    await ReprocessManager.maybeAutoEnqueue()
    expect(await Database.reprocessJobModel.count()).to.equal(2) // no new rows
  })

  it('autoFixMissingCovers: queues cover-less books (no coverPath, no embedded art)', async () => {
    Database.serverSettings = { autoFixMissingCovers: true }
    // makeItem sets no coverPath and audioFiles with no embeddedCoverArt → cover-less
    const coverless = await makeItem('No Cover', 1)
    // A book WITH an embedded cover must be skipped (a rescan would extract it)
    const withEmbedded = await Database.bookModel.create({ title: 'Has Embedded', coverPath: null, audioFiles: [{ index: 0, ino: '9', duration: 100, embeddedCoverArt: 'jpeg', metadata: { filename: 'a.mp3' } }], tags: [], narrators: [], genres: [], chapters: [] })
    await Database.libraryItemModel.create({ mediaId: withEmbedded.id, mediaType: 'book', libraryId: library.id, libraryFolderId: folder.id, path: '/audiobooks/Author/Has Embedded' })

    await ReprocessManager.maybeAutoEnqueue()

    const jobs = await Database.reprocessJobModel.findAll()
    expect(jobs).to.have.length(1)
    expect(jobs[0].oldLibraryItemId).to.equal(coverless.id)
    expect(jobs[0].triggeredBy).to.equal('auto')
  })

  it('a book that is both multi-file and cover-less is queued once (item-id dedup across detectors)', async () => {
    Database.serverSettings = { autoFixMultiFileBooks: true, autoFixMissingCovers: true }
    const both = await makeItem('Broken And Coverless', 3) // 3 files, no cover
    await ReprocessManager.maybeAutoEnqueue()

    const jobs = await Database.reprocessJobModel.findAll()
    expect(jobs).to.have.length(1)
    expect(jobs[0].oldLibraryItemId).to.equal(both.id)
  })

  it('respects the idle throttle and the requestAutoSweep bypass', async () => {
    await makeItem('Broken', 2)
    ReprocessManager.nextAutoSweepAt = Date.now() + 60_000 // throttled
    await ReprocessManager.maybeAutoEnqueue()
    expect(await Database.reprocessJobModel.count()).to.equal(0)

    ReprocessManager.requestAutoSweep() // post-scan hook path (T13.7)
    await ReprocessManager.maybeAutoEnqueue()
    expect(await Database.reprocessJobModel.count()).to.equal(1)
  })

  it('skips with an error log when no root user exists', async () => {
    // Upstream blocks destroying type=root; demote so findOne({ type: 'root' }) finds nothing.
    await rootUser.update({ type: 'admin' })
    await makeItem('Broken', 2)
    await ReprocessManager.maybeAutoEnqueue()
    expect(await Database.reprocessJobModel.count()).to.equal(0)
    expect(Logger.error.calledOnce).to.equal(true)
  })
})
