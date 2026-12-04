import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { canonicalJson } from "@jobcopilot/shared"
import type { Pool, PoolClient } from "pg"
import { createPgApprovalStore } from "../runtime/approval/pg-store.js"
import { acquireRootTaskHistoryChronologyLock, readRootTaskHistoryChronologyWitness } from "../runtime/context/root-task-history-chronology-witness.js"
import { executionOwnerFence } from "../runtime/execution-owner.js"
import { parkedSettledFillProof, readApprovedFillSettledTerminalProof, type ApprovedFillSettledTerminalProof } from "../runtime/turns/approved-fill-settled-terminal-proof.js"
import { createSettledApprovedFillTerminalAdmission, settledApprovedFillTerminalAdmissionData, SETTLED_FILL_NOMINATED_PROOF_KEYS,
  settledFillTerminalStepId, type SettledApprovedFillTerminalNomination } from "../runtime/turns/settled-approved-fill-terminal-admission.js"
import { commitSettledApprovedFillTerminalInTransaction } from "../runtime/turns/turn-engine-terminal-commit.js"
import { withTurnTerminalTransaction } from "../runtime/turns/turn-engine-terminal-transaction.js"
import { claimParkedSettledFillResume, lockSettledFillResumeScope, type SettledFillResumeReceipt } from "./settled-approved-fill-resume-claim.js"
import { parseSettledApprovedFillResumeOutboxRow } from "./settled-approved-fill-resume-outbox.js"
import { observeSettledFillResume, type SettledFillResumeObserver, type SettledFillResumeStage } from "./settled-approved-fill-resume-observation.js"

type Payload = SettledFillResumeReceipt["payload"]
type Row = Record<string, unknown>
type ConsumeResult = Readonly<{ kind: "unavailable" } | { kind: "completed" | "already_completed"; finalItemId: string }>
const UNAVAILABLE = Object.freeze({ kind: "unavailable" } as const)
class InvalidParkedSettlement extends Error {}

function receiptParameters(receipt: SettledFillResumeReceipt) {
  return [receipt.id, receipt.idempotencyKey, receipt.topic, receipt.aggregateId, JSON.stringify(receipt.payload)]
}

async function persistedReceiptState(client: PoolClient, receipt: SettledFillResumeReceipt): Promise<"pending" | "acknowledged" | null> {
  const { rows } = await client.query<Row>(`SELECT "id","topic","aggregateId","idempotencyKey","payload","publishedAt","attemptCount","lastError"
    FROM "agent_outbox" WHERE "id"=$1 OR "idempotencyKey"=$2 LIMIT 2`, [receipt.id, receipt.idempotencyKey])
  if (rows.length !== 1) return null
  const { publishedAt, attemptCount, lastError, ...identity } = rows[0]!
  if (lastError !== null || !isDeepStrictEqual(parseSettledApprovedFillResumeOutboxRow(identity), receipt)) return null
  if (publishedAt === null && attemptCount === 0) return "pending"
  return publishedAt instanceof Date && Number.isFinite(publishedAt.getTime()) && attemptCount === 1 ? "acknowledged" : null
}

async function acknowledge(client: PoolClient, receipt: SettledFillResumeReceipt): Promise<void> {
  const acknowledgement = await client.query<{ id: string }>(`UPDATE "agent_outbox" SET "publishedAt"=clock_timestamp(),"attemptCount"=1
    WHERE "id"=$1 AND "idempotencyKey"=$2 AND "topic"=$3 AND "aggregateId"=$4 AND "payload"=$5::jsonb
      AND "publishedAt" IS NULL AND "attemptCount"=0 AND "lastError" IS NULL RETURNING "id"`, receiptParameters(receipt))
  if (acknowledgement.rowCount !== 1 || acknowledgement.rows.length !== 1 || acknowledgement.rows[0]?.id !== receipt.id)
    throw new Error("settled_fill_resume_ack_unconfirmed")
}

function matchesHandoff(payload: Payload, proof: ApprovedFillSettledTerminalProof): boolean {
  const coordinates = ["userId","sessionId","fillTurnId","rootTaskId","applicationTaskId","jobId","approvalId","workerTaskId",
    "submissionAttemptId","executionId","startedEventId","settledEventId","terminalEventId"] as const
  return proof.approvalScopeHash === payload.constraintHash && coordinates.every(key => proof[key] === payload[key])
}

async function readCommittedHandoff(client: PoolClient, payload: Payload, handoffHash: string, leaseVersion: number, rootResult: unknown): Promise<string | null> {
  const { userId, sessionId, fillTurnId: turnId, rootTaskId } = payload
  const eventId = `turn:${turnId}:event:turn-completed`
  const { rows } = await client.query<Row>(`SELECT step."id" AS "stepId",step."ordinal",turn."finalResponse",item."id" AS "finalItemId",
      item."content"->'final' AS "final"
    FROM "agent_events" event JOIN "agent_steps" step ON step."id"=event."correlationId" AND step."sessionId"=$1
      AND step."turnId"=$2 AND step."taskId"=$3
    JOIN "agent_items" item ON item."id"=event."itemId" AND item."sessionId"=$1 AND item."turnId"=$2 AND item."taskId"=$3 AND item."stepId"=step."id"
    JOIN "agent_turns" turn ON turn."id"=$2 AND turn."sessionId"=$1 AND turn."userId"=$5 AND turn."rootTaskId"=$3
    WHERE event."id"=$4 AND event."sessionId"=$1 AND event."turnId"=$2 AND event."taskId"=$3 AND event."type"='turn.completed'
      AND step."finishReason"='stop' AND step."errorCode" IS NULL AND step."inputTokens"=0 AND step."outputTokens"=0
      AND step."estimatedCostUsd"=0 AND step."consumedInputIds"='[]'::jsonb AND step."modelProfileSnapshot"='{}'::jsonb
      AND step."providerResponseId" IS NULL AND step."providerConversationId" IS NULL
    LIMIT 2`, [sessionId, turnId, rootTaskId, eventId, userId])
  const row = rows[0]
  if (rows.length !== 1 || !row || typeof row.ordinal !== "number" || !Number.isSafeInteger(row.ordinal) || row.ordinal < 1
    || typeof row.finalItemId !== "string" || typeof row.finalResponse !== "string") return null
  const stepId = settledFillTerminalStepId({ turnId, leaseVersion }, row.ordinal, handoffHash)
  if (row.stepId !== stepId || row.finalItemId !== `turn:${turnId}:item:final:${stepId}`) return null
  let final: Row
  try { final = JSON.parse(row.finalResponse) as Row } catch { return null }
  if (!final || final.schemaVersion !== "agent-harness.v2.final" || final.completed !== true
    || !isDeepStrictEqual(final.evidenceRefs, ["approved-fill-settled-worker-outcome"])
    || !isDeepStrictEqual(row.final, final) || !isDeepStrictEqual(rootResult, {
    status: "completed", finalItemId: row.finalItemId, waitId: null, stepCount: final.stepCount, toolCallCount: final.toolCallCount,
  })) return null
  const witness = await readRootTaskHistoryChronologyWitness(client, { userId, sessionId, turnId, rootTaskId, boundary: "root_terminal", boundaryEventId: eventId })
  return witness ? row.finalItemId : null
}

async function observeRead<T>(observer: SettledFillResumeObserver | undefined, stage: SettledFillResumeStage,
  read: () => Promise<T>, accepted: (value: T) => boolean, reportEntry = true): Promise<T> {
  if (reportEntry) observeSettledFillResume(observer, stage, "entered")
  try {
    const value = await read()
    if (observer) {
      try { observeSettledFillResume(observer, stage, accepted(value) ? "advanced" : "unavailable") } catch { /* Diagnostic only. */ }
    }
    return value
  } catch (error) { observeSettledFillResume(observer, stage, "exception"); throw error }
}

/** Consumes one exact private handoff. The caller selects the receipt, never an ordinary Turn job. */
export async function consumeSettledApprovedFillResume(pool: Pool, candidate: unknown,
  observer?: SettledFillResumeObserver): Promise<ConsumeResult> {
  const receipt = parseSettledApprovedFillResumeOutboxRow(candidate)
  if (!receipt) return UNAVAILABLE
  const { payload } = receipt, { userId, rootTaskId, applicationTaskId, approvalId } = payload
  const handoffHash = createHash("sha256").update(canonicalJson(receipt), "utf8").digest("hex")
  let ackWritten = false, scopeReadStarted = false
  observeSettledFillResume(observer, "scope", "entered")
  try {
    const result = await withTurnTerminalTransaction<ConsumeResult>(pool, userId, {
      guarded: true, reviewedFillSourceFence: true, requireCommitAcknowledgement: true,
    }, async client => {
      scopeReadStarted = true
      const locked = await observeRead(observer, "scope", async () => {
        const chronologyLock = await acquireRootTaskHistoryChronologyLock(client, userId)
        const scope = await lockSettledFillResumeScope(client, payload)
        return scope ? { chronologyLock, scope } : null
      }, Boolean, false)
      if (!locked) return UNAVAILABLE
      const { chronologyLock, scope } = locked
      const state = await observeRead(observer, "receipt_state", () => persistedReceiptState(client, receipt), Boolean)
      if (state === "acknowledged" && scope.status === "completed") {
        const finalItemId = await readCommittedHandoff(client, payload, handoffHash, scope.leaseVersion, scope.rootResult)
        observeSettledFillResume(observer, "receipt_state", finalItemId ? "replay" : "unavailable")
        return finalItemId ? { kind: "already_completed", finalItemId } : UNAVAILABLE
      }
      if (state !== "pending" || scope.status !== "parked") {
        observeSettledFillResume(observer, "receipt_state", "unavailable")
        return UNAVAILABLE
      }

      const claimed = await claimParkedSettledFillResume(client, scope, payload, observer)
      if (!claimed) return UNAVAILABLE
      const { lease, accounting } = claimed
      const approvals = createPgApprovalStore(pool, { userId })
      const proof = await observeRead(observer, "terminal_proof", () => readApprovedFillSettledTerminalProof(client,
        { lease, rootTaskId, applicationTaskId, approvalId, approvals }, parkedSettledFillProof), value => !!value && matchesHandoff(payload, value))
      if (!proof || !matchesHandoff(payload, proof)) throw new InvalidParkedSettlement()
      const nomination = { schemaVersion: "agent-harness.v2.approved-fill-terminal-nomination.v1",
        ...Object.fromEntries(SETTLED_FILL_NOMINATED_PROOF_KEYS.map(key => [key, proof[key]])),
      } as SettledApprovedFillTerminalNomination
      const descriptor = createSettledApprovedFillTerminalAdmission({ nomination, lease, rootTaskId, approvals, handoffHash,
        ordinal: accounting.nextOrdinal, inputThroughSequence: accounting.inputThroughSequence,
        stepCount: accounting.stepCount, toolCallCount: accounting.toolCallCount, usage: accounting.usage })
      const data = settledApprovedFillTerminalAdmissionData(descriptor)
      const owner = executionOwnerFence({ kind: "turn", taskId: rootTaskId, lease })
      if (!data || owner.kind !== "turn") throw new Error("settled_fill_resume_descriptor_unconfirmed")
      const completed = await observeRead(observer, "terminal_write", () => commitSettledApprovedFillTerminalInTransaction({ client, chronologyLock }, {
        ...data.terminal, owner, response: data.response, now: lease.leaseStartedAt,
      }, descriptor), () => true)
      await observeRead(observer, "ack", () => acknowledge(client, receipt), () => true)
      ackWritten = true
      return { kind: "completed", finalItemId: completed.finalItemId }
    })
    if (result.kind === "completed" || result.kind === "already_completed") {
      observeSettledFillResume(observer, "commit", result.kind === "completed" ? "advanced" : "replay")
    }
    return result
  } catch (error: unknown) {
    if (!scopeReadStarted) observeSettledFillResume(observer, "scope", "exception")
    if (ackWritten) observeSettledFillResume(observer, "commit", "exception")
    if (error instanceof InvalidParkedSettlement) return UNAVAILABLE
    throw error
  }
}
