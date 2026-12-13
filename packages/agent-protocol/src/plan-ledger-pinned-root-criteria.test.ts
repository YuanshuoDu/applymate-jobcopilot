import { describe, expect, it } from 'vitest'
import { validTaskGraphPinnedRootCriteria } from './plan-ledger-pinned-root-criteria.js'

const encoder = new TextEncoder()

describe('pinned TaskGraph Root criteria', () => {
  it('honors the distinct UTF-8 limits and the number of criteria', () => {
    const goal = '😀'.repeat(500), criterion = 'é'.repeat(256)
    expect(validTaskGraphPinnedRootCriteria([goal], encoder)).toBe(true)
    expect(validTaskGraphPinnedRootCriteria([goal, criterion, 'Second', 'Third', 'Fourth'], encoder)).toBe(true)
    for (const invalid of [[goal + 'x'], [goal, criterion + 'x'], ['a', 'b', 'c', 'd', 'e', 'f'], []]) {
      expect(validTaskGraphPinnedRootCriteria(invalid, encoder)).toBe(false)
    }
  })

  it('requires dense own data and never invokes an accessor', () => {
    let reads = 0
    const accessor: string[] = []
    Object.defineProperty(accessor, '0', { enumerable: true, get: () => { reads += 1; return 'Goal' } })
    const hidden = Object.defineProperty(['Goal'], '0', { enumerable: false })
    const sparse = new Array<string>(1)
    for (const invalid of [accessor, hidden, sparse, Object.assign(['Goal'], { other: true }),
      Object.assign(['Goal'], { [Symbol('extra')]: true }), Object.setPrototypeOf(['Goal'], null),
      ['Goal', 'Goal'], ['Goal '], [''], ['Goal', ' '], ['Goal', null], null, { 0: 'Goal', length: 1 }]) {
      expect(validTaskGraphPinnedRootCriteria(invalid, encoder)).toBe(false)
    }
    expect(reads).toBe(0)
  })
})
