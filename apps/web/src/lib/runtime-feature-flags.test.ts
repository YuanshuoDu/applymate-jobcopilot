import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  findUser: vi.fn(), findFlag: vi.fn(), rls: vi.fn(() => false), tenantUser: vi.fn((): string | null => null), authenticated: vi.fn(() => false),
  transaction: vi.fn(), findTenantUser: vi.fn(), queryRaw: vi.fn(),
}))

vi.mock('@/lib/db', () => ({
  db: {
    user: { findUnique: mocks.findUser },
    platformFeatureFlag: { findUnique: mocks.findFlag },
    $transaction: mocks.transaction,
  },
}))
vi.mock('@/lib/db/tenant-store', () => ({
  tenantRlsEnabled: mocks.rls,
  currentTenantUserId: mocks.tenantUser,
  isTenantContextAuthenticated: mocks.authenticated,
}))

import { isRuntimeAgentHarnessFeatureEnabled, isRuntimeFeatureEnabled } from './runtime-feature-flags'

describe('Web runtime feature flags', () => {
  beforeEach(() => {
    mocks.findUser.mockReset()
    mocks.findFlag.mockReset()
    mocks.rls.mockReset().mockReturnValue(false)
    mocks.tenantUser.mockReset().mockReturnValue(null)
    mocks.authenticated.mockReset().mockReturnValue(false)
    mocks.findTenantUser.mockReset().mockResolvedValue({ id: 'user-1', plan: 'pro' })
    mocks.queryRaw.mockReset()
    mocks.transaction.mockReset().mockImplementation(async (callback: unknown) => {
      if (typeof callback !== 'function') throw new Error('transaction callback missing')
      return await (callback as (tx: unknown) => Promise<unknown>)({
        user: { findUnique: mocks.findTenantUser },
        $queryRaw: mocks.queryRaw,
      })
    })
    mocks.findUser.mockResolvedValue({ plan: 'pro' })
  })

  it('blocks an active disabled unattended-apply control', async () => {
    mocks.findFlag.mockResolvedValue({
      enabled: false,
      rolloutPercent: 100,
      targetPlans: [],
      targetUserIds: [],
      status: 'active',
      rollbackAt: null,
    })

    await expect(isRuntimeFeatureEnabled('unattended_apply', 'user-1', 'production')).resolves.toBe(false)
  })

  it('keeps missing V2 controls on the safe default', async () => {
    mocks.findFlag.mockResolvedValue(null)

    await expect(isRuntimeAgentHarnessFeatureEnabled('AGENT_CHAT_LOOP_V2', 'user-1', 'staging')).resolves.toBe(false)
  })

  it('keeps interactive task graph discovery disabled unless an active server override enables it', async () => {
    mocks.findFlag.mockResolvedValue(null)
    await expect(isRuntimeAgentHarnessFeatureEnabled('AGENT_INTERACTIVE_DISCOVERY_TASK_GRAPH', 'user-1', 'production')).resolves.toBe(false)

    mocks.findFlag.mockResolvedValue({
      enabled: true,
      rolloutPercent: 100,
      targetPlans: [],
      targetUserIds: [],
      status: 'active',
      rollbackAt: null,
    })
    await expect(isRuntimeAgentHarnessFeatureEnabled('AGENT_INTERACTIVE_DISCOVERY_TASK_GRAPH', 'user-1', 'production')).resolves.toBe(true)
  })

  it('uses the shared resolver for an active V2 override', async () => {
    mocks.findFlag.mockResolvedValue({
      enabled: true,
      rolloutPercent: 100,
      targetPlans: [],
      targetUserIds: [],
      status: 'active',
      rollbackAt: null,
    })

    await expect(isRuntimeAgentHarnessFeatureEnabled('AGENT_PROTOCOL_V2_DUAL_WRITE', 'user-1', 'staging')).resolves.toBe(true)
  })

  it('fails closed when the V2 flag table is unavailable', async () => {
    mocks.findFlag.mockRejectedValue({ code: 'P2021' })

    await expect(isRuntimeAgentHarnessFeatureEnabled('AGENT_BROWSER_TOOL_V2', 'user-1', 'production')).resolves.toBe(false)
  })

  it('uses the authenticated tenant transaction projection in RLS mode', async () => {
    mocks.rls.mockReturnValue(true)
    mocks.tenantUser.mockReturnValue('user-1')
    mocks.authenticated.mockReturnValue(true)
    mocks.queryRaw.mockResolvedValue([{
      enabled: true, rollout_percent: 100, has_target_plans: false, matches_current_plan: false,
      targets_current_user: false, rollback_at: null,
    }])

    await expect(isRuntimeAgentHarnessFeatureEnabled('AGENT_BROWSER_TOOL_V2', 'user-1', 'production')).resolves.toBe(true)
    expect(mocks.transaction).toHaveBeenCalledTimes(1)
    expect(mocks.findTenantUser).toHaveBeenCalledWith({ where: { id: 'user-1' }, select: { id: true, plan: true } })
    expect(mocks.queryRaw).toHaveBeenCalledTimes(1)
    expect(mocks.findFlag).not.toHaveBeenCalled()
    expect(mocks.findUser).not.toHaveBeenCalled()
  })

  it('preserves the shared default when no active flag is projected', async () => {
    mocks.rls.mockReturnValue(true)
    mocks.tenantUser.mockReturnValue('user-1')
    mocks.authenticated.mockReturnValue(true)
    mocks.queryRaw.mockResolvedValue([])

    await expect(isRuntimeFeatureEnabled('worker_discovery', 'user-1', 'production')).resolves.toBe(true)
    await expect(isRuntimeAgentHarnessFeatureEnabled('AGENT_BROWSER_TOOL_V2', 'user-1', 'production')).resolves.toBe(false)
    expect(mocks.findFlag).not.toHaveBeenCalled()
  })

  it('fails closed for missing or mismatched authenticated tenant context', async () => {
    mocks.rls.mockReturnValue(true)
    mocks.tenantUser.mockReturnValue('user-1')
    mocks.authenticated.mockReturnValue(false)
    await expect(isRuntimeFeatureEnabled('unattended_apply', 'user-1', 'production')).resolves.toBe(false)
    expect(mocks.transaction).not.toHaveBeenCalled()

    mocks.tenantUser.mockReturnValue('other-user')
    await expect(isRuntimeFeatureEnabled('unattended_apply', 'user-1', 'production')).resolves.toBe(false)
    expect(mocks.transaction).not.toHaveBeenCalled()
    expect(mocks.findFlag).not.toHaveBeenCalled()

    mocks.tenantUser.mockReturnValue(null)
    await expect(isRuntimeFeatureEnabled('unattended_apply', 'user-1', 'production')).resolves.toBe(false)
    expect(mocks.transaction).not.toHaveBeenCalled()
  })

  it('fails closed when the restricted decision capability is unavailable or malformed', async () => {
    mocks.rls.mockReturnValue(true)
    mocks.tenantUser.mockReturnValue('user-1')
    mocks.authenticated.mockReturnValue(true)
    mocks.queryRaw.mockRejectedValue(new Error('permission denied'))
    await expect(isRuntimeFeatureEnabled('unattended_apply', 'user-1', 'production')).resolves.toBe(false)

    mocks.queryRaw.mockResolvedValue([{ enabled: true, rollout_percent: 101, has_target_plans: false,
      matches_current_plan: false, targets_current_user: false, rollback_at: null }])
    await expect(isRuntimeAgentHarnessFeatureEnabled('AGENT_BROWSER_TOOL_V2', 'user-1', 'production')).resolves.toBe(false)
    expect(mocks.findFlag).not.toHaveBeenCalled()
  })

  it('preserves exact plan and user targeting from the closed decision projection', async () => {
    mocks.rls.mockReturnValue(true)
    mocks.tenantUser.mockReturnValue('user-1')
    mocks.authenticated.mockReturnValue(true)
    mocks.queryRaw.mockResolvedValue([{
      enabled: true, rollout_percent: 100, has_target_plans: true, matches_current_plan: false,
      targets_current_user: false, rollback_at: null,
    }])
    await expect(isRuntimeFeatureEnabled('unattended_apply', 'user-1', 'production')).resolves.toBe(false)

    mocks.queryRaw.mockResolvedValue([{
      enabled: true, rollout_percent: 0, has_target_plans: true, matches_current_plan: false,
      targets_current_user: true, rollback_at: null,
    }])
    await expect(isRuntimeFeatureEnabled('unattended_apply', 'user-1', 'production')).resolves.toBe(true)
  })
})
