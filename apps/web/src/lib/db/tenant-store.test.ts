import { createRequire } from 'node:module'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ executeRaw: vi.fn(), executeRawUnsafe: vi.fn(), queryRaw: vi.fn() }))
const nodeRequire = createRequire(import.meta.url)

describe('tenant store', () => {
  beforeEach(() => {
    vi.resetModules()
    mocks.executeRaw.mockReset()
    mocks.executeRawUnsafe.mockReset()
    mocks.queryRaw.mockReset()
    vi.unstubAllEnvs()
    vi.stubGlobal('require', nodeRequire)
  })

  afterEach(() => vi.unstubAllGlobals())

  it('activates a tenant inside an isolated request scope and restores the caller scope', async () => {
    const { activateTenantContext, currentTenantUserId, runWithTenantContext } = await import('./tenant-store')
    expect(currentTenantUserId()).toBeNull()
    await runWithTenantContext('request_user', async () => {
      expect(currentTenantUserId()).toBe('request_user')
      activateTenantContext('user_123')
      await Promise.resolve()
      expect(currentTenantUserId()).toBe('user_123')
    })
    expect(currentTenantUserId()).toBeNull()
  })

  it('keeps concurrent tenant request scopes isolated across async work', async () => {
    const { currentTenantUserId, runWithTenantContext } = await import('./tenant-store')
    const users = await Promise.all([
      runWithTenantContext('user_alpha', async () => {
        expect(currentTenantUserId()).toBe('user_alpha')
        await new Promise(resolve => setTimeout(resolve, 5))
        return currentTenantUserId()
      }),
      runWithTenantContext('user_beta', async () => {
        expect(currentTenantUserId()).toBe('user_beta')
        await Promise.resolve()
        return currentTenantUserId()
      }),
    ])
    expect(users).toEqual(['user_alpha', 'user_beta'])
    expect(currentTenantUserId()).toBeNull()
  })

  it('sets the tenant and candidate role inside an RLS transaction', async () => {
    vi.stubEnv('RLS_RUNTIME_MODE', 'on')
    vi.stubEnv('RLS_CANDIDATE_ROLE', 'applymate_candidate')
    const { configureTenantTransaction } = await import('./tenant-store')
    const tx = { $executeRaw: mocks.executeRaw, $executeRawUnsafe: mocks.executeRawUnsafe }
    await configureTenantTransaction(tx as never, 'user_123')
    expect(mocks.executeRaw).toHaveBeenCalledTimes(3)
    expect(mocks.executeRawUnsafe).toHaveBeenCalledWith('SET LOCAL ROLE "applymate_candidate"')
  })

  it('signs the exact database transaction only after an authenticated owner is marked', async () => {
    vi.stubEnv('RLS_RUNTIME_MODE', 'on')
    vi.stubEnv('RLS_CANDIDATE_ROLE', 'applymate_candidate')
    vi.stubEnv('RLS_TENANT_CONTEXT_KEY_ID', 'test-key')
    vi.stubEnv('RLS_TENANT_CONTEXT_SIGNING_KEY', 'ab'.repeat(32))
    mocks.queryRaw.mockResolvedValue([{
      backend_pid: 4312, transaction_id: '92751', database_name: 'applymate_ci',
      session_user: 'applymate_web', active_role: 'applymate_candidate',
    }])
    const { configureTenantTransaction, markTenantContextAuthenticated, runWithTenantContext } = await import('./tenant-store')
    const tx = { $executeRaw: mocks.executeRaw, $executeRawUnsafe: mocks.executeRawUnsafe, $queryRaw: mocks.queryRaw }

    await runWithTenantContext('user_123', async () => {
      expect(await configureTenantTransaction(tx as never, 'user_123')).toBeUndefined()
      expect(mocks.executeRaw).toHaveBeenCalledTimes(3)
      expect(mocks.queryRaw).not.toHaveBeenCalled()

      markTenantContextAuthenticated('user_123', 4)
      await configureTenantTransaction(tx as never, 'user_123')
    })

    expect(mocks.queryRaw).toHaveBeenCalledTimes(1)
    expect(mocks.executeRawUnsafe).toHaveBeenCalledTimes(2)
    const proofWrites = mocks.executeRaw.mock.calls.slice(-2)
    expect(proofWrites[0]?.[0].join('')).toContain('app.tenant_context_proof')
    expect(proofWrites[1]?.[0].join('')).toContain('app.tenant_context_signature')
    expect(proofWrites[0]?.[1]).toMatch(/applymate\.tenant-context\.v1\|test-key\|user_123\|4\|/)
    expect(proofWrites[1]?.[1]).toMatch(/^[a-f0-9]{64}$/)
  })

  it('does not inherit authentication into a different owner scope or browser fallback', async () => {
    const { activateTenantContext, isTenantContextAuthenticated, markTenantContextAuthenticated, runWithTenantContext } = await import('./tenant-store')
    await runWithTenantContext('owner-a', async () => {
      markTenantContextAuthenticated('owner-a', 3)
      expect(isTenantContextAuthenticated('owner-a')).toBe(true)
      await runWithTenantContext('owner-b', async () => {
        expect(isTenantContextAuthenticated('owner-b')).toBe(false)
      })
      activateTenantContext('owner-a')
      expect(isTenantContextAuthenticated('owner-a')).toBe(false)
    })
  })
})
