import { describe, expect, it, vi } from 'vitest'

import { parseObjectiveShortlistJobLabels } from './objective-verified-shortlist-job-labels'

const ids = ['job-a', 'job-b']
const labels = [
  { jobId: 'job-a', role: 'Systems Engineer', company: 'Aster Labs', location: 'Dublin' },
  { jobId: 'job-b', role: 'Data Analyst' },
]

describe('Objective shortlist Job labels', () => {
  it('maps all closed labels to the already-validated candidate order', () => {
    expect(parseObjectiveShortlistJobLabels([...labels].reverse(), ids)).toEqual(labels)
    expect(parseObjectiveShortlistJobLabels([{ ...labels[0], role: 'Ingénieure R&D', company: 'Booking.com' }, labels[1]], ids))
      .toEqual([{ ...labels[0], role: 'Ingénieure R&D', company: 'Booking.com' }, labels[1]])
  })

  it.each([
    { name: 'missing label', value: [labels[0]] },
    { name: 'foreign Job', value: [labels[0], { ...labels[1], jobId: 'job-other' }] },
    { name: 'duplicate Job', value: [labels[0], labels[0]] },
    { name: 'extra field', value: [{ ...labels[0], description: 'Private text' }, labels[1]] },
    { name: 'empty role', value: [{ ...labels[0], role: '' }, labels[1]] },
    { name: 'oversized role', value: [{ ...labels[0], role: 'x'.repeat(161) }, labels[1]] },
    { name: 'untrimmed company', value: [{ ...labels[0], company: ' Aster Labs' }, labels[1]] },
    { name: 'markup', value: [{ ...labels[0], role: '<strong>Engineer</strong>' }, labels[1]] },
    { name: 'URL', value: [{ ...labels[0], company: 'Role at https://jobs.example.invalid' }, labels[1]] },
    { name: 'email', value: [{ ...labels[0], company: 'sensitive@example.invalid' }, labels[1]] },
    { name: 'embedded line break', value: [{ ...labels[0], location: 'Dublin\nCork' }, labels[1]] },
    { name: 'directional override', value: [{ ...labels[0], role: 'Engineer\u202e' }, labels[1]] },
    { name: 'sparse array', value: [labels[0], ,] },
    { name: 'extra array key', value: Object.assign([...labels], { extra: 'private' }) },
    { name: 'undefined optional field', value: [{ ...labels[0], company: undefined }, labels[1]] },
  ])('ignores the display metadata with a $name', ({ value }) => {
    expect(parseObjectiveShortlistJobLabels(value, ids)).toBeNull()
  })

  it('rejects accessors without reading them', () => {
    const get = vi.fn(() => 'Engineer')
    const row = Object.defineProperty({ ...labels[0] }, 'role', { get, enumerable: true })
    expect(parseObjectiveShortlistJobLabels([row, labels[1]], ids)).toBeNull()
    const array = Object.defineProperty([...labels], '0', { get, enumerable: true })
    expect(parseObjectiveShortlistJobLabels(array, ids)).toBeNull()
    expect(get).not.toHaveBeenCalled()
  })
})
