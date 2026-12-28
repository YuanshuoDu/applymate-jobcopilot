import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ requireAuth: vi.fn(), readSnapshot: vi.fn() }))

vi.mock('@/lib/api-helpers', () => ({
  requireAuth: mocks.requireAuth,
  isErrorResponse: (value: unknown) => value instanceof Response,
  ok: (data: unknown, status = 200) => Response.json(data, { status }),
  err: (message: string, status = 400) => Response.json({ error: message }, { status }),
}))
vi.mock('@/lib/db', () => ({ db: { $transaction: vi.fn() } }))
vi.mock('@/lib/agent/session/objective-planning-persona-snapshot-read', () => ({
  readObjectivePlanningPersonaSnapshot: mocks.readSnapshot,
}))

const request = new Request('http://localhost/api/agent/sessions/session-1/persona-memory')
const v2Request = new Request('http://localhost/api/agent/sessions/session-1/persona-memory?projection=v2')
const context = { params: Promise.resolve({ id: 'session-1' }) }

describe('Session Persona memory API', () => {
  beforeEach(() => {
    vi.resetModules()
    mocks.requireAuth.mockReset().mockResolvedValue({ userId: 'owner-1' })
    mocks.readSnapshot.mockReset()
  })

  it('keeps the default response compatible with old clients and excludes separated instructions', async () => {
    const snapshot = { kind: 'captured', capturedAt: '2026-10-15T10:00:00.000Z', facts: [
      { key: 'target_location', label: 'Preferred city', category: 'preferences', source: 'confirmed', value: 'Dublin', updatedAt: '2026-10-14T09:00:00.000Z' },
      { key: 'planning_instruction', label: 'Planning instruction', category: 'planning_instruction', source: 'confirmed', value: 'Prefer accessibility roles.', updatedAt: '2026-10-14T10:00:00.000Z' },
    ], instructions: [{ text: 'Prefer accessibility roles.', updatedAt: '2026-10-14T10:00:00.000Z', origin: { kind: 'verified' } }] }
    mocks.readSnapshot.mockResolvedValueOnce(snapshot)
    const { GET } = await import('./route')
    const response = await GET(request as never, context)
    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
    const body = await response.json()
    expect(body).toEqual({ snapshot: {
      kind: 'captured', capturedAt: snapshot.capturedAt, facts: [snapshot.facts[0]],
    } })
    expect(body).not.toHaveProperty('snapshot.instructions')
    expect(mocks.readSnapshot).toHaveBeenCalledWith(expect.anything(), { userId: 'owner-1', sessionId: 'session-1' })
  })

  it('returns separated verified instructions only to clients that opt into v2', async () => {
    const snapshot = { kind: 'captured', capturedAt: '2026-10-15T10:00:00.000Z', facts: [
      { key: 'target_location', label: 'Preferred city', category: 'preferences', source: 'confirmed', value: 'Dublin', updatedAt: '2026-10-14T09:00:00.000Z' },
      { key: 'planning_instruction', label: 'Planning instruction', category: 'planning_instruction', source: 'confirmed', value: 'Prefer accessibility roles.', updatedAt: '2026-10-14T10:00:00.000Z' },
    ], instructions: [{ text: 'Prefer accessibility roles.', updatedAt: '2026-10-14T10:00:00.000Z', origin: { kind: 'verified', sourceKind: 'agent_input' } }] }
    mocks.readSnapshot.mockResolvedValueOnce(snapshot)
    const { GET } = await import('./route')
    const response = await GET(v2Request as never, context)
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ snapshot: {
      kind: 'captured', capturedAt: snapshot.capturedAt, facts: [snapshot.facts[0]], instructions: snapshot.instructions,
    } })
  })

  it.each([
    ['not captured', { kind: 'not_captured' }],
    ['empty captured snapshot', { kind: 'captured', capturedAt: '2026-10-15T10:00:00.000Z', facts: [] }],
    ['overflow', { kind: 'overflow', reason: 'fact_limit', observedFactCount: 33 }],
  ])('returns the %s state with private no-store headers', async (_label, snapshot) => {
    mocks.readSnapshot.mockResolvedValueOnce(snapshot)
    const { GET } = await import('./route')
    const response = await GET(request as never, context)
    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
    await expect(response.json()).resolves.toEqual({ snapshot })
  })

  it('returns the same 404 for missing and foreign Sessions without exposing facts', async () => {
    mocks.readSnapshot.mockResolvedValueOnce({ kind: 'not_found' }).mockResolvedValueOnce({ kind: 'not_found' })
    const { GET } = await import('./route')
    const first = await GET(request as never, context), second = await GET(request as never, context)
    expect(first.status).toBe(404)
    expect(second.status).toBe(404)
    expect(first.headers.get('Cache-Control')).toBe('private, no-store')
    expect(await first.json()).toEqual(await second.json())
    expect(mocks.readSnapshot).toHaveBeenCalledTimes(2)
    expect(mocks.readSnapshot).toHaveBeenCalledWith(expect.anything(), { userId: 'owner-1', sessionId: 'session-1' })
  })

  it('returns a safe unavailable state for read failures and auth errors without leaking evidence', async () => {
    mocks.readSnapshot.mockResolvedValueOnce({ kind: 'unavailable' })
    const { GET } = await import('./route')
    const unavailable = await GET(request as never, context)
    expect(unavailable.status).toBe(503)
    expect(unavailable.headers.get('Cache-Control')).toBe('private, no-store')
    expect(await unavailable.json()).toEqual({ snapshot: { kind: 'unavailable' } })
    mocks.readSnapshot.mockRejectedValueOnce(new Error('PRIVATE_SNAPSHOT_PAYLOAD'))
    const failed = await GET(request as never, context)
    expect(failed.status).toBe(503)
    expect(failed.headers.get('Cache-Control')).toBe('private, no-store')
    expect(await failed.json()).toEqual({ snapshot: { kind: 'unavailable' } })
    mocks.requireAuth.mockResolvedValueOnce(Response.json({ error: 'Unauthorized' }, { status: 401 }))
    const unauthorized = await GET(request as never, context)
    expect(unauthorized.status).toBe(401)
    expect(unauthorized.headers.get('Cache-Control')).toBe('private, no-store')
    expect(mocks.readSnapshot).toHaveBeenCalledTimes(2)
  })
})
