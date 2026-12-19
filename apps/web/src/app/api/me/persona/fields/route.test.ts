import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  requireAuth: vi.fn(),
  findUnique: vi.fn(),
  update: vi.fn(),
  confirm: vi.fn(),
  list: vi.fn(),
  revoke: vi.fn(),
}))

vi.mock('@/lib/api-helpers', () => ({
  requireAuth: mocks.requireAuth,
  isErrorResponse: (value: unknown) => value instanceof Response,
  ok: (data: unknown, status = 200) => Response.json(data, { status }),
  err: (error: string, status = 400) => Response.json({ error }, { status }),
}))
vi.mock('@/lib/db', () => ({ db: { user: { findUnique: mocks.findUnique, update: mocks.update } } }))
vi.mock('@/lib/persona-facts', () => ({
  confirmPersonaFacts: mocks.confirm,
  isPersonaAllowedUse: (value: string | null) => value === 'form_fill' || value === 'tailor' || value === 'cover_letter',
  listConfirmedPersonaFacts: mocks.list,
  revokePersonaFact: mocks.revoke,
}))

describe('POST /api/me/persona/fields', () => {
  beforeEach(() => {
    vi.resetModules()
    mocks.requireAuth.mockReset()
    mocks.findUnique.mockReset()
    mocks.update.mockReset()
    mocks.confirm.mockReset(); mocks.list.mockReset(); mocks.revoke.mockReset()
    mocks.requireAuth.mockResolvedValue({ userId: 'user_1' })
    mocks.findUnique.mockResolvedValue({ personaFields: [] })
    mocks.update.mockImplementation(async ({ data }: { data: { personaFields: unknown } }) => ({ personaFields: data.personaFields }))
    mocks.confirm.mockImplementation(async (_userId: string, fields: Array<Record<string, unknown>>) => fields.map(field => ({ ...field, consentAt: '2026-07-28T09:00:00.000Z', updatedAt: '2026-07-28T09:00:00.000Z' })))
    mocks.list.mockResolvedValue([])
  })

  it('stores only a valid user-confirmed field and records the save time', async () => {
    const { POST } = await import('./route')
    const response = await POST(new Request('http://localhost/api/me/persona/fields', {
      method: 'POST', body: JSON.stringify({ fields: [{ key: 'notice_period', label: 'Notice period', value: 'One month', category: 'work', confidence: 1, source: 'manual', updatedAt: '', allowedUses: ['discovery'] }] }),
    }) as never)

    expect(response.status).toBe(200)
    const payload = await response.json()
    expect(payload.fields[0]).toMatchObject({ key: 'notice_period', consentAt: expect.any(String) })
    expect(mocks.confirm).toHaveBeenCalledWith('user_1', [expect.objectContaining({ key: 'notice_period' })])
    expect(mocks.confirm.mock.calls[0]?.[1][0]).not.toHaveProperty('allowedUses')
    expect(mocks.update.mock.calls[0]?.[0].data.personaFields[0]).not.toHaveProperty('allowedUses')
  })

  it('does not persist sensitive data', async () => {
    const { POST } = await import('./route')
    const response = await POST(new Request('http://localhost/api/me/persona/fields', {
      method: 'POST', body: JSON.stringify({ fields: [{ key: 'disability_status', label: 'Disability status', value: 'No', category: 'personal' }] }),
    }) as never)

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({ error: expect.stringContaining('Sensitive') })
    expect(mocks.update).not.toHaveBeenCalled()
  })

  it('maps a typed Objective capacity rejection and does not update the legacy Persona row', async () => {
    mocks.confirm.mockRejectedValueOnce(Object.assign(new Error('capacity'), {
      code: 'objective_planning_capacity_exceeded', status: 409,
    }))
    const { POST } = await import('./route')
    const response = await POST(new Request('http://localhost/api/me/persona/fields', {
      method: 'POST', body: JSON.stringify({ fields: [{ key: 'notice_period', label: 'Notice period', value: 'One month', category: 'work' }] }),
    }) as never)

    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toEqual({ error: 'objective_planning_capacity_exceeded' })
    expect(mocks.confirm).toHaveBeenCalledWith('user_1', [expect.objectContaining({ key: 'notice_period' })])
    expect(mocks.update).not.toHaveBeenCalled()
  })

  it('maps capacity-unavailable to a generic 503 without leaking the internal error', async () => {
    mocks.confirm.mockRejectedValueOnce(Object.assign(new Error('database details must stay private'), {
      code: 'objective_planning_capacity_unavailable', status: 503,
    }))
    const { POST } = await import('./route')
    const response = await POST(new Request('http://localhost/api/me/persona/fields', {
      method: 'POST', body: JSON.stringify({ fields: [{ key: 'notice_period', label: 'Notice period', value: 'One month', category: 'work' }] }),
    }) as never)

    expect(response.status).toBe(503)
    await expect(response.json()).resolves.toEqual({ error: 'objective_planning_capacity_unavailable' })
    expect(mocks.update).not.toHaveBeenCalled()
  })

  it('rethrows non-capacity confirmation errors before the legacy Persona update', async () => {
    mocks.confirm.mockRejectedValueOnce(new Error('database unavailable'))
    const { POST } = await import('./route')
    const request = new Request('http://localhost/api/me/persona/fields', {
      method: 'POST', body: JSON.stringify({ fields: [{ key: 'notice_period', label: 'Notice period', value: 'One month', category: 'work' }] }),
    }) as never

    await expect(POST(request)).rejects.toThrow('database unavailable')
    expect(mocks.update).not.toHaveBeenCalled()
  })

  it('scopes the fact-store query for form-fill callers', async () => {
    const { GET } = await import('./route')
    const response = await GET(new Request('http://localhost/api/me/persona/fields?use=form_fill') as never)

    expect(response.status).toBe(200)
    expect(mocks.list).toHaveBeenCalledWith('user_1', 'form_fill')
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
  })

  it.each(['discovery', 'objective_planning'])('keeps %s out of the generic Persona reader', async purpose => {
    const { GET } = await import('./route')
    const response = await GET(new Request(`http://localhost/api/me/persona/fields?use=${purpose}`) as never)
    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({ error: 'use must be form_fill, tailor, or cover_letter' })
    expect(mocks.list).not.toHaveBeenCalled()
  })

  it('routes full deletion through the locked full-fact revoke', async () => {
    const { DELETE } = await import('./route')
    const response = await DELETE(new Request('http://localhost/api/me/persona/fields', {
      method: 'DELETE', body: JSON.stringify({ key: 'notice_period' }),
    }) as never)
    expect(response.status).toBe(200)
    expect(mocks.revoke).toHaveBeenCalledWith('user_1', 'notice_period')
  })
})
