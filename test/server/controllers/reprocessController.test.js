const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')
const Path = require('path')
const Os = require('os')

const fs = require('../../../server/libs/fsExtra')
const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')
const Watcher = require('../../../server/Watcher')
const LibraryItemScanner = require('../../../server/scanner/LibraryItemScanner')
const ReprocessController = require('../../../server/controllers/ReprocessController')
const { IN_PLACE_BACKUP_SUFFIX } = require('../../../server/managers/reprocessHandoff')

/**
 * Maintenance-stop safety net: cancelling a job (whether via the monitor's
 * Cancel button or the reprocess-maintenance-stop.sh script used before a
 * redeploy) must restore the library folder if a force-stop interrupted an
 * in-place apply between the set-aside copy and the final validated commit.
 */
describe('ReprocessController.restoreInPlaceBackupIfPresent', () => {
  let base, oldItem, folder

  beforeEach(async () => {
    global.ServerSettings = {}
    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
    await Database.buildModels()
    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'error')
    sinon.stub(Watcher, 'addIgnoreDir')
    sinon.stub(Watcher, 'removeIgnoreDir')
    sinon.stub(LibraryItemScanner, 'scanLibraryItem').resolves()

    base = await fs.mkdtemp(Path.join(Os.tmpdir(), 'reprocess-cancel-'))
    const library = await Database.libraryModel.create({ name: 'L1', mediaType: 'book' })
    folder = await Database.libraryFolderModel.create({ path: base, libraryId: library.id })
    const book = await Database.bookModel.create({ title: 'Book', audioFiles: [], tags: [], narrators: [], genres: [], chapters: [] })
    oldItem = await Database.libraryItemModel.create({
      mediaId: book.id,
      mediaType: 'book',
      libraryId: library.id,
      libraryFolderId: folder.id,
      path: Path.join(base, 'Book')
    })
  })

  afterEach(async () => {
    sinon.restore()
    await Database.sequelize.sync({ force: true })
    await fs.remove(base)
  })

  const makeJob = () => Database.reprocessJobModel.create({ userId: '00000000-0000-4000-8000-00000000aaaa', oldLibraryItemId: oldItem.id, status: 'completing' })

  it('no backup present → no-op, no error', async () => {
    const job = await makeJob()
    await ReprocessController.restoreInPlaceBackupIfPresent(job)
    expect(LibraryItemScanner.scanLibraryItem.called).to.equal(false)
  })

  it('backup present → restores the original folder and rescans in place', async () => {
    const bookDir = Path.join(base, 'Book')
    const backupDir = `${bookDir}${IN_PLACE_BACKUP_SUFFIX}`
    await fs.ensureDir(backupDir)
    await fs.writeFile(Path.join(backupDir, 'original.m4b'), 'ORIGINAL AUDIO')
    // Simulate a force-stop mid-apply: the corrected copy already landed at bookDir
    await fs.ensureDir(bookDir)
    await fs.writeFile(Path.join(bookDir, 'corrected.m4b'), 'UNVALIDATED CORRECTED AUDIO')

    const job = await makeJob()
    await ReprocessController.restoreInPlaceBackupIfPresent(job)

    expect(await fs.readFile(Path.join(bookDir, 'original.m4b'), 'utf8')).to.equal('ORIGINAL AUDIO')
    expect(await fs.pathExists(Path.join(bookDir, 'corrected.m4b'))).to.equal(false)
    expect(await fs.pathExists(backupDir)).to.equal(false)
    expect(LibraryItemScanner.scanLibraryItem.calledWith(oldItem.id)).to.equal(true)
    expect(Watcher.addIgnoreDir.calledWith(bookDir)).to.equal(true)
    expect(Watcher.removeIgnoreDir.calledWith(bookDir)).to.equal(true)
  })
})
