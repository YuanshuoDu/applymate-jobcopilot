import { describe, expect, it } from 'vitest'
import { adminApiUsageCopy } from './admin-api-usage-copy'

describe('admin API usage copy', () => {
  it.each(['en', 'de', 'fr', 'es', 'nl', 'zh'] as const)('provides metering and quota wording for %s', lang => {
    const copy = adminApiUsageCopy(lang)
    expect(copy.unavailable.length).toBeGreaterThan(0)
    expect(copy.knownTotal('17')).toContain('17')
    expect(copy.knownCost('$0.25')).toContain('$0.25')
    expect(copy.incompleteCalls(3)).toContain('3')
    expect(copy.remainingUnavailable.length).toBeGreaterThan(0)
    expect(copy.incompleteCalls(0)).toBe(copy.allMetered)
  })
})
