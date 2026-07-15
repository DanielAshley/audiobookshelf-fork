const chai = require('chai')
const expect = chai.expect

const { decideStatus, computeApplyPaths, createSerializer } = require('../../../server/managers/reprocessLogic')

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
})
