import type pg from "pg"
import { OPEN_SESSION } from "../session-gate.js"
import { lockLinkedRootTerminalGraph } from "../context/root-task-history-chronology-locator.js"
import { insertRootTaskHistoryEligibleCandidate } from "../context/root-task-history-eligible-window-insert.js"
import { acquireRootTaskHistoryChronologyLock, appendRootTaskHistoryChronologyWitness, readRootTaskHistoryChronologyWitness } from "../context/root-task-history-chronology-witness.js"
import { prepareSuccessfulRootTerminalMaintenance, type RootTaskHistoryTerminalWitnessEvidence, type TerminalLocatorOptIn } from "./turn-engine-terminal-history.js"
import type { LeasePool, LeaseReleaseStatus, TurnLease } from "./lease.js"
import { hasPersistedNoProgressTerminalReceipt, LeaseUnavailable, transaction, withOpenLease } from "./lease-transaction.js"
import { TurnEngineError } from "./turn-engine-output.js"
import type { TerminalTurnDlqEvent } from "./turn-queue-terminal-settlement.js"
type Row = Record<string, unknown>
type Client = pg.PoolClient
type TerminalMaintenance = Awaited<ReturnType<typeof prepareSuccessfulRootTerminalMaintenance>>
type TerminalDlqWriter = (client: Client, current: TurnLease, event: TerminalTurnDlqEvent) => Promise<void>
function conflict(): Error {
  const error = new Error("TurnEngine persistence conflict: root terminal chronology receipt")
  error.name = "TurnEnginePersistenceConflict"
  return error
}
function candidateConflict(): TurnEngineError {
  return new TurnEngineError("persistence_conflict", "Root task history candidate source could not be verified.")
}
function terminalRoot(row: Row | undefined, rootTaskId: string, status: "failed" | "interrupted"): boolean {
  return !!row && row.id === rootTaskId && row.rootTaskId === rootTaskId && row.parentTaskId === null
    && row.role === "orchestrator" && row.taskType === "root" && row.status === status
    && row.leaseOwner === null && row.leaseExpiresAt === null && Number(row.attemptCount) === 1
    && row.completedAt != null && row.closedAt == null && row.nextAttemptAt == null
}
async function sessionLock(client: Client, current: TurnLease): Promise<void> {
  const result = await client.query(`SELECT session."id" FROM "agent_sessions" AS session
    WHERE session."id"=$1 AND session."userId"=$2 AND ${OPEN_SESSION} FOR UPDATE`, [current.sessionId, current.userId])
  if (!result.rows[0]) throw new LeaseUnavailable("Turn session is no longer open")
}
async function preReadRootTaskId(client: Client, current: TurnLease, now: Date): Promise<string | null | undefined> {
  const result = await client.query<Row>(`SELECT "rootTaskId" FROM "agent_turns"
    WHERE "id"=$1 AND "sessionId"=$2 AND "userId"=$3 AND "leaseOwnerId"=$4 AND "leaseVersion"=$5
      AND "leaseExpiresAt">$6 AND "status"='in_progress'`,
  [current.turnId, current.sessionId, current.userId, current.ownerId, current.leaseVersion, now])
  if (result.rows.length > 1) throw conflict()
  if (result.rows.length === 0) return undefined
  const rootTaskId = result.rows[0]?.rootTaskId
  if (rootTaskId !== null && (typeof rootTaskId !== "string" || !rootTaskId.trim())) throw conflict()
  return rootTaskId as string | null
}
async function appendTerminalWitness(client: Client, current: TurnLease, status: "failed" | "interrupted", rootTaskId: unknown,
  lock: Awaited<ReturnType<typeof acquireRootTaskHistoryChronologyLock>>, options?: TerminalLocatorOptIn):
  Promise<RootTaskHistoryTerminalWitnessEvidence | undefined> {
  if (typeof rootTaskId !== "string" || !rootTaskId.trim()) return "unavailable"
  const rootResult = await client.query<Row>(`SELECT "id","rootTaskId","parentTaskId","role","taskType","status","leaseOwner","leaseExpiresAt",
    "attemptCount","completedAt","closedAt","nextAttemptAt" FROM "sub_agent_tasks"
    WHERE "id"=$1 AND "sessionId"=$2 AND "turnId"=$3 AND "rootTaskId"=$1 FOR UPDATE`, [rootTaskId, current.sessionId, current.turnId])
  if (rootResult.rows.length !== 1 || !terminalRoot(rootResult.rows[0], rootTaskId, status)) return "unavailable"
  const type = status === "failed" ? "turn.failed" : "turn.interrupted"
  const key = status === "failed" ? `turn:${current.turnId}:event:turn-failed:` : `turn:${current.turnId}:event:turn-interrupted`
  const events = await client.query<Row>(`SELECT "id" FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2 AND "taskId"=$3
    AND "type"=$4 AND "actor"='orchestrator' AND "correlationId"=$2
    AND (("type"='turn.failed' AND left("idempotencyKey",char_length($5))=$5) OR ("type"='turn.interrupted' AND "idempotencyKey"=$5))
    AND "payload"->>'turnId'=$2 AND "payload"->>'taskId'=$3 FOR SHARE`,
  [current.sessionId, current.turnId, rootTaskId, type, key])
  if (events.rows.length !== 1 || typeof events.rows[0]?.id !== "string") return "unavailable"
  const input = { userId: current.userId, sessionId: current.sessionId, turnId: current.turnId, rootTaskId,
    boundary: "root_terminal" as const, boundaryEventId: events.rows[0].id }
  const prior = await readRootTaskHistoryChronologyWitness(client, input)
  if (prior) return { terminalEventId: input.boundaryEventId, ...prior }
  const locator = options?.persistTerminalLocator === true && await lockLinkedRootTerminalGraph(client, { ...input, status })
    ? options : undefined
  await appendRootTaskHistoryChronologyWitness(client, input, lock, locator)
  if (options?.persistEligibleCandidate === true) {
    const candidate = await insertRootTaskHistoryEligibleCandidate(client, {
      userId: current.userId, sessionId: current.sessionId, turnId: current.turnId, rootTaskId,
    }, lock)
    switch (candidate.status) {
      case "inserted":
      case "exact":
      case "ineligible":
        break
      case "incompatible":
      default:
        throw candidateConflict()
    }
  }
}
async function noProgressReplayWitness(client: Client, current: TurnLease): Promise<void> {
  if (!await hasPersistedNoProgressTerminalReceipt(client, current)) throw new LeaseUnavailable("Turn lease is no longer owned")
  const rows = await client.query<Row>(`SELECT "id" FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2
    AND "idempotencyKey"=$3 AND "type"='turn.failed' AND "actor"='orchestrator' AND "taskId" IS NOT NULL FOR SHARE`,
  [current.sessionId, current.turnId, `turn:${current.turnId}:event:turn-failed:no_progress`])
  if (rows.rows.length !== 1 || typeof rows.rows[0]?.id !== "string") throw conflict()
  const rootTaskId = await client.query<Row>(`SELECT "rootTaskId" FROM "agent_turns" WHERE "id"=$1 AND "sessionId"=$2 AND "userId"=$3 AND "leaseVersion"=$4`,
    [current.turnId, current.sessionId, current.userId, current.leaseVersion])
  if (typeof rootTaskId.rows[0]?.rootTaskId !== "string") throw conflict()
  await readRootTaskHistoryChronologyWitness(client, { userId: current.userId, sessionId: current.sessionId, turnId: current.turnId,
    rootTaskId: rootTaskId.rows[0].rootTaskId, boundary: "root_terminal", boundaryEventId: rows.rows[0].id })
}
const PROVIDER_RESULT_UNKNOWN = "provider_result_unknown"
const PROVIDER_RESULT_UNKNOWN_RECEIPT = "agent.plan.provider_result_unknown_receipt"
function object(value: unknown): Row {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : {}
}
function nonempty(value: unknown): value is string { return typeof value === "string" && !!value.trim() && value.trim() === value }
async function providerResultUnknownReplayWitness(client: Client, current: TurnLease): Promise<void> {
  const unavailable = () => { throw new LeaseUnavailable("Turn lease is no longer owned") }
  const turns = await client.query<Row>(`SELECT "rootTaskId","leaseVersion","status","leaseOwnerId","leaseExpiresAt","completedAt","error","finalResponse"
    FROM "agent_turns" WHERE "id"=$1 AND "sessionId"=$2 AND "userId"=$3 AND "leaseVersion"=$4
      AND "status"='failed' AND "leaseOwnerId" IS NULL AND "leaseExpiresAt" IS NULL AND "error"=$5
      AND "completedAt" IS NOT NULL AND "finalResponse" IS NULL FOR SHARE`,
  [current.turnId, current.sessionId, current.userId, current.leaseVersion, PROVIDER_RESULT_UNKNOWN])
  const rootTaskId = turns.rows[0]?.rootTaskId
  if (turns.rows.length !== 1 || !nonempty(rootTaskId)) return unavailable()
  const roots = await client.query<Row>(`SELECT "id","rootTaskId","parentTaskId","role","taskType","status","leaseOwner","leaseExpiresAt",
    "attemptCount","completedAt","closedAt","nextAttemptAt","failureReason","result" FROM "sub_agent_tasks"
    WHERE "id"=$1 AND "sessionId"=$2 AND "turnId"=$3 AND "rootTaskId"=$1 FOR SHARE`,
  [rootTaskId, current.sessionId, current.turnId])
  const root = roots.rows[0], result = object(root?.result)
  if (roots.rows.length !== 1 || !terminalRoot(root, rootTaskId, "failed") || root?.failureReason !== PROVIDER_RESULT_UNKNOWN
    || result.status !== "failed" || result.errorCode !== PROVIDER_RESULT_UNKNOWN) return unavailable()
  const steps = await client.query<Row>(`SELECT "id","status","errorCode","attempt","completedAt" FROM "agent_steps"
    WHERE "id" IS NOT NULL AND "sessionId"=$1 AND "turnId"=$2 AND "taskId"=$3 AND "status"='failed'
      AND "errorCode"=$4 AND "attempt"=1 AND "completedAt" IS NOT NULL ORDER BY "ordinal" DESC,"attempt" DESC LIMIT 2 FOR SHARE`,
  [current.sessionId, current.turnId, rootTaskId, PROVIDER_RESULT_UNKNOWN])
  const step = steps.rows[0], stepId = step?.id
  if (steps.rows.length !== 1 || !nonempty(stepId)) return unavailable()
  const stepKey = `turn:${current.turnId}:event:step-failed:${stepId}`
  const turnKey = `turn:${current.turnId}:event:turn-failed:${PROVIDER_RESULT_UNKNOWN}`
  const receiptKey = `turn:${current.turnId}:event:provider-result-unknown:${stepId}`
  const events = await client.query<Row>(`SELECT "id","type","actor","itemId","taskId","correlationId","causationId","idempotencyKey","payload"
    FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2 AND "taskId"=$3 AND "actor"='orchestrator'
      AND (("type"='step.completed' AND "idempotencyKey"=$4) OR ("type"='turn.failed' AND "idempotencyKey"=$5)
        OR ("type"=$6 AND "idempotencyKey"=$7)) FOR SHARE`,
  [current.sessionId, current.turnId, rootTaskId, stepKey, turnKey, PROVIDER_RESULT_UNKNOWN_RECEIPT, receiptKey])
  const byType = new Map(events.rows.map(event => [event.type, event]))
  const stepEvent = byType.get("step.completed"), turnEvent = byType.get("turn.failed")
  const receiptEvent = byType.get(PROVIDER_RESULT_UNKNOWN_RECEIPT), receipt = object(receiptEvent?.payload)
  const receiptKeys = "agendaEventId,contextDigest,modelFailedEventId,modelStartedEventId,rootTaskId,schemaVersion,sessionId,stepId,terminalLeaseVersion,terminalOwnerId,turnId,usage,userId"
  if (events.rows.length !== 3 || !stepEvent || !turnEvent || !receiptEvent || stepEvent.itemId !== null || turnEvent.itemId !== null
    || !nonempty(turnEvent.id)
    || stepEvent.correlationId !== stepId || stepEvent.idempotencyKey !== stepKey || stepEvent.payload === null
    || object(stepEvent.payload).status !== "failed" || object(stepEvent.payload).errorCode !== PROVIDER_RESULT_UNKNOWN
    || object(stepEvent.payload).stepId !== stepId || object(stepEvent.payload).taskId !== rootTaskId
    || turnEvent.correlationId !== current.turnId || turnEvent.idempotencyKey !== turnKey
    || object(turnEvent.payload).turnId !== current.turnId || object(turnEvent.payload).taskId !== rootTaskId
    || object(turnEvent.payload).errorCode !== PROVIDER_RESULT_UNKNOWN || receiptEvent.correlationId !== stepId
    || receiptEvent.idempotencyKey !== receiptKey || Object.keys(receipt).sort().join(",") !== receiptKeys
    || receipt.schemaVersion !== "agent-harness.v2.provider-result-unknown.v1" || receipt.userId !== current.userId
    || receipt.sessionId !== current.sessionId || receipt.turnId !== current.turnId || receipt.rootTaskId !== rootTaskId
    || receipt.stepId !== stepId || receipt.terminalOwnerId !== current.ownerId || receipt.terminalLeaseVersion !== current.leaseVersion
    || !nonempty(receipt.agendaEventId) || typeof receipt.contextDigest !== "string" || !/^[0-9a-f]{64}$/.test(receipt.contextDigest)
    || !nonempty(receipt.modelStartedEventId) || !(receipt.modelFailedEventId === null || nonempty(receipt.modelFailedEventId))
    || receipt.usage !== "unknown" || stepEvent.causationId !== receipt.modelStartedEventId) return unavailable()
  const started = await client.query<Row>(`SELECT "id" FROM "agent_events" WHERE "id"=$1 AND "sessionId"=$2 AND "turnId"=$3
    AND "taskId"=$4 AND "type"='model.started' AND "actor"='orchestrator' AND "itemId" IS NULL
    AND "correlationId"=$5 AND "causationId"=$6 AND "idempotencyKey"=$7 FOR SHARE`,
  [receipt.modelStartedEventId, current.sessionId, current.turnId, rootTaskId, stepId, receipt.agendaEventId,
    `turn:${current.turnId}:event:model-started:${stepId}`])
  if (started.rows.length !== 1) return unavailable()
  if (receipt.modelFailedEventId !== null) {
    const failed = await client.query<Row>(`SELECT "id" FROM "agent_events" WHERE "id"=$1 AND "sessionId"=$2 AND "turnId"=$3
      AND "taskId"=$4 AND "type"='model.failed' AND "actor"='orchestrator' AND "itemId" IS NULL
      AND "correlationId"=$5 AND "causationId"=$6 AND "idempotencyKey"=$7 FOR SHARE`,
    [receipt.modelFailedEventId, current.sessionId, current.turnId, rootTaskId, stepId, receipt.modelStartedEventId,
      `turn:${current.turnId}:event:model-failed:${stepId}`])
    if (failed.rows.length !== 1) return unavailable()
  }
  const witness = await readRootTaskHistoryChronologyWitness(client, { userId: current.userId, sessionId: current.sessionId,
    turnId: current.turnId, rootTaskId, boundary: "root_terminal", boundaryEventId: turnEvent.id }, "turn.failed")
  if (!witness) return unavailable()
}
type TerminalReleaseDisposition = "committed" | "replayed" | "unavailable"
async function terminalRelease(pool: LeasePool, current: TurnLease, status: "failed" | "interrupted", now: Date,
  options?: TerminalLocatorOptIn, terminalDlq?: TerminalTurnDlqEvent, terminalDlqWriter?: TerminalDlqWriter): Promise<TerminalReleaseDisposition> {
  return transaction(pool, current.userId, async client => {
    const chronologyLock = await acquireRootTaskHistoryChronologyLock(client, current.userId)
    const rootTaskIdSnapshot = options?.maintainEligibleDirectory === true ? await preReadRootTaskId(client, current, now) : undefined
    const maintenance: TerminalMaintenance = typeof rootTaskIdSnapshot === "string" ? await prepareSuccessfulRootTerminalMaintenance(client,
      { userId: current.userId, sessionId: current.sessionId, turnId: current.turnId, rootTaskId: rootTaskIdSnapshot }, chronologyLock, options) : undefined
    await sessionLock(client, current)
    const result = await client.query<Row>(`UPDATE "agent_turns"
      SET "status"=$5,"leaseOwnerId"=NULL,"leaseExpiresAt"=NULL,"leaseStartedAt"=NULL,
        "revision"="revision"+CASE WHEN "status"=$5 THEN 0 ELSE 1 END,"completedAt"=$6,"updatedAt"=$6
      WHERE "id"=$1 AND "sessionId"=$2 AND "leaseOwnerId"=$3 AND "leaseVersion"=$4 AND "userId"=$7 AND "leaseExpiresAt">$6
        AND ("status"='in_progress' OR ("status"='waiting_for_user' AND $5='waiting_for_user')
          OR ("status"='waiting_for_approval' AND $5='waiting_for_approval')) RETURNING "rootTaskId"`,
    [current.turnId, current.sessionId, current.ownerId, current.leaseVersion, status, now, current.userId])
    if (result.rowCount !== 1) {
      if (status === "failed") {
        try { await noProgressReplayWitness(client, current); return "replayed" }
        catch (error: unknown) { if (!(error instanceof LeaseUnavailable)) throw error }
        await providerResultUnknownReplayWitness(client, current)
        return "replayed"
      }
      throw new LeaseUnavailable("Turn lease is no longer owned")
    }
    if (options?.maintainEligibleDirectory === true && (rootTaskIdSnapshot === undefined || result.rows.length !== 1
      || result.rows[0]?.rootTaskId !== rootTaskIdSnapshot)) throw conflict()
    await client.query(`UPDATE "agent_inputs" SET "status"='cancelled',"cancelledAt"=$4
      WHERE "sessionId"=$1 AND "userId"=$2 AND "targetTurnId"=$3 AND "delivery"='follow_up'
        AND "status" IN ('accepted','queued','consumed') AND "cancelledAt" IS NULL`,
    [current.sessionId, current.userId, current.turnId, now])
    const evidence = terminalDlq && rootTaskIdSnapshot === null ? undefined : await appendTerminalWitness(client, current, status, result.rows[0]?.rootTaskId, chronologyLock, options)
    if (terminalDlq && (status !== "failed" || options?.maintainEligibleDirectory !== true
      || (rootTaskIdSnapshot !== null && (typeof rootTaskIdSnapshot !== "string" || !maintenance || evidence === "unavailable")))) throw conflict()
    if (maintenance?.status === "prepared") {
      if (evidence === undefined) await maintenance.maintain()
      else {
        if (terminalDlq && !maintenance.maintainWithoutFreshWitness) throw conflict()
        await maintenance.maintainWithoutFreshWitness?.(evidence)
      }
    }
    if (terminalDlq) {
      if (!terminalDlqWriter) throw conflict()
      await terminalDlqWriter(client, current, terminalDlq)
    }
    return "committed"
  }).catch((error: unknown) => {
    if (error instanceof LeaseUnavailable) return "unavailable"
    throw error
  })
}
/** The private locator opt-in is for server callers on the migrated schema. */
export async function releaseTurnLease(pool: LeasePool, current: TurnLease, status: LeaseReleaseStatus, now = new Date(),
  options?: TerminalLocatorOptIn): Promise<boolean> {
  if (status === "failed" || status === "interrupted") return (await terminalRelease(pool, current, status, now, options)) !== "unavailable"
  return withOpenLease(pool, current, false, async client => {
    const result = await client.query(`UPDATE "agent_turns"
      SET "status"=$5,"leaseOwnerId"=NULL,"leaseExpiresAt"=NULL,"leaseStartedAt"=NULL,
        "revision"="revision"+CASE WHEN "status"=$5 THEN 0 ELSE 1 END,
        "completedAt"=CASE WHEN $5 IN ('interrupted','failed','completed') THEN $6 ELSE NULL END,"updatedAt"=$6
      WHERE "id"=$1 AND "sessionId"=$2 AND "leaseOwnerId"=$3 AND "leaseVersion"=$4 AND "userId"=$7 AND "leaseExpiresAt">$6
        AND ("status"='in_progress' OR ("status"='waiting_for_user' AND $5='waiting_for_user')
          OR ("status"='waiting_for_approval' AND $5='waiting_for_approval'))`,
    [current.turnId, current.sessionId, current.ownerId, current.leaseVersion, status, now, current.userId])
    if (result.rowCount !== 1) {
      if (status === "completed") {
        const receipt = await client.query(`SELECT "id" FROM "agent_turns" WHERE "id"=$1 AND "sessionId"=$2 AND "userId"=$3
          AND "leaseVersion"=$4 AND "status"='completed' AND "leaseOwnerId" IS NULL AND "leaseExpiresAt" IS NULL`,
        [current.turnId, current.sessionId, current.userId, current.leaseVersion])
        if (receipt.rows[0]) return true
      }
      throw new LeaseUnavailable("Turn lease is no longer owned")
    }
    return true
  })
}

/** Commits the exhausted failure receipt only with a fresh, maintained failed release. */
export async function releaseTurnLeaseWithTerminalDlq(pool: LeasePool, current: TurnLease, now: Date,
  options: Extract<TerminalLocatorOptIn, { readonly maintainEligibleDirectory: true }>, event: TerminalTurnDlqEvent,
  writer: TerminalDlqWriter): Promise<TerminalReleaseDisposition> {
  return terminalRelease(pool, current, "failed", now, options, event, writer)
}
