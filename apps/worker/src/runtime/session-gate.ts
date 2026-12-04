import type pg from "pg"
import type { RootTaskHistoryChronologyLock } from "./context/root-task-history-chronology-witness.js"
import type { TurnExecutionOwnerFence } from "./execution-owner.js"
import type { SteeringReconciliationScope } from "./subagents/steering-reconciliation-contract.js"
import type { ApprovedFillResumeTerminalStepDescriptor } from "./turns/approved-fill-resume-terminal-step.js"
import type { SettledApprovedFillTerminalAdmission } from "./turns/settled-approved-fill-terminal-admission.js"

const terminalAdmissionBrand: unique symbol = Symbol("SessionTerminalAdmission")
type TerminalAdmissionInput = Readonly<{ sessionId: string; userId: string; turnId: string; rootTaskId: string }>
type TerminalAdmissionLease = Pick<TurnExecutionOwnerFence, "ownerId" | "leaseVersion">
type TerminalSteeringLease = Pick<SteeringReconciliationScope, "turnLeaseOwner" | "turnLeaseVersion" | "parentLeaseOwner" | "parentAttemptCount">
type TerminalAdmissionScope = TerminalAdmissionInput & (Partial<TerminalAdmissionLease> | TerminalSteeringLease)
type TerminalAdmissionAuthority = Readonly<{ kind: "work" | "derived_fill" }>
  | (TerminalAdmissionLease & Readonly<{ kind: "approved_fill"; xid8: string }>)
type TerminalAdmissionEvidence = TerminalAdmissionInput & TerminalAdmissionAuthority & Readonly<{ client: Pick<pg.PoolClient, "query"> }>
const terminalAdmissions = new WeakMap<object, TerminalAdmissionEvidence>()
const terminalAdmissionsByClient = new WeakMap<object, Set<object>>()
export type SessionTerminalAdmission = Readonly<{ [terminalAdmissionBrand]: true }>

function terminalAdmission(client: Pick<pg.PoolClient, "query">, input: TerminalAdmissionInput, authority: TerminalAdmissionAuthority): SessionTerminalAdmission {
  const receipt = Object.freeze({ [terminalAdmissionBrand]: true as const })
  terminalAdmissions.set(receipt, { ...input, ...authority, client })
  const receipts = terminalAdmissionsByClient.get(client) ?? new Set<object>()
  receipts.add(receipt)
  terminalAdmissionsByClient.set(client, receipts)
  return receipt
}

export function revokeSessionTerminalAdmissionsForClient(client: Pick<pg.PoolClient, "query">): void {
  for (const receipt of terminalAdmissionsByClient.get(client) ?? []) terminalAdmissions.delete(receipt)
  terminalAdmissionsByClient.delete(client)
}

export async function sessionTerminalAdmissionKindFor(
  admission: SessionTerminalAdmission, client: Pick<pg.PoolClient, "query">, scope: TerminalAdmissionScope,
): Promise<TerminalAdmissionEvidence["kind"]> {
  const evidence = terminalAdmissions.get(admission)
  if (!evidence || evidence.client !== client || evidence.sessionId !== scope.sessionId || evidence.userId !== scope.userId
    || evidence.turnId !== scope.turnId || evidence.rootTaskId !== scope.rootTaskId) throw new Error("session_terminal_admission_mismatch")
  if (evidence.kind === "approved_fill") {
    const sameLease = "turnLeaseOwner" in scope
      ? scope.turnLeaseOwner === evidence.ownerId && scope.parentLeaseOwner === evidence.ownerId
        && scope.turnLeaseVersion === evidence.leaseVersion && scope.parentAttemptCount === 1
      : scope.ownerId === evidence.ownerId && scope.leaseVersion === evidence.leaseVersion
    if (!sameLease) throw new Error("session_terminal_admission_mismatch")
    const current = await client.query<{ xid8: string | null; userId: string | null }>(
      `SELECT pg_current_xact_id_if_assigned()::text AS "xid8", current_setting('app.user_id', true) AS "userId"`)
    if (current.rows.length !== 1 || current.rows[0]?.xid8 !== evidence.xid8 || current.rows[0]?.userId !== evidence.userId
      || terminalAdmissions.get(admission) !== evidence) throw new Error("session_terminal_admission_mismatch")
  }
  return evidence.kind
}

/** Session statuses that still permit durable coordination and cleanup writes. */
export const OPEN_SESSION = `session."status" NOT IN ('aborted', 'archived')`

/** Compatibility name for open sessions that can accept new runtime work. */
export const RUNNABLE_SESSION = OPEN_SESSION

/** A durable pause still fences terminal writes, even when a derived wait changes Session status. */
const NO_UNRESOLVED_SESSION_PAUSE = `NOT EXISTS (
  SELECT 1 FROM "agent_events" AS pause_request
  WHERE pause_request."sessionId" = session."id" AND pause_request."turnId" = $3 AND pause_request."type" = 'session.pause_requested'
    AND NOT EXISTS (
      SELECT 1 FROM "agent_events" AS resumed
      WHERE resumed."sessionId" = pause_request."sessionId" AND resumed."turnId" = pause_request."turnId" AND resumed."type" = 'session.resume_requested'
        AND resumed."sequence" > pause_request."sequence"
    )
)`

/** Admission fence for new work; wait coordination and cleanup keep using OPEN_SESSION. */
export const SESSION_WORK_ADMISSION = `${OPEN_SESSION} AND session."status" = 'running' AND ${NO_UNRESOLVED_SESSION_PAUSE}`

export class SessionPauseRequestedError extends Error {
  readonly code = "session_pause_requested" as const

  constructor() {
    super("Session work is fenced by a durable pause request")
    this.name = "SessionPauseRequestedError"
  }
}

export function isSessionPauseRequestedError(error: unknown): error is SessionPauseRequestedError {
  return error instanceof SessionPauseRequestedError
}

/** Call only after locking the Session row; the fresh statement snapshot linearizes admission with pause requests. */
export async function assertSessionWorkAdmission(
  client: Pick<pg.PoolClient, "query">,
  input: { readonly sessionId: string; readonly userId: string; readonly turnId: string },
): Promise<void> {
  const result = await client.query<{ id: string }>(
    `SELECT session."id" FROM "agent_sessions" AS session
     WHERE session."id" = $1 AND session."userId" = $2 AND ${SESSION_WORK_ADMISSION}`,
    [input.sessionId, input.userId, input.turnId],
  )
  if (!result.rows[0]) throw new SessionPauseRequestedError()
}

/** Terminal receipt exception for the already-owned canonical application Fill Turn only. */
export async function assertSessionTerminalAdmission(
  client: Pick<pg.PoolClient, "query">,
  input: { readonly sessionId: string; readonly userId: string; readonly turnId: string; readonly rootTaskId: string; readonly source: string | null; readonly executionMode: string | null },
): Promise<SessionTerminalAdmission> {
  try {
    await assertSessionWorkAdmission(client, input)
    return terminalAdmission(client, input, { kind: "work" })
  } catch (error: unknown) {
    if (!isSessionPauseRequestedError(error)) throw error
  }
  if (input.source !== "user" || (input.executionMode !== null && input.executionMode !== "canonical_task_graph")
    || !input.rootTaskId.trim()) throw new SessionPauseRequestedError()
  const wait = await client.query<{ id: string }>(
    `SELECT session."id" FROM "agent_sessions" AS session
     JOIN "application_tasks" AS fill_task ON fill_task."sessionId" = session."id" AND fill_task."userId" = session."userId"
     JOIN "sub_agent_tasks" AS filler ON filler."sessionId" = fill_task."sessionId" AND filler."turnId" = fill_task."fillTurnId"
     WHERE session."id" = $1 AND session."userId" = $2 AND session."status" = 'waiting_for_user'
       AND ${NO_UNRESOLVED_SESSION_PAUSE}
       AND fill_task."fillTurnId" = $3 AND fill_task."fillTurnSessionId" = $1 AND fill_task."fillTurnUserId" = $2
       AND fill_task."status" = 'waiting_for_user' AND fill_task."checkpoint" = 'submission_uncertain'
       AND filler."rootTaskId" = $4 AND filler."parentTaskId" = $4 AND filler."role" = 'application_filler'
       AND filler."taskType" = 'application_fill_for_review' AND filler."status" = 'completed'
     LIMIT 2`,
    [input.sessionId, input.userId, input.turnId, input.rootTaskId],
  )
  if (wait.rows.length !== 1) throw new SessionPauseRequestedError()
  return terminalAdmission(client, input, { kind: "derived_fill" })
}

const APPROVED_FILL_CLOCK = `WITH wall_clock AS MATERIALIZED (SELECT clock_timestamp() AS "at")`
const idleApprovedFillRoot = (settled: boolean) => `session."id"=$1 AND session."userId"=$2 AND turn."id"=$3 AND root."id"=$4
  AND turn."sessionId"=session."id" AND turn."userId"=session."userId" AND turn."rootTaskId"=root."id"
  AND root."sessionId"=session."id" AND root."turnId"=turn."id" AND root."rootTaskId"=root."id"
  AND session."status" IN ('running','waiting_for_user'${settled ? ",'completed'" : ""}) AND ${NO_UNRESOLVED_SESSION_PAUSE}
  AND turn."source"='user' AND (turn."executionMode"='canonical_task_graph' OR turn."executionMode" IS NULL)
  AND turn."status"='in_progress' AND turn."leaseOwnerId"=$5 AND turn."leaseVersion"=$6 AND turn."leaseExpiresAt" > wall_clock."at"
  AND root."role"='orchestrator' AND root."taskType"='root' AND root."depth"=0 AND root."parentTaskId" IS NULL AND root."attemptCount"=1
  AND root."interruptRequestedAt" IS NULL AND root."completedAt" IS NULL AND root."closedAt" IS NULL
  AND root."nextAttemptAt" IS NULL AND root."failureReason" IS NULL
  AND ((root."status" IN ('waiting','waiting_for_user') AND root."leaseOwner" IS NULL AND root."leaseExpiresAt" IS NULL)
    OR (root."status"='running' AND root."leaseOwner" IS NOT NULL AND root."leaseExpiresAt" <= wall_clock."at"))
  AND current_setting('app.user_id', true)=$2 AND pg_current_xact_id()::text=$7
  AND NOT EXISTS (SELECT 1 FROM "agent_events" AS stopped WHERE stopped."sessionId"=$1 AND stopped."turnId"=$3 AND stopped."type"='turn.interrupted')
  AND NOT EXISTS (SELECT 1 FROM "agent_outbox" WHERE "idempotencyKey"=$8)`

/** Rebind only the existing Root under the canonical terminal transaction's source, history and owner locks. */
export async function rebindApprovedFillRootForTerminalAdmission(
  client: pg.PoolClient,
  owner: TurnExecutionOwnerFence,
  descriptor: ApprovedFillResumeTerminalStepDescriptor,
  chronologyLock: RootTaskHistoryChronologyLock,
): Promise<SessionTerminalAdmission> {
  const { approvedFillResumeTerminalStepData } = await import("./turns/approved-fill-resume-terminal-step.js")
  const state = approvedFillResumeTerminalStepData(descriptor)
  const proof = state?.proof
  if (!state || !proof || owner.kind !== "turn" || owner.taskId !== owner.rootTaskId || state.rootTaskId !== owner.rootTaskId
    || proof.userId !== owner.userId || proof.sessionId !== owner.sessionId || proof.turnId !== owner.turnId
    || proof.turnOwnerId !== owner.ownerId || proof.turnLeaseVersion !== owner.leaseVersion
    || chronologyLock?.userId !== owner.userId) throw new SessionPauseRequestedError()

  const coordinates = [owner.sessionId, owner.userId, owner.turnId, owner.rootTaskId, owner.ownerId, owner.leaseVersion,
    chronologyLock.xid8, `agent-task-graph-stop:${owner.sessionId}:${owner.turnId}`]
  const eligible = await client.query<{ id: string; checkedAt: Date; status: string; leaseOwner: string | null; leaseExpiresAt: Date | null }>(
    `${APPROVED_FILL_CLOCK}
      SELECT root."id", wall_clock."at" AS "checkedAt", root."status", root."leaseOwner", root."leaseExpiresAt"
      FROM wall_clock, "agent_sessions" AS session, "agent_turns" AS turn, "sub_agent_tasks" AS root
      WHERE ${idleApprovedFillRoot(false)} LIMIT 2`, coordinates)
  const row = eligible.rows[0]
  if (eligible.rows.length !== 1 || row?.id !== owner.rootTaskId || !(row.checkedAt instanceof Date) || !Number.isFinite(row.checkedAt.getTime())) {
    throw new SessionPauseRequestedError()
  }
  const { readCanonicalApprovedApplicationSubmitResumeProof, sameCanonicalApprovedApplicationSubmitResumeProof } = await import("./canonical-approved-application-submit-resume-proof.js")
  const current = await readCanonicalApprovedApplicationSubmitResumeProof(client, { lease: state.lease, rootTaskId: owner.rootTaskId, now: row.checkedAt })
  if (!current || !sameCanonicalApprovedApplicationSubmitResumeProof(proof, current)) throw new SessionPauseRequestedError()

  const rebound = await client.query<{ id: string; leaseOwner: string; attemptCount: number }>(`${APPROVED_FILL_CLOCK}
    UPDATE "sub_agent_tasks" AS root
    SET "status"='running', "leaseOwner"=turn."leaseOwnerId", "leaseExpiresAt"=turn."leaseExpiresAt", "updatedAt"=wall_clock."at"
    FROM wall_clock, "agent_sessions" AS session, "agent_turns" AS turn
    WHERE ${idleApprovedFillRoot(false)}
      AND root."status"=$9 AND root."leaseOwner" IS NOT DISTINCT FROM $10 AND root."leaseExpiresAt" IS NOT DISTINCT FROM $11
      AND turn."revision"=$12
    RETURNING root."id", root."leaseOwner", root."attemptCount"`,
  [...coordinates, row.status, row.leaseOwner, row.leaseExpiresAt, current.turnRevision])
  const root = rebound.rows[0]
  if (rebound.rowCount !== 1 || rebound.rows.length !== 1 || root?.id !== owner.rootTaskId
    || root.leaseOwner !== owner.ownerId || root.attemptCount !== 1) throw new SessionPauseRequestedError()
  return terminalAdmission(client, owner, { kind: "approved_fill", xid8: chronologyLock.xid8, ownerId: owner.ownerId, leaseVersion: owner.leaseVersion })
}

/** Provisional idle-Root rebind; the same transaction must immediately prove settled submit evidence. */
export async function rebindSettledApprovedFillRootForTerminalAdmission(
  client: pg.PoolClient, owner: TurnExecutionOwnerFence, descriptor: SettledApprovedFillTerminalAdmission,
  chronologyLock: RootTaskHistoryChronologyLock,
): Promise<SessionTerminalAdmission> {
  // The settled Fill graph uses artifact readers that depend on the session gate.
  const { matchesSettledApprovedFillTerminalNomination, settledApprovedFillTerminalAdmissionData } =
    await import("./turns/settled-approved-fill-terminal-admission.js")
  const data = settledApprovedFillTerminalAdmissionData(descriptor), nomination = data?.nomination, lease = data?.lease
  if (!data || !nomination || !lease || owner.kind !== "turn" || owner.taskId !== owner.rootTaskId || owner.rootTaskId !== data.rootTaskId
    || owner.userId !== lease.userId || owner.sessionId !== lease.sessionId || owner.turnId !== lease.turnId
    || owner.ownerId !== lease.ownerId || owner.leaseVersion !== lease.leaseVersion || owner.leaseExpiresAt.getTime() !== lease.leaseExpiresAt.getTime() || chronologyLock?.userId !== owner.userId) throw new SessionPauseRequestedError()
  const active = await import("./turns/active-reviewed-fill-terminal-admission.js")
  if (active.hasActiveReviewedFillTerminalAdmission(descriptor)) {
    return active.assertActiveReviewedFillTerminalAdmission(client, owner, descriptor, chronologyLock,
      () => terminalAdmission(client, owner, { kind: "approved_fill", xid8: chronologyLock.xid8, ownerId: owner.ownerId, leaseVersion: owner.leaseVersion }))
  }
  const coordinates = [lease.sessionId, lease.userId, lease.turnId, data.rootTaskId, lease.ownerId, lease.leaseVersion,
    chronologyLock.xid8, `agent-task-graph-stop:${lease.sessionId}:${lease.turnId}`, lease.leaseStartedAt, lease.leaseExpiresAt]
  const eligible = await client.query<{ id: string; checkedAt: Date; status: string; leaseOwner: string | null; leaseExpiresAt: Date | null; revision: number }>(
    `${APPROVED_FILL_CLOCK} SELECT root."id",wall_clock."at" AS "checkedAt",root."status",root."leaseOwner",root."leaseExpiresAt",turn."revision"
     FROM wall_clock,"agent_sessions" AS session,"agent_turns" AS turn,"sub_agent_tasks" AS root
      WHERE ${idleApprovedFillRoot(true)} AND turn."leaseStartedAt"=$9 AND turn."leaseExpiresAt"=$10
       AND root."status" IN ('waiting','waiting_for_user') AND root."leaseOwner" IS NULL AND root."leaseExpiresAt" IS NULL LIMIT 2`, coordinates)
  const row = eligible.rows[0]
  if (eligible.rows.length !== 1 || row?.id !== data.rootTaskId || !(row.checkedAt instanceof Date)
    || !Number.isSafeInteger(row.revision) || row.status !== "waiting" && row.status !== "waiting_for_user"
    || row.leaseOwner !== null || row.leaseExpiresAt !== null) throw new SessionPauseRequestedError()
  const rebound = await client.query<{ id: string; leaseOwner: string; attemptCount: number }>(`${APPROVED_FILL_CLOCK}
    UPDATE "sub_agent_tasks" AS root SET "status"='running',"leaseOwner"=turn."leaseOwnerId","leaseExpiresAt"=turn."leaseExpiresAt","updatedAt"=wall_clock."at"
     FROM wall_clock,"agent_sessions" AS session,"agent_turns" AS turn WHERE ${idleApprovedFillRoot(true)}
      AND turn."leaseStartedAt"=$9 AND turn."leaseExpiresAt"=$10 AND root."status"=$11 AND root."leaseOwner" IS NULL
      AND root."leaseExpiresAt" IS NULL AND turn."revision"=$12 RETURNING root."id",root."leaseOwner",root."attemptCount"`,
  [...coordinates, row.status, row.revision])
  const current = rebound.rows[0]
  if (rebound.rowCount !== 1 || rebound.rows.length !== 1 || current?.id !== data.rootTaskId
    || current.leaseOwner !== lease.ownerId || current.attemptCount !== 1) throw new SessionPauseRequestedError()
  const { readApprovedFillSettledTerminalProof } = await import("./turns/approved-fill-settled-terminal-proof.js")
  const proofNow = await readApprovedFillSettledTerminalProof(client, { lease, rootTaskId: data.rootTaskId,
    applicationTaskId: nomination.applicationTaskId, approvalId: nomination.approvalId, approvals: data.approvals })
  if (!proofNow || !matchesSettledApprovedFillTerminalNomination(nomination, proofNow, lease, data.rootTaskId)) throw new Error("settled_approved_fill_terminal_proof_invalid")
  return terminalAdmission(client, owner, { kind: "approved_fill", xid8: chronologyLock.xid8, ownerId: owner.ownerId, leaseVersion: owner.leaseVersion })
}
