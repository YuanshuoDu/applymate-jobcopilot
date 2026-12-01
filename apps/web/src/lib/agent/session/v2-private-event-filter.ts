import { isPrivateNativeVerificationEventType } from "./stream-redaction"

const PRIVATE_EVENT_TYPES = new Set([
  "agent.plan.reconciliation",
  "agent.plan.clarification",
  "agent.plan.objective_location_question",
  "agent.plan.denial_checkpoint",
  "agent.plan.scheduled_prepare_binding",
  "agent.plan.discovery_persona_snapshot",
  "agent.plan.discovery_persona_overflow",
  "agent.plan.root_task_history_session_authorization",
  "agent.plan.root_task_history_memory_snapshot",
  "agent.plan.root_task_history_chronology_witness",
  "agent.plan.root_task_history_search_footprint_snapshot",
])

export function isPrivateV2EventType(type: string): boolean {
  return isPrivateNativeVerificationEventType(type) || PRIVATE_EVENT_TYPES.has(type)
}
