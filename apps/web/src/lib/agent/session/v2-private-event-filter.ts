import { OBJECTIVE_VERIFIED_SHORTLIST_EVENT_TYPE } from "@jobcopilot/agent-protocol"

import { isPrivateNativeVerificationEventType } from "./stream-redaction"

const PRIVATE_EVENT_TYPES = new Set([
  OBJECTIVE_VERIFIED_SHORTLIST_EVENT_TYPE,
  "agent.root_budget_terminal_results.bound.v1",
  "agent.plan.reconciliation",
  "agent.plan.clarification",
  "agent.plan.objective_location_question",
  "agent.plan.denial_checkpoint",
  "agent.plan.scheduled_prepare_binding",
  "agent.plan.discovery_persona_snapshot",
  "agent.plan.discovery_persona_overflow",
  "agent.plan.objective_planning_persona_snapshot",
  "agent.plan.objective_planning_persona_overflow",
  "agent.plan.root_task_history_session_authorization",
  "agent.plan.root_task_history_memory_snapshot",
  "agent.plan.root_task_history_chronology_witness",
  "agent.plan.root_task_history_search_footprint_snapshot",
  "agent.plan.provider_result_unknown_receipt",
])

export function isPrivateV2EventType(type: string): boolean {
  return isPrivateNativeVerificationEventType(type) || PRIVATE_EVENT_TYPES.has(type)
}
