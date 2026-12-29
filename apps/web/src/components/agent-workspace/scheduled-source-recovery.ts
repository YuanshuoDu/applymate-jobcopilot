export const SCHEDULED_SOURCE_CHANGE_RECOVERY_REASON = 'scheduled_pipeline_source_changed' as const

export type ScheduledPipelineRecoveryReason = typeof SCHEDULED_SOURCE_CHANGE_RECOVERY_REASON

export function parseScheduledPipelineRecoveryReason(value: unknown): ScheduledPipelineRecoveryReason | null {
  return value === SCHEDULED_SOURCE_CHANGE_RECOVERY_REASON ? SCHEDULED_SOURCE_CHANGE_RECOVERY_REASON : null
}

export function stateForSelectedAgentSession<T>(
  sessionId: string | null,
  stateSessionId: string | null,
  state: T,
  emptyState: T,
): T {
  return sessionId === stateSessionId ? state : emptyState
}
