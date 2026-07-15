const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')

const Database = require('../../../server/Database')
const SocketAuthority = require('../../../server/SocketAuthority')
const Logger = require('../../../server/Logger')
const { enqueueReprocessJob } = require('../../../server/managers/reprocessService')

describe('reprocessService.enqueueReprocessJob (T13.2 shared enqueue)', () => {
  let libraryItem

  beforeEach(async () => {
    global.ServerSettings = {}
    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
    await Database.buildModels()
    await Database.reprocessJobModel.ensureSingleActiveJobIndex(Database.sequelize)

    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'warn')
    sinon.stub(SocketAuthority, 'adminEmitter')

    const library = await Database.libraryModel.create({ name: 'Test Library', mediaType: 'book' })
    const folder = await Database.libraryFolderModel.create({ path: '/audiobooks', libraryId: library.id })
    const book = await Database.bookModel.create({ title: 'A Book', audioFiles: [], tags: [], narrators: [], genres: [], chapters: [] })
    libraryItem = await Database.libraryItemModel.create({
      mediaId: book.id,
      mediaType: 'book',
      libraryId: library.id,
      libraryFolderId: folder.id,
      path: '/audiobooks/Author/A Book',
      isFile: false
    })
    libraryItem = await Database.libraryItemModel.getExpandedById(libraryItem.id)
  })

  afterEach(async () => {
    sinon.restore()
    await Database.sequelize.sync({ force: true })
  })

  const user = () => ({ id: '00000000-0000-4000-8000-00000000aaaa' })

  it('creates a queued job with the staging plan (no fs work)', async () => {
    const result = await enqueueReprocessJob({ libraryItem, userId: user().id })
    expect(result.job).to.exist
    expect(result.job.status).to.equal('queued')
    expect(result.job.stage).to.equal('pending staging')
    expect(result.job.result.stagedDir).to.equal('/book-processor-handoff/new/A Book')
    expect(result.job.result.sourcePath).to.equal('/audiobooks/Author/A Book')
    expect(result.job.result.title).to.equal('A Book')
  })

  it('refuses a second enqueue while a job is active (sequential)', async () => {
    const first = await enqueueReprocessJob({ libraryItem, userId: user().id })
    const second = await enqueueReprocessJob({ libraryItem, userId: user().id })
    expect(first.job).to.exist
    expect(second.job).to.equal(undefined)
    expect(second.conflictJobId).to.equal(first.job.id)
    expect(await Database.reprocessJobModel.count()).to.equal(1)
  })

  it('two NEAR-SIMULTANEOUS enqueues yield exactly one job and one conflict (T12.1 done-when)', async () => {
    const [a, b] = await Promise.all([enqueueReprocessJob({ libraryItem, userId: user().id }), enqueueReprocessJob({ libraryItem, userId: user().id })])
    const jobs = [a, b].filter((r) => r.job)
    const conflicts = [a, b].filter((r) => r.conflictJobId !== undefined)
    expect(jobs).to.have.length(1)
    expect(conflicts).to.have.length(1)
    expect(conflicts[0].conflictJobId).to.equal(jobs[0].job.id)
    expect(await Database.reprocessJobModel.count()).to.equal(1)
  })

  it('allows a new enqueue after the active job reaches a terminal status', async () => {
    const first = await enqueueReprocessJob({ libraryItem, userId: user().id })
    await first.job.update({ status: 'failed', finishedAt: new Date() })
    const second = await enqueueReprocessJob({ libraryItem, userId: user().id })
    expect(second.job).to.exist
    expect(await Database.reprocessJobModel.count()).to.equal(2)
  })

  it('defaults triggeredBy to manual and accepts an explicit auto (T13.3)', async () => {
    const manual = await enqueueReprocessJob({ libraryItem, userId: user().id })
    expect(manual.job.triggeredBy).to.equal('manual')
    await manual.job.update({ status: 'complete', finishedAt: new Date() })

    const auto = await enqueueReprocessJob({ libraryItem, userId: user().id, triggeredBy: 'auto' })
    expect(auto.job.triggeredBy).to.equal('auto')
  })

  it('adds the triggeredBy column to a legacy table on boot (ensureTriggeredByColumn)', async () => {
    // Simulate a pre-T13.3 table: drop the column via raw SQL table rebuild
    await Database.sequelize.query(`ALTER TABLE reprocessJobs DROP COLUMN triggeredBy`)
    let [cols] = await Database.sequelize.query(`PRAGMA table_info(reprocessJobs)`)
    expect(cols.some((c) => c.name === 'triggeredBy')).to.equal(false)

    await Database.reprocessJobModel.ensureTriggeredByColumn(Database.sequelize)
    ;[cols] = await Database.sequelize.query(`PRAGMA table_info(reprocessJobs)`)
    expect(cols.some((c) => c.name === 'triggeredBy')).to.equal(true)

    // idempotent second run
    await Database.reprocessJobModel.ensureTriggeredByColumn(Database.sequelize)
    const result = await enqueueReprocessJob({ libraryItem, userId: user().id })
    expect(result.job.triggeredBy).to.equal('manual')
  })

  it('rejects non-book items with an error (no job row)', async () => {
    const result = await enqueueReprocessJob({ libraryItem: { id: 'x', mediaType: 'podcast' }, userId: user().id })
    expect(result.error).to.include('Only book items')
    expect(await Database.reprocessJobModel.count()).to.equal(0)
  })

  it('single-file items stage into a folder named after the file (sans ext)', async () => {
    libraryItem.isFile = true
    libraryItem.path = '/audiobooks/Author/A Book.m4b'
    const result = await enqueueReprocessJob({ libraryItem, userId: user().id })
    expect(result.job.result.stagedDir).to.equal('/book-processor-handoff/new/A Book')
    expect(result.job.result.isFile).to.equal(true)
  })
})
