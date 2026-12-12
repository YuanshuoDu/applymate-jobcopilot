import { describe, expect, it } from "vitest"
import type { PolicyEvaluationContext, PolicyToolDescriptor, PolicySnapshot } from "@jobcopilot/agent-policy"

import { createCanonicalPolicy } from "./canonical-policy.js"

const coordinationWriteToolNames = [
  "spawn_subagent", "agent.spawn", "agent.followup",
  "send_message", "agent.send", "wait_subagents", "agent.wait",
  "interrupt_subagent", "agent.interrupt", "close_subagent", "agent.close", "agent.ask_user", "agent.review_sponsorship",
] as const
const coordinationReadToolNames = ["list_subagents", "agent.list"] as const
const planningTool: PolicyToolDescriptor = {
  name: "agent.plan", version: "1", risk: "internal_write", domain: "coordination",
  capabilities: ["coordination"], requiredCapabilities: ["coordination", "canManageChildren"],
}
const scoutRetirementTool: PolicyToolDescriptor = { ...planningTool, name: "agent.retire_superseded_scout" }
const tailoringTool: PolicyToolDescriptor = { ...planningTool, name: "agent.tailor" }

function coordinationTool(name: string, risk: "read" | "internal_write"): PolicyToolDescriptor {
  return {
    name, version: "1", risk, domain: "coordination",
    capabilities: risk === "read" ? ["read", "coordination"] : ["coordination"],
    requiredCapabilities: ["canManageChildren"],
  }
}
const readTool: PolicyToolDescriptor = { name: "jobs.search", version: "1", risk: "read", domain: "jobs", capabilities: ["read"], requiredCapabilities: [] }
const writeTool: PolicyToolDescriptor = { name: "application.submit", version: "1", risk: "external_write", domain: "application", capabilities: ["external_write"], requiredCapabilities: [] }

function context(tool: PolicyToolDescriptor, capabilities = ["read", "canManageChildren"]): PolicyEvaluationContext {
  return {
    scope: { userId: "user-1" }, sessionId: "session-1", turnId: "turn-1", stepId: "step-1", toolCallId: "call-1", actorRole: "orchestrator", capabilities, tool, input: {},
  }
}

describe("canonical root policy", () => {
  it("allows every gated canonical and legacy coordination name", () => {
    const policy = createCanonicalPolicy({}, true)
    for (const name of coordinationWriteToolNames) {
      expect(policy.evaluate(context(coordinationTool(name, "internal_write")))).toMatchObject({ outcome: "allow", reasonCode: "server_coordination_gate" })
    }
    for (const name of coordinationReadToolNames) {
      expect(policy.evaluate(context(coordinationTool(name, "read")))).toMatchObject({ outcome: "allow", reasonCode: "server_coordination_read_gate" })
    }
    expect(policy.evaluate(context(readTool))).toMatchObject({ outcome: "allow", reasonCode: "safe_read_baseline" })
  })

  it("denies non-coordination writes under the fallback", () => {
    expect(createCanonicalPolicy({}, true).evaluate(context(writeTool))).toMatchObject({ outcome: "deny" })
  })

  it("allows planning and steering keep only when both server gates are enabled", () => {
    const policy = createCanonicalPolicy({}, true, true)
    expect(policy.evaluate(context(planningTool, ["coordination", "canManageChildren"]))).toMatchObject({ outcome: "allow", reasonCode: "server_task_graph_planning_gate" })
    expect(policy.evaluate(context(tailoringTool, ["coordination", "canManageChildren"]))).toMatchObject({ outcome: "allow", reasonCode: "server_task_graph_planning_gate" })
    expect(policy.evaluate(context({ ...planningTool, name: "agent.reconcile" }, ["coordination", "canManageChildren"]))).toMatchObject({ outcome: "allow", reasonCode: "server_task_graph_planning_gate" })
    for (const policyWithoutBothGates of [createCanonicalPolicy({}, false, true), createCanonicalPolicy({}, true, false)]) {
      expect(policyWithoutBothGates.evaluate(context(planningTool, ["coordination", "canManageChildren"]))).toMatchObject({ outcome: "deny" })
      expect(policyWithoutBothGates.evaluate(context(tailoringTool, ["coordination", "canManageChildren"]))).toMatchObject({ outcome: "deny" })
    }
  })

  it("allows only the exact Scout retirement action when all typed server gates are enabled", () => {
    const enabled = createCanonicalPolicy({}, true, true, true)
    expect(enabled.evaluate(context(scoutRetirementTool, ["coordination", "canManageChildren"])))
      .toMatchObject({ outcome: "allow", reasonCode: "server_task_graph_scout_retirement_gate" })
    for (const disabled of [createCanonicalPolicy({}, true, true), createCanonicalPolicy({}, true, false, true),
      createCanonicalPolicy({}, false, true, true)]) {
      expect(disabled.evaluate(context(scoutRetirementTool, ["coordination", "canManageChildren"]))).toMatchObject({ outcome: "deny" })
    }
    expect(enabled.evaluate(context({ ...scoutRetirementTool, name: "agent.retire_other_scout" }, ["coordination", "canManageChildren"])))
      .toMatchObject({ outcome: "deny" })
    expect(enabled.evaluate(context(scoutRetirementTool, ["canManageChildren"]))).toMatchObject({ outcome: "deny" })
  })

  it("preserves an explicit policy denial and does not fallback over it", () => {
    const explicit: PolicySnapshot = { version: "policy.v1", rules: [{ id: "deny-coordination", roles: ["orchestrator"], domains: ["coordination"], outcome: "deny", reasonCode: "explicit_deny", reason: "Coordination is disabled by policy" }] }
    const policy = createCanonicalPolicy(explicit, true, true, true)
    expect(policy.evaluate(context(coordinationTool("agent.spawn", "internal_write")))).toMatchObject({ outcome: "deny", reasonCode: "explicit_deny" })
    expect(policy.evaluate(context(coordinationTool("agent.list", "read")))).toMatchObject({ outcome: "deny", reasonCode: "explicit_deny" })
    expect(policy.evaluate(context(scoutRetirementTool, ["coordination", "canManageChildren"]))).toMatchObject({ outcome: "deny", reasonCode: "explicit_deny" })
  })

  it("preserves an explicit agent.plan denial when both server gates are enabled", () => {
    const explicit: PolicySnapshot = { version: "policy.v1", rules: [{ id: "deny-plan", roles: ["orchestrator"], tools: ["agent.plan"], outcome: "deny", reasonCode: "explicit_deny", reason: "Planning is disabled by policy" }] }
    const policy = createCanonicalPolicy(explicit, true, true)
    expect(policy.evaluate(context(planningTool, ["coordination", "canManageChildren"]))).toMatchObject({ outcome: "deny", reasonCode: "explicit_deny" })
    const explicitTailor: PolicySnapshot = { version: "policy.v1", rules: [{ id: "deny-tailor", roles: ["orchestrator"], tools: ["agent.tailor"], outcome: "deny", reasonCode: "explicit_deny", reason: "Tailoring is disabled by policy" }] }
    expect(createCanonicalPolicy(explicitTailor, true, true).evaluate(context(tailoringTool, ["coordination", "canManageChildren"])))
      .toMatchObject({ outcome: "deny", reasonCode: "explicit_deny" })
  })

  it("keeps coordination writes denied when the server gate is off", () => {
    const policy = createCanonicalPolicy({}, false)
    for (const name of coordinationWriteToolNames) {
      expect(policy.evaluate(context(coordinationTool(name, "internal_write")))).toMatchObject({ outcome: "deny", reasonCode: "missing_policy" })
    }
  })

  it("fails closed for a present but malformed snapshot instead of falling back", () => {
    expect(() => createCanonicalPolicy({ version: "policy.v1" }, true)).toThrow()
    expect(() => createCanonicalPolicy({ rules: [] }, true)).toThrow()
    expect(() => createCanonicalPolicy({ version: "policy.v1", rules: "invalid" }, true)).toThrow()
  })

  it("treats existing runtime metadata as missing policy without granting it authority", () => {
    for (const metadata of [{ capabilities: ["read"] }, { role: "orchestrator" }]) {
      expect(createCanonicalPolicy(metadata, true).evaluate(context(coordinationTool("agent.spawn", "internal_write")))).toMatchObject({ outcome: "allow" })
      expect(createCanonicalPolicy(metadata, false).evaluate(context(coordinationTool("agent.spawn", "internal_write")))).toMatchObject({ outcome: "deny", reasonCode: "missing_policy" })
    }
  })
})
