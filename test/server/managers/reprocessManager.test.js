const chai = require('chai')
const expect = chai.expect

const { decideStatus, computeApplyPaths } = require('../../../server/managers/reprocessLogic')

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
})
