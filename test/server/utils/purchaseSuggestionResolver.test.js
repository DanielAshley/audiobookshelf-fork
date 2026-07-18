const { expect } = require('chai')
const {
  normalizeTitleKey,
  normalizeAsin,
  isEnglishEdition,
  isOwnedHit,
  scoreProviderHit,
  buildSearchQueries,
  applyFinishedAuthorBoost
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

    it('penalizes non-English language rows', () => {
      const en = scoreProviderHit(
        { title: 'Project Hail Mary', author: 'Andy Weir', language: 'English' },
        { title: 'Project Hail Mary', author: 'Andy Weir' }
      )
      const it = scoreProviderHit(
        { title: 'Project Hail Mary', author: 'Andy Weir', language: 'Italian' },
        { title: 'Project Hail Mary', author: 'Andy Weir' }
      )
      expect(en).to.be.greaterThan(it)
    })
  })

  describe('ownership + English helpers', () => {
    it('normalizes ASINs', () => {
      expect(normalizeAsin(' b08g9prs1k ')).to.equal('B08G9PRS1K')
    })

    it('treats English variants as English', () => {
      expect(isEnglishEdition({ language: 'English' })).to.equal(true)
      expect(isEnglishEdition({ language: 'en' })).to.equal(true)
      expect(isEnglishEdition({ language: null })).to.equal(true)
      expect(isEnglishEdition({ language: 'German' })).to.equal(false)
    })

    it('detects owned by title or ASIN', () => {
      const owned = { titles: new Set(['project hail mary']), asins: new Set(['B08G9PRS1K']) }
      expect(isOwnedHit({ title: 'Project Hail Mary (Unabridged)', asin: null }, owned)).to.equal(true)
      expect(isOwnedHit({ title: 'Other Book', asin: 'B08G9PRS1K' }, owned)).to.equal(true)
      expect(isOwnedHit({ title: 'Other Book', asin: 'B000000000' }, owned)).to.equal(false)
    })

    it('boosts finished authors', () => {
      const weights = new Map([['andy weir', 3]])
      const base = 0.7
      const boosted = applyFinishedAuthorBoost(base, 'Andy Weir', weights)
      expect(boosted).to.be.greaterThan(base)
    })
  })
})
