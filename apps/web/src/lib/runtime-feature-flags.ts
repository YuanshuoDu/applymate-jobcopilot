import {
  evaluateAgentHarnessFeature,
  evaluateManagedFeature,
  platformEnvironment,
  type AgentHarnessFeatureKey,
  type ManagedFeatureKey,
  type ManagedFeatureOverride,
  type PlatformEnvironment,
} from '@jobcopilot/shared/feature-flags'
import { db } from '@/lib/db'
import { currentTenantUserId, isTenantContextAuthenticated, tenantRlsEnabled } from '@/lib/db/tenant-store'

type FlagDecisionRow = Readonly<{
  enabled: unknown
  rollout_percent: unknown
  has_target_plans: unknown
  matches_current_plan: unknown
  targets_current_user: unknown
  rollback_at: unknown
}>
type FlagContext = Readonly<{ plan: string | null; flag: ManagedFeatureOverride | null }>

export async function isRuntimeFeatureEnabled(
  key: ManagedFeatureKey,
  userId: string,
  environment: PlatformEnvironment = platformEnvironment(process.env),
): Promise<boolean> {
  if (tenantRlsEnabled()) {
    const context = await readRlsFlagContext(key, userId, environment)
    return context ? evaluateManagedFeature(key, { environment, userId, ...context }) : false
  }
  try {
    const [user, flag] = await Promise.all([
      db.user.findUnique({ where: { id: userId }, select: { plan: true } }),
      db.platformFeatureFlag.findUnique({
        where: { key_environment: { key, environment } },
        select: { enabled: true, rolloutPercent: true, targetPlans: true, targetUserIds: true, status: true, rollbackAt: true },
      }),
    ])
    return evaluateManagedFeature(key, {
      environment,
      userId,
      plan: user?.plan ?? null,
      flag,
    })
  } catch (error) {
    if (isMissingFeatureFlagTable(error)) {
      return evaluateManagedFeature(key, { environment, userId, plan: null, flag: null })
    }
    throw error
  }
}

export async function isRuntimeAgentHarnessFeatureEnabled(
  key: AgentHarnessFeatureKey,
  userId: string,
  environment: PlatformEnvironment = platformEnvironment(process.env),
): Promise<boolean> {
  if (tenantRlsEnabled()) {
    const context = await readRlsFlagContext(key, userId, environment)
    return context ? evaluateAgentHarnessFeature(key, { environment, userId, ...context }) : false
  }
  try {
    const [user, flag] = await Promise.all([
      db.user.findUnique({ where: { id: userId }, select: { plan: true } }),
      db.platformFeatureFlag.findUnique({
        where: { key_environment: { key, environment } },
        select: { enabled: true, rolloutPercent: true, targetPlans: true, targetUserIds: true, status: true, rollbackAt: true },
      }),
    ])
    return evaluateAgentHarnessFeature(key, {
      environment,
      userId,
      plan: user?.plan ?? null,
      flag,
    })
  } catch (error) {
    if (isMissingFeatureFlagTable(error)) {
      return evaluateAgentHarnessFeature(key, { environment, userId, plan: null, flag: null })
    }
    throw error
  }
}

async function readRlsFlagContext(
  key: string,
  userId: string,
  environment: PlatformEnvironment,
): Promise<FlagContext | null> {
  if (currentTenantUserId() !== userId || !isTenantContextAuthenticated(userId)) return null
  try {
    return await db.$transaction(async (tx) => {
      const user = await tx.user.findUnique({ where: { id: userId }, select: { id: true, plan: true } })
      if (!user || user.id !== userId) return null
      const rows = await tx.$queryRaw<FlagDecisionRow[]>`
        SELECT enabled, rollout_percent, has_target_plans, matches_current_plan,
          targets_current_user, rollback_at
        FROM app_private.app_read_runtime_feature_flag_decision(${key}, ${environment}, ${user.plan})
      `
      if (rows.length === 0) return { plan: user.plan, flag: null }
      if (rows.length !== 1) return null
      const row = rows[0]
      if (!row || typeof row.enabled !== 'boolean'
        || !Number.isSafeInteger(row.rollout_percent) || (row.rollout_percent as number) < 0 || (row.rollout_percent as number) > 100
        || typeof row.has_target_plans !== 'boolean' || typeof row.matches_current_plan !== 'boolean'
        || typeof row.targets_current_user !== 'boolean' || !validRollbackAt(row.rollback_at)
        || (row.matches_current_plan && user.plan === null)) return null
      const excludedPlan = '__not_current_plan__'
      const targetPlans = row.has_target_plans
        ? [row.matches_current_plan ? user.plan! : excludedPlan]
        : []
      const flag: ManagedFeatureOverride = {
        enabled: row.enabled,
        rolloutPercent: row.rollout_percent as number,
        targetPlans,
        targetUserIds: row.targets_current_user ? [userId] : [],
        status: 'active',
        rollbackAt: row.rollback_at,
      }
      return { plan: user.plan, flag }
    })
  } catch {
    return null
  }
}

function validRollbackAt(value: unknown): value is Date | string | null {
  if (value === null) return true
  if (value instanceof Date) return Number.isFinite(value.getTime())
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
}

function isMissingFeatureFlagTable(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2021'
}
