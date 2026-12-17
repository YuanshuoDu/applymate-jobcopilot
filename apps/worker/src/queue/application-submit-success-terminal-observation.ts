import type { PoolClient } from "pg"
import {
  isValidApplicationSubmitTerminalObservation,
  matchesExactApplicationSubmitTerminalProof,
  type ApplicationSubmitTerminalObservation,
} from "./application-submit-fence.js"
import type { SubmitOutboxIntent } from "./application-submit-outbox-terminal-recovery.js"

export type SubmitTerminalProofIdentity = Readonly<{
  applicationTaskId: string; userId: string; jobId: string; sessionId: string; fillTurnId: string
  workerTaskId: string; approvalId: string; constraintHash: string
}>
export type SubmitTerminalObservationIntent = Omit<SubmitTerminalProofIdentity, "approvalId"> & Readonly<{ receiptId: string }>
type IdentityInput = SubmitTerminalProofIdentity | SubmitTerminalObservationIntent

type ProofRow = Readonly<{ data: unknown; id?: unknown }>
const PROOF_KEYS = ["applicationTaskId", "userId", "jobId", "sessionId", "fillTurnId", "workerTaskId",
  "approvalId", "receiptId", "constraintHash", "terminalState", "attemptsMade", "attempts"].sort()

function isClosedProof(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  return Object.keys(value).sort().join("\u0000") === PROOF_KEYS.join("\u0000")
}

function sameObservation(a: ApplicationSubmitTerminalObservation, b: ApplicationSubmitTerminalObservation): boolean {
  return a.terminalState === b.terminalState && a.attemptsMade === b.attemptsMade && a.attempts === b.attempts
}

export const sameSubmitTerminalObservation = sameObservation

function proofIdentity(input: IdentityInput): SubmitTerminalProofIdentity {
  if ("receiptId" in input) {
    return { applicationTaskId: input.applicationTaskId, userId: input.userId, jobId: input.jobId,
      sessionId: input.sessionId, fillTurnId: input.fillTurnId, workerTaskId: input.workerTaskId,
      approvalId: input.receiptId, constraintHash: input.constraintHash }
  }
  return input
}

function exactProof(value: unknown, identity: SubmitTerminalProofIdentity): value is ApplicationSubmitTerminalObservation & Record<string, unknown> {
  return isClosedProof(value) && matchesExactApplicationSubmitTerminalProof(value, {
    applicationTaskId: identity.applicationTaskId, userId: identity.userId, jobId: identity.jobId,
    sessionId: identity.sessionId, fillTurnId: identity.fillTurnId, workerTaskId: identity.workerTaskId,
    receiptId: identity.approvalId, constraintHash: identity.constraintHash,
  })
}

async function readProof(client: PoolClient, identity: SubmitTerminalProofIdentity, withId = false):
  Promise<{ present: boolean; proof: ApplicationSubmitTerminalObservation | null; eventId?: unknown }> {
  const rows = await client.query<ProofRow>(`SELECT "data"${withId ? ', "id"' : ""} FROM "application_task_events"
    WHERE "taskId" = $1 AND "type" = 'submission_terminal_observed' AND "actor" = 'worker'
      AND "data"->>'fillTurnId' = $2${withId ? " LIMIT 2" : ""} FOR SHARE`, [identity.applicationTaskId, identity.fillTurnId])
  const { data, id: eventId } = rows.rows[0] ?? {}
  return { present: rows.rows.length > 0, proof: rows.rows.length === 1 && exactProof(data, identity) ? data : null, eventId }
}

async function writeProof(
  client: PoolClient, identity: SubmitTerminalProofIdentity, observation: ApplicationSubmitTerminalObservation,
): Promise<boolean> {
  const data = { ...identity, receiptId: identity.approvalId, ...observation }
  const inserted = await client.query(`INSERT INTO "application_task_events" ("id", "taskId", "type", "actor", "body", "data", "createdAt")
    VALUES ('evt_' || md5(random()::text || clock_timestamp()::text), $1, 'submission_terminal_observed', 'worker',
      'Worker observed a final terminal submit delivery', $2::jsonb, NOW())`, [identity.applicationTaskId, JSON.stringify(data)])
  return inserted.rowCount === 1
}

/** Persists or replays only the exact closed terminal observation under the caller's attempt fence. */
export async function persistSubmitTerminalObservation(
  client: PoolClient, intent: IdentityInput, observation: ApplicationSubmitTerminalObservation,
): Promise<boolean> {
  if (!isValidApplicationSubmitTerminalObservation(observation)) return false
  const identity = proofIdentity(intent)
  const existing = await readProof(client, identity)
  if (existing.present) return existing.proof !== null && sameObservation(existing.proof, observation)
  return writeProof(client, identity, observation)
}

export async function hasExactSubmitTerminalObservation(
  client: PoolClient, intent: IdentityInput,
): Promise<boolean> {
  return (await readProof(client, proofIdentity(intent))).proof !== null
}

export async function readExactSubmitTerminalObservation(
  client: PoolClient, intent: IdentityInput,
): Promise<ApplicationSubmitTerminalObservation | null> {
  return (await readProof(client, proofIdentity(intent))).proof
}

export async function readExactSuccessfulSubmitTerminalObservationId(
  client: PoolClient, intent: IdentityInput, expected?: ApplicationSubmitTerminalObservation,
): Promise<string | null> {
  const { proof, eventId } = await readProof(client, proofIdentity(intent), true)
  if (proof?.terminalState !== "completed" || (expected && !sameObservation(proof, expected))) return null
  return typeof eventId === "string" && eventId.length > 0 && eventId.length <= 256
    && eventId.trim() === eventId && !/[\u0000-\u001f\u007f]/.test(eventId) ? eventId : null
}

export async function terminalAttemptDisposition(client: PoolClient, intent: SubmitOutboxIntent): Promise<"claimed" | "uncertain" | "submitted" | "final" | "stale"> {
  const task = (await client.query<{ status: string; checkpoint: string | null }>(`SELECT "status", "checkpoint" FROM "application_tasks"
    WHERE "id" = $1 AND "userId" = $2 AND "jobId" = $3 AND "sessionId" = $4 AND "fillTurnId" = $5 AND "workerTaskId" = $6 FOR UPDATE`,
  [intent.applicationTaskId, intent.userId, intent.jobId, intent.sessionId, intent.fillTurnId, intent.workerTaskId])).rows[0]
  if (!task) return "stale"
  if (task.status === "filling" && ["browser_active", "submission_request_started"].includes(task.checkpoint ?? "")) return "claimed"
  if (task.status === "waiting_for_user" && task.checkpoint === "submission_uncertain") return "uncertain"
  if (task.status === "submitted" && task.checkpoint === "submission_verified") return "submitted"
  if (["failed"].includes(task.status) || task.status === "waiting_for_authorization" && task.checkpoint === "form_filled" ||
    task.status === "waiting_for_user" && ["submission_blocked", "user_takeover"].includes(task.checkpoint ?? "") ||
    task.status === "cancelled" && task.checkpoint === "turn_stopped_before_submit") return "final"
  return "stale"
}

async function verifiedSubmittedOutcome(client: PoolClient, identity: SubmitTerminalProofIdentity): Promise<boolean> {
  const tasks = await client.query<Record<string, unknown>>(`SELECT "status", "checkpoint", "workerTaskId" FROM "application_tasks"
    WHERE "id"=$1 AND "userId"=$2 AND "jobId"=$3 AND "sessionId"=$4 AND "fillTurnId"=$5 FOR UPDATE`,
  [identity.applicationTaskId, identity.userId, identity.jobId, identity.sessionId, identity.fillTurnId])
  const task = tasks.rows[0]
  if (tasks.rows.length !== 1 || task?.status !== "submitted" || task.checkpoint !== "submission_verified"
    || task.workerTaskId !== identity.workerTaskId) return false
  const jobs = await client.query<Record<string, unknown>>(`SELECT "status", "workflowState", "appliedAt" FROM "Job"
    WHERE "id"=$1 AND "userId"=$2 FOR UPDATE`, [identity.jobId, identity.userId])
  const job = jobs.rows[0]
  if (jobs.rows.length !== 1 || job?.status !== "applied" || job.workflowState !== "submitted" || !job.appliedAt) return false
  const attempts = await client.query<Record<string, unknown>>(`SELECT "id", "userId", "jobId", "receiptId", "constraintHash",
      "artifactHash", "state", "responseRef", "errorCode" FROM "submission_attempt" WHERE "receiptId"=$1 FOR UPDATE`,
  [identity.approvalId])
  const attempt = attempts.rows[0]
  if (attempts.rows.length !== 1 || !attempt || attempt.userId !== identity.userId || attempt.jobId !== identity.jobId
    || attempt.receiptId !== identity.approvalId || attempt.constraintHash !== identity.constraintHash
    || attempt.state !== "submitted" || attempt.responseRef !== `application:${identity.applicationTaskId}`
    || attempt.errorCode !== null || typeof attempt.artifactHash !== "string" || !/^[a-f0-9]{64}$/.test(attempt.artifactHash)) return false
  const approvals = await client.query<Record<string, unknown>>(`SELECT "id", "userId", "sessionId", "turnId", "taskId", "jobId",
      "type", "toolCallId", "status", "scopeHash", "resourceHash", "consumedAt", "payload"
    FROM "agent_approvals" WHERE "id"=$1 FOR UPDATE`, [identity.approvalId])
  const approval = approvals.rows[0]
  const payload = approval?.payload
  if (approvals.rows.length !== 1 || !approval || !payload || typeof payload !== "object" || Array.isArray(payload)) return false
  const approvalPayload = payload as Record<string, unknown>
  return approval.id === identity.approvalId && approval.userId === identity.userId && approval.sessionId === identity.sessionId
    && approval.turnId === identity.fillTurnId && approval.taskId === identity.applicationTaskId && approval.jobId === identity.jobId
    && approval.type === "submit_application" && approval.toolCallId === `application-submit:${identity.applicationTaskId}`
    && approval.status === "consumed" && approval.scopeHash === identity.constraintHash
    && approval.resourceHash === attempt.artifactHash && approval.consumedAt !== null && approval.consumedAt !== undefined
    && approvalPayload.applicationTaskId === identity.applicationTaskId && approvalPayload.jobId === identity.jobId
}

/** Success is recorded only after the native consumed approval and submitted attempt agree exactly. */
export async function persistSuccessfulSubmitTerminalObservation(
  client: PoolClient, intent: IdentityInput, observation?: ApplicationSubmitTerminalObservation,
): Promise<boolean> {
  if (observation && (!isValidApplicationSubmitTerminalObservation(observation) || observation.terminalState !== "completed")) return false
  const identity = proofIdentity(intent)
  if (!await verifiedSubmittedOutcome(client, identity)) return false
  const existing = await readProof(client, identity)
  if (existing.present) {
    return existing.proof?.terminalState === "completed" && (!observation || sameObservation(existing.proof, observation))
  }
  return observation ? writeProof(client, identity, observation) : false
}
