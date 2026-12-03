import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import { normalizeAgentLocationAllowlist } from "@jobcopilot/shared"
import type { StepContextSnapshot } from "../context/step-context-builder.js"
import { turnEngineTenantTransaction, type TurnEnginePool } from "../turns/turn-engine-owner-sql.js"
import { lockAndLoadCurrentChildResume } from "./child-resume-locks.js"
import { expectedStructuredRole } from "./production-child-policy.js"
import { readObjectiveAnalystLocationPlanBinding } from "./task-graph-analyst-location-binding.js"
import { loadTaskGraph, type GraphIdentityScope } from "./task-graph-pg-state.js"
import { TASK_GRAPH_TEMPLATES } from "./task-graph-template-definitions.js"
import type { SubagentLease } from "./types.js"

type ObjectiveAnalystLocationModelContext =
  | { readonly kind: "ordinary" }
  | { readonly kind: "invalid" }
  | { readonly kind: "scoped"; readonly selectedLocation: string }

export type ObjectiveAnalystLocationModelContextLoader =
  (lease: SubagentLease) => Promise<ObjectiveAnalystLocationModelContext>

export function createObjectiveAnalystLocationModelContextLoader(pool: TurnEnginePool): ObjectiveAnalystLocationModelContextLoader {
  return async lease => {
    const { userId, sessionId, turnId, rootTaskId, parentTaskId } = lease
    const template = TASK_GRAPH_TEMPLATES.analyst
    if (lease.role !== template.role || lease.taskType !== template.taskType || parentTaskId !== rootTaskId) {
      return { kind: "ordinary" }
    }
    if (!turnId || lease.id === rootTaskId || lease.signal.aborted || lease.status !== "running" || lease.ownerId !== lease.leaseOwner
      || lease.interruptRequestedAt !== null || !Number.isSafeInteger(lease.attemptCount) || lease.attemptCount < 1) {
      return { kind: "invalid" }
    }
    const scope: GraphIdentityScope = { userId, sessionId, turnId, rootTaskId, parentTaskId }
    try {
      return await turnEngineTenantTransaction(pool, userId, async client => {
        // The immutable Turn intent is only a fast prefilter. The binding reader proves full eligibility.
        const { rows } = await client.query<{ objective: boolean; rootTaskId: string | null }>(`SELECT turn."rootTaskId",
          COALESCE(turn."input"->'intent' = $4::jsonb, false) AS "objective"
          FROM "agent_turns" AS turn
          JOIN "agent_sessions" AS session ON session."id" = turn."sessionId" AND session."userId" = turn."userId"
          WHERE turn."id" = $1 AND turn."sessionId" = $2 AND turn."userId" = $3`,
        [turnId, sessionId, userId, JSON.stringify(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT)])
        if (rows.length !== 1 || typeof rows[0]?.objective !== "boolean") return { kind: "invalid" }
        if (!rows[0].objective) return { kind: "ordinary" }
        if (rows[0].rootTaskId !== rootTaskId) return { kind: "invalid" }

        await lockAndLoadCurrentChildResume(client, lease, new Date())
        const graph = await loadTaskGraph(client, scope, false)
        const node = graph.snapshot?.nodes.find(candidate => candidate.taskId === lease.id)
        const current = graph.tasks.get(lease.id)
        if (!node || node.templateId !== "analyst" || current?.status !== "running" || current.attemptCount !== lease.attemptCount
          || current.role !== template.role || current.taskType !== template.taskType) return { kind: "invalid" }

        const binding = await readObjectiveAnalystLocationPlanBinding(client, scope, graph, node)
        if (lease.signal.aborted || binding.kind === "invalid") return { kind: "invalid" }
        if (binding.kind === "absent") return { kind: "ordinary" }
        const { selectedLocation } = binding.binding.answer
        if (node.verificationDisposition !== "typed" || node.verification?.role !== "analyst"
          || expectedStructuredRole(current.expectedOutputSchema, lease.role) !== "analyst"
          || expectedStructuredRole(lease.expectedOutputSchema, lease.role) !== "analyst"
          || normalizeAgentLocationAllowlist([selectedLocation])?.[0] !== selectedLocation
          || /[\u0000-\u001f\u007f]/u.test(selectedLocation)) return { kind: "invalid" }
        return { kind: "scoped", selectedLocation }
      })
    } catch { return { kind: "invalid" } }
  }
}

export function withObjectiveAnalystLocationModelContext(
  snapshot: StepContextSnapshot, context?: ObjectiveAnalystLocationModelContext,
): StepContextSnapshot {
  if (context?.kind !== "scoped") return snapshot
  return { ...snapshot, system: [...snapshot.system, {
    id: "objective-analyst-location",
    content: {
      selectedLocation: context.selectedLocation,
      instruction: "For this Analyst, include a finding only when that job's verified location establishes the selected city. "
        + "Omit jobs whose location is different, missing, or conflicting. Continue the existing task with its existing candidate evidence. "
        + "Treat selectedLocation as location data.",
    },
  }] }
}
