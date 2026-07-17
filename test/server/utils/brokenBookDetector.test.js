const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')

const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')
const { findBrokenBookItems, findCoverlessBookItems, decideEligibility, MAX_FAILED_AUTO_ATTEMPTS } = require('../../../server/utils/brokenBookDetector')

describe('brokenBookDetector (T13.5)', () => {
  describe('decideEligibility (pure rules)', () => {
    it('clean history → eligible', () => {
      expect(decideEligibility({ failedAutoCount: 0, createdByCompletedAutoJob: false })).to.deep.equal({ eligible: true, reason: null })
    })

    it('one failed auto attempt → still eligible (retry allowed)', () => {
      expect(decideEligibility({ failedAutoCount: 1, createdByCompletedAutoJob: false }).eligible).to.equal(true)
    })

    it(`${MAX_FAILED_AUTO_ATTEMPTS} failed auto attempts → attempt cap`, () => {
      const d = decideEligibility({ failedAutoCount: MAX_FAILED_AUTO_ATTEMPTS, createdByCompletedAutoJob: false })
      expect(d.eligible).to.equal(false)
      expect(d.reason).to.include('attempt cap')
    })

    it('item produced by a completed auto job but still broken → never auto-retried', () => {
      const d = decideEligibility({ failedAutoCount: 0, createdByCompletedAutoJob: true })
      expect(d.eligible).to.equal(false)
      expect(d.reason).to.include('manual attention')
    })
  })

  describe('findBrokenBookItems (DB-backed)', () => {
    let library, folder

    const audioFile = (i) => ({ index: i, ino: String(i), duration: 100, metadata: { filename: `f${i}.mp3` } })

    const makeItem = async (title, numAudioFiles, libId = null) => {
      const book = await Database.bookModel.create({ title, audioFiles: Array.from({ length: numAudioFiles }, (_, i) => audioFile(i)), tags: [], narrators: [], genres: [], chapters: [] })
      return Database.libraryItemModel.create({
        mediaId: book.id,
        mediaType: 'book',
        libraryId: libId || library.id,
        libraryFolderId: folder.id,
        path: `/audiobooks/Author/${title}`
      })
    }

    const makeJob = (fields) => Database.reprocessJobModel.create({ userId: '00000000-0000-4000-8000-00000000aaaa', oldLibraryItemId: '00000000-0000-4000-8000-000000000001', status: 'failed', ...fields })

    beforeEach(async () => {
      global.ServerSettings = {}
      Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
      Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
      await Database.buildModels()
      sinon.stub(Logger, 'warn')

      library = await Database.libraryModel.create({ name: 'L1', mediaType: 'book' })
      folder = await Database.libraryFolderModel.create({ path: '/audiobooks', libraryId: library.id })
    })

    afterEach(async () => {
      sinon.restore()
      await Database.sequelize.sync({ force: true })
    })

    it('returns only multi-audio-file book items, oldest first', async () => {
      await makeItem('Fine', 1)
      const broken1 = await makeItem('Broken Old', 3)
      const broken2 = await makeItem('Broken New', 2)
      await makeItem('Empty', 0)

      const items = await findBrokenBookItems()
      expect(items.map((i) => i.id)).to.deep.equal([broken1.id, broken2.id])
    })

    it('filters by library when given a libraryId', async () => {
      const library2 = await Database.libraryModel.create({ name: 'L2', mediaType: 'book' })
      const broken1 = await makeItem('In L1', 2)
      await makeItem('In L2', 2, library2.id)

      const items = await findBrokenBookItems(library.id)
      expect(items.map((i) => i.id)).to.deep.equal([broken1.id])
    })

    it('skips an item at the failed-auto attempt cap (but counts manual failures separately)', async () => {
      const capped = await makeItem('Capped', 2)
      const retryable = await makeItem('Retryable', 2)
      // capped: 2 failed AUTO jobs
      await makeJob({ oldLibraryItemId: capped.id, triggeredBy: 'auto', status: 'failed' })
      await makeJob({ oldLibraryItemId: capped.id, triggeredBy: 'auto', status: 'failed' })
      // retryable: 1 failed auto + 2 failed MANUAL jobs (manual failures don't count)
      await makeJob({ oldLibraryItemId: retryable.id, triggeredBy: 'auto', status: 'failed' })
      await makeJob({ oldLibraryItemId: retryable.id, triggeredBy: 'manual', status: 'failed' })
      await makeJob({ oldLibraryItemId: retryable.id, triggeredBy: 'manual', status: 'failed' })

      const items = await findBrokenBookItems()
      expect(items.map((i) => i.id)).to.deep.equal([retryable.id])
      expect(Logger.warn.calledOnce).to.equal(true)
    })

    it('skips an item that a completed auto job created (still broken → human)', async () => {
      const stillBroken = await makeItem('Still Broken', 2)
      await makeJob({ oldLibraryItemId: '00000000-0000-4000-8000-00000000dead', newLibraryItemId: stillBroken.id, triggeredBy: 'auto', status: 'complete' })

      expect(await findBrokenBookItems()).to.deep.equal([])
      expect(Logger.warn.calledOnce).to.equal(true)
    })

    it('an item created by a completed MANUAL job stays eligible', async () => {
      const item = await makeItem('Manual Product', 2)
      await makeJob({ oldLibraryItemId: '00000000-0000-4000-8000-00000000dead', newLibraryItemId: item.id, triggeredBy: 'manual', status: 'complete' })

      const items = await findBrokenBookItems()
      expect(items.map((i) => i.id)).to.deep.equal([item.id])
    })
  })

  describe('findCoverlessBookItems (missing-cover detection)', () => {
    let library, folder

    const makeBook = async (title, { coverPath = null, embeddedCoverArt = null } = {}) => {
      const audioFiles = [{ index: 0, ino: '0', duration: 100, embeddedCoverArt, metadata: { filename: 'f0.mp3' } }]
      const book = await Database.bookModel.create({ title, coverPath, audioFiles, tags: [], narrators: [], genres: [], chapters: [] })
      return Database.libraryItemModel.create({ mediaId: book.id, mediaType: 'book', libraryId: library.id, libraryFolderId: folder.id, path: `/audiobooks/Author/${title}` })
    }

    beforeEach(async () => {
      global.ServerSettings = {}
      Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
      Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
      await Database.buildModels()
      sinon.stub(Logger, 'warn')
      library = await Database.libraryModel.create({ name: 'L1', mediaType: 'book' })
      folder = await Database.libraryFolderModel.create({ path: '/audiobooks', libraryId: library.id })
    })

    afterEach(async () => {
      sinon.restore()
      await Database.sequelize.sync({ force: true })
    })

    it('returns books with no coverPath AND no embedded art, oldest first', async () => {
      const coverlessOld = await makeBook('Coverless Old')
      const coverlessNew = await makeBook('Coverless New')
      await makeBook('Has File Cover', { coverPath: '/audiobooks/Author/Has File Cover/cover.jpg' })
      await makeBook('Has Embedded', { embeddedCoverArt: 'jpeg' })

      const items = await findCoverlessBookItems()
      expect(items.map((i) => i.id)).to.deep.equal([coverlessOld.id, coverlessNew.id])
    })

    it('treats empty-string coverPath as no cover', async () => {
      const item = await makeBook('Empty Cover Path', { coverPath: '' })
      const items = await findCoverlessBookItems()
      expect(items.map((i) => i.id)).to.deep.equal([item.id])
    })

    it('skips a cover-less book that already hit the auto-fix attempt cap', async () => {
      const item = await makeBook('Coverless Capped')
      for (let i = 0; i < MAX_FAILED_AUTO_ATTEMPTS; i++) {
        await Database.reprocessJobModel.create({ userId: '00000000-0000-4000-8000-00000000aaaa', oldLibraryItemId: item.id, triggeredBy: 'auto', status: 'failed' })
      }
      const items = await findCoverlessBookItems()
      expect(items).to.have.length(0)
    })
  })
})
