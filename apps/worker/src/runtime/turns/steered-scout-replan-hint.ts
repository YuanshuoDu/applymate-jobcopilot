import { createHmac, randomBytes } from "node:crypto"
import type { ModelMessage } from "@jobcopilot/agent-model"
import type { TSchema } from "@sinclair/typebox"
import { Value } from "@sinclair/typebox/value"
import type { StepContext } from "../context/step-context-builder.js"
import { TASK_GRAPH_LIMITS } from "../planning/task-graph.js"
import { TASK_GRAPH_VERIFICATION_SCHEMA_VERSION } from "../planning/task-graph-verification.js"
import type { TaskGraphCurrentNode } from "../subagents/task-graph-command-port.js"
import type { GraphIdentityScope, LoadedGraph } from "../subagents/task-graph-pg-state.js"
import { canonicalTaskGraphJson, type StoredTaskGraphNode } from "../subagents/task-graph-snapshot.js"
import type { GateReport } from "./task-graph-terminal-assessment.js"

export const STEERED_SCOUT_REPLAN_HINT = Symbol("steered-scout-replan")
export const STEERED_SCOUT_REPLAN_SEED = "completion-recovery:steered-scout-replan"
export type SteeredScoutReplanHint = Readonly<{ graphRevision: number; scoutOrdinal: number; seal: string }>
type Scope = Pick<GraphIdentityScope, "userId" | "sessionId" | "turnId" | "rootTaskId">
type EvidenceNode = Pick<TaskGraphCurrentNode, "key" | "taskId" | "templateId" | "dependsOn" | "verification" | "repairOf">
type EvidenceReport = Pick<GateReport, "status" | "reasonCode" | "criteria" | "digest" | "resultDigest">
export type SteeredScoutVisibleNode = TaskGraphCurrentNode & Readonly<{ hasNative: boolean }>
const HEX_DIGEST = /^[a-f0-9]{64}$/
const SAFE_NODE_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/
const sealKey = randomBytes(32)

function nodeEvidence(node: EvidenceNode, status: string, report: EvidenceReport | undefined) {
  return [node.key, node.taskId, node.templateId, node.dependsOn, node.verification ?? null, node.repairOf ?? null, status, report?.status ?? null,
    report?.reasonCode ?? null, report?.digest ?? null, report?.resultDigest ?? null,
    report?.criteria.map(criterion => [criterion.criterionId, criterion.status, criterion.reasonCode]) ?? null]
}

function seal(scope: Scope, revision: number, checkpoint: bigint, ordinal: number,
  evidence: readonly ReturnType<typeof nodeEvidence>[]): string {
  // Only an opaque seal crosses the transient recovery context; its identity and proof stay in the owner-read graph.
  return createHmac("sha256", sealKey).update(canonicalTaskGraphJson([
    scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId, revision, checkpoint.toString(), ordinal, evidence,
  ])).digest("hex")
}

function passedScout(report: EvidenceReport | undefined): boolean {
  return report?.status === "passed" && report.reasonCode === "criteria_met"
    && typeof report.digest === "string" && HEX_DIGEST.test(report.digest)
    && typeof report.resultDigest === "string" && HEX_DIGEST.test(report.resultDigest)
}

export function makeSteeredScoutReplanHint(scope: Scope, loaded: LoadedGraph, checkpoint: bigint,
  scout: StoredTaskGraphNode, reports: ReadonlyMap<string, GateReport>): SteeredScoutReplanHint | undefined {
  const nodes = loaded.snapshot?.nodes, graphRevision = loaded.item?.revision
  if (!nodes || nodes.length > TASK_GRAPH_LIMITS.maxPersistedNodes || loaded.discoveryTurnEligibility !== "ordinary"
    || loaded.rootTaskId !== scope.rootTaskId || !graphRevision || !Number.isSafeInteger(graphRevision)
    || graphRevision < 1 || loaded.state?.revision !== graphRevision
    || checkpoint <= 0n || !passedScout(reports.get(scout.taskId))) return undefined
  const scoutOrdinal = nodes.indexOf(scout) + 1
  if (!scoutOrdinal || !SAFE_NODE_KEY.test(scout.key) || scout.key.length > TASK_GRAPH_LIMITS.maxKeyLength
    || loaded.tasks.get(scout.taskId)?.status !== "completed") return undefined
  const evidence = nodes.map(node => nodeEvidence(node, loaded.tasks.get(node.taskId)?.status ?? "", reports.get(node.taskId)))
  return { graphRevision, scoutOrdinal, seal: seal(scope, graphRevision, checkpoint, scoutOrdinal, evidence) }
}

export function readSteeredScoutReplanHint(value: unknown): SteeredScoutReplanHint | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const prototype = Object.getPrototypeOf(value)
  if ((prototype !== Object.prototype && prototype !== null) || Reflect.ownKeys(value).length !== 3) return undefined
  const fields = Object.getOwnPropertyDescriptors(value)
  const graphRevision: unknown = fields.graphRevision?.value, scoutOrdinal: unknown = fields.scoutOrdinal?.value, seal: unknown = fields.seal?.value
  if (typeof graphRevision !== "number" || !Number.isSafeInteger(graphRevision) || graphRevision < 1
    || typeof scoutOrdinal !== "number" || !Number.isSafeInteger(scoutOrdinal) || scoutOrdinal < 1
    || scoutOrdinal > TASK_GRAPH_LIMITS.maxPersistedNodes || typeof seal !== "string" || !HEX_DIGEST.test(seal)) return undefined
  return { graphRevision, scoutOrdinal, seal }
}

export function isSteeredScoutReplanBlock(block: StepContext["blocks"][number]): boolean {
  return block.id === `system:${STEERED_SCOUT_REPLAN_SEED}`
}

function visibleReport(node: SteeredScoutVisibleNode): EvidenceReport | undefined {
  const report = node.verificationReport
  return report && { ...report, digest: report.evidenceDigest }
}

function admitsAnalyst(tools: readonly unknown[], graphRevision: number, scoutKey: string): boolean {
  const [tool, duplicate] = tools.filter(tool => tool && typeof tool === "object"
    && Object.getOwnPropertyDescriptor(tool, "name")?.value === "agent.plan")
  if (!tool || duplicate) return false
  const schema: unknown = Object.getOwnPropertyDescriptor(tool, "inputSchema")?.value
  if (!schema || typeof schema !== "object") return false
  // Check that the already-visible contract admits an ordinary typed Analyst; no proposal is sent.
  return Value.Check(schema as TSchema, { expectedRevision: graphRevision, nodes: [{
    key: "analyst", templateId: "analyst", dependsOn: [scoutKey], goal: "Analyze current Scout evidence",
    successCriteria: ["Verify current findings"], verification: {
      schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "analyst",
      criteria: [{ id: "scout-membership", check: { kind: "findings_from_scout_dependency", dependencyNodeKey: scoutKey } }],
    },
  }] })
}

export function buildSteeredScoutReplanInstruction(context: StepContext, userId: string, rootTaskId: string,
  nodes: readonly SteeredScoutVisibleNode[], tools: readonly unknown[], ordinaryRemaining: number): ModelMessage | null {
  if (ordinaryRemaining < 1 || context.hasUnresolvedConsumedSteer || nodes.length > TASK_GRAPH_LIMITS.maxPersistedNodes) return null
  const [block, duplicate] = context.blocks.filter(isSteeredScoutReplanBlock)
  if (!block || duplicate || block.layer !== "system" || block.role !== "instruction"
    || block.trust !== "system" || block.source !== "harness") return null
  const hint = readSteeredScoutReplanHint(block.content)
  if (!hint || hint.graphRevision !== context.taskGraphRevision) return null
  const scout = nodes[hint.scoutOrdinal - 1]
  if (!scout || scout.templateId !== "scout" || scout.status !== "completed" || scout.verification?.role !== "scout"
    || scout.hasNative || scout.repairOf || scout.dependsOn.length || !passedScout(visibleReport(scout))
    || !SAFE_NODE_KEY.test(scout.key) || scout.key.length > TASK_GRAPH_LIMITS.maxKeyLength) return null
  const scope = { userId, sessionId: context.sessionId, turnId: context.turnId, rootTaskId }
  const evidence = nodes.map(node => nodeEvidence(node, node.status, visibleReport(node)))
  if (seal(scope, hint.graphRevision, context.inputThroughSequence, hint.scoutOrdinal, evidence) !== hint.seal
    || !admitsAnalyst(tools, hint.graphRevision, scout.key)) return null
  const key = JSON.stringify(scout.key)
  const instruction = [
    `The accepted user steer left a current independently verified Scout at graph node ${key}. The earlier Analyst evidence does not cover the current goal.`,
    `Reuse this Scout. Use the existing agent.plan contract with expectedRevision ${hint.graphRevision} to propose one Analyst node (templateId "analyst") with dependsOn [${key}].`,
    "Keep the current goal and success criteria. The new Analyst must independently verify before completion.",
  ].join(" ")
  return { role: "system", content: [{ type: "text", text: instruction }] }
}
