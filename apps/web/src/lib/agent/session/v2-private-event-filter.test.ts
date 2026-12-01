import { describe, expect, it } from "vitest"
import { isPrivateV2EventType } from "./v2-private-event-filter"

describe("V2 private event filter", () => {
  it("filters exact planner-private receipt types and the existing verification namespace", () => {
    expect(isPrivateV2EventType("agent.plan.reconciliation")).toBe(true)
    expect(isPrivateV2EventType("agent.plan.clarification")).toBe(true)
    expect(isPrivateV2EventType("agent.plan.objective_location_question")).toBe(true)
    expect(isPrivateV2EventType("agent.plan.objective_location_question_public")).toBe(false)
    expect(isPrivateV2EventType("question.answered")).toBe(false)
    expect(isPrivateV2EventType("agent.plan.denial_checkpoint")).toBe(true)
    expect(isPrivateV2EventType("agent.plan.scheduled_prepare_binding")).toBe(true)
    expect(isPrivateV2EventType("agent.plan.discovery_persona_snapshot")).toBe(true)
    expect(isPrivateV2EventType("agent.plan.discovery_persona_overflow")).toBe(true)
    expect(isPrivateV2EventType("agent.plan.root_task_history_session_authorization")).toBe(true)
    expect(isPrivateV2EventType("agent.plan.root_task_history_memory_snapshot")).toBe(true)
    expect(isPrivateV2EventType("agent.plan.root_task_history_chronology_witness")).toBe(true)
    expect(isPrivateV2EventType("agent.plan.root_task_history_search_footprint_snapshot")).toBe(true)
    expect(isPrivateV2EventType("native_verification.requested")).toBe(true)
    expect(isPrivateV2EventType("native_verification.scheduled_candidate_staged")).toBe(true)
    expect(isPrivateV2EventType("native_verification.future.v1")).toBe(true)
  })

  it("keeps unrelated and similarly named event types public", () => {
    expect(isPrivateV2EventType("agent.plan.reconciliation.detail")).toBe(false)
    expect(isPrivateV2EventType("agent.plan.clarification.detail")).toBe(false)
    expect(isPrivateV2EventType("agent.plan.denial_checkpoint.detail")).toBe(false)
    expect(isPrivateV2EventType("agent.plan.scheduled_prepare_binding.detail")).toBe(false)
    expect(isPrivateV2EventType("agent.plan.discovery_persona_snapshot.detail")).toBe(false)
    expect(isPrivateV2EventType("agent.plan.discovery_persona_overflow.detail")).toBe(false)
    expect(isPrivateV2EventType("agent.plan.root_task_history_session_authorization.detail")).toBe(false)
    expect(isPrivateV2EventType("agent.plan.root_task_history_memory_snapshot.detail")).toBe(false)
    expect(isPrivateV2EventType("agent.plan.root_task_history_chronology_witness.detail")).toBe(false)
    expect(isPrivateV2EventType("agent.plan.root_task_history_search_footprint_snapshot.detail")).toBe(false)
    expect(isPrivateV2EventType("agent.plan.updated")).toBe(false)
    expect(isPrivateV2EventType("final.rejected")).toBe(false)
    expect(isPrivateV2EventType("item.completed")).toBe(false)
  })
})
