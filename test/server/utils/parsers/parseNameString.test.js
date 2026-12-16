const chai = require('chai')
const expect = chai.expect
const { parse, nameToLastFirst, dedupeNames } = require('../../../../server/utils/parsers/parseNameString')

describe('parseNameString', () => {
  describe('parse', () => {
    it('returns null if nameString is empty', () => {
      const result = parse('')
      expect(result).to.be.null
    })

    it('parses single name in First Last format', () => {
      const result = parse('John Smith')
      expect(result.names).to.deep.equal(['John Smith'])
    })

    it('parses single name in Last, First format', () => {
      const result = parse('Smith, John')
      expect(result.names).to.deep.equal(['John Smith'])
    })

    it('parses multiple names separated by &', () => {
      const result = parse('John Smith & Jane Doe')
      expect(result.names).to.deep.equal(['John Smith', 'Jane Doe'])
    })

    it('parses multiple names separated by "and"', () => {
      const result = parse('John Smith and Jane Doe')
      expect(result.names).to.deep.equal(['John Smith', 'Jane Doe'])
    })

    it('parses multiple names separated by comma and "and"', () => {
      const result = parse('John Smith, Jane Doe and John Doe')
      expect(result.names).to.deep.equal(['John Smith', 'Jane Doe', 'John Doe'])
    })

    it('parses multiple names separated by semicolon', () => {
      const result = parse('John Smith; Jane Doe')
      expect(result.names).to.deep.equal(['John Smith', 'Jane Doe'])
    })

    it('parses multiple names in Last, First format', () => {
      const result = parse('Smith, John, Doe, Jane')
      expect(result.names).to.deep.equal(['John Smith', 'Jane Doe'])
    })

    it('parses multiple names with single word name', () => {
      const result = parse('John Smith, Jones, James Doe, Ludwig von Mises')
      expect(result.names).to.deep.equal(['John Smith', 'Jones', 'James Doe', 'Ludwig von Mises'])
    })

    it('parses multiple names with single word name listed first (semicolon separator)', () => {
      const result = parse('Jones; John Smith; James Doe; Ludwig von Mises')
      expect(result.names).to.deep.equal(['Jones', 'John Smith', 'James Doe', 'Ludwig von Mises'])
    })

    it('handles names with suffixes', () => {
      const result = parse('Smith, John Jr.')
      expect(result.names).to.deep.equal(['John Jr. Smith'])
    })

    it('handles compound last names', () => {
      const result = parse('von Mises, Ludwig')
      expect(result.names).to.deep.equal(['Ludwig von Mises'])
    })

    it('handles Chinese/Japanese/Korean names', () => {
      const result = parse('张三, 李四')
      expect(result.names).to.deep.equal(['张三', '李四'])
    })

    it('removes duplicate names', () => {
      const result = parse('John Smith & John Smith')
      expect(result.names).to.deep.equal(['John Smith'])
    })

    it('filters out empty names', () => {
      const result = parse('John Smith,')
      expect(result.names).to.deep.equal(['John Smith'])
    })

    // #5367: a single mononym / unparseable name at the start of a comma-separated
    // "First Last" list must not flip the whole list into "Last, First" pairing mode
    // (which merged adjacent names two-at-a-time and dropped the odd trailing one).
    it('does not pair a First Last list that starts with a mononym', () => {
      const result = parse('Cher, Paul Panting, Stephen Webb, Julian Glover')
      expect(result.names).to.deep.equal(['Cher', 'Paul Panting', 'Stephen Webb', 'Julian Glover'])
    })

    it('keeps all narrators (odd count) in a large comma-separated First Last list', () => {
      const input = 'Joanna Wyatt, Paul Panting, Stephen Webb, Julian Glover, Tim Bentinck, Doulas Blackwell, Nigel Carrington, Teresa Gallagher, Eve Karpf, Kate Lock, Arthur Mitchell, Gordon Reid, William Roberts, Anne Rosenfeld, Stephen Thorne, Andrew Branch, Alison Dowling, Susan Sheridan, Stephen Grief, Garrick Hagon, Liza Ross, Hayward Morse'
      const expected = input.split(',').map((n) => n.trim())
      const result = parse(input)
      expect(result.names).to.deep.equal(expected)
    })

    it('still pairs a genuine Last, First list led by a single-word last name', () => {
      const result = parse('Wyatt, Joanna, Panting, Paul')
      expect(result.names).to.deep.equal(['Joanna Wyatt', 'Paul Panting'])
    })
  })

  describe('dedupeNames', () => {
    it('trims, drops blanks, and keeps the first spelling of an exact repeat', () => {
      expect(dedupeNames(['  Stephen King ', 'Stephen King', '', '   ', 'stephen king'])).to.deep.equal(['Stephen King', 'stephen king'])
    })

    it('preserves order and ignores non-strings', () => {
      expect(dedupeNames(['Amy Yao', null, 'Amy Yao', 3, 'Raymond Chandler'])).to.deep.equal(['Amy Yao', 'Raymond Chandler'])
    })

    it('returns an empty array for non-arrays', () => {
      expect(dedupeNames(null)).to.deep.equal([])
    })
  })

  describe('nameToLastFirst', () => {
    it('converts First Last to Last, First format', () => {
      const result = nameToLastFirst('John Smith')
      expect(result).to.equal('Smith, John')
    })

    it('returns last name only when no first name', () => {
      const result = nameToLastFirst('Smith')
      expect(result).to.equal('Smith')
    })

    it('handles names with middle names', () => {
      const result = nameToLastFirst('John Middle Smith')
      expect(result).to.equal('Smith, John Middle')
    })
  })
})
