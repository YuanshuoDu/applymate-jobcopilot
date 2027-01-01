import type pg from "pg"
import { isDeepStrictEqual } from "node:util"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  admission: vi.fn(), latest: vi.fn(), outcome: vi.fn(), anchor: vi.fn(), reservations: vi.fn(),
  started: vi.fn(), agenda: vi.fn(), resumed: vi.fn(), outbox: vi.fn(),
}))
vi.mock("./session-gate.js", () => ({ assertSessionWorkAdmission: mocks.admission }))
vi.mock("./subagents/root-budget-wait-db.js", () => ({
  assertLatestRootBudgetWait: mocks.latest, outcomeFromRootBudgetWaitRow: mocks.outcome, validateRootBudgetWaitAnchor: mocks.anchor,
}))
vi.mock("./turns/root-budget-wait-event-fence.js", () => ({
  assertRootBudgetWaitEventOutbox: mocks.outbox, readRootBudgetWaitResumeEventReceipt: mocks.resumed,
  readRootBudgetWaitStepStartedCause: mocks.started,
}))
vi.mock("./turns/root-budget-wait-agenda-event-fence.js", () => ({ readRootBudgetWakeAgendaEvent: mocks.agenda }))
vi.mock("./turns/turn-engine-root-step-reservations.js", () => ({ readRootStepReservations: mocks.reservations }))

import { canonicalRootBudgetWaitResumeCapability, isCanonicalGenericRootBudgetWaitUserEnvelope, validatesCanonicalRootBudgetWaitAgendaResume } from "./canonical-root-budget-wait-agenda-resume.js"
import { COGNITIVE_AGENDA_RECEIPT_V2_SCHEMA_VERSION } from "./turns/cognitive-agenda-receipt.js"
import { rootBudgetWaitCandidateStepId, rootBudgetWaitIdentity, ROOT_CHILD_PENDING_BUDGET_WAIT_HANDOFF_V1 } from "./subagents/root-budget-wait-protocol.js"
import type { TurnLease } from "./turns/lease.js"

const scope = { userId: "user", sessionId: "session", turnId: "turn", rootTaskId: "root" }
const lease: TurnLease = { ...scope, ownerId: "scanner-worker", leaseVersion: 4,
  leaseStartedAt: new Date("2026-01-01T00:00:00.000Z"), leaseExpiresAt: new Date("2026-01-01T00:01:00.000Z") }
const now = new Date("2026-01-01T00:00:01.000Z")
const profile = { provider: "fixture", model: "fixture-model", nativeTools: true, structuredOutput: true, streaming: true,
  continuationCursor: false, supportsParallelTools: false, supportsStreamingToolArgs: false, supportsReasoningSummary: false,
  supportsResponseContinuation: false, supportsProviderConversation: false, supportsBackgroundResponse: false,
  maxContextTokens: null, maxOutputTokens: 512, costClass: "unknown" }
const previous = { id: "turn:turn:step:2", sessionId: scope.sessionId, turnId: scope.turnId, taskId: scope.rootTaskId,
  ordinal: 2, attempt: 1, status: "completed", errorCode: null, inputThroughSequence: "10", consumedInputIds: [], completedAt: now,
  modelProfileSnapshot: profile }
const waitStep = { id: "turn:turn:step:3", sessionId: scope.sessionId, turnId: scope.turnId, taskId: scope.rootTaskId,
  ordinal: 3, attempt: 1, status: "waiting_for_dependency", errorCode: null, inputThroughSequence: "10", consumedInputIds: [],
  startedAt: now, completedAt: null, finishReason: null, providerResponseId: null, providerConversationId: null,
  inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0, modelProfileSnapshot: profile }
const anchor = { kind: "task_graph" as const, receiptEventId: "plan-event", stepId: "turn:turn:step:0", stepOrdinal: 0, revision: 1 }
const waitId = rootBudgetWaitIdentity(scope.rootTaskId, waitStep.id, anchor.receiptEventId)
const candidateId = rootBudgetWaitCandidateStepId(waitId)!
const candidate = { id: candidateId, sessionId: scope.sessionId, turnId: scope.turnId, taskId: scope.rootTaskId, ordinal: 4, attempt: 1,
  status: "queued", errorCode: null, inputThroughSequence: "10", consumedInputIds: [] }
const candidateEvidence = { ...candidate, startedAt: null, completedAt: null, finishReason: null, providerResponseId: null,
  providerConversationId: null, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0, profileMatchesTurn: false,
  turnProfileSnapshot: {}, candidateProfileSnapshot: profile, cursorWithinSession: true, unbound: true,
  noEffects: true, latest: true, noCompetingRootStep: true }
const receipt = { schemaVersion: COGNITIVE_AGENDA_RECEIPT_V2_SCHEMA_VERSION, stepId: previous.id,
  resumeFence: { inputThroughSequence: "10", consumedInputIds: [] } } as never
const rejected = { id: "reject-event", ...scope, taskId: scope.rootTaskId, itemId: null, sequence: "20", type: "final.rejected",
  actor: "orchestrator", correlationId: previous.id, causationId: "model-completed",
  idempotencyKey: `turn:${scope.turnId}:event:final-rejected:${previous.id}`,
  payload: { code: "business_precondition_failed", blocker: "child_tasks_pending", feedback: "pending", taskId: scope.rootTaskId,
    rootBudgetWaitHandoff: { protocol: ROOT_CHILD_PENDING_BUDGET_WAIT_HANDOFF_V1, stepId: previous.id } } }
const completed = { id: "completed-event", ...scope, taskId: scope.rootTaskId, itemId: null, sequence: "21", type: "step.completed",
  actor: "orchestrator", correlationId: previous.id, causationId: "model-completed",
  idempotencyKey: `turn:${scope.turnId}:event:step-completed:${previous.id}`,
  payload: { stepId: previous.id, taskId: scope.rootTaskId, status: "completed" } }
const previousStartedEvent = { id: "previous-start-event", ...scope, taskId: scope.rootTaskId, itemId: null, sequence: "17", type: "step.started",
  actor: "orchestrator", correlationId: previous.id, causationId: "previous-root-model-completed",
  idempotencyKey: `turn:${scope.turnId}:event:step-started:${previous.id}`,
  payload: { stepId: previous.id, taskId: scope.rootTaskId, ordinal: previous.ordinal } }
const startedEvent = { id: "wait-start-event", ...scope, taskId: scope.rootTaskId, itemId: null, sequence: "22", type: "step.started",
  actor: "orchestrator", correlationId: waitStep.id, causationId: completed.id,
  idempotencyKey: `turn:${scope.turnId}:event:step-started:${waitStep.id}`,
  payload: { stepId: waitStep.id, taskId: scope.rootTaskId, ordinal: waitStep.ordinal } }
const wait = { id: waitId, idempotencyKey: waitId, userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId,
  rootTaskId: scope.rootTaskId, stepId: waitStep.id, protocolVersion: 1, status: "ready", errorCode: null, consumedAt: null,
  suspendedAt: now, resolvedAt: now, anchorKind: anchor.kind, anchorReceiptEventId: anchor.receiptEventId,
  anchorStepId: anchor.stepId, anchorStepOrdinal: anchor.stepOrdinal, anchorRevision: anchor.revision }
const reservation = {
  stepLimit: 5, usedSteps: 3, childFirstSteps: 1, rootWaitableTargetRoots: 1, currentChildFirstStep: false,
  rootContinuations: 1, rootContinuationPhase: "wake_pending", rootContinuationWaitId: waitId,
  rootContinuationStepId: undefined, rootRemaining: 1, continuationAnchor: anchor,
}
const candidateReservation = { ...reservation, usedSteps: 4, rootContinuations: 0, rootContinuationPhase: "wake_candidate",
  rootContinuationStepId: candidateId, rootRemaining: 0 }
function parsedJson(value: unknown): unknown {
  if (typeof value !== "string") return undefined
  try { return JSON.parse(value) as unknown } catch { return undefined }
}

function client(options: { events?: readonly Record<string, unknown>[]; turnOwner?: string; turnVersion?: number;
  turnStartedAt?: Date; turnExpiresAt?: Date; rootStatus?: string; rootOwner?: string; rootExpiresAt?: Date; candidatePhase?: boolean;
  candidateRows?: readonly Record<string, unknown>[]; waitConsumedAt?: Date | null; rebindRows?: readonly Record<string, unknown>[];
  turnLeaseLive?: boolean; turnLeaseStates?: boolean[]; stepRows?: readonly Record<string, unknown>[]; waitOrdinal?: number;
  gapProofs?: readonly Record<string, unknown>[] } = {}) {
  if (options.candidatePhase) mocks.reservations.mockReset().mockResolvedValue(candidateReservation)
  const calls: { sql: string; values: readonly unknown[] }[] = []
  let gapIndex = 0
  const fake = { async query(sql: string, values: readonly unknown[] = []) {
    calls.push({ sql, values })
    if (sql.startsWith('UPDATE "sub_agent_tasks"')) {
      const rows = options.rebindRows ?? [{ id: scope.rootTaskId }]
      return { rows, rowCount: rows.length }
    }
    if (sql.includes('"profileMatchesTurn"')) {
      const candidates: readonly Record<string, unknown>[] = options.candidateRows ?? [candidateEvidence]
      const profilesMatch = isDeepStrictEqual(candidates[0]?.candidateProfileSnapshot, parsedJson(values[7]))
        && isDeepStrictEqual(candidates[0]?.candidateProfileSnapshot, parsedJson(values[8]))
      const rows = candidates.map(row => row["candidateProfileMatchesPriorWait"] === undefined
        ? { ...row, candidateProfileMatchesPriorWait: profilesMatch } : row)
      return { rows, rowCount: rows.length }
    }
    if (sql.includes('AS "leaseLive"') && sql.includes('FROM "agent_turns"')) return {
      rows: [{ id: scope.turnId, leaseLive: options.turnLeaseStates?.shift() ?? options.turnLeaseLive ?? true }], rowCount: 1,
    }
    if (sql.includes('FROM "agent_turns"')) return { rows: [{ id: scope.turnId, userId: scope.userId, sessionId: scope.sessionId,
      rootTaskId: scope.rootTaskId, status: "in_progress", leaseOwnerId: options.turnOwner ?? lease.ownerId,
      leaseVersion: options.turnVersion ?? lease.leaseVersion, leaseStartedAt: options.turnStartedAt ?? lease.leaseStartedAt,
      leaseExpiresAt: options.turnExpiresAt ?? lease.leaseExpiresAt }], rowCount: 1 }
    if (sql.includes('FROM "sub_agent_tasks"')) return { rows: [{ id: scope.rootTaskId, sessionId: scope.sessionId, turnId: scope.turnId,
      rootTaskId: scope.rootTaskId, parentTaskId: null, role: "orchestrator", taskType: "root", status: options.rootStatus ?? (options.candidatePhase ? "running" : "waiting"),
      leaseOwner: options.rootOwner ?? (options.candidatePhase ? lease.ownerId : null),
      leaseExpiresAt: options.rootExpiresAt ?? (options.candidatePhase ? options.turnExpiresAt ?? lease.leaseExpiresAt : null),
      attemptCount: 1, maxAttempts: 1, interruptRequestedAt: null, completedAt: null, closedAt: null,
      failureReason: null, nextAttemptAt: null }], rowCount: 1 }
    if (sql.includes('FROM "agent_root_budget_waits"')) return { rows: [{ ...wait, consumedAt: options.waitConsumedAt ?? wait.consumedAt }], rowCount: 1 }
    if (sql.includes('AS "onlyChildSteps"')) return { rows: [options.gapProofs?.[gapIndex++] ?? {
      stepCount: "0", ordinalCount: "0", onlyChildSteps: false,
    }], rowCount: 1 }
    if (sql.includes('FROM "agent_steps"')) return { rows: options.stepRows ?? [previous, waitStep], rowCount: 2 }
    if (sql.includes('event."type" IN (\'final.rejected\'')) return { rows: options.events ?? [rejected, completed], rowCount: (options.events ?? [rejected, completed]).length }
    if (sql.includes('WHERE event."id" = $1')) {
      const event = [previousStartedEvent, { ...startedEvent, payload: { ...startedEvent.payload, ordinal: options.waitOrdinal ?? waitStep.ordinal } }]
        .find(candidate => candidate.id === values[0])
      return { rows: event ? [event] : [], rowCount: event ? 1 : 0 }
    }
    throw new Error("Unexpected Root Wait resume proof query")
  } }
  return { client: fake as unknown as Pick<pg.PoolClient, "query">, calls }
}

function input(db = client(), candidatePhase = false) {
  return { ...db, request: { client: db.client, lease, scope, receipt, steps: candidatePhase ? [previous, waitStep, candidate] : [previous, waitStep],
    previousCompletedSequence: completed.sequence, now, candidatePhase } }
}

describe("canonical Root budget Wait agenda resume", () => {
  beforeEach(() => {
    mocks.admission.mockReset().mockResolvedValue(undefined)
    mocks.latest.mockReset().mockResolvedValue(undefined)
    mocks.outcome.mockReset().mockReturnValue({ status: "ready", errorCode: null })
    mocks.anchor.mockReset().mockResolvedValue(true)
    mocks.reservations.mockReset().mockResolvedValue(reservation)
    mocks.started.mockReset().mockImplementation((_client: unknown, _owner: unknown, input: { stepId: string }) =>
      input.stepId === previous.id
        ? { eventId: previousStartedEvent.id, causationId: previousStartedEvent.causationId, sequence: previousStartedEvent.sequence }
        : { eventId: startedEvent.id, causationId: completed.id, sequence: startedEvent.sequence })
    mocks.agenda.mockReset().mockResolvedValue({ eventId: "previous-agenda-event", sequence: "18" })
    mocks.resumed.mockReset().mockResolvedValue({ eventId: "resume-event", sequence: "23" })
    mocks.outbox.mockReset().mockResolvedValue(undefined)
  })

  it("keeps the exception unavailable without the feature, Wait consumption, or eligible Root scope", () => {
    const base = { eligibleRootScope: true, consumeWaitOutcomes: true, featureEnabled: true, lease, now }
    expect(canonicalRootBudgetWaitResumeCapability(base)).toEqual({ lease, now })
    expect(canonicalRootBudgetWaitResumeCapability({ ...base, featureEnabled: false })).toBeUndefined()
    expect(canonicalRootBudgetWaitResumeCapability({ ...base, consumeWaitOutcomes: false })).toBeUndefined()
    expect(canonicalRootBudgetWaitResumeCapability({ ...base, eligibleRootScope: false })).toBeUndefined()
  })

  it("recognizes only the closed generic user envelope in unpinned or canonical mode", () => {
    const message = { goal: "Find roles\nSummarize them", content: [{ type: "text", text: "Find roles" }, { type: "text", text: "Summarize them" }], clientMessageId: "message-1" }
    expect(isCanonicalGenericRootBudgetWaitUserEnvelope({ source: "user", executionMode: null, turnInput: message })).toBe(true)
    expect(isCanonicalGenericRootBudgetWaitUserEnvelope({ source: "user", executionMode: "canonical_task_graph", turnInput: message })).toBe(true)
    const attachmentOnly = { goal: "Process the provided content", content: [{ type: "attachment_ref", attachmentId: "attachment-1", mediaType: "application/pdf" }], clientMessageId: "message-2" }
    expect(isCanonicalGenericRootBudgetWaitUserEnvelope({ source: "user", executionMode: null, turnInput: attachmentOnly })).toBe(true)
  })

  it.each([
    { source: "automation", executionMode: null },
    { source: "user", executionMode: "legacy_pipeline_adapter" },
    { source: "user", executionMode: "unknown" },
    { source: "user", executionMode: undefined },
  ])("rejects non-user and non-canonical modes", profile => {
    const turnInput = { goal: "Find roles", content: [{ type: "text", text: "Find roles" }], clientMessageId: "message-1" }
    expect(isCanonicalGenericRootBudgetWaitUserEnvelope({ ...profile, turnInput })).toBe(false)
  })

  it.each([
    { intent: { kind: "objective_task_graph_execution", version: 1 } },
    { selectedJobPreparation: { jobId: "job-1" } },
    { extra: true },
  ])("rejects intent-bearing and extended envelopes", patch => {
    const turnInput = { goal: "Find roles", content: [{ type: "text", text: "Find roles" }], clientMessageId: "message-1", ...patch }
    expect(isCanonicalGenericRootBudgetWaitUserEnvelope({ source: "user", executionMode: null, turnInput })).toBe(false)
  })

  it.each([
    { goal: "Wrong goal", content: [{ type: "text", text: "Find roles" }], clientMessageId: "message-1" },
    { goal: "Find roles", content: [{ type: "text", text: "Find roles", extra: true }], clientMessageId: "message-1" },
    { goal: "Find roles", content: [{ type: "unknown" }], clientMessageId: "message-1" },
    { goal: "Find roles", content: [], clientMessageId: "message-1" },
    { goal: "Find roles", content: Array.from({ length: 33 }, () => ({ type: "text", text: "x" })), clientMessageId: "message-1" },
    { goal: "Process the provided content", content: Array.from({ length: 9 }, (_, index) => ({ type: "attachment_ref", attachmentId: `attachment-${index}`, mediaType: "application/pdf" })), clientMessageId: "message-1" },
    { goal: "Find roles", content: [{ type: "text", text: "Find roles" }], clientMessageId: "" },
  ])("rejects malformed, oversized, or mismatched generic envelopes", turnInput => {
    expect(isCanonicalGenericRootBudgetWaitUserEnvelope({ source: "user", executionMode: null, turnInput })).toBe(false)
  })

  it("accepts the exact completed agenda, ready Wait, reserved wake slot and current scanner lease", async () => {
    const db = input()
    await expect(validatesCanonicalRootBudgetWaitAgendaResume(db.request)).resolves.toBe(true)
    expect(mocks.resumed).toHaveBeenCalledWith(db.client, expect.objectContaining({ ownerId: lease.ownerId }), waitId)
    expect(mocks.agenda).toHaveBeenCalledWith(db.client, expect.objectContaining({ ownerId: lease.ownerId }),
      { stepId: previous.id, stepStartedEventId: previousStartedEvent.id, stepStartedSequence: previousStartedEvent.sequence })
    expect(mocks.outbox).toHaveBeenCalledTimes(4)
    expect(db.calls.find(call => call.sql.includes('FROM "agent_turns"'))?.sql).toContain("FOR UPDATE")
    expect(db.calls.find(call => call.sql.includes('FROM "sub_agent_tasks"'))?.sql).toContain("FOR UPDATE")
    expect(db.calls.some(call => call.sql.includes('event."correlationId" = $5 OR event."payload"->>\'stepId\' = $5'))).toBe(true)
  })

  it("proves a persisted same-Root Child Step for each ordinal gap in a resumed Root frame", async () => {
    const gapWait = { ...waitStep, ordinal: 4 }, gapCandidate = { ...candidate, ordinal: 6 }
    const db = input(client({ candidatePhase: true, stepRows: [previous, gapWait], waitOrdinal: gapWait.ordinal,
      candidateRows: [{ ...candidateEvidence, ordinal: gapCandidate.ordinal }], gapProofs: [
        { stepCount: "1", ordinalCount: "1", onlyChildSteps: true }, { stepCount: "1", ordinalCount: "1", onlyChildSteps: true },
      ] }), true)
    await expect(validatesCanonicalRootBudgetWaitAgendaResume({ ...db.request, steps: [previous, gapWait, gapCandidate] })).resolves.toBe(true)
    const queries = db.calls.filter(call => call.sql.includes('AS "onlyChildSteps"'))
    expect(queries).toHaveLength(2)
    expect(queries[0]?.values).toEqual([scope.sessionId, scope.turnId, previous.ordinal, gapWait.ordinal, scope.rootTaskId])
    expect(queries[1]?.values).toEqual([scope.sessionId, scope.turnId, gapWait.ordinal, gapCandidate.ordinal, scope.rootTaskId])
    expect(queries[0]?.sql).toContain('LEFT JOIN "sub_agent_tasks" AS child')
    expect(queries[0]?.sql).toContain('child."sessionId" = step."sessionId" AND child."turnId" = step."turnId"')
    expect(queries[0]?.sql.replace(/\s+/g, " ")).toContain('child."id" <> $5 AND child."rootTaskId" = $5 AND child."parentTaskId" IS NOT NULL')
    expect(queries[0]?.sql).toContain('COUNT(DISTINCT step."ordinal")')
  })

  it.each([
    { stepCount: "0", ordinalCount: "0", onlyChildSteps: false },
    { stepCount: "2", ordinalCount: "1", onlyChildSteps: true },
    { stepCount: "1", ordinalCount: "1", onlyChildSteps: false },
  ])("rejects missing, duplicate, or non-Child rows in a Root ordinal gap", async gapProof => {
    const gapWait = { ...waitStep, ordinal: 4 }
    const db = input(client({ stepRows: [previous, gapWait], waitOrdinal: gapWait.ordinal, gapProofs: [gapProof] }))
    await expect(validatesCanonicalRootBudgetWaitAgendaResume({ ...db.request, steps: [previous, gapWait] })).resolves.toBe(false)
    expect(db.calls.filter(call => call.sql.includes('AS "onlyChildSteps"'))).toHaveLength(1)
  })

  it.each([
    [previous, { ...waitStep, ordinal: previous.ordinal }],
    [previous, { ...waitStep, ordinal: Number.MAX_SAFE_INTEGER + 1 }],
    [previous, { ...waitStep, ordinal: "3" }],
  ])("rejects unsafe or non-increasing Root Step ordinals before database proof", async (prior, later) => {
    const db = input()
    await expect(validatesCanonicalRootBudgetWaitAgendaResume({ ...db.request, steps: [prior, later] })).resolves.toBe(false)
    expect(db.calls).toHaveLength(0)
  })

  it("revalidates completed→Wait provenance before admitting the exact queued candidate under the current Root lease", async () => {
    const extendedExpiry = new Date("2026-01-01T00:02:00.000Z")
    const db = input(client({ candidatePhase: true, turnExpiresAt: extendedExpiry,
      rootExpiresAt: extendedExpiry }), true)
    await expect(validatesCanonicalRootBudgetWaitAgendaResume(db.request)).resolves.toBe(true)
    expect(mocks.resumed).toHaveBeenCalledWith(db.client, expect.objectContaining({ ownerId: lease.ownerId }), waitId)
    expect(mocks.agenda).toHaveBeenCalledWith(db.client, expect.objectContaining({ ownerId: lease.ownerId }),
      { stepId: previous.id, stepStartedEventId: previousStartedEvent.id, stepStartedSequence: previousStartedEvent.sequence })
    expect(db.calls.find(call => call.sql.includes('FROM "sub_agent_tasks"'))?.sql).toContain("FOR UPDATE")
    expect(db.calls.some(call => call.sql.startsWith('UPDATE "sub_agent_tasks"'))).toBe(false)
    expect(db.calls.some(call => call.sql.includes('"profileMatchesTurn"'))).toBe(true)
    expect(db.calls.find(call => call.sql.includes('FROM "agent_steps"') && call.sql.includes('ANY($4::text[])'))?.sql)
      .toContain('"modelProfileSnapshot"')
  })

  it("rebinds an expired Root only after the full candidate proof while the new Turn is locked", async () => {
    const db = input(client({ candidatePhase: true, rootOwner: "old-worker", rootExpiresAt: lease.leaseStartedAt }), true)
    await expect(validatesCanonicalRootBudgetWaitAgendaResume(db.request)).resolves.toBe(true)
    const turnLock = db.calls.findIndex(call => call.sql.includes('FROM "agent_turns"'))
    const rootLock = db.calls.findIndex(call => call.sql.includes('FROM "sub_agent_tasks"'))
    const waitLock = db.calls.findIndex(call => call.sql.includes('FROM "agent_root_budget_waits"'))
    const candidateProof = db.calls.findIndex(call => call.sql.includes('"profileMatchesTurn"'))
    const rebind = db.calls.findIndex(call => call.sql.startsWith('UPDATE "sub_agent_tasks"'))
    expect(turnLock).toBeLessThan(rootLock)
    expect(rootLock).toBeLessThan(waitLock)
    expect(waitLock).toBeLessThan(candidateProof)
    expect(candidateProof).toBeLessThan(rebind)
    expect(db.calls[rebind]?.values).toEqual([scope.rootTaskId, scope.sessionId, scope.turnId, scope.userId,
      lease.ownerId, lease.leaseVersion, lease.leaseStartedAt, lease.leaseExpiresAt, "old-worker", lease.leaseStartedAt])
  })

  it("rejects if the locked Turn lease expires while candidate evidence is being read", async () => {
    const db = input(client({ candidatePhase: true, turnLeaseStates: [false] }), true)
    await expect(validatesCanonicalRootBudgetWaitAgendaResume(db.request)).resolves.toBe(false)
    expect(db.calls.some(call => call.sql.includes('FROM "agent_root_budget_waits"'))).toBe(true)
    expect(db.calls.filter(call => call.sql.includes('AS "leaseLive"'))).toHaveLength(1)
  })

  it.each([
    { rootStatus: "waiting" }, { rootOwner: "old-owner" }, { rootExpiresAt: now },
    { turnExpiresAt: new Date("2026-01-01T00:02:00.000Z"), rootExpiresAt: new Date("2026-01-01T00:00:30.000Z") },
    { turnExpiresAt: new Date("2026-01-01T00:02:00.000Z"), rootExpiresAt: new Date("2026-01-01T00:03:00.000Z") },
    { waitConsumedAt: new Date("2026-01-01T00:00:01.000Z") },
    { rootOwner: "old-owner", rootExpiresAt: lease.leaseStartedAt, rebindRows: [] },
    { candidateRows: [{ ...candidateEvidence, profileMatchesTurn: false, candidateProfileSnapshot: { ...profile, model: "other-model" },
      candidateProfileMatchesPriorWait: false }] },
    { stepRows: [{ ...previous, modelProfileSnapshot: {} }, waitStep] },
    { stepRows: [previous, { ...waitStep, modelProfileSnapshot: { ...profile, model: "wait-drift" } }] },
    { candidateRows: [{ ...candidateEvidence, unbound: false }] },
    { candidateRows: [{ ...candidateEvidence, noEffects: false }] },
    { candidateRows: [{ ...candidateEvidence, latest: false }] },
    { candidateRows: [{ ...candidateEvidence, noCompetingRootStep: false }] },
    { candidateRows: [candidateEvidence, { ...candidateEvidence }] },
  ])("rejects candidate recovery after Root lease, Wait, or candidate identity drift", async options => {
    const db = input(client({ candidatePhase: true, ...options }), true)
    await expect(validatesCanonicalRootBudgetWaitAgendaResume(db.request)).resolves.toBe(false)
  })

  it("keeps the initial Wait admission on the two-Step frame", async () => {
    const db = input()
    await expect(validatesCanonicalRootBudgetWaitAgendaResume(db.request)).resolves.toBe(true)
    expect(db.calls.some(call => call.sql.includes('"profileMatchesTurn"'))).toBe(false)
  })

  it.each([
    { turnOwner: "old-owner" },
    { turnVersion: lease.leaseVersion + 1 },
    { turnStartedAt: new Date("2026-01-01T00:00:00.001Z") },
    { turnExpiresAt: new Date("2026-01-01T00:00:30.000Z") },
    { turnExpiresAt: new Date("2026-01-01T00:00:01.000Z") },
    { rootStatus: "running" },
    { events: [rejected, completed, { ...rejected, id: "duplicate", idempotencyKey: "wrong-key" }] },
    { events: [rejected, { ...completed, actor: "system" }] },
  ])("rejects stale lease, wrong Root lifecycle, or ambiguous/mismatched event proof", async options => {
    await expect(validatesCanonicalRootBudgetWaitAgendaResume(input(client(options)).request)).resolves.toBe(false)
  })

  it("reports only a fixed failure stage for a rejected lease proof", async () => {
    const stages: string[] = []
    await expect(validatesCanonicalRootBudgetWaitAgendaResume({ ...input(client({ turnOwner: "old-owner" })).request,
      onFailure: stage => { stages.push(stage) } })).resolves.toBe(false)
    expect(stages).toEqual(["turn_lease"])
  })

  it("reports a fixed operation stage when an awaited proof read throws", async () => {
    vi.stubEnv("AGENT_ROOT_BUDGET_WAIT_RESUME_TEST_DIAGNOSTICS", "1")
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true)
    mocks.admission.mockRejectedValueOnce(new Error("private proof failure"))
    try {
      await expect(validatesCanonicalRootBudgetWaitAgendaResume(input().request)).rejects.toThrow("private proof failure")
      expect(write).toHaveBeenCalledTimes(1)
      expect(write).toHaveBeenCalledWith("ROOT_WAIT_RESUME_PROOF_OPERATION_STAGE owner_fence entered\n")
    } finally {
      vi.unstubAllEnvs()
      write.mockRestore()
    }
  })

  it("fails closed when the durable Wait wake credit is absent or not unique", async () => {
    mocks.reservations.mockResolvedValueOnce({ ...reservation, rootContinuationPhase: "none" })
    await expect(validatesCanonicalRootBudgetWaitAgendaResume(input().request)).resolves.toBe(false)
    mocks.reservations.mockResolvedValue({ ...reservation, rootContinuations: 2 })
    await expect(validatesCanonicalRootBudgetWaitAgendaResume(input().request)).resolves.toBe(false)
  })

  it("rejects a changed reservation snapshot or an agenda written after the completed Step", async () => {
    mocks.reservations.mockReset().mockResolvedValueOnce(reservation).mockResolvedValueOnce({ ...reservation, rootWaitableTargetRoots: 0 })
    await expect(validatesCanonicalRootBudgetWaitAgendaResume(input().request)).resolves.toBe(false)
    mocks.reservations.mockReset().mockResolvedValue(reservation)
    mocks.agenda.mockResolvedValueOnce({ eventId: "late-agenda", sequence: "22" })
    await expect(validatesCanonicalRootBudgetWaitAgendaResume(input().request)).resolves.toBe(false)
  })

  it("accepts a heartbeat extension while requiring the same owner/version/start and a live database expiry", async () => {
    const extended = client({ turnExpiresAt: new Date("2026-01-01T00:02:00.000Z") })
    await expect(validatesCanonicalRootBudgetWaitAgendaResume(input(extended).request)).resolves.toBe(true)
    const expired = client({ turnExpiresAt: now })
    await expect(validatesCanonicalRootBudgetWaitAgendaResume(input(expired).request)).resolves.toBe(false)
  })
})
