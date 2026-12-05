import { isDeepStrictEqual } from "node:util"
import type { PoolClient } from "pg"
import type { RootTaskHistoryChronologyLock } from "../context/root-task-history-chronology-witness.js"
import type { TurnExecutionOwnerFence } from "../execution-owner.js"
import { readSettledApprovedFillAccounting } from "../../queue/settled-approved-fill-resume-claim.js"
import type { ApprovedFillSettledTerminalProof, readApprovedFillSettledTerminalProof } from "./approved-fill-settled-terminal-proof.js"
import type { TurnLease } from "./lease.js"
import { matchesSettledApprovedFillTerminalNomination, settledApprovedFillTerminalAdmissionData,
  type SettledApprovedFillTerminalAdmission } from "./settled-approved-fill-terminal-admission.js"

type ApprovalInspector = Parameters<typeof readApprovedFillSettledTerminalProof>[1]["approvals"]
type ActiveProof = Readonly<{ lease: TurnLease; proof: ApprovedFillSettledTerminalProof; reclaim: unknown; link: unknown; approvals: ApprovalInspector }>
const bindings = new WeakMap<object, unknown>()
function denied(): Error { return new Error("active_reviewed_fill_terminal_admission_invalid") }

/** An attached descriptor remains active even after its transaction capability is revoked. */
export function hasActiveReviewedFillTerminalAdmission(value: unknown): boolean {
  return !!value && typeof value === "object" && bindings.has(value)
}

async function loadInspector(): Promise<(...args: unknown[]) => unknown> {
  const module = await import("./active-reviewed-fill-terminal-claim.js")
  const fn: unknown = Reflect.get(module, "inspectActiveReviewedFillTerminalTransactionProof")
  if (typeof fn !== "function") throw denied()
  return fn as (...args: unknown[]) => unknown
}

/** A synchronous live getter is required so revocation cannot interleave with admission. */
function inspect(fn: (...args: unknown[]) => unknown, capability: unknown, client: PoolClient, lock: RootTaskHistoryChronologyLock): ActiveProof {
  const result: unknown = Reflect.apply(fn, undefined, [capability, client, lock])
  if (result && (typeof result === "object" || typeof result === "function") && typeof Reflect.get(result, "then") === "function") throw denied()
  if (!result || typeof result !== "object" || !("lease" in result) || !("proof" in result)
    || !("reclaim" in result) || !result.reclaim || typeof result.reclaim !== "object"
    || !("link" in result) || !result.link || typeof result.link !== "object"
    || !("approvals" in result) || !result.approvals || typeof result.approvals !== "object" || !Object.isFrozen(result.approvals)
    || !("inspectSubmissionInTransaction" in result.approvals)
    || typeof result.approvals.inspectSubmissionInTransaction !== "function") throw denied()
  return result as ActiveProof
}

function sameLease(left: TurnLease, right: TurnLease): boolean {
  return !!left && !!right && left.userId === right.userId && left.sessionId === right.sessionId
    && left.turnId === right.turnId && left.ownerId === right.ownerId && left.leaseVersion === right.leaseVersion
    && left.leaseStartedAt instanceof Date && right.leaseStartedAt instanceof Date
    && left.leaseExpiresAt instanceof Date && right.leaseExpiresAt instanceof Date
    && left.leaseStartedAt.getTime() === right.leaseStartedAt.getTime()
    && left.leaseExpiresAt.getTime() === right.leaseExpiresAt.getTime()
}

/** Associate only a genuine settled descriptor and a live same-transaction capability. */
export async function bindActiveReviewedFillTerminalAdmission(
  descriptor: SettledApprovedFillTerminalAdmission, capability: unknown, client: PoolClient, lock: RootTaskHistoryChronologyLock,
): Promise<void> {
  const data = settledApprovedFillTerminalAdmissionData(descriptor)
  if (!data || bindings.has(descriptor)) throw denied()
  // Keep the association on any failed validation so it cannot fall through to parked admission.
  bindings.set(descriptor, capability)
  const active = inspect(await loadInspector(), capability, client, lock)
  if (!sameLease(active.lease, data.lease)
    || !matchesSettledApprovedFillTerminalNomination(data.nomination, active.proof, data.lease, data.rootTaskId)) throw denied()
}

/** A committed replay must still hold the live active claim in this exact tenant transaction. */
export async function assertActiveReviewedFillTerminalReplayAdmission(
  client: PoolClient, owner: TurnExecutionOwnerFence, descriptor: SettledApprovedFillTerminalAdmission, lock: RootTaskHistoryChronologyLock,
): Promise<void> {
  const data = settledApprovedFillTerminalAdmissionData(descriptor)
  if (!data || !bindings.has(descriptor) || owner.kind !== "turn" || owner.taskId !== owner.rootTaskId
    || owner.rootTaskId !== data.rootTaskId || owner.userId !== data.lease.userId || owner.sessionId !== data.lease.sessionId
    || owner.turnId !== data.lease.turnId || owner.ownerId !== data.lease.ownerId || owner.leaseVersion !== data.lease.leaseVersion
    || !(owner.leaseExpiresAt instanceof Date) || owner.leaseExpiresAt.getTime() !== data.lease.leaseExpiresAt.getTime()
    || lock?.userId !== owner.userId) throw denied()
  const inspector = await loadInspector()
  const active = inspect(inspector, bindings.get(descriptor), client, lock)
  if (!sameLease(active.lease, data.lease)
    || !matchesSettledApprovedFillTerminalNomination(data.nomination, active.proof, data.lease, data.rootTaskId)) throw denied()
  const transaction = await client.query<{ xid8: string | null; userId: string | null }>(
    `SELECT pg_current_xact_id_if_assigned()::text AS "xid8", current_setting('app.user_id', true) AS "userId"`)
  if (transaction.rows.length !== 1 || transaction.rows[0]?.xid8 !== lock.xid8 || transaction.rows[0]?.userId !== owner.userId) throw denied()
  const final = inspect(inspector, bindings.get(descriptor), client, lock)
  if (!sameLease(final.lease, active.lease) || final.approvals !== active.approvals || !isDeepStrictEqual(final.proof, active.proof)) throw denied()
}

/** Verify the exact active transaction again under the writer's existing owner locks. */
export async function assertActiveReviewedFillTerminalAdmission<T>(
  client: PoolClient, owner: TurnExecutionOwnerFence, descriptor: SettledApprovedFillTerminalAdmission, lock: RootTaskHistoryChronologyLock,
  mint: () => T,
): Promise<T> {
  const data = settledApprovedFillTerminalAdmissionData(descriptor)
  if (!data || !bindings.has(descriptor) || owner.kind !== "turn" || owner.taskId !== owner.rootTaskId
    || owner.rootTaskId !== data.rootTaskId || owner.userId !== data.lease.userId || owner.sessionId !== data.lease.sessionId
    || owner.turnId !== data.lease.turnId || owner.ownerId !== data.lease.ownerId || owner.leaseVersion !== data.lease.leaseVersion
    || !(owner.leaseExpiresAt instanceof Date) || owner.leaseExpiresAt.getTime() !== data.lease.leaseExpiresAt.getTime()
    || lock?.userId !== owner.userId) throw denied()
  const inspector = await loadInspector()
  const active = inspect(inspector, bindings.get(descriptor), client, lock)
  if (!sameLease(active.lease, data.lease)
    || !matchesSettledApprovedFillTerminalNomination(data.nomination, active.proof, data.lease, data.rootTaskId)) throw denied()
  const scope = await client.query<{ id: string }>(`SELECT root."id" FROM "agent_sessions" session
    JOIN "agent_turns" turn ON turn."sessionId"=session."id" AND turn."userId"=session."userId"
    JOIN "sub_agent_tasks" root ON root."id"=turn."rootTaskId" AND root."sessionId"=turn."sessionId" AND root."turnId"=turn."id"
    WHERE session."id"=$1 AND session."userId"=$2 AND session."status"='running' AND turn."id"=$3 AND turn."rootTaskId"=$4
      AND turn."source"='user' AND (turn."executionMode"='canonical_task_graph' OR turn."executionMode" IS NULL)
      AND turn."status"='in_progress' AND turn."completedAt" IS NULL AND turn."error" IS NULL
      AND turn."leaseOwnerId"=$5 AND turn."leaseVersion"=$6
      AND turn."leaseStartedAt"=$7 AND turn."leaseExpiresAt"=$8 AND turn."leaseExpiresAt">clock_timestamp()
      AND root."rootTaskId"=root."id" AND root."parentTaskId" IS NULL AND root."role"='orchestrator'
      AND root."taskType"='root' AND root."depth"=0 AND root."status"='running' AND root."attemptCount"=1
      AND root."leaseOwner"=$5 AND root."leaseExpiresAt"=$8 AND root."leaseExpiresAt">clock_timestamp()
      AND root."interruptRequestedAt" IS NULL AND root."completedAt" IS NULL AND root."closedAt" IS NULL
      AND root."nextAttemptAt" IS NULL AND root."failureReason" IS NULL
      AND (root."absoluteDeadlineAt" IS NULL OR root."absoluteDeadlineAt">clock_timestamp())
      AND current_setting('app.user_id',true)=$2 AND pg_current_xact_id_if_assigned()::text=$9
      AND NOT EXISTS (SELECT 1 FROM "agent_events" stopped WHERE stopped."sessionId"=$1 AND stopped."turnId"=$3
        AND stopped."type" IN ('turn.interrupt.requested','turn.interrupted'))
      AND NOT EXISTS (SELECT 1 FROM "agent_outbox" stopped WHERE stopped."idempotencyKey"=$10)
      AND NOT EXISTS (SELECT 1 FROM "agent_inputs" pending WHERE pending."sessionId"=$1 AND pending."userId"=$2
        AND pending."status" IN ('accepted','queued') AND pending."consumedByStepId" IS NULL AND pending."consumedAt" IS NULL
        AND pending."cancelledAt" IS NULL AND (pending."targetTurnId"=$3 OR pending."delivery"='follow_up'))
      AND NOT EXISTS (SELECT 1 FROM "agent_wait_conditions" waiting WHERE waiting."userId"=$2 AND waiting."sessionId"=$1
        AND waiting."consumedAt" IS NULL)
      AND NOT EXISTS (SELECT 1 FROM "sub_agent_tasks" child WHERE child."sessionId"=$1 AND child."turnId"=$3
        AND child."rootTaskId"=$4 AND child."id"<>$4 AND child."status" NOT IN ('completed','failed','interrupted','cancelled'))
      AND NOT EXISTS (SELECT 1 FROM "agent_items" other WHERE other."sessionId"=$1 AND other."turnId"=$3
        AND other."type" IN ('approval_request','question') AND other."status" IN ('started','streaming'))
      AND NOT EXISTS (SELECT 1 FROM "agent_events" pause WHERE pause."sessionId"=$1 AND pause."turnId"=$3 AND pause."type"='session.pause_requested'
        AND NOT EXISTS (SELECT 1 FROM "agent_events" resumed WHERE resumed."sessionId"=$1 AND resumed."turnId"=$3
          AND resumed."type"='session.resume_requested' AND resumed."sequence">pause."sequence")) LIMIT 2`,
  [owner.sessionId, owner.userId, owner.turnId, owner.rootTaskId, owner.ownerId, owner.leaseVersion,
    data.lease.leaseStartedAt, data.lease.leaseExpiresAt, lock.xid8, `agent-task-graph-stop:${owner.sessionId}:${owner.turnId}`])
  if (scope.rows.length !== 1 || scope.rows[0]?.id !== owner.rootTaskId) throw denied()
  const accounting = await readSettledApprovedFillAccounting(client, { userId: data.lease.userId, sessionId: data.lease.sessionId,
    fillTurnId: data.lease.turnId, rootTaskId: data.rootTaskId })
  if (!accounting || accounting.nextOrdinal !== data.ordinal || accounting.inputThroughSequence !== data.inputThroughSequence
    || accounting.stepCount !== data.stepCount || accounting.toolCallCount !== data.toolCallCount
    || !isDeepStrictEqual(accounting.usage, data.usage)) throw denied()
  const { readApprovedFillSettledTerminalProof } = await import("./approved-fill-settled-terminal-proof.js")
  const current = await readApprovedFillSettledTerminalProof(client, { lease: data.lease, rootTaskId: data.rootTaskId,
    applicationTaskId: data.nomination.applicationTaskId, approvalId: data.nomination.approvalId, approvals: active.approvals })
  if (!current || !isDeepStrictEqual(current, active.proof)
    || !matchesSettledApprovedFillTerminalNomination(data.nomination, current, data.lease, data.rootTaskId)) throw denied()
  // The token may have been revoked while the evidence was re-read.
  const final = inspect(inspector, bindings.get(descriptor), client, lock)
  if (!sameLease(final.lease, data.lease) || final.approvals !== active.approvals || !isDeepStrictEqual(final.proof, current)) throw denied()
  const admission = mint()
  if (admission && (typeof admission === "object" || typeof admission === "function")
    && typeof Reflect.get(admission, "then") === "function") throw denied()
  return admission
}
