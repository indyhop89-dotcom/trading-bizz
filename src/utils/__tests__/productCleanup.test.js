import { describe, it, expect } from 'vitest'
import { nameKey, withinOneEdit, lookAlikeGroups } from '../productCleanup'

describe('product clean-up', () => {
  it('normalises names', () => {
    expect(nameKey('Polo T-Shirt')).toBe(nameKey('polo tshirts'))
    expect(nameKey('Glass')).toBe('glass') // double s kept
  })
  it('one-edit check', () => {
    expect(withinOneEdit('monofilament', 'monofilamnet')).toBe(false) // swap = 2 edits
    expect(withinOneEdit('monofilament', 'monofilamen')).toBe(true)
    expect(withinOneEdit('abc', 'abd')).toBe(true)
  })
  it('groups look-alikes and leaves distinct products alone', () => {
    const groups = lookAlikeGroups([
      { name: 'Polo T-Shirt' }, { name: 'Polo Tshirt' }, { name: 'polo t shirts' },
      { name: 'Monofilament Yarn' }, { name: 'Monofilament Yarm' },
      { name: 'Cap' }, { name: 'Cup' }, // short: typo rule off, stay separate
      { name: 'Basic Tee' },
    ])
    expect(groups).toHaveLength(2)
    expect(groups.find(g => g.length === 3).map(p => p.name).sort()).toEqual(['Polo T-Shirt', 'Polo Tshirt', 'polo t shirts'].sort())
    expect(groups.find(g => g.length === 2).map(p => p.name).sort()).toEqual(['Monofilament Yarm', 'Monofilament Yarn'])
  })
})
