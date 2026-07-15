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

  it('never creates a second job while one is active (service conflict path)', async () => {
    await makeItem('Broken A', 2)
    await makeItem('Broken B', 2)
    await ReprocessManager.maybeAutoEnqueue()
    ReprocessManager.nextAutoSweepAt = 0 // bypass throttle for the second sweep
    await ReprocessManager.maybeAutoEnqueue()
    expect(await Database.reprocessJobModel.count()).to.equal(1)
  })

  it('proceeds to the next broken book once the first job is terminal', async () => {
    const brokenA = await makeItem('Broken A', 2)
    const brokenB = await makeItem('Broken B', 2)

    await ReprocessManager.maybeAutoEnqueue()
    const first = await Database.reprocessJobModel.findOne()
    expect(first.oldLibraryItemId).to.equal(brokenA.id)

    // first fix "completed" — its item was replaced (delete+recreate), so mark done
    await first.update({ status: 'complete', finishedAt: new Date() })
    await Database.libraryItemModel.removeById?.(brokenA.id).catch?.(() => {})

    ReprocessManager.nextAutoSweepAt = 0
    await ReprocessManager.maybeAutoEnqueue()
    const jobs = await Database.reprocessJobModel.findAll({ order: [['createdAt', 'ASC']] })
    expect(jobs).to.have.length(2)
    expect(jobs[1].oldLibraryItemId).to.equal(brokenB.id)
    expect(jobs[1].triggeredBy).to.equal('auto')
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
    await rootUser.destroy()
    await makeItem('Broken', 2)
    await ReprocessManager.maybeAutoEnqueue()
    expect(await Database.reprocessJobModel.count()).to.equal(0)
    expect(Logger.error.calledOnce).to.equal(true)
  })
})
