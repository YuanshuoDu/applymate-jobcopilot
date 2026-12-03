import { createHash } from "node:crypto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { hashApprovalScope } from "@jobcopilot/agent-protocol"
import {
  bindReviewedApplicationSubmissionMaterial, buildAgentSourceMaterialFenceKey, buildApplicationSubmissionManifest,
  hashAgentReceiptValue, hashApplicationSubmissionMaterial, applicationFillTerminalOnlyReceiptIdentity,
  APPLICATION_FILL_TERMINAL_ONLY_RECEIPT_SCHEMA,
  type ApplicationFillTerminalOnlyReceipt,
} from "@jobcopilot/shared"
import { protocolScope } from "../approval/types.js"
import type { CanonicalApprovedApplicationSubmitResumeProof } from "../canonical-approved-application-submit-resume-proof.js"
import { hashArtifactContent } from "../subagents/artifact-adapters.js"
import { APPLICATION_FILLER_TEMPLATE_ID } from "../subagents/role-policy.js"
import { AGENT_TURN_WAKEUP_TOPIC } from "../wakeup/types.js"
import { applicationFillTerminalOnlyRecoveryKey, APPLICATION_FILL_TERMINAL_ONLY_RECOVERY_TOPIC } from "../wakeup/application-fill-terminal-only-recovery.js"
import { claimApprovedFillTerminalLease, getApplicationFillTerminalOnlyClaim, getApprovedFillTerminalClaim } from "./approved-fill-terminal-claim.js"
import type { LeasePool, TurnJobPayload, TurnLease } from "./lease.js"

const { readProof, loadGraph, readReviewedArtifact } = vi.hoisted(() => ({
  readProof: vi.fn(), loadGraph: vi.fn(), readReviewedArtifact: vi.fn(),
}))
vi.mock("../canonical-approved-application-submit-resume-proof.js", () => ({ readCanonicalApprovedApplicationSubmitResumeProof: readProof }))
vi.mock("../subagents/task-graph-pg-state.js", async importOriginal => ({
  ...await importOriginal<typeof import("../subagents/task-graph-pg-state.js")>(), loadTaskGraph: loadGraph,
}))
vi.mock("../selected-job-reviewed-artifact-read.js", () => ({ readSelectedJobReviewedArtifactWithClient: readReviewedArtifact }))

const now = new Date("2026-11-22T10:00:00Z")
const leaseMs = 60_000
const payload = { turnId: "turn-1", sessionId: "session-1", ownerId: "wakeup:event-wake" }
const proof: CanonicalApprovedApplicationSubmitResumeProof = {
  userId: "user-1", sessionId: payload.sessionId, turnId: payload.turnId, rootTaskId: "root-1",
  turnOwnerId: payload.ownerId, turnLeaseVersion: 4, turnRevision: 7, applicationTaskId: "app-1", jobId: "job-1",
  fillerTaskId: "filler-1", fillerAttemptCount: 1, graphRevision: 2, graphFingerprint: "a".repeat(64),
  approvalId: "application-fill:app-1:turn-1", waitItemId: "agent-wait:approval:application-fill:app-1:turn-1",
  approvalRevision: 3, resourceHash: "b".repeat(64), materialHash: "c".repeat(64), answersHash: "d".repeat(64),
  approvalScopeHash: "e".repeat(64), state: "form_filled", workerTaskId: null, outboxId: null,
}
const wait = { waitKind: "approval", waitId: proof.approvalId, itemId: proof.waitItemId,
  turnId: payload.turnId, toolCallId: "application-submit:app-1", status: "approved" }
const approved = { ...wait, nextTurnRevision: 5, answerAvailable: false }
const route = { sessionId: payload.sessionId, turnId: payload.turnId, itemId: proof.waitItemId }
const resolved = { ...route, id: "event-resolved", taskId: proof.applicationTaskId, sequence: "10", type: "approval.resolved",
  actor: "user", correlationId: proof.approvalId, causationId: proof.waitItemId, idempotencyKey: "agent-wait-command:command-1", payload: approved }
const wake = { ...route, id: "event-wake", taskId: null, sequence: "11", type: "turn.wakeup", actor: "user",
  correlationId: payload.turnId, causationId: resolved.id, idempotencyKey: `${resolved.idempotencyKey}:wakeup`, payload: approved }
const resumed = { ...route, id: "event-resumed", taskId: null, sequence: "12", type: "turn.resumed", actor: "system",
  correlationId: payload.turnId, causationId: wake.id, idempotencyKey: `agent-wakeup:${wake.id}:resumed`, payload: { ...wait, resumedFromEventId: wake.id } }
const { id: wakeId, ...wakeFields } = wake
const wakeEnvelope = { eventId: wakeId, ...wakeFields }
const terminalReceipt: ApplicationFillTerminalOnlyReceipt = Object.freeze({
  schemaVersion: APPLICATION_FILL_TERMINAL_ONLY_RECEIPT_SCHEMA,
  userId: proof.userId, sessionId: proof.sessionId, fillTurnId: proof.turnId, rootTaskId: proof.rootTaskId,
  applicationTaskId: proof.applicationTaskId, jobId: proof.jobId, approvalId: proof.approvalId, fillerTaskId: proof.fillerTaskId,
  decisionEventId: resolved.id, wakeEventId: wake.id, wakeOutboxId: "wake-outbox", dispatchId: "turn-dispatch-1",
  fillerAttemptCount: proof.fillerAttemptCount, priorLeaseVersion: proof.turnLeaseVersion - 1,
  constraintHash: proof.approvalScopeHash, approvedTurnRevision: proof.turnRevision - 2, dispatchGeneration: 6,
})
const terminalReceiptIdentity = applicationFillTerminalOnlyReceiptIdentity(terminalReceipt)
const pendingTerminalReceiptRow = (payload: unknown = terminalReceipt) => ({
  ...terminalReceiptIdentity, payload, publishedAt: null, attemptCount: 0, lastError: null,
})

type Row = Record<string, unknown>
const stopKey = `agent-task-graph-stop:${payload.sessionId}:${payload.turnId}`
const dispatch = { id: "turn-dispatch-1", topic: "agent.turn.dispatch", aggregateId: payload.sessionId, idempotencyKey: `turn-dispatch:${payload.turnId}`,
  payload, publishedAt: null, attemptCount: 6 }

function fixture(options: {
  scopeDenied?: "owner" | "session" | "turn" | "root" | "dispatch"
  waitShapeRows?: readonly Row[]
  lockedSession?: Row
  request?: TurnJobPayload
  events?: readonly Row[]
  dispatch?: Row
  dispatchAckFenced?: boolean
  receiptRows?: readonly Row[]
  receiptMetadata?: Pick<Row, "publishedAt" | "attemptCount" | "lastError">
  submissionAttempt?: boolean
  submissionHandoff?: boolean
  wakeReceiptRows?: readonly Row[]
  proofRows?: ReadonlyArray<readonly [string, readonly Row[]]>
  stopIntent?: boolean
  verificationXid?: string
  commitError?: Error
  dispatchGeneration?: number
  recoveryPayload?: unknown
} = {}) {
  const request = options.request ?? payload
  let recoveryPayload = options.recoveryPayload
  const recoveryKey = applicationFillTerminalOnlyRecoveryKey(payload.turnId)
  const query = vi.fn(async (sql: string, args?: readonly unknown[]) => {
    if (sql === "COMMIT" && options.commitError) throw options.commitError
    if (["BEGIN", "COMMIT", "ROLLBACK", "SET TRANSACTION ISOLATION LEVEL READ COMMITTED"].includes(sql)
      || sql.includes("set_config")) return { rows: [] }
    if (sql.includes("AS lock_acquired")) return { rows: [{ transaction_id: "77" }] }
    if (sql.includes("AS transaction_id")) return { rows: [{ transaction_id: options.verificationXid ?? "77" }] }
    if (sql.includes('SELECT session."userId", turn."rootTaskId"')) return {
      rows: options.scopeDenied === "owner" ? [] : [{ userId: proof.userId, rootTaskId: proof.rootTaskId }],
    }
    if (sql.startsWith('SELECT 1 FROM "application_tasks" AS app')) return { rows: options.waitShapeRows ?? [{}] }
    if (sql.includes('SELECT "id", "userId", "status" FROM "agent_sessions"')) return {
      rows: options.scopeDenied === "session" ? [] : [options.lockedSession ?? {
        id: request.sessionId, userId: proof.userId, status: "waiting_for_user",
      }],
    }
    if (sql.includes('UPDATE "agent_turns"')) {
      const stopped = options.stopIntent && sql.includes('NOT EXISTS (SELECT 1 FROM "agent_outbox" WHERE "idempotencyKey"=$8)') && args?.[7] === stopKey
      return { rows: stopped || options.scopeDenied === "turn" ? [] : [{
        id: request.turnId, sessionId: request.sessionId, userId: proof.userId, rootTaskId: proof.rootTaskId,
        leaseOwnerId: request.ownerId, leaseVersion: proof.turnLeaseVersion, leaseStartedAt: now,
        leaseExpiresAt: new Date(now.getTime() + leaseMs), revision: proof.turnRevision,
      }] }
    }
    if (sql.includes('"publishedAt","attemptCount","lastError"') && String(args?.[0]) === `reviewed-fill-terminal-only:${payload.turnId}`) {
      const rows = options.receiptRows ?? []
      return { rows: rows.map(row => ({ ...pendingTerminalReceiptRow(), ...row, ...options.receiptMetadata })) }
    }
    if (sql.includes('FROM "agent_outbox"') && String(args?.[0]) === recoveryKey) return { rows: recoveryPayload === undefined ? [] : [{
      id: `agent-${recoveryKey}`, topic: APPLICATION_FILL_TERMINAL_ONLY_RECOVERY_TOPIC, aggregateId: payload.sessionId,
      idempotencyKey: recoveryKey, payload: recoveryPayload, publishedAt: null, attemptCount: 0, lastError: null,
    }] }
    if (sql.startsWith('INSERT INTO "agent_outbox"') && args?.[3] === recoveryKey) {
      recoveryPayload = JSON.parse(String(args[4]))
      return { rows: [], rowCount: 1 }
    }
    if (sql.startsWith('UPDATE "agent_outbox"') && args?.[4] === recoveryKey) {
      if (JSON.stringify(recoveryPayload) !== JSON.stringify(JSON.parse(String(args[5])))) return { rows: [], rowCount: 0 }
      recoveryPayload = JSON.parse(String(args[0]))
      return { rows: [{ id: `agent-${recoveryKey}` }], rowCount: 1 }
    }
    const storedProof = options.proofRows?.find(([queryFragment]) => sql.includes(queryFragment))
    if (storedProof) return { rows: storedProof[1] }
    if (sql.includes('FROM "sub_agent_tasks"')) return { rows: options.scopeDenied === "root" ? [] : [{ id: proof.rootTaskId }] }
    if (sql.includes('FROM "agent_events"')) return { rows: options.events ?? [resolved, wake, resumed] }
    if (sql.startsWith('SELECT "payload" FROM "agent_outbox"')) return { rows: options.wakeReceiptRows ?? [{ payload: wakeEnvelope }] }
    if (sql.startsWith('SELECT "id" FROM "agent_outbox"') && String(args?.[1]).startsWith("application.submit.enqueue-handoff.v1:"))
      return { rows: options.submissionHandoff ? [{ id: args?.[0] }] : [] }
    if (sql.includes('FROM "submission_attempt"')) return { rows: options.submissionAttempt ? [{ id: "attempt" }] : [] }
    if (sql.includes('FROM "agent_outbox" AS dispatch')) return { rows: options.scopeDenied === "dispatch" ? [] : [options.dispatch ?? dispatch] }
    if (sql.startsWith('UPDATE "agent_outbox"')) return options.dispatchAckFenced
      ? { rows: [], rowCount: 0 } : { rows: [{ id: (options.dispatch ?? dispatch).id }], rowCount: 1 }
    throw new Error("Unexpected approved Fill claim SQL")
  })
  const client = { query, release: vi.fn() }
  const connect = vi.fn(async () => client)
  const input = { pool: { connect } as unknown as LeasePool, payload: request, now, leaseMs, dispatchGeneration: options.dispatchGeneration ?? 6 }
  return { client, connect, input, query }
}

async function persistedReviewedFill(
  state: CanonicalApprovedApplicationSubmitResumeProof["state"],
  options: {
    queueFault?: "missing outbox" | "wrong worker task" | "wrong outbox ID"
    sessionStatus?: "running" | "waiting_for_user"
    approvalOverride?: Row
  } = {},
) {
  const { queueFault, sessionStatus = "waiting_for_user", approvalOverride } = options
  const { applicationTaskId, jobId, userId, sessionId, turnId, rootTaskId, fillerTaskId, approvalId, waitItemId, approvalRevision } = proof
  const binding = { sourceTurnId: "source-1", rootTaskId: "source-root-1", graphRevision: 3, jobId,
    writerTaskId: "writer-1", reviewerTaskId: "reviewer-1", reviewerToolCallId: "review-tool-1", artifactId: "artifact-1", version: 2,
    reviewHash: `sha256:${"a".repeat(64)}`, contentHash: `sha256:${"b".repeat(64)}`, sourceDigest: `sha256:${"c".repeat(64)}` }
  const browserStart = { actor: "worker", createdAt: new Date(now.getTime() - 3 * leaseMs), data: {
    ...binding, schemaVersion: "agent-harness.v2.reviewed-application-fill-browser-start.v1", userId, sessionId,
    fillTurnId: turnId, applicationTaskId, fillerTaskId, attemptCount: 1, leaseOwner: "fill-owner",
    leaseExpiresAt: new Date(now.getTime() - leaseMs).toISOString(),
  } }
  const baseMaterial = { applicationTaskId, jobId, resumeId: "resume-1", coverLetterId: null }
  const material = await bindReviewedApplicationSubmissionMaterial(baseMaterial, binding)
  const confirmedAnswers = {}
  const answersHash = await hashAgentReceiptValue("answers", confirmedAnswers)
  const materialHash = material && await hashApplicationSubmissionMaterial(material)
  const manifest = material && answersHash && buildApplicationSubmissionManifest(material, answersHash)
  if (!answersHash || !materialHash || !manifest) throw new Error("Missing synthetic reviewed material proof")
  const resourceHash = hashArtifactContent(manifest).slice("sha256:".length)
  const nonceHash = "a".repeat(64), expiresAt = new Date(now.getTime() + 15 * leaseMs), decidedAt = new Date(now.getTime() - leaseMs)
  const scopeHash = await hashApprovalScope(protocolScope({ userId, sessionId, turnId, jobId, toolCallId: wait.toolCallId,
    action: "submit_application", resourceHash, materialHash, answersHash, revision: approvalRevision, expiresAt }, nonceHash))
  const title = "Final submission authorization"
  const body = "The form was filled without submission. Review the current job, material alignment, required answers, and sensitive declarations before authorizing an external submission."
  const impact = { externalSubmission: true, jobId }
  const approval = { id: approvalId, userId, sessionId, turnId, taskId: applicationTaskId, jobId, type: "submit_application",
    status: "approved", title, body, impact, payload: baseMaterial, resourceHash, materialHash, answersHash, scopeHash,
    nonceHash, toolCallId: wait.toolCallId, revision: approvalRevision, expiresAt, decidedAt, consumedAt: null,
    waitItemId, waitStepId: null, waitTaskId: null, waitType: "approval_request", waitStatus: "completed", waitPhase: "commentary", waitRevision: 1,
    waitContent: { waitKind: "approval", approvalId, toolCallId: wait.toolCallId, action: "submit_application", title, body,
      impact, scopeHash, receiptRevision: approvalRevision, expiresAt: expiresAt.toISOString(), decision: "approved",
      responseAvailable: true, respondedAt: decidedAt.toISOString() },
    resolvedActor: "user", resolvedTaskId: applicationTaskId, resolvedItemId: waitItemId, resolvedType: "approval.resolved",
    resolvedCorrelationId: approvalId, resolvedPayload: approved }

  const digest = createHash("sha256").update(JSON.stringify([applicationTaskId, turnId, approvalId])).digest("hex")
  const workerTaskId = `apply-submit-${digest}`, outboxId = `application-submit-outbox-${digest}`
  const hasIntent = state === "submission_authorized"
  const task = { id: applicationTaskId, userId, sessionId, jobId, fillTurnId: turnId, fillTurnSessionId: sessionId, fillTurnUserId: userId,
    status: hasIntent ? "filling" : "waiting_for_authorization", checkpoint: state, resumeId: baseMaterial.resumeId, coverLetterId: null,
    confirmedAnswers, question: null, workerTaskId: hasIntent ? workerTaskId : null }
  const intentScope = { applicationTaskId, jobId, userId, sessionId, fillTurnId: turnId, receiptId: approvalId, constraintHash: scopeHash }
  const applyUrl = "https://boards.greenhouse.io/example/jobs/1"
  const event = { actor: "user", body: "User approved this job for background submission.", data: { ...intentScope, approvalId, workerTaskId } }
  const outbox = { id: queueFault === "wrong outbox ID" ? "another-outbox" : outboxId, topic: "application.submit.dispatch", aggregateId: sessionId,
    idempotencyKey: `application-submit:${digest}`, payload: { ...intentScope,
      workerTaskId: queueFault === "wrong worker task" ? "another-worker-task" : workerTaskId,
      submitPayload: { ...intentScope, personaId: "server-side", resumePath: "", operation: "submit", applyUrl } } }
  const node = { taskId: fillerTaskId, templateId: APPLICATION_FILLER_TEMPLATE_ID, verificationDisposition: "specialized" }
  loadGraph.mockResolvedValueOnce({ item: { revision: 2 }, snapshot: { nodes: [node] }, state: { nodes: [{ ...node, status: "completed" }] } })
  readReviewedArtifact.mockResolvedValueOnce({ ...binding, content: "Synthetic reviewed material" })
  const actual = await vi.importActual<typeof import("../canonical-approved-application-submit-resume-proof.js")>(
    "../canonical-approved-application-submit-resume-proof.js")
  readProof.mockImplementationOnce(actual.readCanonicalApprovedApplicationSubmitResumeProof)
  const proofRows: ReadonlyArray<readonly [string, readonly Row[]]> = [
    ['FROM "agent_turns" AS turn JOIN "agent_sessions"', [{ id: turnId, userId, sessionId, source: "user", status: "in_progress",
      executionMode: null, rootTaskId, revision: proof.turnRevision, leaseOwnerId: payload.ownerId, leaseVersion: proof.turnLeaseVersion,
      leaseExpiresAt: new Date(now.getTime() + leaseMs), sessionStatus,
      input: { reviewedApplicationMaterialSource: { schemaVersion: "agent-harness.v2.selected-job-reviewed-fill-source.v1", sourceTurnId: binding.sourceTurnId } } }]],
    ['FROM "sub_agent_tasks" AS root', [{ id: rootTaskId, status: "waiting_for_user", attemptCount: 1, leaseOwner: null, leaseExpiresAt: null }]],
    ['FROM "sub_agent_tasks" AS filler', [{ id: fillerTaskId, attemptCount: 1, result: { status: "filled_for_user_review" } }]],
    ['FROM "application_tasks"', [task]],
    ["'reviewed_application_fill_browser_started'", [browserStart]],
    ['FROM "agent_approvals" AS approval JOIN', [{ ...approval, ...approvalOverride }]],
    ['FROM "agent_artifact"', [{ id: `application:${applicationTaskId}` }]],
    ['FROM "Job"', [{ id: jobId, status: "saved", workflowState: hasIntent ? "queued" : "ready_to_apply", url: applyUrl }]],
    ["'submission_queued'", hasIntent ? [event] : []],
    ['FROM "agent_outbox" WHERE "idempotencyKey"=$1', hasIntent && queueFault !== "missing outbox" ? [outbox] : []],
  ]
  return { proofRows, scopeHash, workerTaskId: task.workerTaskId, outboxId: hasIntent ? outboxId : null }
}

function expectRollback(test: ReturnType<typeof fixture>): void {
  expect(test.query.mock.calls.at(-1)).toEqual(["ROLLBACK"])
  expect(test.client.release).toHaveBeenCalledOnce()
}

describe("approved Fill terminal claim", () => {
  beforeEach(() => {
    readProof.mockReset().mockResolvedValue(proof)
    loadGraph.mockReset()
    readReviewedArtifact.mockReset()
  })

  it("rechecks the exact durable receipt, acknowledged wake and physical dispatch before granting completion", async () => {
    const test = fixture({ receiptRows: [pendingTerminalReceiptRow()] })
    const lease = await claimApprovedFillTerminalLease({ ...test.input, requireReceipt: true })
    expect(lease).toMatchObject({ turnId: payload.turnId, leaseVersion: 4, ownerId: payload.ownerId })
    expect(getApprovedFillTerminalClaim(lease!)).toMatchObject({ approvalId: proof.approvalId, state: "form_filled" })
    expect(getApplicationFillTerminalOnlyClaim(lease!)).toMatchObject({ receipt: terminalReceipt, dispatchGeneration: 6 })
    const receiptReads = test.query.mock.calls.filter(([sql, args]) => sql.includes('"publishedAt","attemptCount","lastError"')
      && args?.[0] === `reviewed-fill-terminal-only:${payload.turnId}`)
    expect(receiptReads).toHaveLength(2)
    expect(receiptReads[0]?.[1]).toEqual([`reviewed-fill-terminal-only:${payload.turnId}`])
    const sessionLock = test.query.mock.calls.findIndex(([sql]) => sql.includes('SELECT "id", "userId", "status" FROM "agent_sessions"'))
    expect(test.query.mock.calls.indexOf(receiptReads[0]!)).toBeLessThan(sessionLock)
    expect(test.query.mock.calls.indexOf(receiptReads[1]!)).toBeGreaterThan(sessionLock)
    expect(test.query.mock.calls).toContainEqual([expect.stringContaining('"publishedAt" IS NOT NULL AND "lastError" IS NULL'),
      [terminalReceipt.wakeOutboxId, AGENT_TURN_WAKEUP_TOPIC, payload.sessionId, `agent-event:${wake.id}`]])
    expect(test.query.mock.calls.at(-1)).toEqual(["COMMIT"])
  })

  it.each([
    { label: "missing receipt", options: {} },
    { label: "ambiguous duplicate receipt", options: { receiptRows: [pendingTerminalReceiptRow(), pendingTerminalReceiptRow()] } },
    { label: "malformed receipt", options: { receiptRows: [pendingTerminalReceiptRow({ ...terminalReceipt, unexpected: true })] } },
    { label: "wrong receipt identity", options: { receiptRows: [{ ...pendingTerminalReceiptRow(), id: "another-row" }] } },
    { label: "foreign owner scope", options: { receiptRows: [pendingTerminalReceiptRow({ ...terminalReceipt, userId: "another-user" })] } },
    { label: "wrong Root scope", options: { receiptRows: [pendingTerminalReceiptRow({ ...terminalReceipt, rootTaskId: "another-root" })] } },
    { label: "different Job scope", options: { receiptRows: [pendingTerminalReceiptRow({ ...terminalReceipt, jobId: "another-job" })] } },
    { label: "completed receipt marker", options: { receiptRows: [pendingTerminalReceiptRow()],
      receiptMetadata: { publishedAt: now, attemptCount: 1, lastError: null } } },
    { label: "receipt with prior error", options: { receiptRows: [pendingTerminalReceiptRow()],
      receiptMetadata: { publishedAt: null, attemptCount: 0, lastError: "retry" } } },
    { label: "missing acknowledged wake row", options: { receiptRows: [pendingTerminalReceiptRow()], wakeReceiptRows: [] } },
    { label: "different acknowledged wake", options: { receiptRows: [pendingTerminalReceiptRow()],
      wakeReceiptRows: [{ payload: { ...wakeEnvelope, eventId: "another-wake" } }] } },
    { label: "durable submission handoff", options: { receiptRows: [pendingTerminalReceiptRow()], submissionHandoff: true } },
    { label: "submission reservation", options: { receiptRows: [pendingTerminalReceiptRow()], submissionAttempt: true } },
  ])("rolls back when $label is not eligible for completion-only admission", async ({ options }) => {
    const test = fixture(options)
    await expect(claimApprovedFillTerminalLease({ ...test.input, requireReceipt: true })).resolves.toBeNull()
    expectRollback(test)
    expect(test.query.mock.calls.some(([sql]) => sql.startsWith('UPDATE "agent_outbox"'))).toBe(false)
  })

  it("requires the original owner for its wake generation and rejects an older generation", async () => {
    const staleGeneration = fixture({ receiptRows: [pendingTerminalReceiptRow()], dispatchGeneration: 5 })
    await expect(claimApprovedFillTerminalLease({ ...staleGeneration.input, requireReceipt: true })).resolves.toBeNull()
    expectRollback(staleGeneration)

    const staleOwner = fixture({ receiptRows: [pendingTerminalReceiptRow()],
      request: { ...payload, ownerId: "recovery:another-dispatch" } })
    await expect(claimApprovedFillTerminalLease({ ...staleOwner.input, requireReceipt: true })).resolves.toBeNull()
    expectRollback(staleOwner)
  })

  it("rejects a later generation unless its exact armed companion exists", async () => {
    const request = { ...payload, ownerId: "recovery-worker" }
    readProof.mockResolvedValueOnce({ ...proof, turnOwnerId: request.ownerId })
    const repaired = fixture({ receiptRows: [pendingTerminalReceiptRow()], request, dispatchGeneration: 7,
      dispatch: { ...dispatch, payload: request, attemptCount: 7 } })
    await expect(claimApprovedFillTerminalLease({ ...repaired.input, requireReceipt: true })).resolves.toBeNull()
    expectRollback(repaired)

    const wrongPhysicalRow = fixture({ receiptRows: [pendingTerminalReceiptRow()],
      dispatch: { ...dispatch, id: "another-physical-row" } })
    await expect(claimApprovedFillTerminalLease({ ...wrongPhysicalRow.input, requireReceipt: true })).resolves.toBeNull()
    expect(wrongPhysicalRow.query.mock.calls.some(([sql]) => sql.startsWith('UPDATE "agent_outbox"'))).toBe(false)
    expectRollback(wrongPhysicalRow)
  })

  it("rejects a receipt when the exact application already advanced to submit intent", async () => {
    readProof.mockResolvedValueOnce({ ...proof, state: "submission_authorized", workerTaskId: "submit-worker", outboxId: "submit-outbox" })
    const test = fixture({ receiptRows: [pendingTerminalReceiptRow()] })
    await expect(claimApprovedFillTerminalLease({ ...test.input, requireReceipt: true })).resolves.toBeNull()
    expect(readProof).toHaveBeenCalledOnce()
    expect(test.query.mock.calls.some(([sql]) => sql.startsWith('UPDATE "agent_outbox"'))).toBe(false)
    expectRollback(test)
  })

  it.each([{ label: "unacknowledged", row: dispatch }, { label: "acknowledged", row: { ...dispatch, publishedAt: now, attemptCount: 7 } }])
    ("claims the exact $label durable generation and rechecks proof on the locked client", async ({ row }) => {
      const test = fixture({ dispatch: row })
      readProof.mockImplementationOnce(async (client, identity) => {
        expect(client).toBe(test.client)
        expect(identity).toMatchObject({ rootTaskId: proof.rootTaskId, now, lease: { ...payload, userId: proof.userId, leaseVersion: 4 } })
        const [begin, isolation, lookup, tenant, waitShape, source, xid, session, receipt, turn, root] = test.query.mock.calls
        expect(begin).toEqual(["BEGIN"])
        expect(isolation).toEqual(["SET TRANSACTION ISOLATION LEVEL READ COMMITTED"])
        expect(lookup).toEqual([expect.stringContaining('turn."userId"=session."userId"'), [payload.sessionId, payload.turnId]])
        expect(lookup?.[0]).not.toMatch(/FOR (UPDATE|SHARE)/)
        expect(tenant).toEqual(["SELECT set_config($1, $2, true)", ["app.user_id", proof.userId]])
        expect(waitShape).toEqual([expect.stringContaining('FROM "application_tasks"'), [payload.turnId, payload.sessionId, proof.userId]])
        expect(waitShape?.[0]).not.toMatch(/FOR (UPDATE|SHARE)/)
        expect(source).toEqual([expect.stringContaining("pg_advisory_xact_lock"), [buildAgentSourceMaterialFenceKey(proof.userId)]])
        expect(xid).toEqual(["SELECT pg_current_xact_id()::text AS transaction_id"])
        expect(session).toEqual([expect.stringContaining(`"status" IN ('running','waiting_for_user') FOR UPDATE`), [payload.sessionId, proof.userId]])
        expect(receipt).toEqual([expect.stringContaining('SELECT "id","topic","aggregateId","idempotencyKey","payload"'),
          [`reviewed-fill-terminal-only:${payload.turnId}`]])
        expect(turn).toEqual([expect.stringContaining('UPDATE "agent_turns"'), [payload.turnId, payload.sessionId, proof.userId,
          payload.ownerId, now, leaseMs, proof.rootTaskId, stopKey]])
        expect(turn?.[0]).toContain('"leaseExpiresAt"=$5::timestamp(3) + ($6 * INTERVAL \'1 millisecond\')')
        expect(root).toEqual([expect.stringContaining("FOR UPDATE"), [proof.rootTaskId, payload.sessionId, payload.turnId]])
        expect(getApprovedFillTerminalClaim(identity.lease)).toBeUndefined()
        return proof
      })

      const lease = await claimApprovedFillTerminalLease(test.input)
      expect(lease).toMatchObject({ ...payload, userId: proof.userId, leaseVersion: 4 })
      expect(getApprovedFillTerminalClaim(lease!)).toEqual(proof)
      const readDispatch = test.query.mock.calls.findIndex(([sql]) => sql.includes('FROM "agent_outbox" AS dispatch'))
      const markDispatch = test.query.mock.calls.findIndex(([sql]) => sql.startsWith('UPDATE "agent_outbox"'))
      expect(test.query.mock.calls[readDispatch]?.[0]).toContain("FOR UPDATE OF dispatch")
      if (row.publishedAt === null) {
        expect(markDispatch).toBe(readDispatch + 1)
        expect(test.query.mock.calls[markDispatch]).toEqual([
          expect.stringContaining('AND "payload"=$5::jsonb AND "attemptCount"=$6 AND "publishedAt" IS NULL'),
          [dispatch.id, dispatch.topic, dispatch.aggregateId, dispatch.idempotencyKey, JSON.stringify(payload), test.input.dispatchGeneration],
        ])
        expect(test.query.mock.calls[markDispatch + 1]).toEqual(["COMMIT"])
      } else expect(markDispatch).toBe(-1)
      expect(test.query.mock.calls.at(-1)).toEqual(["COMMIT"])
      expect(test.client.release).toHaveBeenCalledOnce()
      expect(Object.isFrozen(lease)).toBe(true)
      expect(getApprovedFillTerminalClaim({ ...lease! })).toBeUndefined()
      expect(getApprovedFillTerminalClaim(JSON.parse(JSON.stringify(lease)) as TurnLease)).toBeUndefined()
    })

  it("keeps exact wake lineage when the server re-arms delivery with a new owner", async () => {
    const request = { ...payload, ownerId: "recovery-worker" }
    const test = fixture({ request, dispatch: { ...dispatch, payload: request, attemptCount: 8 },
      lockedSession: { id: request.sessionId, userId: proof.userId, status: "running" },
      events: [resolved, { ...wake, payload: { ...approved, answerAvailable: "[REDACTED]" } }, resumed] })
    readProof.mockResolvedValueOnce({ ...proof, turnOwnerId: request.ownerId })
    const lease = await claimApprovedFillTerminalLease({ ...test.input, dispatchGeneration: 8 })
    expect(lease?.ownerId).toBe(request.ownerId)
    expect(getApprovedFillTerminalClaim(lease!)?.approvalId).toBe(proof.approvalId)
  })

  it.each([
    ["waiting_for_user", "form_filled"],
    ["waiting_for_user", "submission_authorized"],
    ["running", "form_filled"],
    ["running", "submission_authorized"],
  ] as const)("accepts the exact owned %s Session with %s evidence", async (sessionStatus, state) => {
    const stored = await persistedReviewedFill(state, { sessionStatus })
    const test = fixture({ proofRows: stored.proofRows, lockedSession: {
      id: payload.sessionId, userId: proof.userId, status: sessionStatus,
    } })
    const lease = await claimApprovedFillTerminalLease(test.input)
    expect(lease).toMatchObject({ ...payload, userId: proof.userId, leaseVersion: 4 })
    expect(getApprovedFillTerminalClaim(lease!)).toMatchObject({ state, approvalScopeHash: stored.scopeHash,
      workerTaskId: stored.workerTaskId, outboxId: stored.outboxId })
    expect(readReviewedArtifact).toHaveBeenCalledWith(test.client, expect.objectContaining({ sourceTurnId: "source-1", userId: proof.userId }))
    expect(test.query.mock.calls.at(-1)).toEqual(["COMMIT"])
  })

  it.each([{ label: "missing", rows: [] }, { label: "ambiguous", rows: [{}, {}] }])(
    "declines $label qualifying Wait evidence before taking the source fence or row locks",
    async ({ rows }) => {
      const test = fixture({ waitShapeRows: rows })

      await expect(claimApprovedFillTerminalLease(test.input)).resolves.toBeNull()
      const [sql, args] = test.query.mock.calls.find(([query]) => query.startsWith('SELECT 1 FROM "application_tasks"'))!
      expect(args).toEqual([payload.turnId, payload.sessionId, proof.userId])
      for (const predicate of [
        'app."fillTurnId"=$1 AND app."fillTurnSessionId"=$2 AND app."fillTurnUserId"=$3',
        'app."sessionId"=$2 AND app."userId"=$3',
        'approval."taskId"=app."id" AND approval."jobId"=app."jobId"',
        'approval."userId"=app."userId" AND approval."sessionId"=app."sessionId" AND approval."turnId"=app."fillTurnId"',
        'item."sessionId"=approval."sessionId" AND item."turnId"=approval."turnId"',
        `approval."type"='submit_application' AND approval."status"='approved'`,
        'approval."consumedAt" IS NULL',
        'approval."expiresAt" > clock_timestamp()',
        `item."type"='approval_request' AND item."status"='completed'`,
        `item."content"->>'decision'='approved'`,
      ]) expect(sql).toContain(predicate)
      expect(test.query.mock.calls.every(([query]) => !/FOR (UPDATE|SHARE)|pg_advisory_xact_lock|UPDATE "agent_turns"/.test(query))).toBe(true)
      expect(readProof).not.toHaveBeenCalled()
      expectRollback(test)
    },
  )

  it.each([
    { id: "another-session", userId: proof.userId, status: "running" },
    { id: payload.sessionId, userId: "another-user", status: "running" },
    { id: payload.sessionId, userId: proof.userId, status: "paused" },
  ])("rejects a Session whose locked identity or state no longer matches", async lockedSession => {
    const test = fixture({ lockedSession })
    await expect(claimApprovedFillTerminalLease(test.input)).resolves.toBeNull()
    expect(test.query.mock.calls.some(([sql]) => sql.includes('UPDATE "agent_turns"'))).toBe(false)
    expect(readProof).not.toHaveBeenCalled()
    expectRollback(test)
  })

  it.each([
    { label: "stale", approvalOverride: { expiresAt: now } },
    { label: "rejected", approvalOverride: { status: "rejected" } },
    { label: "wrong type", approvalOverride: { type: "review_application" } },
  ])("rolls back if approval evidence is $label after the read-only filter", async ({ approvalOverride }) => {
    const stored = await persistedReviewedFill("submission_authorized", { sessionStatus: "running", approvalOverride })
    const test = fixture({ proofRows: stored.proofRows, lockedSession: {
      id: payload.sessionId, userId: proof.userId, status: "running",
    } })

    await expect(claimApprovedFillTerminalLease(test.input)).resolves.toBeNull()
    const lease = readProof.mock.calls[0]![1].lease as TurnLease
    expect(getApprovedFillTerminalClaim(lease)).toBeUndefined()
    expect(test.query.mock.calls.some(([sql]) => sql.startsWith('UPDATE "agent_outbox"'))).toBe(false)
    expectRollback(test)
  })

  it.each(["missing outbox", "wrong worker task", "wrong outbox ID"] as const)("rolls back the accepted wake with %s in the submit proof", async fault => {
    const stored = await persistedReviewedFill("submission_authorized", { queueFault: fault })
    const test = fixture({ proofRows: stored.proofRows })
    await expect(claimApprovedFillTerminalLease(test.input)).resolves.toBeNull()
    expect(test.query.mock.calls.some(([, args]) => String(args?.[0]).startsWith("application-submit:"))).toBe(true)
    expect(getApprovedFillTerminalClaim(readProof.mock.calls[0]![1].lease)).toBeUndefined()
    expectRollback(test)
  })

  it("keeps the approved submit receipt independent of the exact Wait wake", async () => {
    const { proofRows } = await persistedReviewedFill("submission_authorized")
    const test = fixture({ proofRows, events: [resolved, wake] })
    await expect(claimApprovedFillTerminalLease(test.input)).resolves.toBeNull()
    await expect(readProof.mock.results[0]?.value).resolves.toMatchObject({ state: "submission_authorized" })
    expectRollback(test)
  })

  it("rolls back on the exact durable Stop even with matching submit evidence", async () => {
    const { proofRows } = await persistedReviewedFill("submission_authorized")
    const test = fixture({ proofRows, stopIntent: true })
    await expect(claimApprovedFillTerminalLease(test.input)).resolves.toBeNull()
    expect(test.query.mock.calls.find(([sql]) => sql.includes('UPDATE "agent_turns"'))?.[1]?.[7]).toBe(stopKey)
    expect(readProof).not.toHaveBeenCalled()
    expectRollback(test)
  })

  it("rechecks pause, stop, and the absence of an active Turn or Root lease after tenant discovery", async () => {
    const test = fixture({ scopeDenied: "root" })
    await expect(claimApprovedFillTerminalLease(test.input)).resolves.toBeNull()
    const turnSql = test.query.mock.calls.find(([sql]) => sql.includes('UPDATE "agent_turns"'))?.[0]
    expect(turnSql).toContain(`pause_request."type"='session.pause_requested'`)
    expect(turnSql).toContain(`resumed."type"='session.resume_requested'`)
    expect(turnSql).toContain('resumed."sequence" > pause_request."sequence"')
    expect(turnSql).toContain(`stopped."type"='turn.interrupted'`)
    expect(turnSql).toContain(`FROM "agent_outbox" WHERE "idempotencyKey"=$8`)
    expect(turnSql).toContain('turn."leaseExpiresAt" <= clock_timestamp()')
    const rootSql = test.query.mock.calls.find(([sql]) => sql.includes('FROM "sub_agent_tasks"'))?.[0]
    expect(rootSql).toContain('"interruptRequestedAt" IS NULL')
    expect(rootSql).toContain(`"status"='running' AND "leaseOwner" IS NOT NULL AND "leaseExpiresAt" <= clock_timestamp()`)
    expect(rootSql).not.toContain('"leaseOwner"=')
    expect(readProof).not.toHaveBeenCalled()
    expectRollback(test)
  })

  it.each(["owner", "session", "turn"] as const)("rolls back if exact %s scope is no longer claimable", async scopeDenied => {
    const test = fixture({ scopeDenied })
    await expect(claimApprovedFillTerminalLease(test.input)).resolves.toBeNull()
    expect(readProof).not.toHaveBeenCalled()
    expectRollback(test)
  })

  it("leaves malformed jobs and missing generations outside the transaction", async () => {
    const test = fixture()
    const injected = { ...payload, userId: proof.userId, unexpected: true }
    await expect(claimApprovedFillTerminalLease({ ...test.input, payload: injected })).resolves.toBeNull()
    await expect(claimApprovedFillTerminalLease({ ...test.input, dispatchGeneration: undefined })).resolves.toBeNull()
    await expect(claimApprovedFillTerminalLease({ ...test.input, dispatchGeneration: -1 })).resolves.toBeNull()
    expect(test.connect).not.toHaveBeenCalled()
  })

  it("rolls back before any owner row lock if the source fence verification fails", async () => {
    const test = fixture({ verificationXid: "78" })
    await expect(claimApprovedFillTerminalLease(test.input)).rejects.toThrow("source material fence transaction verification failed")
    expect(test.query.mock.calls.every(([sql]) => !/FOR UPDATE|UPDATE "agent_turns"/.test(sql))).toBe(true)
    expect(readProof).not.toHaveBeenCalled()
    expectRollback(test)
  })

  it.each([
    { label: "missing approval or current material", value: null },
    { label: "foreign owner", value: { ...proof, userId: "another-user" } },
    { label: "different Root", value: { ...proof, rootTaskId: "another-root" } },
    { label: "stale lease generation", value: { ...proof, turnLeaseVersion: 3 } },
    { label: "stale Turn revision", value: { ...proof, turnRevision: 6 } },
    { label: "an intent attached to pre-intent evidence", value: { ...proof, workerTaskId: "worker-task", outboxId: "submit-outbox" } },
  ])("rolls back the tentative lease for $label", async ({ value }) => {
    const test = fixture()
    readProof.mockResolvedValueOnce(value)
    await expect(claimApprovedFillTerminalLease(test.input)).resolves.toBeNull()
    expect(test.query.mock.calls.some(([sql]) => sql.includes('UPDATE "agent_turns"'))).toBe(true)
    expect(getApprovedFillTerminalClaim(readProof.mock.calls[0]![1].lease)).toBeUndefined()
    expectRollback(test)
  })

  it.each([
    { label: "duplicate wake", events: [resolved, wake, wake, resumed] },
    { label: "missing resume", events: [resolved, wake] },
    { label: "foreign Wait", events: [resolved, { ...wake, itemId: "another-wait" }, resumed] },
    { label: "unrelated resolver", events: [resolved, { ...wake, causationId: "another-event" }, resumed] },
    { label: "stale wake revision", events: [resolved, { ...wake, payload: { ...approved, nextTurnRevision: 4 } }, resumed] },
    { label: "user answer bit", events: [resolved, { ...wake, payload: { ...approved, answerAvailable: true } }, resumed] },
    { label: "extra redacted fields", events: [resolved, { ...wake, payload: { ...approved, answerAvailable: "[REDACTED]", unexpected: true } }, resumed] },
    { label: "noncanonical resolver payload", events: [{ ...resolved, payload: { ...approved, answerAvailable: "[REDACTED]" } }, wake, resumed] },
    { label: "reversed resume sequence", events: [resolved, wake, { ...resumed, sequence: "9" }] },
  ])("rolls back with $label", async ({ events }) => {
    const test = fixture({ events })
    await expect(claimApprovedFillTerminalLease(test.input)).resolves.toBeNull()
    expectRollback(test)
  })

  it.each([
    { ...dispatch, attemptCount: 8 },
    { ...dispatch, publishedAt: now, attemptCount: 6 },
    { ...dispatch, payload: { ...payload, ownerId: "stale-owner" } },
  ])("rolls back when dispatch identity or delivery generation drifts", async row => {
    const test = fixture({ dispatch: row })
    await expect(claimApprovedFillTerminalLease(test.input)).resolves.toBeNull()
    expect(test.query.mock.calls.some(([sql]) => sql.startsWith('UPDATE "agent_outbox"'))).toBe(false)
    expectRollback(test)
  })

  it("rolls back the private lease and withholds its capability if the exact dispatch acknowledgment is fenced", async () => {
    const test = fixture({ dispatchAckFenced: true })
    await expect(claimApprovedFillTerminalLease(test.input)).resolves.toBeNull()
    expect(test.query.mock.calls.some(([sql]) => sql.startsWith('UPDATE "agent_outbox"'))).toBe(true)
    const lease = readProof.mock.calls[0]![1].lease as TurnLease
    expect(getApprovedFillTerminalClaim(lease)).toBeUndefined()
    expectRollback(test)
  })

  it("rechecks the new lease and exact approval deadlines before committing the claim", async () => {
    const test = fixture({ scopeDenied: "dispatch" })
    await expect(claimApprovedFillTerminalLease(test.input)).resolves.toBeNull()
    const [sql, args] = test.query.mock.calls.find(([statement]) => statement.includes('FROM "agent_outbox" AS dispatch'))!
    expect(sql).toContain('turn."leaseExpiresAt" > clock_timestamp()')
    expect(sql).toContain('approval."expiresAt" > clock_timestamp()')
    expect(args?.slice(7)).toEqual([proof.approvalId, proof.applicationTaskId, proof.approvalRevision, proof.approvalScopeHash])
    expectRollback(test)
  })

  it("registers no capability on a commit error and propagates the DB failure", async () => {
    const commitError = new Error("offline commit failed")
    const test = fixture({ commitError })
    await expect(claimApprovedFillTerminalLease(test.input)).rejects.toBe(commitError)
    const lease = readProof.mock.calls[0]![1].lease as TurnLease
    expect(getApprovedFillTerminalClaim(lease)).toBeUndefined()
    expectRollback(test)
  })
})
