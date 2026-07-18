const { expect } = require('chai')
const {
  normalizeTitleKey,
  scoreProviderHit,
  buildSearchQueries
} = require('../../../server/utils/purchaseSuggestionResolver')

describe('purchaseSuggestionResolver', () => {
  describe('normalizeTitleKey', () => {
    it('strips unabridged markers and punctuation', () => {
      expect(normalizeTitleKey('Platform Decay (Unabridged)')).to.equal('platform decay')
      expect(normalizeTitleKey('  System Collapse! ')).to.equal('system collapse')
    })
  })

  describe('buildSearchQueries', () => {
    it('builds series+seq queries and bumps numbered last titles', () => {
      const qs = buildSearchQueries({
        title: 'Mark of the Fool Book 11',
        author: 'J.M. Clarke',
        seriesName: 'Mark of the Fool',
        seriesSequence: '11',
        lastBookTitle: 'Mark of the Fool 10 (Unabridged)'
      })
      const titles = qs.map((q) => q.title)
      expect(titles).to.include('Mark of the Fool 11')
      expect(titles).to.include('Mark of the Fool Book 11')
      expect(titles.some((t) => /Mark of the Fool\s+11/.test(t))).to.equal(true)
    })
  })

  describe('scoreProviderHit', () => {
    it('scores a correct series next volume highly', () => {
      const score = scoreProviderHit(
        { title: 'System Collapse', author: 'Martha Wells' },
        { title: 'Murderbot Diaries Book 7', author: 'Martha Wells', seriesName: 'Murderbot Diaries', seriesSequence: '7' }
      )
      // series name not in title "System Collapse" — still needs author + some title sim
      expect(score).to.be.at.least(0.2)
    })

    it('rewards sequence in title and author match', () => {
      const score = scoreProviderHit(
        { title: 'Mark of the Fool 10', author: 'J.M. Clarke' },
        { title: 'Mark of the Fool Book 10', author: 'J.M. Clarke', seriesName: 'Mark of the Fool', seriesSequence: '10' }
      )
      expect(score).to.be.at.least(0.7)
    })

    it('scores exact standalone title highly enough to accept', () => {
      const score = scoreProviderHit(
        { title: 'Project Hail Mary', author: 'Andy Weir' },
        { title: 'Project Hail Mary', author: 'Andy Weir' }
      )
      expect(score).to.be.at.least(0.7)
    })

    it('penalizes wrong volume number', () => {
      const good = scoreProviderHit(
        { title: 'Mark of the Fool 10', author: 'J.M. Clarke' },
        { seriesName: 'Mark of the Fool', seriesSequence: '10', author: 'J.M. Clarke', title: 'Mark of the Fool Book 10' }
      )
      const bad = scoreProviderHit(
        { title: 'Mark of the Fool 8', author: 'J.M. Clarke' },
        { seriesName: 'Mark of the Fool', seriesSequence: '10', author: 'J.M. Clarke', title: 'Mark of the Fool Book 10' }
      )
      expect(good).to.be.greaterThan(bad)
    })
  })
})
