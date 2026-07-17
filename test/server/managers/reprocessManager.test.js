const chai = require('chai')
const expect = chai.expect
const sinon = require('sinon')

const Path = require('path')
const Os = require('os')
const fs = require('../../../server/libs/fsExtra')
const { decideStatus, computeApplyPaths, checkOutputMarker, checkJobTimeout, createSerializer, isPathWithin, validateCorrectedItem, DEFAULT_JOB_LIMITS } = require('../../../server/managers/reprocessLogic')
const { quarantineStaleOutputs, pathsPhysicallyEqual, placeCorrectedBook, restoreInPlaceBackup, readLastLines, stageBookForPipeline, IN_PLACE_BACKUP_SUFFIX, STALE_SUBDIR } = require('../../../server/managers/reprocessHandoff')

describe('reprocessLogic', () => {
  describe('decideStatus (job state machine)', () => {
    it('still in new/ → staging', () => {
      const d = decideStatus({ newCount: 1, completeCount: 0, reviewCount: 0, fixCount: 0 })
      expect(d).to.deep.equal({ status: 'staging', stage: 'staged', terminal: false, kind: null })
    })

    it('left new/, no terminal output → processing', () => {
      const d = decideStatus({ newCount: 0, completeCount: 0, reviewCount: 0, fixCount: 0 })
      expect(d).to.deep.equal({ status: 'processing', stage: 'processing', terminal: false, kind: null })
    })

    it('output in complete/ → completing (terminal, kind=complete)', () => {
      const d = decideStatus({ newCount: 0, completeCount: 1, reviewCount: 0, fixCount: 0 })
      expect(d).to.include({ status: 'completing', terminal: true, kind: 'complete' })
    })

    it('output in review/ → review (terminal)', () => {
      const d = decideStatus({ newCount: 0, completeCount: 0, reviewCount: 1, fixCount: 0 })
      expect(d).to.include({ status: 'review', terminal: true, kind: 'review' })
    })

    it('output in fix/ → fix (terminal)', () => {
      const d = decideStatus({ newCount: 0, completeCount: 0, reviewCount: 0, fixCount: 1 })
      expect(d).to.include({ status: 'fix', terminal: true, kind: 'fix' })
    })

    it('complete/ takes precedence over review/fix and new/', () => {
      const d = decideStatus({ newCount: 1, completeCount: 1, reviewCount: 1, fixCount: 1 })
      expect(d.status).to.equal('completing')
    })
  })

  describe('computeApplyPaths', () => {
    const libraryRoot = '/audiobooks'
    const completePath = '/book-processor-handoff/complete/Morgan Ranger'
    const bookDir = '/book-processor-handoff/complete/Morgan Ranger/Mana Knight/2024 - Mana Knight [Mana Knight 1]'

    it('maps the corrected tree under the library root, preserving structure', () => {
      const { destTop, newBookPath } = computeApplyPaths({ completePath, bookDir, libraryRoot, oldPath: '/whatever' })
      expect(destTop).to.equal('/audiobooks/Morgan Ranger')
      expect(newBookPath).to.equal('/audiobooks/Morgan Ranger/Mana Knight/2024 - Mana Knight [Mana Knight 1]')
    })

    it('detects same-path → in-place (corrected path equals old path)', () => {
      const oldPath = '/audiobooks/Morgan Ranger/Mana Knight/2024 - Mana Knight [Mana Knight 1]'
      const { samePath } = computeApplyPaths({ completePath, bookDir, libraryRoot, oldPath })
      expect(samePath).to.equal(true)
    })

    it('detects different-path → delete+recreate (corrected path differs from old)', () => {
      const oldPath = '/audiobooks/Wrong Author/Wrong Title'
      const { samePath } = computeApplyPaths({ completePath, bookDir, libraryRoot, oldPath })
      expect(samePath).to.equal(false)
    })

    it('treats trailing-slash / unnormalized old path as the same path', () => {
      const oldPath = '/audiobooks/Morgan Ranger/Mana Knight/2024 - Mana Knight [Mana Knight 1]/'
      const { samePath } = computeApplyPaths({ completePath, bookDir, libraryRoot, oldPath })
      expect(samePath).to.equal(true)
    })
  })

  describe('createSerializer (T12.1 atomic enqueue)', () => {
    it('runs submitted fns strictly one after another', async () => {
      const run = createSerializer()
      const order = []
      const slow = run(async () => {
        order.push('slow-start')
        await new Promise((r) => setTimeout(r, 20))
        order.push('slow-end')
        return 'slow'
      })
      const fast = run(async () => {
        order.push('fast')
        return 'fast'
      })
      expect(await Promise.all([slow, fast])).to.deep.equal(['slow', 'fast'])
      expect(order).to.deep.equal(['slow-start', 'slow-end', 'fast'])
    })

    it('a check-then-create pair cannot interleave (only one winner)', async () => {
      const run = createSerializer()
      let active = null
      const enqueue = (id) =>
        run(async () => {
          if (active) return { status: 409 }
          await new Promise((r) => setTimeout(r, 10)) // simulate staging I/O between check and create
          active = id
          return { status: 200, id }
        })
      const results = await Promise.all([enqueue('a'), enqueue('b')])
      expect(results.filter((r) => r.status === 200)).to.have.length(1)
      expect(results.filter((r) => r.status === 409)).to.have.length(1)
    })

    it('a rejected fn does not poison later fns and rejects its own caller', async () => {
      const run = createSerializer()
      const first = run(async () => {
        throw new Error('boom')
      })
      const second = run(async () => 'ok')
      let firstError = null
      await first.catch((err) => (firstError = err))
      expect(firstError).to.be.an('error')
      expect(await second).to.equal('ok')
    })
  })

  describe('checkOutputMarker (T12.2 apply correlation)', () => {
    it('missing marker → hard fail (never apply unverifiable output)', () => {
      const r = checkOutputMarker({ markerId: null, expectedItemId: 'item-1' })
      expect(r.ok).to.equal(false)
      expect(r.reason).to.include('.abs-item-id')
    })

    it('mismatched marker → fail with both ids in the reason', () => {
      const r = checkOutputMarker({ markerId: 'item-OTHER', expectedItemId: 'item-1' })
      expect(r.ok).to.equal(false)
      expect(r.reason).to.include('item-OTHER')
      expect(r.reason).to.include('item-1')
    })

    it('matching marker → ok', () => {
      const r = checkOutputMarker({ markerId: 'item-1', expectedItemId: 'item-1' })
      expect(r).to.deep.equal({ ok: true, reason: null })
    })
  })

  describe('quarantineStaleOutputs (T12.2 enqueue hygiene)', () => {
    let handoff

    beforeEach(async () => {
      handoff = await fs.mkdtemp(Path.join(Os.tmpdir(), 'reprocess-handoff-'))
      for (const d of ['new', 'complete', 'review', 'fix']) await fs.ensureDir(Path.join(handoff, d))
    })

    afterEach(async () => {
      await fs.remove(handoff)
    })

    it('moves leftovers from complete/review/fix into stale/ without deleting them', async () => {
      await fs.ensureDir(Path.join(handoff, 'complete', 'Leftover Author', 'Leftover Book'))
      await fs.writeFile(Path.join(handoff, 'complete', 'Leftover Author', 'Leftover Book', 'book.m4b'), 'audio')
      await fs.ensureDir(Path.join(handoff, 'review', 'Unsure Book'))

      const quarantined = await quarantineStaleOutputs(handoff)
      expect(quarantined).to.have.length(2)

      // output dirs are empty again
      expect(await fs.readdir(Path.join(handoff, 'complete'))).to.deep.equal([])
      expect(await fs.readdir(Path.join(handoff, 'review'))).to.deep.equal([])

      // content preserved under stale/, not deleted
      const staleEntries = await fs.readdir(Path.join(handoff, STALE_SUBDIR))
      expect(staleEntries).to.have.length(2)
      const authorEntry = staleEntries.find((e) => e.endsWith('Leftover Author'))
      expect(authorEntry).to.not.equal(undefined)
      const preserved = Path.join(handoff, STALE_SUBDIR, authorEntry, 'Leftover Book', 'book.m4b')
      expect(await fs.readFile(preserved, 'utf8')).to.equal('audio')
    })

    it('does nothing when the output dirs are empty (and ignores hidden files + new/)', async () => {
      await fs.writeFile(Path.join(handoff, 'complete', '.gitkeep'), '')
      await fs.ensureDir(Path.join(handoff, 'new', 'Being Staged'))
      const quarantined = await quarantineStaleOutputs(handoff)
      expect(quarantined).to.deep.equal([])
      expect(await fs.pathExists(Path.join(handoff, 'new', 'Being Staged'))).to.equal(true)
    })
  })

  describe('stageBookForPipeline (T12.10 background staging)', () => {
    let base, source, stagedDir

    beforeEach(async () => {
      base = await fs.mkdtemp(Path.join(Os.tmpdir(), 'reprocess-stage-'))
      source = Path.join(base, 'library', 'Author', 'Book')
      stagedDir = Path.join(base, 'handoff', 'new', 'Book')
      await fs.ensureDir(source)
      await fs.writeFile(Path.join(source, 'book.m4b'), 'AUDIO')
      await fs.writeFile(Path.join(source, 'cover.jpg'), 'COVER')
      await fs.writeFile(Path.join(source, 'metadata.json'), '{"stale": true}')
      await fs.writeFile(Path.join(source, 'book_processing_log.txt'), 'old log')
    })

    afterEach(async () => {
      await fs.remove(base)
    })

    it('copies the folder, strips book-processor sidecars and stamps the marker', async () => {
      const r = await stageBookForPipeline({ sourcePath: source, stagedDir, isFile: false, itemId: 'item-123' })
      expect(r.ok).to.equal(true)
      expect(await fs.readFile(Path.join(stagedDir, 'book.m4b'), 'utf8')).to.equal('AUDIO')
      expect(await fs.pathExists(Path.join(stagedDir, 'cover.jpg'))).to.equal(true)
      expect(await fs.pathExists(Path.join(stagedDir, 'metadata.json'))).to.equal(false)
      expect(await fs.pathExists(Path.join(stagedDir, 'book_processing_log.txt'))).to.equal(false)
      expect(await fs.readFile(Path.join(stagedDir, '.abs-item-id'), 'utf8')).to.equal('item-123')
      // source untouched (copy, not move)
      expect(await fs.pathExists(Path.join(source, 'book.m4b'))).to.equal(true)
      expect(await fs.pathExists(Path.join(source, 'metadata.json'))).to.equal(true)
    })

    it('wraps a single-file item in a folder', async () => {
      const r = await stageBookForPipeline({ sourcePath: Path.join(source, 'book.m4b'), stagedDir, isFile: true, itemId: 'item-1' })
      expect(r.ok).to.equal(true)
      expect(await fs.readFile(Path.join(stagedDir, 'book.m4b'), 'utf8')).to.equal('AUDIO')
    })

    it('replaces an unexpected same-name leftover instead of merging into it', async () => {
      await fs.ensureDir(stagedDir)
      await fs.writeFile(Path.join(stagedDir, 'leftover.m4b'), 'OLD')
      const r = await stageBookForPipeline({ sourcePath: source, stagedDir, isFile: false, itemId: 'item-1' })
      expect(r.ok).to.equal(true)
      expect(await fs.pathExists(Path.join(stagedDir, 'leftover.m4b'))).to.equal(false)
    })

    it('fails cleanly when the source is missing (no partial staged dir left)', async () => {
      const r = await stageBookForPipeline({ sourcePath: Path.join(base, 'nope'), stagedDir, isFile: false, itemId: 'item-1' })
      expect(r.ok).to.equal(false)
      expect(r.reason).to.include('Failed to stage')
      expect(await fs.pathExists(stagedDir)).to.equal(false)
    })

    it('the target name never appears in new/ until fully built (no partial-state window for the watcher)', async () => {
      // A slow copy (large file) — sample new/ while staging is still running.
      // Before the atomic-rename fix, fs.copy wrote directly into stagedDir,
      // so a concurrent watcher could see it mid-copy (missing files/marker).
      await fs.writeFile(Path.join(source, 'big.bin'), Buffer.alloc(2 * 1024 * 1024, 1))
      const original = fs.copy.bind(fs)
      const copyStub = sinon.stub(fs, 'copy').callsFake(async (...args) => {
        // While the copy is in flight, new/ must not contain this name at all
        expect(await fs.pathExists(stagedDir)).to.equal(false)
        return original(...args)
      })
      try {
        const r = await stageBookForPipeline({ sourcePath: source, stagedDir, isFile: false, itemId: 'item-1' })
        expect(r.ok).to.equal(true)
        expect(copyStub.called).to.equal(true)
        // Once staged, it's complete — no half-written state, marker present
        expect(await fs.pathExists(Path.join(stagedDir, '.abs-item-id'))).to.equal(true)
        expect(await fs.pathExists(Path.join(stagedDir, 'big.bin'))).to.equal(true)
      } finally {
        copyStub.restore()
      }
    })

    it('leaves no build-scratch content behind on success (only an empty .staging/ dir, if that)', async () => {
      await stageBookForPipeline({ sourcePath: source, stagedDir, isFile: false, itemId: 'item-1' })
      const stagingRoot = Path.join(base, 'handoff', '.staging')
      const leftover = (await fs.pathExists(stagingRoot)) ? await fs.readdir(stagingRoot) : []
      expect(leftover).to.deep.equal([])
    })

    it('a crashed prior attempt leaves scratch that the next staging call wipes', async () => {
      const stagingRoot = Path.join(base, 'handoff', '.staging')
      await fs.ensureDir(Path.join(stagingRoot, 'Book-orphan-from-a-crash'))
      await fs.writeFile(Path.join(stagingRoot, 'Book-orphan-from-a-crash', 'partial.m4b'), 'PARTIAL')

      const r = await stageBookForPipeline({ sourcePath: source, stagedDir, isFile: false, itemId: 'item-1' })

      expect(r.ok).to.equal(true)
      expect(await fs.pathExists(Path.join(stagingRoot, 'Book-orphan-from-a-crash'))).to.equal(false)
    })
  })

  describe('readLastLines (T12.9 bounded log tail)', () => {
    let base

    beforeEach(async () => {
      base = await fs.mkdtemp(Path.join(Os.tmpdir(), 'reprocess-tail-'))
    })

    afterEach(async () => {
      await fs.remove(base)
    })

    it('returns the exact last N lines of a file much larger than the read window', async () => {
      const logPath = Path.join(base, 'audiobooks.log')
      const lines = []
      for (let i = 1; i <= 200000; i++) lines.push(`[2026-07-15] line number ${i} with some typical log padding text`)
      await fs.writeFile(logPath, lines.join('\n'))
      const { size } = await fs.stat(logPath)
      expect(size).to.be.greaterThan(10 * 1024 * 1024) // >10MB — far beyond the 64KB window

      const tail = await readLastLines(logPath, 60)
      expect(tail.split('\n')).to.have.length(60)
      expect(tail.split('\n')[0]).to.equal(lines[lines.length - 60])
      expect(tail.split('\n')[59]).to.equal(lines[lines.length - 1])
    })

    it('handles files smaller than the window (returns all/last lines, no partial-line drop)', async () => {
      const logPath = Path.join(base, 'small.log')
      await fs.writeFile(logPath, 'one\ntwo\nthree')
      expect(await readLastLines(logPath, 60)).to.equal('one\ntwo\nthree')
      expect(await readLastLines(logPath, 2)).to.equal('two\nthree')
    })

    it('returns null for a missing file', async () => {
      expect(await readLastLines(Path.join(base, 'nope.log'), 60)).to.equal(null)
    })
  })

  describe('checkJobTimeout (T12.6 stuck-job recovery)', () => {
    const HOUR = 60 * 60 * 1000
    const now = 1_800_000_000_000

    it('processing within the age limit → not expired', () => {
      const r = checkJobTimeout({ status: 'processing', startedAtMs: now - 2 * HOUR, applyAttempts: 0, nowMs: now })
      expect(r.expired).to.equal(false)
    })

    it('processing past the age limit → expired', () => {
      const r = checkJobTimeout({ status: 'processing', startedAtMs: now - 4 * HOUR, applyAttempts: 0, nowMs: now })
      expect(r.expired).to.equal(true)
      expect(r.reason).to.include('time limit')
    })

    it('staging past the age limit → expired', () => {
      expect(checkJobTimeout({ status: 'staging', startedAtMs: now - 4 * HOUR, nowMs: now }).expired).to.equal(true)
    })

    it('queued jobs are NOT age-bounded (waiting in the queue is not stuck)', () => {
      // A book can sit in the queue for a long time behind others — the age
      // clock only starts once it enters the pipeline (staging).
      expect(checkJobTimeout({ status: 'queued', startedAtMs: now - 24 * HOUR, nowMs: now }).expired).to.equal(false)
    })

    it('completing is bounded by apply attempts, not age', () => {
      const old = now - 24 * HOUR
      expect(checkJobTimeout({ status: 'completing', startedAtMs: old, applyAttempts: 0, nowMs: now }).expired).to.equal(false)
      expect(checkJobTimeout({ status: 'completing', startedAtMs: old, applyAttempts: DEFAULT_JOB_LIMITS.maxApplyAttempts, nowMs: now }).expired).to.equal(true)
    })

    it('review/fix (waiting on a human) and terminal statuses never expire', () => {
      const old = now - 100 * HOUR
      for (const status of ['review', 'fix', 'complete', 'failed']) {
        expect(checkJobTimeout({ status, startedAtMs: old, applyAttempts: 99, nowMs: now }).expired).to.equal(false, status)
      }
    })

    it('missing startedAt → never age-expired', () => {
      expect(checkJobTimeout({ status: 'processing', startedAtMs: null, nowMs: now }).expired).to.equal(false)
    })
  })

  describe('placeCorrectedBook (T12.5 no author-folder clobbering)', () => {
    let base, library, output

    beforeEach(async () => {
      base = await fs.mkdtemp(Path.join(Os.tmpdir(), 'reprocess-place-'))
      library = Path.join(base, 'library')
      output = Path.join(base, 'complete', 'Author')
      // existing author folder with a sibling book that must never be touched
      await fs.ensureDir(Path.join(library, 'Author', 'Other Book'))
      await fs.writeFile(Path.join(library, 'Author', 'Other Book', 'other.m4b'), 'SIBLING')
      // corrected pipeline output for the book being applied
      await fs.ensureDir(Path.join(output, 'New Book'))
      await fs.writeFile(Path.join(output, 'New Book', 'new.m4b'), 'CORRECTED')
    })

    afterEach(async () => {
      await fs.remove(base)
    })

    it('places the book into an existing author folder without touching siblings', async () => {
      const r = await placeCorrectedBook({
        bookDir: Path.join(output, 'New Book'),
        newBookPath: Path.join(library, 'Author', 'New Book'),
        inPlace: false
      })
      expect(r.ok).to.equal(true)
      expect(await fs.readFile(Path.join(library, 'Author', 'New Book', 'new.m4b'), 'utf8')).to.equal('CORRECTED')
      expect(await fs.readFile(Path.join(library, 'Author', 'Other Book', 'other.m4b'), 'utf8')).to.equal('SIBLING')
    })

    it('refuses to overwrite an existing destination (different-path collision)', async () => {
      const r = await placeCorrectedBook({
        bookDir: Path.join(output, 'New Book'),
        newBookPath: Path.join(library, 'Author', 'Other Book'),
        inPlace: false
      })
      expect(r.ok).to.equal(false)
      expect(r.reason).to.include('already exists')
      // the collided-with book is untouched
      expect(await fs.readFile(Path.join(library, 'Author', 'Other Book', 'other.m4b'), 'utf8')).to.equal('SIBLING')
      expect(await fs.pathExists(Path.join(library, 'Author', 'Other Book', 'new.m4b'))).to.equal(false)
    })

    it('in-place mode REPLACES the folder — pre-existing files (e.g. a duplicate copy) do not survive', async () => {
      const target = Path.join(library, 'Author', 'Other Book')
      await fs.writeFile(Path.join(target, 'other.m4b'), 'OLD CONTENT')
      await fs.ensureDir(Path.join(target, 'nested-dup'))
      await fs.writeFile(Path.join(target, 'nested-dup', 'copy.m4b'), 'DUPLICATE COPY')

      const r = await placeCorrectedBook({
        bookDir: Path.join(output, 'New Book'),
        newBookPath: target,
        inPlace: true
      })

      expect(r.ok).to.equal(true)
      expect(await fs.readFile(Path.join(target, 'new.m4b'), 'utf8')).to.equal('CORRECTED')
      // Replace, not merge: the old audio and the nested duplicate are gone from the live folder…
      expect(await fs.pathExists(Path.join(target, 'other.m4b'))).to.equal(false)
      expect(await fs.pathExists(Path.join(target, 'nested-dup'))).to.equal(false)
      // …but preserved in the set-aside backup for rollback
      expect(r.backupPath).to.equal(`${target}${IN_PLACE_BACKUP_SUFFIX}`)
      expect(await fs.readFile(Path.join(r.backupPath, 'other.m4b'), 'utf8')).to.equal('OLD CONTENT')
      expect(await fs.readFile(Path.join(r.backupPath, 'nested-dup', 'copy.m4b'), 'utf8')).to.equal('DUPLICATE COPY')
    })

    it('restoreInPlaceBackup undoes an in-place placement (bad corrected output)', async () => {
      const target = Path.join(library, 'Author', 'Other Book')
      await fs.writeFile(Path.join(target, 'other.m4b'), 'OLD CONTENT')
      const r = await placeCorrectedBook({
        bookDir: Path.join(output, 'New Book'),
        newBookPath: target,
        inPlace: true
      })
      expect(r.ok).to.equal(true)

      await restoreInPlaceBackup({ newBookPath: target, backupPath: r.backupPath })

      expect(await fs.readFile(Path.join(target, 'other.m4b'), 'utf8')).to.equal('OLD CONTENT')
      expect(await fs.pathExists(Path.join(target, 'new.m4b'))).to.equal(false)
      expect(await fs.pathExists(r.backupPath)).to.equal(false)
    })

    it('creates missing intermediate dirs (new author/series)', async () => {
      const r = await placeCorrectedBook({
        bookDir: Path.join(output, 'New Book'),
        newBookPath: Path.join(library, 'Brand New Author', 'Series', 'New Book'),
        inPlace: false
      })
      expect(r.ok).to.equal(true)
      expect(await fs.pathExists(Path.join(library, 'Brand New Author', 'Series', 'New Book', 'new.m4b'))).to.equal(true)
    })
  })

  describe('validateCorrectedItem (T12.4 pre-destroy validation)', () => {
    it('no audio tracks → not ok (cover-only / partial tree)', () => {
      const r = validateCorrectedItem({ audioFileCount: 0, totalDuration: 0 })
      expect(r.ok).to.equal(false)
      expect(r.reason).to.include('no audio tracks')
    })

    it('audio present but zero duration → not ok (still flushing / unreadable)', () => {
      const r = validateCorrectedItem({ audioFileCount: 1, totalDuration: 0 })
      expect(r.ok).to.equal(false)
      expect(r.reason).to.include('zero total duration')
    })

    it('audio with real duration → ok', () => {
      expect(validateCorrectedItem({ audioFileCount: 1, totalDuration: 3600 })).to.deep.equal({ ok: true, reason: null })
    })
  })

  describe('isPathWithin (T12.3 old-folder removal guard)', () => {
    it('a path is within itself', () => {
      expect(isPathWithin('/audiobooks/Author/Book', '/audiobooks/Author/Book')).to.equal(true)
    })

    it('a nested child is within its ancestor', () => {
      expect(isPathWithin('/audiobooks/Author/Series/Book', '/audiobooks/Author')).to.equal(true)
    })

    it('a sibling sharing a name prefix is NOT within (/a/bc vs /a/b)', () => {
      expect(isPathWithin('/audiobooks/Author Two/Book', '/audiobooks/Author')).to.equal(false)
    })

    it('a parent is NOT within its child', () => {
      expect(isPathWithin('/audiobooks/Author', '/audiobooks/Author/Book')).to.equal(false)
    })

    it('normalizes unresolved segments and trailing slashes', () => {
      expect(isPathWithin('/audiobooks/Author/./Book/', '/audiobooks/Author')).to.equal(true)
    })
  })

  describe('pathsPhysicallyEqual (T12.3 symlinked/case-insensitive mounts)', () => {
    let base

    beforeEach(async () => {
      base = await fs.mkdtemp(Path.join(Os.tmpdir(), 'reprocess-paths-'))
    })

    afterEach(async () => {
      await fs.remove(base)
    })

    it('same directory reached via a symlinked root → equal (string compare would say different)', async () => {
      const realBook = Path.join(base, 'library', 'Author', 'Book')
      await fs.ensureDir(realBook)
      await fs.symlink(Path.join(base, 'library'), Path.join(base, 'link'))
      const viaLink = Path.join(base, 'link', 'Author', 'Book')

      expect(Path.resolve(viaLink)).to.not.equal(Path.resolve(realBook)) // the string compare lies
      expect(await pathsPhysicallyEqual(viaLink, realBook)).to.equal(true)
    })

    it('different directories → not equal', async () => {
      const a = Path.join(base, 'a')
      const b = Path.join(base, 'b')
      await fs.ensureDir(a)
      await fs.ensureDir(b)
      expect(await pathsPhysicallyEqual(a, b)).to.equal(false)
    })

    it('a missing path is never equal to anything', async () => {
      const a = Path.join(base, 'a')
      await fs.ensureDir(a)
      expect(await pathsPhysicallyEqual(a, Path.join(base, 'nope'))).to.equal(false)
      expect(await pathsPhysicallyEqual(Path.join(base, 'nope'), Path.join(base, 'nope'))).to.equal(false)
    })
  })
})
