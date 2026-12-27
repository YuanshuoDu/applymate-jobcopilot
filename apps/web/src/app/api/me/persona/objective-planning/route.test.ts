import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ requireAuth: vi.fn(), list: vi.fn(), set: vi.fn() }))
vi.mock('@/lib/api-helpers', () => ({
  requireAuth: mocks.requireAuth,
  isErrorResponse: (value: unknown) => value instanceof Response,
  ok: (data: unknown, status = 200) => Response.json(data, { status }),
  err: (error: string, status = 400) => Response.json({ error }, { status }),
}))
vi.mock('@/lib/persona-facts', () => ({
  listObjectivePlanningPersonaFacts: mocks.list,
  setObjectivePlanningPersonaFactConsent: mocks.set,
}))

const consent = {
  factId: 'fact-1', key: 'target_location', expectedValue: 'Dublin',
  expectedNormalizedValue: 'dublin', expectedUpdatedAt: '2026-10-24T12:00:00.000Z', enabled: true,
}

describe('/api/me/persona/objective-planning', () => {
  beforeEach(() => {
    vi.resetModules()
    mocks.requireAuth.mockReset().mockResolvedValue({ userId: 'owner-1' })
    mocks.list.mockReset().mockResolvedValue([])
    mocks.set.mockReset().mockResolvedValue({ kind: 'updated', fact: { id: 'fact-1', allowedUses: ['objective_planning'] } })
  })

  it('returns an empty dedicated fact list with private cache headers', async () => {
    const { GET } = await import('./route')
    const response = await GET(new Request('http://localhost/api/me/persona/objective-planning') as never)
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ facts: [] })
    expect(mocks.list).toHaveBeenCalledWith('owner-1')
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
  })

  it('maps an unavailable capacity clock to a sanitized 503 on GET', async () => {
    mocks.list.mockRejectedValueOnce(Object.assign(new Error('database details must stay private'), {
      code: 'objective_planning_capacity_unavailable', status: 503,
    }))
    const { GET } = await import('./route')
    const response = await GET(new Request('http://localhost/api/me/persona/objective-planning') as never)
    expect(response.status).toBe(503)
    await expect(response.json()).resolves.toEqual({ error: 'objective_planning_capacity_unavailable' })
  })

  it('uses the authenticated owner and fixed server-side purpose, ignoring body selectors', async () => {
    const { PUT } = await import('./route')
    const response = await PUT(new Request('http://localhost/api/me/persona/objective-planning', {
      method: 'PUT', body: JSON.stringify({ ...consent, userId: 'attacker', purpose: 'discovery' }),
    }) as never)
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ fact: { id: 'fact-1', allowedUses: ['objective_planning'] } })
    expect(mocks.set).toHaveBeenCalledWith('owner-1', consent)
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
  })

  it('revokes by sending enabled false and returns a stale CAS conflict', async () => {
    mocks.set.mockResolvedValue({ kind: 'stale' })
    const { PUT } = await import('./route')
    const response = await PUT(new Request('http://localhost/api/me/persona/objective-planning', {
      method: 'PUT', body: JSON.stringify({ ...consent, enabled: false }),
    }) as never)
    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toEqual({ error: 'persona_fact_stale' })
    expect(mocks.set).toHaveBeenCalledWith('owner-1', { ...consent, enabled: false })
  })

  it('returns a stable capacity conflict without changing the consent request', async () => {
    mocks.set.mockResolvedValue({ kind: 'capacity_exceeded' })
    const { PUT } = await import('./route')
    const response = await PUT(new Request('http://localhost/api/me/persona/objective-planning', {
      method: 'PUT', body: JSON.stringify(consent),
    }) as never)
    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toEqual({ error: 'objective_planning_capacity_exceeded' })
    expect(mocks.set).toHaveBeenCalledWith('owner-1', consent)
  })

  it('maps capacity-unavailable to a generic 503 without leaking the internal error', async () => {
    mocks.set.mockRejectedValueOnce(Object.assign(new Error('database details must stay private'), {
      code: 'objective_planning_capacity_unavailable', status: 503,
    }))
    const { PUT } = await import('./route')
    const response = await PUT(new Request('http://localhost/api/me/persona/objective-planning', {
      method: 'PUT', body: JSON.stringify(consent),
    }) as never)

    expect(response.status).toBe(503)
    await expect(response.json()).resolves.toEqual({ error: 'objective_planning_capacity_unavailable' })
    expect(mocks.set).toHaveBeenCalledWith('owner-1', consent)
  })

  it('does not translate unrelated failures into capacity responses', async () => {
    const failure = new Error('database unavailable')
    mocks.set.mockRejectedValueOnce(failure)
    const { PUT } = await import('./route')
    await expect(PUT(new Request('http://localhost/api/me/persona/objective-planning', {
      method: 'PUT', body: JSON.stringify(consent),
    }) as never)).rejects.toBe(failure)
  })

  it('hides missing and foreign-owned facts behind the same 404', async () => {
    mocks.set.mockResolvedValue({ kind: 'not_found' })
    const { PUT } = await import('./route')
    const response = await PUT(new Request('http://localhost/api/me/persona/objective-planning', {
      method: 'PUT', body: JSON.stringify(consent),
    }) as never)
    expect(response.status).toBe(404)
    await expect(response.json()).resolves.toEqual({ error: 'persona_fact_not_found' })
  })

  it('rejects malformed consent before calling the writer and requires authentication', async () => {
    const { PUT } = await import('./route')
    const malformed = await PUT(new Request('http://localhost/api/me/persona/objective-planning', {
      method: 'PUT', body: JSON.stringify({ factId: 'fact-1', enabled: 'yes' }),
    }) as never)
    expect(malformed.status).toBe(400)
    expect(mocks.set).not.toHaveBeenCalled()

    mocks.requireAuth.mockResolvedValueOnce(Response.json({ error: 'unauthorized' }, { status: 401 }))
    const unauthenticated = await PUT(new Request('http://localhost/api/me/persona/objective-planning', {
      method: 'PUT', body: JSON.stringify(consent),
    }) as never)
    expect(unauthenticated.status).toBe(401)
    expect(mocks.set).not.toHaveBeenCalled()
  })
})
