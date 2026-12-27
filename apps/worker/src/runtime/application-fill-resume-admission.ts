import type { PoolClient } from "pg"
import type { ContextSeedBlock } from "./context/step-context-builder.js"
import type { PersistedToolCallRecovery } from "./turns/turn-engine-types.js"
import { executionOwnerFence } from "./execution-owner.js"
import type { TurnLease } from "./turns/lease.js"
import type { TurnQuestionPool } from "./turns/turn-question-store-guards.js"
import { stableJson } from "./turns/turn-engine-replay.js"
import type { CanonicalApprovedApplicationSubmitResumeProof } from "./canonical-approved-application-submit-resume-proof.js"
import { readReviewedFillWakeDisposition } from "./wakeup/reviewed-fill-wake-disposition.js"
import { hasExactApprovedFillWake } from "./wakeup/application-fill-terminal-only-receipt.js"
import type { ToolCallRequest, ToolExecutionResult, ToolIdempotency, ToolRouterContext } from "./tools/types.js"

export const APPLICATION_FILL_RESUME_ONLY = Object.freeze({ resumeOnly: true as const })
export const APPROVED_FILL_RESUME_MODEL_GUIDANCE = "Original Fill completed for user review, and its exact matching submit approval was recorded. Do not create a new plan or issue a fresh wait. Claim that submission succeeded only when an independent delivered receipt confirms it."
export const APPROVED_FILL_RESUME_MODEL_GUIDANCE_ID = "approved-fill-resume-guidance"
type Client = Pick<PoolClient, "query">
type Router = { execute(context: ToolRouterContext, request: ToolCallRequest): Promise<ToolExecutionResult> }
type ReplayPolicy = { counts: Map<string, number>; names: Map<string, string>; identities: Map<string, string>; identityCounts: Map<string, number> }

export function projectApprovedFillResumeModelSnapshot<T extends { readonly system: readonly ContextSeedBlock[] }>(snapshot: T, enabled: boolean) {
  const system = snapshot.system.filter(seed => seed.id !== APPROVED_FILL_RESUME_MODEL_GUIDANCE_ID)
  return { ...snapshot, system: enabled ? [...system, { id: APPROVED_FILL_RESUME_MODEL_GUIDANCE_ID, content: APPROVED_FILL_RESUME_MODEL_GUIDANCE }] : system }
}

export async function readApplicationFillResumeAdmission(input: {
  pool: TurnQuestionPool; lease: TurnLease; rootTaskId: string; now: Date
}): Promise<typeof APPLICATION_FILL_RESUME_ONLY | null> {
  const { pool, lease, rootTaskId, now } = input
  if (![lease.userId, lease.sessionId, lease.turnId, lease.ownerId, rootTaskId].every(validId)
    || !Number.isSafeInteger(lease.leaseVersion) || lease.leaseVersion < 1 || !validDate(now)) return null
  const owner = executionOwnerFence({ kind: "turn", taskId: rootTaskId, lease })
  if (owner.kind !== "turn") return null
  const [guards, recovery, contract] = await Promise.all([
    import("./turns/turn-question-store-guards.js"), import("./turns/turn-question-store-recovery.js"),
    import("./turns/turn-question-contract.js"),
  ])
  return guards.withQuestionTransaction(pool, owner, async (client, turn) => {
    const stopped = await client.query<{ stopped: boolean }>(
      "SELECT EXISTS (SELECT 1 FROM \"agent_events\" WHERE \"sessionId\"=$1 AND \"turnId\"=$2 " +
      "AND \"type\" IN ('turn.interrupted','turn.interrupt.requested')) " +
      "OR EXISTS (SELECT 1 FROM \"agent_outbox\" WHERE \"idempotencyKey\"=$3) " +
      "OR EXISTS (SELECT 1 FROM \"agent_events\" AS pause WHERE pause.\"sessionId\"=$1 AND pause.\"turnId\"=$2 " +
      "AND pause.\"type\"='session.pause_requested' AND NOT EXISTS (SELECT 1 FROM \"agent_events\" AS resumed " +
      "WHERE resumed.\"sessionId\"=$1 AND resumed.\"turnId\"=$2 AND resumed.\"type\"='session.resume_requested' " +
      "AND resumed.\"sequence\">pause.\"sequence\")) AS \"stopped\"",
      [lease.sessionId, lease.turnId, "agent-task-graph-stop:" + lease.sessionId + ":" + lease.turnId],
    )
    if (stopped.rows.length !== 1 || stopped.rows[0]?.stopped !== false) return null
    const { readCanonicalApprovedApplicationSubmitResumeProof } =
      await import("./canonical-approved-application-submit-resume-proof.js")
    const proof = await readCanonicalApprovedApplicationSubmitResumeProof(client, { lease, rootTaskId, now })
    if (!exactAuthorizedProof(proof, lease, rootTaskId)) return null
    const question = await recovery.readPendingQuestion(client, owner, turn.status, now)
    if (question.status !== "none") throw new contract.TurnQuestionStoreError("question_not_current", "application_fill_resume_question_conflict")
    const identity = { userId: proof.userId, sessionId: proof.sessionId, fillTurnId: proof.turnId, rootTaskId: proof.rootTaskId,
      applicationTaskId: proof.applicationTaskId, approvalId: proof.approvalId, itemId: proof.waitItemId,
      toolCallId: "application-submit:" + proof.applicationTaskId }
    const wake = await readReviewedFillWakeDisposition(client, identity)
    if (wake === "ordinary") return APPLICATION_FILL_RESUME_ONLY
    if (wake !== "parked" || !await hasExactApprovedFillWake(client, lease, proof)) return null
    const resumed = await readReviewedFillWakeDisposition(client, identity, undefined, {
      lease, approvalRevision: proof.approvalRevision, turnRevision: proof.turnRevision,
    })
    if (resumed !== "ordinary") return null
    return APPLICATION_FILL_RESUME_ONLY
  })
}

function exactAuthorizedProof(
  proof: CanonicalApprovedApplicationSubmitResumeProof | null, lease: TurnLease, rootTaskId: string,
): proof is CanonicalApprovedApplicationSubmitResumeProof {
  return !!proof && proof.userId === lease.userId && proof.sessionId === lease.sessionId && proof.turnId === lease.turnId
    && proof.rootTaskId === rootTaskId && proof.turnOwnerId === lease.ownerId && proof.turnLeaseVersion === lease.leaseVersion
    && proof.state === "submission_authorized" && validId(proof.applicationTaskId) && validId(proof.jobId)
    && proof.approvalId === "application-fill:" + proof.applicationTaskId + ":" + lease.turnId
    && proof.waitItemId === "agent-wait:approval:" + proof.approvalId
    && validId(proof.workerTaskId) && validId(proof.outboxId)
}

export function applicationFillResumeRuntime<T, R extends Router>(input: {
  definitions: readonly T[]
  router: R
  pending: readonly PersistedToolCallRecovery[] | undefined
  resolve(name: string, version: string): { readonly idempotency: ToolIdempotency }
}): { rootTools: T[]; router: R } {
  const policy = replayPolicy(input.pending, input.resolve)
  const visible = new Set([...policy.names].filter(([key]) => admitted(policy, key)).map(([, name]) => name))
  const rootTools = input.definitions.filter(value => visible.has(rootToolName(value) ?? ""))
  const execute = input.router.execute.bind(input.router)
  const guardedExecute: Router["execute"] = (context, request) => {
    const key = replayKey(context.stepId, request.id, request.toolName, request.toolVersion, request.input)
    if (admitted(policy, key)) return execute(context, request)
    return Promise.resolve({ id: request.id, toolName: request.toolName, toolVersion: request.toolVersion,
      status: "failed", errorCode: "application_fill_resume_only" })
  }
  const router = new Proxy(input.router, {
    get(target, property, receiver) {
      return property === "execute" ? guardedExecute : Reflect.get(target, property, receiver)
    },
  })
  return { rootTools, router }
}

function replayPolicy(
  pending: readonly PersistedToolCallRecovery[] | undefined,
  resolve: (name: string, version: string) => { readonly idempotency: ToolIdempotency },
): ReplayPolicy {
  const counts = new Map<string, number>(), names = new Map<string, string>(), identities = new Map<string, string>()
  const identityCounts = new Map<string, number>()
  for (const item of pending ?? []) {
    if (validId(item.stepId) && validId(item.call?.id)) {
      const identity = JSON.stringify([item.stepId, item.call.id])
      identityCounts.set(identity, (identityCounts.get(identity) ?? 0) + 1)
    }
    if (item.durableResult || item.resultItem || !validId(item.stepId) || !validId(item.call.id) || !validId(item.call.name)
      || !validId(item.toolVersion) || !validId(item.callItem?.id) || !Number.isSafeInteger(item.callItem?.revision)
      || item.callItem.revision < 1) continue
    try {
      const { idempotency } = resolve(item.call.name, item.toolVersion)
      const safeWait = ["agent.wait", "wait_subagents"].includes(item.call.name) && idempotency === "idempotent"
      if (idempotency !== "read_only" && !safeWait) continue
      const key = replayKey(item.stepId, item.call.id, item.call.name, item.toolVersion, item.call.arguments)
      const identity = JSON.stringify([item.stepId, item.call.id])
      counts.set(key, (counts.get(key) ?? 0) + 1)
      names.set(key, item.call.name)
      identities.set(key, identity)
    } catch { /* An unknown historical tool is not replayed. */ }
  }
  return { counts, names, identities, identityCounts }
}

function admitted(policy: ReplayPolicy, key: string): boolean {
  const identity = policy.identities.get(key)
  return policy.counts.get(key) === 1 && identity !== undefined && policy.identityCounts.get(identity) === 1
}

function rootToolName(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const name = (value as Record<string, unknown>).name
  return typeof name === "string" ? name : undefined
}
function replayKey(stepId: string, id: string, name: string, version: string, args: unknown): string {
  return JSON.stringify([stepId, id, name, version, stableJson(args)])
}
function validId(value: unknown): value is string {
  return typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= 256
    && !/[\u0000-\u001f\u007f]/.test(value)
}
function validDate(value: unknown): value is Date { return value instanceof Date && Number.isFinite(value.getTime()) }
