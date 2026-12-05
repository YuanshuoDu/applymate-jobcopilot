import { createHash } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { isDeepStrictEqual as equal } from "node:util"
import { hashApprovalScope, isApprovalHash } from "@jobcopilot/agent-protocol"
import { matchesApplyTaskSubmitPayload, type ApplyTaskSubmitIdentity, type ApplyTaskSubmitPayload } from "@jobcopilot/shared"
import { applicationSubmissionStopEventId, matchesExactApplicationSubmissionStopAttempt, parseApplicationSubmissionStopRecord } from "@jobcopilot/shared/application-submission-stop-protocol"
import { Prisma, type PrismaClient } from "@prisma/client"
import { protocolScope } from "@/lib/agent/approval/types"

type Intent = ApplyTaskSubmitIdentity & Readonly<{ workerTaskId: string; submitPayload: ApplyTaskSubmitPayload }>
type OriginalFill = Readonly<{
  rootTaskId: string; revision: number; leaseVersion: number; completedAt: string
  terminalEventSequence: bigint; stepOrdinal: number; finalResponseSha256: string
}>
type QueueJob = {
  id?: string; data: unknown; attemptsMade: number; attemptsStarted: number; stalledCounter: number; getState(): Promise<string>
}
type ReceiverStats = Readonly<{
  reviewedReceiverRequestCount: number; reviewedReceiverAcceptedCount: number; reviewedReceiverReceiptCount: number
}>
type Options = Readonly<{
  assertGuarded(): void
  db: Pick<PrismaClient, "$transaction">
  queue: { getJob(id: string): Promise<QueueJob | null | undefined> }
  intent: Intent
  dispatchTopic?: "application.submit.dispatch" | "application.completed-fill.dispatch.v1"
  originalFill: OriginalFill
  order: "stop-first" | "grant-first"
  web: Readonly<{ outcome: "stop_requested" | "too_late" | "submitted" | "uncertain"; waitedForWorker: boolean }>
  receiverBaseline: ReceiverStats
  readReceiver(): Promise<ReceiverStats>
  readWorker(): Promise<Readonly<{ localStartAcknowledgements: number; tokenMatchedReceipts: number }>>
  signal: AbortSignal
}>
type Settlement = Readonly<{ state: "stopped"; authenticatedStop: "stop_requested"; dispatchAcknowledged: false; receiverReceipts: 0 }>
  | Readonly<{ state: "submitted"; authenticatedStop: "too_late"; dispatchAcknowledged: true; receiverReceipts: 1 }>
type TaskEvent = { id: string; type: string; actor: string; body: string; data: unknown }
const DATABASE = "applymate_agent_brain_ci"
const SUBMIT_TOPIC = "application.submit.dispatch"
const PRIVATE_SUBMIT_TOPIC = "application.completed-fill.dispatch.v1"
const BUDGET_MS = 6_000
const sha = (value: string) => createHash("sha256").update(value).digest("hex")
const only = <T>(rows: T[]) => rows.length === 1 ? rows[0] : undefined
const record = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined
const count = (value: number) => Number.isSafeInteger(value) && value >= 0
class SettlementError extends Error {}
function fail(label: string): never { throw new SettlementError("completed_fill_stop_settlement_" + label) }

/** Requires the observed order and the actual guarded queue/receiver after the original Fill has settled. */
export async function requireCompletedFillStopSettlement(options: Options): Promise<Settlement> {
  const intent = { ...options.intent, submitPayload: { ...options.intent.submitPayload } }
  const dispatchTopic = options.dispatchTopic ?? SUBMIT_TOPIC
  const { order } = options, web = { ...options.web }, receiverBaseline = { ...options.receiverBaseline }
  const originalFill = { ...options.originalFill }
  const sent = order === "grant-first", expected = sent ? 1 : 0
  const digest = sha(JSON.stringify([intent.applicationTaskId, intent.fillTurnId, intent.receiptId]))
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(BUDGET_MS)])
  try {
    options.assertGuarded()
    if ((order !== "stop-first" && order !== "grant-first") || !matchesApplyTaskSubmitPayload(intent.submitPayload, intent)
      || !isApprovalHash(intent.constraintHash)
      || intent.workerTaskId !== `apply-submit-${digest}` || intent.receiptId !== `application-fill:${intent.applicationTaskId}:${intent.fillTurnId}`
      || (dispatchTopic !== SUBMIT_TOPIC && dispatchTopic !== PRIVATE_SUBMIT_TOPIC)) fail("scope")
    if (!originalFill.rootTaskId?.trim() || !count(originalFill.revision) || !count(originalFill.leaseVersion) || originalFill.leaseVersion < 1
      || !count(originalFill.stepOrdinal) || originalFill.stepOrdinal < 1 || !Number.isFinite(Date.parse(originalFill.completedAt))
      || typeof originalFill.terminalEventSequence !== "bigint" || originalFill.terminalEventSequence <= BigInt(0)
      || !isApprovalHash(originalFill.finalResponseSha256)) fail("original_fill")
    if (web.outcome === "uncertain") fail("uncertain")
    if (web.outcome !== (sent ? "too_late" : "stop_requested") || web.waitedForWorker !== sent) fail("web_outcome")
    let queueState: string
    for (;;) {
      const job = await bounded(signal, () => options.queue.getJob(intent.workerTaskId))
      if (job?.id !== intent.workerTaskId || !equal(job.data, intent.submitPayload)
        || ![0, 1].includes(job.attemptsMade) || ![0, 1].includes(job.attemptsStarted) || job.stalledCounter !== 0) fail("queue")
      queueState = await bounded(signal, () => job.getState())
      if (queueState === "completed" && job.attemptsMade === 1 && job.attemptsStarted === 1) break
      if (queueState === "failed") fail("uncertain")
      if (!["active", "waiting", "paused", "completed"].includes(queueState)) fail("queue")
      await delay(25, undefined, { signal })
    }
    await bounded(signal, () => readDurable(options.db, intent, originalFill, digest, sent, dispatchTopic))
    const [receiver, worker] = await bounded(signal, () => Promise.all([options.readReceiver(), options.readWorker()]))
    const counters = (value: ReceiverStats) => [value.reviewedReceiverRequestCount, value.reviewedReceiverAcceptedCount, value.reviewedReceiverReceiptCount]
    const before = counters(receiverBaseline), after = counters(receiver)
    if (!after.every((value, i) => count(value) && count(before[i]!) && value - before[i]! === expected)) fail("receiver")
    if (worker.localStartAcknowledgements !== expected || worker.tokenMatchedReceipts !== expected) fail("transport")
    return sent
      ? { state: "submitted", authenticatedStop: "too_late", dispatchAcknowledged: true, receiverReceipts: 1 }
      : { state: "stopped", authenticatedStop: "stop_requested", dispatchAcknowledged: false, receiverReceipts: 0 }
  } catch (error) {
    if (error instanceof SettlementError) throw error
    fail(signal.aborted ? "deadline" : "read_unavailable")
  }
}

async function readDurable(db: Options["db"], intent: Intent, fill: OriginalFill, digest: string, sent: boolean, dispatchTopic: string): Promise<void> {
  const { submitPayload, ...binding } = intent
  const { applicationTaskId, userId, sessionId, fillTurnId, jobId, workerTaskId, receiptId, constraintHash } = binding
  const toolCallId = `application-submit:${applicationTaskId}`, key = `application-submit:${digest}`, outboxId = `application-submit-outbox-${digest}`
  await db.$transaction(async tx => {
    const guard = only(await tx.$queryRaw<Array<{ guarded: boolean }>>(Prisma.sql`SELECT current_database() = ${DATABASE} AS guarded`))
    if (guard?.guarded !== true) fail("guard")
    await requireOriginalFill(tx, intent, fill)
    const task = await tx.applicationTask.findFirst({
      where: { id: applicationTaskId, userId, sessionId, jobId, fillTurnId, fillTurnSessionId: sessionId, fillTurnUserId: userId, workerTaskId },
      select: { status: true, checkpoint: true, completedAt: true, error: true, job: { select: { userId: true, status: true, workflowState: true, appliedAt: true, url: true } } },
    })
    if (!task || task.job.userId !== userId || task.job.url !== submitPayload.applyUrl) fail("scope")
    if (task.status === "waiting_for_user" && task.checkpoint === "submission_uncertain") fail("uncertain")
    if (!task.completedAt || (sent
      ? task.status !== "submitted" || task.checkpoint !== "submission_verified" || task.error !== null
        || task.job.status !== "applied" || task.job.workflowState !== "submitted" || !task.job.appliedAt
      : task.status !== "failed" || task.checkpoint !== "turn_stopped_before_submit" || task.job.status !== "saved"
        || task.job.workflowState !== "ready_to_apply" || task.job.appliedAt !== null
        || task.error !== "Agent turn was stopped before the application submission request started.")) fail("lifecycle")
    const [approvals, consumptions, reservations, attempts, outboxes, events] = await Promise.all([
      tx.agentApproval.findMany({ where: { OR: [{ id: receiptId }, { userId, sessionId, turnId: fillTurnId, taskId: applicationTaskId, type: "submit_application" }] }, take: 2 }),
      tx.agentEvent.findMany({ where: { sessionId, type: "approval.consumed", OR: [
        { correlationId: receiptId }, { idempotencyKey: `approval:${receiptId}:consumed` }, { turnId: fillTurnId, taskId: applicationTaskId },
      ] }, take: 2 }),
      tx.agentActionReservation.count({ where: { OR: [{ approvalId: receiptId }, { userId, sessionId, turnId: fillTurnId, jobId, toolCallId, action: "submit_application" }] } }),
      tx.submissionAttempt.findMany({ where: { OR: [{ receiptId }, { userId, jobId }] }, take: 2 }),
      tx.agentOutbox.findMany({ where: { topic: dispatchTopic, OR: [{ aggregateId: sessionId }, { id: outboxId }, { idempotencyKey: key }] }, take: 2 }),
      tx.applicationTaskEvent.findMany({ where: { taskId: applicationTaskId, type: { in: [
        "submission_queued", "submission_execution_started", "submission_execution_settled", "submission_stop_protocol", "submission_evidence_recorded", "submitted",
      ] } }, take: 8, select: { id: true, type: true, actor: true, body: true, data: true } }),
    ])
    const approval = only(approvals), consumption = only(consumptions), attempt = only(attempts), outbox = only(outboxes)
    if (approval?.id !== receiptId || approval.userId !== userId || approval.sessionId !== sessionId || approval.turnId !== fillTurnId
      || approval.taskId !== applicationTaskId || approval.jobId !== jobId || approval.toolCallId !== toolCallId
      || approval.type !== "submit_application" || approval.status !== "consumed" || approval.scopeHash !== constraintHash
      || !approval.decidedAt || !approval.consumedAt || !approval.expiresAt || approval.decidedAt > approval.consumedAt
      || approval.consumedAt >= approval.expiresAt || !isApprovalHash(approval.resourceHash)
      || record(approval.payload)?.applicationTaskId !== applicationTaskId || record(approval.payload)?.jobId !== jobId) fail("approval")
    const { materialHash, answersHash, nonceHash, revision, expiresAt, resourceHash } = approval
    if (!isApprovalHash(materialHash) || !isApprovalHash(answersHash) || !isApprovalHash(nonceHash) || !count(revision)
      || await hashApprovalScope(protocolScope({ userId, sessionId, turnId: fillTurnId, jobId, toolCallId, action: "submit_application",
        resourceHash, materialHash, answersHash, revision, expiresAt }, nonceHash)) !== constraintHash) fail("approval")
    if (!consumption || consumption.type !== "approval.consumed" || consumption.sessionId !== sessionId
      || consumption.itemId !== null || consumption.causationId !== null || consumption.idempotencyKey !== `approval:${receiptId}:consumed` || consumption.correlationId !== receiptId
      || consumption.turnId !== fillTurnId || consumption.taskId !== applicationTaskId || consumption.actor !== "system"
      || consumption.sequence <= fill.terminalEventSequence || !equal(consumption.payload, {
        approvalId: receiptId, action: "submit_application", scopeHash: constraintHash, revision: approval.revision,
      })) fail("consumption")
    if (reservations !== 0 || !attempt?.id || attempt.userId !== userId || attempt.jobId !== jobId || attempt.receiptId !== receiptId
      || attempt.constraintHash !== constraintHash || attempt.artifactHash !== approval.resourceHash || (sent
        ? attempt.state !== "submitted" || attempt.responseRef !== `application:${applicationTaskId}` || attempt.errorCode !== null
        : attempt.responseRef !== null || !(attempt.state === "reserved" && attempt.errorCode === null
          || attempt.state === "failed" && typeof attempt.errorCode === "string" && attempt.errorCode.trim()))) fail("reservation")
    if (outbox?.id !== outboxId || outbox.topic !== dispatchTopic || outbox.aggregateId !== sessionId || outbox.idempotencyKey !== key || !outbox.publishedAt
      || outbox.lastError !== null || outbox.attemptCount < 1 || !equal(outbox.payload, intent)) fail("outbox")
    requireEvents(events, binding, attempt, sent)
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, maxWait: 1_000, timeout: 3_000 })
}

async function requireOriginalFill(tx: Prisma.TransactionClient, intent: Intent, fill: OriginalFill): Promise<void> {
  const { sessionId, userId, fillTurnId } = intent
  const step = `approved-fill-resume:${sha(fillTurnId)}:${fill.leaseVersion}:${fill.stepOrdinal}`
  const item = `turn:${fillTurnId}:item:final:${step}`, receipt = `turn:${fillTurnId}:event:turn-completed`
  const row = only(await tx.$queryRaw<Array<{ matched: boolean; finalResponse: string; result: unknown; content: unknown; payload: unknown }>>(Prisma.sql`
    SELECT t."finalResponse", r.result, i.content, e.payload, (
      t."rootTaskId" = ${fill.rootTaskId} AND t.revision = ${fill.revision} AND t."leaseVersion" = ${fill.leaseVersion}
      AND t."completedAt" = ${new Date(fill.completedAt)} AND t."terminalEventSequence" = ${fill.terminalEventSequence}
      AND r.id = t."rootTaskId" AND r."rootTaskId" = r.id AND r.status = 'completed' AND r."attemptCount" = 1
      AND r."leaseOwner" IS NULL AND r."leaseExpiresAt" IS NULL AND r."interruptRequestedAt" IS NULL AND r."completedAt" = t."completedAt"
      AND i.id = ${item} AND i."taskId" = r.id AND i.status = 'completed' AND i.revision = 1 AND i."completedAt" = t."completedAt"
      AND s.id = ${step} AND s."taskId" = r.id AND s.status = 'completed' AND s.ordinal = ${fill.stepOrdinal}
      AND s.attempt = 1 AND s."finishReason" = 'stop' AND s."errorCode" IS NULL AND s."completedAt" = t."completedAt"
      AND e.id = ${receipt} AND e."idempotencyKey" = e.id AND e.type = 'turn.completed' AND e.actor = 'orchestrator'
      AND e."taskId" = r.id AND e."itemId" = i.id AND e."correlationId" = s.id AND e.sequence = t."terminalEventSequence") AS matched
    FROM "agent_turns" t JOIN "sub_agent_tasks" r ON r."turnId" = t.id AND r."sessionId" = t."sessionId"
      AND r."parentTaskId" IS NULL AND r.role = 'orchestrator' AND r."taskType" = 'root'
    JOIN "agent_events" e ON e."turnId" = t.id AND e."sessionId" = t."sessionId"
      AND e.type IN ('turn.completed', 'turn.failed', 'turn.interrupted', 'turn.interrupt.requested')
    LEFT JOIN "agent_items" i ON i."turnId" = t.id AND i."sessionId" = t."sessionId" AND i.type = 'agent_message' AND i.phase = 'final_answer'
    LEFT JOIN "agent_steps" s ON s.id = i."stepId" AND s."turnId" = t.id AND s."sessionId" = t."sessionId"
    WHERE t.id = ${fillTurnId} AND t."sessionId" = ${sessionId} AND t."userId" = ${userId} AND t.status = 'completed'
      AND t.error IS NULL AND t."leaseOwnerId" IS NULL AND t."leaseStartedAt" IS NULL AND t."leaseExpiresAt" IS NULL LIMIT 2
  `))
  if (row?.matched !== true || typeof row.finalResponse !== "string" || sha(row.finalResponse) !== fill.finalResponseSha256) fail("original_fill")
  let final: ReturnType<typeof record>
  try { final = record(JSON.parse(row.finalResponse)) } catch { fail("original_fill") }
  const content = record(row.content)
  if (final?.schemaVersion !== "agent-harness.v2.final" || final.completed !== true || final.terminalReason !== "goal_satisfied"
    || !equal(final.evidenceRefs, ["approved-application-fill-completed"]) || typeof final.response !== "string"
    || content?.text !== final.response || !equal(content.final, final) || !equal(row.payload, {
      turnId: fillTurnId, taskId: fill.rootTaskId, finalItemId: item, usage: final.usage,
    }) || !equal(row.result, { status: "completed", finalItemId: item, stepCount: final.stepCount, toolCallCount: final.toolCallCount, waitId: null })) fail("original_fill")
}

function requireEvents(events: TaskEvent[], binding: Omit<Intent, "submitPayload">,
  attempt: { id: string; artifactHash: string }, sent: boolean): void {
  const rows = (type: string) => events.filter(event => event.type === type)
  const { receiptId, ...identity } = binding, approvalId = receiptId
  const queued = only(rows("submission_queued")), start = only(rows("submission_execution_started"))
  const executionId = record(start?.data)?.executionId
  if (queued?.actor !== "user" || queued.body !== "User approved this job for background submission." || !equal(queued.data, { ...binding, approvalId })
    || typeof executionId !== "string" || !executionId.trim() || start?.id !== `evt_${executionId}`
    || start.actor !== "worker" || start.body !== "Submit execution started") fail("execution")
  const execution = { ...identity, approvalId, executionId }, full = { ...execution, receiptId }
  if (!equal(start.data, execution)) fail("execution")
  const stages = rows("submission_stop_protocol").map(event => {
    const stop = parseApplicationSubmissionStopRecord(event.data)
    if (!stop || event.id !== applicationSubmissionStopEventId(full, stop.stage) || event.body !== "Application submission Stop protocol state recorded."
      || event.actor !== (stop.stage === "stop_requested" ? "user" : "worker") || !matchesExactApplicationSubmissionStopAttempt(stop, full)) fail("stop_protocol")
    return stop.stage
  }).sort()
  if (!equal(stages, sent ? ["armed", "dispatch_granted"] : ["armed", "stop_requested"])) fail("stop_protocol")
  const settled = rows("submission_execution_settled"), submitted = rows("submitted"), evidence = rows("submission_evidence_recorded")
  if (!sent) { if (settled.length || submitted.length || evidence.length) fail("success_evidence"); return }
  if (only(settled)?.actor !== "worker" || settled[0]!.body !== "Submit execution settled" || !equal(settled[0]!.data, execution)
    || only(submitted)?.actor !== "worker" || submitted[0]!.body !== "submission_verified" || evidence.length > 1) fail("success_evidence")
  const projection = evidence[0], evidenceKey = receiptId.length + ":" + receiptId + attempt.id.length + ":" + attempt.id
  if (projection && (projection.id !== "evt_submission_evidence_" + sha(evidenceKey) || projection.actor !== "worker"
    || projection.body !== "Worker recorded a submission outcome" || !equal(projection.data, {
    schemaVersion: 1, ...execution, attemptId: attempt.id, artifactHash: attempt.artifactHash,
    workerReport: "recorded_submitted", localRecord: "correlated", siteOutcome: "unverified",
  }))) fail("success_evidence")
}

async function bounded<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T> {
  if (signal.aborted) fail("deadline")
  let cancel!: () => void
  const interrupted = new Promise<never>((_, reject) => {
    cancel = () => reject(new SettlementError("completed_fill_stop_settlement_deadline"))
    signal.addEventListener("abort", cancel, { once: true })
  })
  try { return await Promise.race([interrupted, Promise.resolve().then(read)]) }
  finally { signal.removeEventListener("abort", cancel) }
}
