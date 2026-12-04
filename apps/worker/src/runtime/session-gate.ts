import type pg from "pg"
import type { RootTaskHistoryChronologyLock } from "./context/root-task-history-chronology-witness.js"
import type { TurnExecutionOwnerFence } from "./execution-owner.js"
import type { SteeringReconciliationScope } from "./subagents/steering-reconciliation-contract.js"
import type { SettledApprovedFillTerminalAdmission } from "./turns/settled-approved-fill-terminal-admission.js"

const terminalAdmissionBrand: unique symbol = Symbol("SessionTerminalAdmission")
type TerminalAdmissionInput = Readonly<{ sessionId: string; userId: string; turnId: string; rootTaskId: string }>
type TerminalAdmissionScope = TerminalAdmissionInput & (Partial<Pick<TurnExecutionOwnerFence, "ownerId" | "leaseVersion">>
  | Pick<SteeringReconciliationScope, "turnLeaseOwner" | "turnLeaseVersion" | "parentLeaseOwner" | "parentAttemptCount">)
type TerminalAdmissionAuthority = Readonly<{ kind: "work" | "derived_fill" }>
  | Readonly<{ kind: "approved_fill"; ownerId: string; leaseVersion: number; xid8: string }>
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

function sessionTerminalAdmissionEvidenceFor(
  admission: SessionTerminalAdmission, client: Pick<pg.PoolClient, "query">, scope: TerminalAdmissionScope,
): TerminalAdmissionEvidence {
  const evidence = terminalAdmissions.get(admission as object)
  if (!evidence || evidence.client !== client || evidence.sessionId !== scope.sessionId || evidence.userId !== scope.userId
    || evidence.turnId !== scope.turnId || evidence.rootTaskId !== scope.rootTaskId) throw new Error("session_terminal_admission_mismatch")
  if (evidence.kind === "approved_fill") {
    const sameLease = "turnLeaseOwner" in scope
      ? scope.turnLeaseOwner === evidence.ownerId && scope.parentLeaseOwner === evidence.ownerId
        && scope.turnLeaseVersion === evidence.leaseVersion && scope.parentAttemptCount === 1
      : scope.ownerId === evidence.ownerId && scope.leaseVersion === evidence.leaseVersion
    if (!sameLease) throw new Error("session_terminal_admission_mismatch")
  }
  return evidence
}

export function sessionTerminalAdmissionKindFor(
  admission: SessionTerminalAdmission, client: Pick<pg.PoolClient, "query">, scope: TerminalAdmissionScope,
): TerminalAdmissionAuthority["kind"] {
  return sessionTerminalAdmissionEvidenceFor(admission, client, scope).kind
}

/** Recheck active Fill XID8 and tenant GUC immediately before a terminal-only consumer bypasses work admission. */
export async function assertSessionTerminalAdmissionForCurrentTransaction(
  admission: SessionTerminalAdmission, client: Pick<pg.PoolClient, "query">, scope: TerminalAdmissionScope,
): Promise<void> {
  const evidence = sessionTerminalAdmissionEvidenceFor(admission, client, scope)
  if (evidence.kind !== "approved_fill") return
  const current = await client.query<{ xid8: string | null; userId: string | null }>(
    `SELECT pg_current_xact_id_if_assigned()::text AS "xid8", current_setting('app.user_id', true) AS "userId"`)
  if (current.rows.length !== 1 || current.rows[0]?.xid8 !== evidence.xid8 || current.rows[0]?.userId !== evidence.userId
    || terminalAdmissions.get(admission as object) !== evidence) throw new Error("session_terminal_admission_mismatch")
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

/** Admit only the exact active reviewed Fill capability; parked descriptors fail closed here. */
export async function rebindSettledApprovedFillRootForTerminalAdmission(
  client: pg.PoolClient, owner: TurnExecutionOwnerFence, descriptor: SettledApprovedFillTerminalAdmission,
  chronologyLock: RootTaskHistoryChronologyLock,
): Promise<SessionTerminalAdmission> {
  if (owner.kind !== "turn" || owner.taskId !== owner.rootTaskId || chronologyLock?.userId !== owner.userId) {
    throw new SessionPauseRequestedError()
  }
  const active = await import("./turns/active-reviewed-fill-terminal-admission.js")
  if (!active.hasActiveReviewedFillTerminalAdmission(descriptor)) throw new SessionPauseRequestedError()
  return active.assertActiveReviewedFillTerminalAdmission(client, owner, descriptor, chronologyLock, () => terminalAdmission(client, owner, {
    kind: "approved_fill", ownerId: owner.ownerId, leaseVersion: owner.leaseVersion, xid8: chronologyLock.xid8,
  }))
}
