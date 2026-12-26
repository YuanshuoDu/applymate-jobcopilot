import { randomUUID } from "node:crypto"

import type pg from "pg"

import { classifyTurnFailure, COGNITIVE_AGENDA_RESUME_FENCE_INVALID, createTurnDlqEvent, recordTurnDlq,
  TURN_DLQ_TOPIC, TURN_MAX_ATTEMPTS, type TurnDlqEvent } from "./dlq.js"
import { expireTurnLease, releaseTurnLease, releaseTurnLeaseWithTerminalDlq, TurnLeaseError, type TurnLease } from "./lease.js"
import { signalWasInterrupted, type RootAbortController } from "../interrupt/registry.js"
import { isSessionPauseRequestedError } from "../session-gate.js"
import { releaseTurnLeaseForPause } from "./pause-lease-release.js"
import { releaseCommittedQuestionSteeringRefresh } from "./turn-queue-state-refresh.js"
import { safePersistedInterrupt } from "./turn-interrupt-probe.js"
import type { TurnHeartbeat } from "./heartbeat.js"
import type { RunTurnJobOptions, TurnExecutionResult } from "./turn-queue.js"

type Row = { id: string; topic: string; aggregateId: string; idempotencyKey: string; payloadMatches: boolean }
export type TerminalTurnDlqEvent = TurnDlqEvent & { reason_code: "schema_invalid_payload" | "max_retries_exhausted" }
const SAFE_TERMINAL_DLQ_ERROR_CODES = new Set(["invalid_payload", "turn_execution_error", COGNITIVE_AGENDA_RESUME_FENCE_INVALID])
const TERMINAL_DLQ_EVENT_KEYS = new Set(["turnId", "sessionId", "ownerId", "attemptsMade", "reason_code", "error_code"])

function conflict(): Error {
  const error = new Error("Turn terminal DLQ persistence conflict")
  error.name = "TurnTerminalDlqConflict"
  return error
}

/** Adds the final failure receipt only inside the exact terminal lease transaction. */
export async function writeTerminalTurnDlqWithClient(
  client: Pick<pg.PoolClient, "query">,
  current: TurnLease,
  event: TerminalTurnDlqEvent,
): Promise<void> {
  let payload: TerminalTurnDlqEvent
  try {
    if (!event || typeof event !== "object" || Array.isArray(event)) throw conflict()
    const prototype = Object.getPrototypeOf(event), keys = Reflect.ownKeys(event)
    if ((prototype !== Object.prototype && prototype !== null) || keys.length !== TERMINAL_DLQ_EVENT_KEYS.size
      || keys.some(key => typeof key !== "string" || !TERMINAL_DLQ_EVENT_KEYS.has(key))) throw conflict()
    const descriptors = Object.getOwnPropertyDescriptors(event)
    const read = (key: keyof TerminalTurnDlqEvent): unknown => {
      const descriptor = descriptors[key]
      return descriptor && Object.prototype.hasOwnProperty.call(descriptor, "value") ? descriptor.value : undefined
    }
    const candidate = { turnId: read("turnId"), sessionId: read("sessionId"), ownerId: read("ownerId"),
      attemptsMade: read("attemptsMade"), reason_code: read("reason_code"), error_code: read("error_code") }
    if (typeof candidate.turnId !== "string" || candidate.turnId !== current.turnId
      || typeof candidate.sessionId !== "string" || candidate.sessionId !== current.sessionId
      || typeof candidate.ownerId !== "string" || candidate.ownerId !== current.ownerId
      || typeof candidate.attemptsMade !== "number" || !Number.isSafeInteger(candidate.attemptsMade) || candidate.attemptsMade < 1
      || (candidate.reason_code !== "schema_invalid_payload" && candidate.reason_code !== "max_retries_exhausted")
      || typeof candidate.error_code !== "string" || !SAFE_TERMINAL_DLQ_ERROR_CODES.has(candidate.error_code)) throw conflict()
    payload = { turnId: candidate.turnId, sessionId: candidate.sessionId, ownerId: candidate.ownerId,
      attemptsMade: candidate.attemptsMade, reason_code: candidate.reason_code, error_code: candidate.error_code }
  } catch {
    throw conflict()
  }
  const key = `turn-dlq:${current.turnId}:${payload.attemptsMade}:${payload.reason_code}`
  const serializedPayload = JSON.stringify(payload)
  const inserted = await client.query(
    `INSERT INTO "agent_outbox" ("id", "topic", "aggregateId", "idempotencyKey", "payload")
     VALUES ($1,$2,$3,$4,$5::jsonb) ON CONFLICT ("idempotencyKey") DO NOTHING`,
    [randomUUID(), TURN_DLQ_TOPIC, current.sessionId, key, serializedPayload],
  )
  if (inserted.rowCount !== 0 && inserted.rowCount !== 1) throw conflict()
  const rows = await client.query<Row>(`SELECT "id","topic","aggregateId","idempotencyKey",
      ("payload"=$4::jsonb) AS "payloadMatches" FROM "agent_outbox"
    WHERE "idempotencyKey"=$1 AND "topic"=$2 AND "aggregateId"=$3 FOR UPDATE`,
  [key, TURN_DLQ_TOPIC, current.sessionId, serializedPayload])
  const row = rows.rows[0]
  if (rows.rows.length !== 1 || typeof row?.id !== "string" || row.topic !== TURN_DLQ_TOPIC
    || row.aggregateId !== current.sessionId || row.idempotencyKey !== key || row.payloadMatches !== true) throw conflict()
}

export async function executeAndSettleClaimedTurn(options: RunTurnJobOptions, attemptsMade: number,
  heartbeat: Pick<TurnHeartbeat, "currentLease" | "lost">, root: RootAbortController | undefined, signal: AbortSignal):
  Promise<TurnExecutionResult | { status: "skipped" | "dead_lettered" | "requeued"; reasonCode: string }> {
  let strictTerminalReleaseInProgress = false
  try {
    const result = await Promise.race([
      options.execute({ lease: heartbeat.currentLease, signal }),
      heartbeat.lost.then(error => { throw error }),
    ])
    if (result.status === "waiting_for_dependency" && result.waitId && options.waitHandoff) {
      await options.waitHandoff({ lease: heartbeat.currentLease, waitId: result.waitId, now: options.now?.() ?? new Date() })
      return result
    }
    strictTerminalReleaseInProgress = !!options.terminalLocatorOptions && (result.status === "failed" || result.status === "interrupted")
    const released = await releaseTurnLease(options.pool, heartbeat.currentLease, result.status, options.now?.() ?? new Date(),
      result.status === "failed" || result.status === "interrupted" ? options.terminalLocatorOptions : undefined)
    if (!released && strictTerminalReleaseInProgress) {
      if (await safePersistedInterrupt(options.pool, heartbeat.currentLease, options.isInterrupted)) {
        strictTerminalReleaseInProgress = false
        return { status: "interrupted", summary: "Turn stopped by a persisted interrupt" }
      }
      throw new TurnLeaseError("lease_lost", "Terminal Turn release was not confirmed")
    }
    strictTerminalReleaseInProgress = false
    if (!released && (root?.stopped || await safePersistedInterrupt(options.pool, heartbeat.currentLease, options.isInterrupted))) {
      return { status: "interrupted", summary: "Turn stopped by a persisted interrupt" }
    }
    if (!released) throw new TurnLeaseError("lease_lost", "Turn lease was fenced before completion")
    return result
  } catch (error: unknown) {
    if (strictTerminalReleaseInProgress) throw error
    if (isSessionPauseRequestedError(error)) {
      await releaseTurnLeaseForPause(options.pool, heartbeat.currentLease, options.now?.() ?? new Date()).catch(() => undefined)
      return { status: "requeued", reasonCode: "session_pause_requested" }
    }
    if (root?.stopped || signalWasInterrupted(signal)) {
      if (options.terminalLocatorOptions) {
        if (await safePersistedInterrupt(options.pool, heartbeat.currentLease, options.isInterrupted)) {
          return { status: "interrupted", summary: "Turn stopped by a persisted interrupt" }
        }
        throw new TurnLeaseError("lease_lost", "An in-memory Stop did not confirm durable terminal state")
      }
      await releaseTurnLease(options.pool, heartbeat.currentLease, "interrupted", options.now?.() ?? new Date(), options.terminalLocatorOptions).catch(() => undefined)
      return { status: "interrupted", summary: "Turn stopped by a persisted interrupt" }
    }
    if (error instanceof TurnLeaseError && error.code === "lease_lost" && await safePersistedInterrupt(options.pool, heartbeat.currentLease, options.isInterrupted)) {
      if (options.terminalLocatorOptions) return { status: "interrupted", summary: "Turn stopped by a persisted interrupt" }
      await releaseTurnLease(options.pool, heartbeat.currentLease, "interrupted", options.now?.() ?? new Date(), options.terminalLocatorOptions).catch(() => undefined)
      return { status: "interrupted", summary: "Turn stopped by a persisted interrupt" }
    }
    const refreshHandoff = await releaseCommittedQuestionSteeringRefresh(error, options.pool, heartbeat.currentLease, options.now?.() ?? new Date())
    if (refreshHandoff) return refreshHandoff
    const decision = classifyTurnFailure(error, attemptsMade, TURN_MAX_ATTEMPTS)
    if (decision.disposition === "skip") return { status: "skipped", reasonCode: decision.reasonCode }
    if (decision.disposition === "retry") {
      if (decision.reasonCode === "lease_lost") {
        await expireTurnLease(options.pool, heartbeat.currentLease, options.now?.() ?? new Date()).catch(() => undefined)
        return { status: "requeued", reasonCode: decision.reasonCode }
      }
      await releaseTurnLease(options.pool, heartbeat.currentLease, "queued", options.now?.() ?? new Date()).catch(() => undefined)
      throw error
    }
    if (options.terminalLocatorOptions) {
      const event = createTurnDlqEvent(heartbeat.currentLease, attemptsMade + 1, decision.reasonCode, error)
      const settled = await releaseTurnLeaseWithTerminalDlq(options.pool, heartbeat.currentLease, options.now?.() ?? new Date(),
        options.terminalLocatorOptions, event, writeTerminalTurnDlqWithClient)
      if (settled === "committed") return { status: "dead_lettered", reasonCode: decision.reasonCode }
      if (settled === "replayed") return { status: "skipped", reasonCode: "terminal_already_committed" }
      throw new TurnLeaseError("lease_lost", "Terminal failure settlement was not confirmed")
    }
    await recordTurnDlq(options.pool, heartbeat.currentLease, attemptsMade + 1, decision.reasonCode, error)
    await releaseTurnLease(options.pool, heartbeat.currentLease, "failed", options.now?.() ?? new Date(), options.terminalLocatorOptions).catch(() => undefined)
    return { status: "dead_lettered", reasonCode: decision.reasonCode }
  }
}
