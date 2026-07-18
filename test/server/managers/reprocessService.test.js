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

  // A second, distinct book item (for queue tests)
  const makeSecondItem = async () => {
    const book = await Database.bookModel.create({ title: 'B Book', audioFiles: [], tags: [], narrators: [], genres: [], chapters: [] })
    const li = await Database.libraryItemModel.create({
      mediaId: book.id,
      mediaType: 'book',
      libraryId: libraryItem.libraryId,
      libraryFolderId: libraryItem.libraryFolderId,
      path: '/audiobooks/Author/B Book',
      isFile: false
    })
    return Database.libraryItemModel.getExpandedById(li.id)
  }

  it('creates a queued job with the staging plan (no fs work)', async () => {
    const result = await enqueueReprocessJob({ libraryItem, userId: user().id })
    expect(result.job).to.exist
    expect(result.job.status).to.equal('queued')
    expect(result.job.stage).to.equal('queued')
    expect(result.job.startedAt).to.not.exist // startedAt is stamped at staging, not while queued
    expect(result.job.result.stagedDir).to.equal('/book-processor-handoff/new/A Book')
    expect(result.job.result.sourcePath).to.equal('/audiobooks/Author/A Book')
    expect(result.job.result.title).to.equal('A Book')
  })

  it('a second enqueue for the SAME item returns the existing job (dedup, no duplicate row)', async () => {
    const first = await enqueueReprocessJob({ libraryItem, userId: user().id })
    const second = await enqueueReprocessJob({ libraryItem, userId: user().id })
    expect(first.job).to.exist
    expect(second.job.id).to.equal(first.job.id)
    expect(second.alreadyQueued).to.equal(true)
    expect(await Database.reprocessJobModel.count()).to.equal(1)
  })

  it('a second DIFFERENT book queues behind the first (both waiting)', async () => {
    const secondItem = await makeSecondItem()
    const first = await enqueueReprocessJob({ libraryItem, userId: user().id })
    const second = await enqueueReprocessJob({ libraryItem: secondItem, userId: user().id })
    expect(first.job.status).to.equal('queued')
    expect(second.job.status).to.equal('queued')
    expect(second.job.id).to.not.equal(first.job.id)
    expect(await Database.reprocessJobModel.count()).to.equal(2)
  })

  it('two NEAR-SIMULTANEOUS enqueues for the same item yield exactly one job row (serializer + dedup)', async () => {
    const [a, b] = await Promise.all([enqueueReprocessJob({ libraryItem, userId: user().id }), enqueueReprocessJob({ libraryItem, userId: user().id })])
    const created = [a, b].filter((r) => r.job && !r.alreadyQueued)
    const deduped = [a, b].filter((r) => r.alreadyQueued)
    expect(created).to.have.length(1)
    expect(deduped).to.have.length(1)
    expect(deduped[0].job.id).to.equal(created[0].job.id)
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

  it('the queue holds many jobs but only ONE may enter the pipeline (DB index)', async () => {
    const itemB = await makeSecondItem()
    // Two queued jobs coexist (the waiting line)
    const a = await enqueueReprocessJob({ libraryItem, userId: user().id })
    const b = await enqueueReprocessJob({ libraryItem: itemB, userId: user().id })
    expect(await Database.reprocessJobModel.count({ where: { status: 'queued' } })).to.equal(2)

    // One may move into the pipeline
    await a.job.update({ status: 'staging' })
    // A second in-pipeline transition is rejected by the one-in-pipeline index
    let rejected = false
    try {
      await b.job.update({ status: 'staging' })
    } catch (err) {
      rejected = err.name === 'SequelizeUniqueConstraintError'
    }
    expect(rejected).to.equal(true)
  })

  it('a PARKED review/fix job does NOT hold the pipeline slot — the queue continues', async () => {
    const itemB = await makeSecondItem()
    const a = await enqueueReprocessJob({ libraryItem, userId: user().id })
    const b = await enqueueReprocessJob({ libraryItem: itemB, userId: user().id })

    // A lands in review (parked, awaiting a human)
    await a.job.update({ status: 'review' })
    // B must still be able to enter the pipeline — review is NOT in the
    // one-in-pipeline index, so no unique-constraint rejection.
    let ok = true
    try {
      await b.job.update({ status: 'staging' })
    } catch {
      ok = false
    }
    expect(ok).to.equal(true)
    // Both non-terminal simultaneously: one parked + one in the pipeline
    expect(await Database.reprocessJobModel.count({ where: { status: Database.reprocessJobModel.NON_TERMINAL_STATUSES } })).to.equal(2)
    // A parked review item is still non-terminal, so the sweep won't re-enqueue it
    const dupe = await enqueueReprocessJob({ libraryItem, userId: user().id })
    expect(dupe.alreadyQueued).to.equal(true)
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
