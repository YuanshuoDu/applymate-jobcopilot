import { createHash } from "node:crypto"
import type { PoolClient } from "pg"
import { matchesApplyTaskSubmitPayload, parseReviewedApplicationFillBrowserStartEvent, parseReviewedApplicationFillSource } from "@jobcopilot/shared"
import { matchesExactApplicationSubmitTerminalProof } from "./application-submit-fence.js"
import type { SubmitOutboxIntent } from "./application-submit-outbox-terminal-recovery.js"

export const SETTLED_APPROVED_FILL_RESUME_TOPIC = "agent.reviewed-fill.settled-resume"
const SCHEMA_VERSION = "agent-harness.v2.settled-approved-fill-resume.v1"
const SCOPE_KEYS = ["applicationTaskId", "userId", "jobId", "sessionId", "fillTurnId", "workerTaskId"] as const
const RECEIPT_IDS = [...SCOPE_KEYS, "rootTaskId", "approvalId", "submissionAttemptId", "executionId",
  "startedEventId", "settledEventId", "terminalEventId"] as const
const OUTBOX_KEYS = ["id", "topic", "aggregateId", "idempotencyKey", "payload"]
const HEX = /^[a-f0-9]{64}$/
type Row = Record<string, unknown>
type Receipt = Readonly<Record<typeof RECEIPT_IDS[number], string> & { schemaVersion: typeof SCHEMA_VERSION; constraintHash: string }>
type ResumeOutboxRow = Readonly<{ id: string; topic: typeof SETTLED_APPROVED_FILL_RESUME_TOPIC; aggregateId: string; idempotencyKey: string; payload: Receipt }>

function id(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256
    && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value)
}

function exactRecord(value: unknown, required: readonly string[], optional: readonly string[] = []): Row | null {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null
    const prototype = Object.getPrototypeOf(value)
    const keys = [...required, ...optional.filter(key => Object.hasOwn(value, key))]
    if (prototype !== Object.prototype && prototype !== null || Reflect.ownKeys(value).length !== keys.length) return null
    const record: Row = {}
    for (const key of keys) {
      const field = Object.getOwnPropertyDescriptor(value, key)
      if (!field?.enumerable || !("value" in field)) return null
      record[key] = field.value
    }
    return record
  } catch { return null }
}

function sameFields(actual: Row, expected: Row): boolean {
  return Object.entries(expected).every(([key, value]) => actual[key] === value)
}

function digest(parts: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex")
}

function nativeDigest(applicationTaskId: string, fillTurnId: string, approvalId: string): string {
  return digest([applicationTaskId, fillTurnId, approvalId])
}

function outboxRow(payload: Receipt): ResumeOutboxRow {
  // One receipt per original Fill. A new execution or observation must conflict with the original receipt.
  const key = digest([payload.applicationTaskId, payload.fillTurnId])
  return { id: `settled-fill-resume-outbox-${key}`, topic: SETTLED_APPROVED_FILL_RESUME_TOPIC,
    aggregateId: payload.sessionId, idempotencyKey: `settled-fill-resume:${key}`, payload }
}

export function parseSettledApprovedFillResumeOutboxRow(value: unknown): ResumeOutboxRow | null {
  const row = exactRecord(value, OUTBOX_KEYS)
  const data = exactRecord(row?.payload, ["schemaVersion", "constraintHash", ...RECEIPT_IDS])
  if (!row || !data || data.schemaVersion !== SCHEMA_VERSION
    || !RECEIPT_IDS.every(key => id(data[key])) || typeof data.constraintHash !== "string" || !HEX.test(data.constraintHash)) return null
  const payload = data as Receipt
  if (payload.workerTaskId !== `apply-submit-${nativeDigest(payload.applicationTaskId, payload.fillTurnId, payload.approvalId)}`
    || payload.startedEventId !== `evt_${payload.executionId}`
    || new Set([payload.startedEventId, payload.settledEventId, payload.terminalEventId]).size !== 3) return null
  const expected = outboxRow(Object.freeze(payload))
  if (row.id !== expected.id || row.topic !== expected.topic || row.aggregateId !== expected.aggregateId
    || row.idempotencyKey !== expected.idempotencyKey) return null
  return expected
}

const NATIVE_KEYS = [...SCOPE_KEYS, "receiptId", "constraintHash", "submitPayload"]
const SUBMIT_PAYLOAD_KEYS = ["applicationTaskId", "userId", "jobId", "sessionId", "fillTurnId", "receiptId", "constraintHash",
  "operation", "applyUrl", "personaId", "resumePath"]

function readNativeIntent(input: SubmitOutboxIntent): SubmitOutboxIntent | null {
  const row = exactRecord(input, NATIVE_KEYS)
  if (!row || ![...SCOPE_KEYS, "receiptId"].every(key => id(row[key]))
    || typeof row.constraintHash !== "string" || !HEX.test(row.constraintHash)) return null
  const submitPayload = exactRecord(row.submitPayload, SUBMIT_PAYLOAD_KEYS, ["coverLetterPath", "dryRun"])
  const { applicationTaskId, userId, jobId, sessionId, fillTurnId, receiptId, constraintHash, workerTaskId } = row as Omit<SubmitOutboxIntent, "submitPayload">
  const identity = { applicationTaskId, userId, jobId, sessionId, fillTurnId, receiptId, constraintHash }
  if (!matchesApplyTaskSubmitPayload(submitPayload, identity) || submitPayload.personaId !== "server-side" || submitPayload.resumePath !== ""
    || submitPayload.dryRun === true || workerTaskId !== `apply-submit-${nativeDigest(applicationTaskId, fillTurnId, receiptId)}`) return null
  try { if (new URL(submitPayload.applyUrl).protocol !== "https:") return null } catch { return null }
  return { ...identity, workerTaskId, submitPayload }
}

type Original = { rootTaskId: string; submissionAttemptId: string; fillerTaskId: string; fillerAttemptCount: number;
  consumedAt: Date; attemptUpdatedAt: Date; turnInput: unknown }

async function readOriginal(client: PoolClient, intent: SubmitOutboxIntent): Promise<Original | null> {
  const { applicationTaskId, userId, jobId, sessionId, fillTurnId, receiptId, constraintHash, workerTaskId, submitPayload } = intent
  // The caller already holds the submit fence. Root and evidence reads must stay lock-free.
  const { rows } = await client.query<Original>(`SELECT root."id" AS "rootTaskId", attempt."id" AS "submissionAttemptId",
      filler."id" AS "fillerTaskId", filler."attemptCount" AS "fillerAttemptCount", turn."input" AS "turnInput",
      approval."consumedAt", attempt."updatedAt" AS "attemptUpdatedAt"
    FROM "application_tasks" app
    JOIN "agent_sessions" session ON session."id"=app."sessionId" AND session."userId"=app."userId"
    JOIN "agent_turns" turn ON turn."id"=app."fillTurnId" AND turn."sessionId"=session."id" AND turn."userId"=session."userId"
    JOIN "sub_agent_tasks" root ON root."id"=turn."rootTaskId" AND root."rootTaskId"=root."id"
      AND root."sessionId"=session."id" AND root."turnId"=turn."id"
    JOIN "sub_agent_tasks" filler ON filler."sessionId"=session."id" AND filler."turnId"=turn."id"
      AND filler."rootTaskId"=root."id" AND filler."parentTaskId"=root."id"
    JOIN "Job" job ON job."id"=app."jobId" AND job."userId"=app."userId"
    JOIN "agent_approvals" approval ON approval."id"=$6 AND approval."userId"=app."userId" AND approval."sessionId"=session."id"
      AND approval."turnId"=turn."id" AND approval."taskId"=app."id" AND approval."jobId"=job."id"
    JOIN "submission_attempt" attempt ON attempt."receiptId"=approval."id" AND attempt."userId"=app."userId"
      AND attempt."jobId"=job."id" AND attempt."constraintHash"=approval."scopeHash" AND attempt."artifactHash"=approval."resourceHash"
    JOIN "agent_outbox" dispatch ON dispatch."id"='application-submit-outbox-' || $9::text
      AND dispatch."idempotencyKey"='application-submit:' || $9 AND dispatch."topic"='application.submit.dispatch'
      AND dispatch."aggregateId"=session."id" AND dispatch."payload"=$10::jsonb
      AND dispatch."publishedAt">=dispatch."createdAt" AND dispatch."attemptCount">0
    WHERE current_setting('app.user_id', true)=$2
      AND app."id"=$1 AND app."userId"=$2 AND app."jobId"=$3 AND app."sessionId"=$4 AND app."fillTurnId"=$5
      AND app."fillTurnSessionId"=$4 AND app."fillTurnUserId"=$2 AND app."workerTaskId"=$8
      AND app."status"='submitted' AND app."checkpoint"='submission_verified' AND app."completedAt" IS NOT NULL
      AND app."error" IS NULL AND (app."question" IS NULL OR app."question"='null'::jsonb)
      AND job."status"='applied' AND job."workflowState"='submitted' AND job."appliedAt" IS NOT NULL AND job."url"=$11
      AND session."status" IN ('running','waiting_for_user','completed')
      AND turn."source"='user' AND (turn."executionMode"='canonical_task_graph' OR turn."executionMode" IS NULL)
      AND turn."status" IN ('waiting_for_approval','waiting_for_user','in_progress') AND turn."completedAt" IS NULL AND turn."finalResponse" IS NULL
      AND root."role"='orchestrator' AND root."taskType"='root' AND root."parentTaskId" IS NULL AND root."depth"=0
      AND root."status" IN ('waiting','waiting_for_user','running') AND root."attemptCount"=1
      AND root."interruptRequestedAt" IS NULL AND root."completedAt" IS NULL AND root."closedAt" IS NULL
      AND root."nextAttemptAt" IS NULL AND root."failureReason" IS NULL
      AND filler."role"='application_filler' AND filler."taskType"='application_fill_for_review' AND filler."status"='completed'
      AND filler."leaseOwner" IS NULL AND filler."leaseExpiresAt" IS NULL AND filler."interruptRequestedAt" IS NULL
      AND filler."completedAt" IS NOT NULL AND filler."closedAt" IS NULL AND filler."nextAttemptAt" IS NULL AND filler."failureReason" IS NULL
      AND approval."type"='submit_application' AND approval."toolCallId"='application-submit:' || app."id"
      AND approval."status"='consumed' AND approval."scopeHash"=$7 AND approval."decidedAt"<=approval."consumedAt"
      AND approval."payload"->>'applicationTaskId'=app."id" AND approval."payload"->>'jobId'=job."id"
      AND attempt."state"='submitted' AND attempt."errorCode" IS NULL AND attempt."responseRef"='application:' || app."id"
      AND attempt."artifactHash" ~ '^[a-f0-9]{64}$' AND attempt."createdAt"<=attempt."updatedAt"
      AND NOT EXISTS (SELECT 1 FROM "agent_events" stopped WHERE stopped."sessionId"=session."id"
        AND stopped."turnId"=turn."id" AND stopped."type"='turn.interrupted')
    LIMIT 2`, [applicationTaskId, userId, jobId, sessionId, fillTurnId, receiptId, constraintHash, workerTaskId,
    nativeDigest(applicationTaskId, fillTurnId, receiptId), JSON.stringify(intent), submitPayload.applyUrl])
  const original = rows[0]
  return rows.length === 1 && original && [original.rootTaskId, original.submissionAttemptId, original.fillerTaskId].every(id)
    && Number.isSafeInteger(original.fillerAttemptCount) && original.fillerAttemptCount > 0 ? original : null
}

type Event = { id: string; type: string; actor: string; body: string; data: unknown; createdAt: Date }
const BROWSER_STARTED = "reviewed_application_fill_browser_started"
const STARTED = "submission_execution_started"
const SETTLED = "submission_execution_settled"
const OBSERVED = "submission_terminal_observed"
const EVENT_TYPES = [BROWSER_STARTED, STARTED, SETTLED, OBSERVED]
function timestamp(value: unknown): number {
  return value instanceof Date ? value.getTime() : NaN
}

async function readReceipt(client: PoolClient, intent: SubmitOutboxIntent, original: Original, terminalEventId: string): Promise<Receipt | null> {
  const { applicationTaskId, userId, jobId, sessionId, fillTurnId, workerTaskId, receiptId: approvalId, constraintHash } = intent
  const scope = { applicationTaskId, userId, jobId, sessionId, fillTurnId, workerTaskId }
  const selection = parseReviewedApplicationFillSource(original.turnInput)
  if (selection.kind !== "selected") return null
  const { rows } = await client.query<Event>(`SELECT "id","type","actor","body","data","createdAt" FROM "application_task_events"
    WHERE "taskId"=$1 AND "type"=ANY($6::text[]) AND ("id"=$2 OR "data"->>'fillTurnId'=$3
      OR "data"->>'workerTaskId'=$4 OR "data"->>'approvalId'=$5 OR "data"->>'receiptId'=$5)
    LIMIT 5`, [applicationTaskId, terminalEventId, fillTurnId, workerTaskId, approvalId, EVENT_TYPES])
  if (rows.length !== EVENT_TYPES.length || rows.some(event => !id(event.id) || event.actor !== "worker")) return null
  const byType = new Map(rows.map(event => [event.type, event]))
  const browserEvent = byType.get(BROWSER_STARTED), start = byType.get(STARTED), settled = byType.get(SETTLED), terminal = byType.get(OBSERVED)
  if (!browserEvent || !start || !settled || !terminal || terminal.id !== terminalEventId) return null
  const browser = parseReviewedApplicationFillBrowserStartEvent(browserEvent.data)
  if (!browser || browserEvent.body !== "Reviewed application material bound to browser-start attempt."
    || browser.applicationTaskId !== applicationTaskId || browser.userId !== userId || browser.jobId !== jobId
    || browser.sessionId !== sessionId || browser.fillTurnId !== fillTurnId || browser.fillerTaskId !== original.fillerTaskId
    || browser.attemptCount !== original.fillerAttemptCount || browser.proof.sourceTurnId !== selection.sourceTurnId) return null
  const executionKeys = [...SCOPE_KEYS, "approvalId", "constraintHash", "executionId"]
  const opened = exactRecord(start.data, executionKeys), closed = exactRecord(settled.data, executionKeys)
  const executionId = opened?.executionId
  if (!opened || !closed || !id(executionId) || start.id !== `evt_${executionId}` || settled.id === start.id
    || start.body !== "Submit execution started" || settled.body !== "Submit execution settled"
    || !sameFields(opened, { ...scope, approvalId, constraintHash }) || !sameFields(closed, opened)) return null
  const observed = exactRecord(terminal.data, [...SCOPE_KEYS, "approvalId", "receiptId", "constraintHash", "terminalState", "attemptsMade", "attempts"])
  if (!observed || observed.terminalState !== "completed" || terminal.id === start.id || terminal.id === settled.id
    || terminal.body !== "Worker observed a final terminal submit delivery"
    || !matchesExactApplicationSubmitTerminalProof(observed, intent)) return null
  const times = [browserEvent.createdAt, original.consumedAt, start.createdAt, settled.createdAt, terminal.createdAt].map(timestamp)
  if (!times.every((time, index) => Number.isFinite(time) && (index === 0 || time >= times[index - 1]!))
    || !(timestamp(original.attemptUpdatedAt) <= times[4]!)) return null
  return { schemaVersion: SCHEMA_VERSION, ...scope, rootTaskId: original.rootTaskId, approvalId, constraintHash,
    submissionAttemptId: original.submissionAttemptId, executionId, startedEventId: start.id, settledEventId: settled.id, terminalEventId }
}

/** Stage an inert receipt on the exact, caller-fenced terminal observation client. */
export async function stageSettledApprovedFillResumeInTransaction(
  client: PoolClient, input: SubmitOutboxIntent, terminalEventId: string,
): Promise<"staged" | "duplicate" | "unavailable"> {
  const intent = id(terminalEventId) ? readNativeIntent(input) : null
  if (!intent) return "unavailable"
  const original = await readOriginal(client, intent)
  const receipt = original && await readReceipt(client, intent, original, terminalEventId)
  if (!receipt) return "unavailable"
  const expected = outboxRow(receipt)
  const inserted = await client.query(`INSERT INTO "agent_outbox" ("id","topic","aggregateId","idempotencyKey","payload")
    VALUES ($1,$2,$3,$4,$5::jsonb) ON CONFLICT DO NOTHING`,
  [expected.id, expected.topic, expected.aggregateId, expected.idempotencyKey, JSON.stringify(receipt)])
  if (inserted.rowCount === 1) return "staged"
  if (inserted.rowCount !== 0) throw new Error("settled_fill_resume_outbox_write_unconfirmed")
  const replay = await client.query(`SELECT "id","topic","aggregateId","idempotencyKey","payload" FROM "agent_outbox"
    WHERE "id"=$1 OR "idempotencyKey"=$2 LIMIT 2`, [expected.id, expected.idempotencyKey])
  const existing = replay.rows.length === 1 ? parseSettledApprovedFillResumeOutboxRow(replay.rows[0]) : null
  if (existing && sameFields(existing.payload, receipt)) return "duplicate"
  // An eligible continuation without an exact receipt must not finalize recovery.
  throw new Error("settled_fill_resume_outbox_write_unconfirmed")
}
