const chai = require('chai')
const sinon = require('sinon')
const expect = chai.expect

const Watcher = require('../../server/Watcher')

describe('FolderWatcher ignore dirs (T12.7 reprocess apply quiescing)', () => {
  let clock

  beforeEach(() => {
    clock = sinon.useFakeTimers()
    Watcher.ignoreDirs = []
    Watcher.pendingDirsToRemoveFromIgnore = []
    Watcher.removeFromIgnoreTimers = new Map()
  })

  afterEach(() => {
    clock.restore()
  })

  it('ignores a dir and its subpaths while added', () => {
    Watcher.addIgnoreDir('/audiobooks/Author/Book')
    expect(Watcher.checkShouldIgnorePath('/audiobooks/Author/Book/part1.m4b')).to.equal(true)
    expect(Watcher.checkShouldIgnorePath('/audiobooks/Author/Other Book/file.m4b')).to.equal(false)
  })

  it('removeIgnoreDir keeps ignoring for the 5s delay window, then stops', () => {
    Watcher.addIgnoreDir('/audiobooks/Author/Book')
    Watcher.removeIgnoreDir('/audiobooks/Author/Book')
    // still ignored during the delayed-events window
    expect(Watcher.checkShouldIgnorePath('/audiobooks/Author/Book/part1.m4b')).to.equal(true)
    clock.tick(5001)
    expect(Watcher.checkShouldIgnorePath('/audiobooks/Author/Book/part1.m4b')).to.equal(false)
  })

  it('removing two dirs in quick succession un-ignores BOTH (per-path timers)', () => {
    // the reprocess apply ignores the new book path AND the old folder, then
    // removes both back-to-back — with a single shared timer the first path
    // would stay ignored forever
    Watcher.addIgnoreDir('/audiobooks/New Author/New Book')
    Watcher.addIgnoreDir('/audiobooks/Old Author/Old Book')
    Watcher.removeIgnoreDir('/audiobooks/New Author/New Book')
    Watcher.removeIgnoreDir('/audiobooks/Old Author/Old Book')
    clock.tick(5001)
    expect(Watcher.checkShouldIgnorePath('/audiobooks/New Author/New Book/file.m4b')).to.equal(false)
    expect(Watcher.checkShouldIgnorePath('/audiobooks/Old Author/Old Book/file.m4b')).to.equal(false)
    expect(Watcher.ignoreDirs).to.deep.equal([])
  })

  it('re-adding a dir while its removal is pending keeps it ignored', () => {
    Watcher.addIgnoreDir('/audiobooks/Author/Book')
    Watcher.removeIgnoreDir('/audiobooks/Author/Book')
    Watcher.addIgnoreDir('/audiobooks/Author/Book') // next apply starts before the 5s elapsed
    clock.tick(5001)
    expect(Watcher.checkShouldIgnorePath('/audiobooks/Author/Book/file.m4b')).to.equal(true)
  })
})
