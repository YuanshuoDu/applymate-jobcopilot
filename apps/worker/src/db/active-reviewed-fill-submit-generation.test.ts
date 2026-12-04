import type { PoolClient } from "pg"
import { beforeEach, describe, expect, it, vi } from "vitest"

const readSelection = vi.hoisted(() => vi.fn())
const sourceFence = vi.hoisted(() => vi.fn().mockResolvedValue(undefined))
const inspectProof = vi.hoisted(() => vi.fn())
vi.mock("./reviewed-application-submit-material.js", () => ({ readReviewedApplicationSubmitSelection: readSelection }))
vi.mock("./source-material-fence.js", () => ({ acquireSourceMaterialFence: sourceFence }))
vi.mock("./reviewed-application-submit-request-fence.js", () => ({ inspectReviewedSubmissionRequestProof: inspectProof }))

import {
  ACTIVE_REVIEWED_FILL_SUBMIT_GENERATION_EVENT,
  ACTIVE_REVIEWED_FILL_SUBMIT_GENERATION_SCHEMA,
  createActiveReviewedFillCaptureSelector,
  lockActiveReviewedFillSubmitGeneration,
  readActiveReviewedFillSubmitGenerationReceipt,
  recordActiveReviewedFillSubmitGeneration,
} from "./active-reviewed-fill-submit-generation.js"
import type { ApplicationSubmissionStartScope } from "./application-task-state.js"

const scope: ApplicationSubmissionStartScope = {
  userId: "user-1", sessionId: "session-1", turnId: "turn-1", fillTurnId: "turn-1",
  applicationTaskId: "application-1", jobId: "job-1", approvalId: "approval-1",
  constraintHash: "b".repeat(64), workerTaskId: "worker-attempt-1", executionId: "execution-1",
}
const captureTarget = {
  userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId, fillTurnId: scope.fillTurnId,
  applicationTaskId: scope.applicationTaskId, jobId: scope.jobId, approvalId: scope.approvalId,
  constraintHash: scope.constraintHash, workerTaskId: scope.workerTaskId,
}
const proof = { kind: "reviewed", sourceTurnId: "source-turn-1", reservationId: "reservation-1",
  artifactHash: "a".repeat(64), consumedAt: "2030-01-01T00:02:00.000Z" } as const
const ownerExpiry = "2030-01-01T00:03:00.000Z"
const turn = { rootTaskId: "root-1", status: "in_progress", executionMode: "canonical_task_graph",
  leaseOwnerId: "worker-owner-2", leaseVersion: 4, leaseStartedAt: new Date("2030-01-01T00:01:00.000Z"),
  leaseExpiresAt: new Date(ownerExpiry), revision: 7 }
const root = { id: "root-1", status: "running", role: "orchestrator", taskType: "root",
  attemptCount: 1, leaseOwner: "worker-owner-2", leaseExpiresAt: new Date(ownerExpiry) }
type FakeTurn = { rootTaskId: string | null; status: string; executionMode: string | null; leaseOwnerId: string | null; leaseVersion: number; leaseStartedAt: Date | string | null; leaseExpiresAt: Date | string | null; revision: number }
type FakeRoot = { id: string; status: string; role: string; taskType: string; attemptCount: number; leaseOwner: string | null; leaseExpiresAt: Date | string | null }
const candidate = {
  sourceTurnId: proof.sourceTurnId, rootTaskId: "root-1", turnOwnerId: "worker-owner-2",
  turnLeaseVersion: 4, turnLeaseStartedAt: "2030-01-01T00:01:00.000Z", turnLeaseExpiresAt: ownerExpiry,
  turnRevision: 7, rootAttemptCount: 1, rootLeaseOwnerId: "worker-owner-2", rootLeaseExpiresAt: ownerExpiry,
  fillerTaskId: "filler-1", fillerAttemptCount: 2,
}
type EventRow = { id: string; actor: string; body: string; data: unknown }
type ReviewedProofForTest = { kind: "reviewed"; sourceTurnId: string; reservationId: string; artifactHash: string; consumedAt: string }
type CandidateForTest = Omit<typeof candidate, "sourceTurnId"> & { sourceTurnId: string }

function receiptRow(scopeValue: ApplicationSubmissionStartScope, proofValue: ReviewedProofForTest = proof, candidateValue: CandidateForTest = candidate): EventRow {
  return { id: `evt_reviewed_submit_generation_${scopeValue.executionId}`, actor: "worker", body: "Active reviewed Fill submit generation captured",
    data: { schemaVersion: ACTIVE_REVIEWED_FILL_SUBMIT_GENERATION_SCHEMA, ...candidateValue,
      userId: scopeValue.userId, sessionId: scopeValue.sessionId, turnId: scopeValue.turnId, fillTurnId: scopeValue.fillTurnId,
      applicationTaskId: scopeValue.applicationTaskId, jobId: scopeValue.jobId, workerTaskId: scopeValue.workerTaskId,
      approvalId: scopeValue.approvalId, constraintHash: scopeValue.constraintHash, reservationId: proofValue.reservationId,
      artifactHash: proofValue.artifactHash, consumedAt: proofValue.consumedAt, executionId: scopeValue.executionId,
      startEventId: `evt_${scopeValue.executionId}` } }
}

function fakeClient(options: {
  turn?: FakeTurn | null; root?: FakeRoot | null; fillerCount?: number; insertCount?: number; receiptRows?: EventRow[]
} = {}) {
  let inserted: { id: string; actor: string; body: string; data: unknown } | null = null
  const calls: Array<{ sql: string; values?: unknown[] }> = []
  const query = vi.fn(async (sql: string, values?: unknown[]) => {
    calls.push({ sql, values })
    if (sql.startsWith('INSERT INTO "application_task_events"')) {
      const data = JSON.parse(String(values?.[3])) as Record<string, unknown>
      const priorRows = [...(options.receiptRows ?? []), ...(inserted ? [inserted] : [])]
      const conflict = priorRows.some(row => {
        const prior = row.data && typeof row.data === "object" ? row.data as Record<string, unknown> : {}
        return row.id === values?.[0] || prior.fillTurnId === values?.[8] || prior.workerTaskId === values?.[9]
          || prior.approvalId === values?.[24] || prior.executionId === values?.[25]
      })
      if ((options.insertCount ?? 1) !== 1 || conflict) return { rows: [], rowCount: options.insertCount ?? 0 }
      inserted = { id: String(values?.[0]), actor: "worker", body: String(values?.[2]), data }
      return { rows: [{ id: inserted.id }], rowCount: 1 }
    }
    if (sql.includes('FROM "agent_sessions"')) return { rows: [{ status: "running" }], rowCount: 1 }
    if (sql.includes('FROM "agent_turns"') && sql.includes("FOR UPDATE")) return { rows: options.turn === null ? [] : [options.turn ?? turn], rowCount: options.turn === null ? 0 : 1 }
    if (sql.includes('FROM "sub_agent_tasks"') && sql.includes("filler.")) return { rows: (options.fillerCount ?? 1) === 1 ? [{ id: "filler-1", attemptCount: 2 }] : [{ id: "filler-1", attemptCount: 2 }, { id: "filler-2", attemptCount: 1 }], rowCount: options.fillerCount ?? 1 }
    if (sql.includes('FROM "sub_agent_tasks"')) return { rows: options.root === null ? [] : [options.root ?? root], rowCount: options.root === null ? 0 : 1 }
    if (sql.includes('FROM "application_task_events"')) {
      const rows = [...(options.receiptRows ?? []), ...(inserted ? [inserted] : [])]
      const relevant = rows.filter(row => {
        const data = row.data && typeof row.data === "object" ? row.data as Record<string, unknown> : {}
        return row.id === values?.[2] || data.fillTurnId === values?.[3] || data.workerTaskId === values?.[4]
          || data.approvalId === values?.[5] || data.executionId === values?.[6]
      }).slice(0, 2)
      return { rows: relevant, rowCount: relevant.length }
    }
    throw new Error("unexpected query")
  })
  return { client: { query } as unknown as PoolClient, query, calls, get inserted() { return inserted } }
}

beforeEach(() => {
  readSelection.mockReset().mockResolvedValue({ kind: "selected", sourceTurnId: proof.sourceTurnId })
  sourceFence.mockClear().mockResolvedValue(undefined)
  inspectProof.mockReset().mockImplementation((value: unknown) =>
    value && typeof value === "object" && "kind" in value && value.kind === "reviewed" ? value : undefined)
})

describe("active reviewed Fill submit generation receipt", () => {
  it("creates an exact closed capture selector from plain or null-prototype data", () => {
    expect(createActiveReviewedFillCaptureSelector(captureTarget)(scope)).toBe(true)
    const nullPrototypeTarget = Object.assign(Object.create(null) as Record<string, unknown>, captureTarget)
    expect(createActiveReviewedFillCaptureSelector(nullPrototypeTarget)(scope)).toBe(true)
    const maximumLengthTarget = { ...captureTarget, userId: "u".repeat(512) }
    expect(createActiveReviewedFillCaptureSelector(maximumLengthTarget)({ ...scope, userId: maximumLengthTarget.userId })).toBe(true)
  })

  it.each([
    ["owner", { userId: "other-user" }], ["session", { sessionId: "other-session" }],
    ["turn", { turnId: "other-turn" }], ["fill turn", { fillTurnId: "other-fill-turn" }],
    ["task", { applicationTaskId: "other-task" }], ["job", { jobId: "other-job" }],
    ["approval", { approvalId: "other-approval" }], ["constraint hash", { constraintHash: "c".repeat(64) }],
    ["worker attempt", { workerTaskId: "other-worker" }],
  ] as const)("does not select a different %s", (_label, change) => {
    expect(createActiveReviewedFillCaptureSelector(captureTarget)({ ...scope, ...change })).toBe(false)
  })

  it("throws the same fixed error for malformed capture configuration without reading accessors", () => {
    const getter = vi.fn(() => "approval-1")
    const accessor = { ...captureTarget }
    Object.defineProperty(accessor, "approvalId", { enumerable: true, get: getter })
    const symbolKey = { ...captureTarget, [Symbol("extra")]: "hidden" }
    const extraKey = { ...captureTarget, unexpected: "extra" }
    const hiddenExtra = { ...captureTarget }
    Object.defineProperty(hiddenExtra, "hidden", { enumerable: false, value: "extra" })
    const customPrototype = Object.assign(Object.create({ inherited: true }) as object, captureTarget)
    const nonEnumerable = { ...captureTarget }
    Object.defineProperty(nonEnumerable, "jobId", { enumerable: false, value: "job-1" })
    for (const invalid of [null, 1, [], accessor, symbolKey, extraKey, hiddenExtra, customPrototype, nonEnumerable,
      { ...captureTarget, fillTurnId: "different-turn" }]) {
      expect(() => createActiveReviewedFillCaptureSelector(invalid)).toThrow("active_reviewed_fill_capture_target_invalid")
    }
    expect(getter).not.toHaveBeenCalled()
  })

  it.each([
    ["empty identifier", { userId: "" }], ["untrimmed identifier", { jobId: " job-1" }], ["whitespace identifier", { approvalId: "  " }],
    ["oversized identifier", { workerTaskId: "w".repeat(513) }], ["control character", { approvalId: "bad\u0000id" }],
    ["uppercase hash", { constraintHash: "A".repeat(64) }], ["short hash", { constraintHash: "a".repeat(63) }],
  ] as const)("rejects an invalid %s", (_label, change) => {
    expect(() => createActiveReviewedFillCaptureSelector({ ...captureTarget, ...change }))
      .toThrow("active_reviewed_fill_capture_target_invalid")
  })

  it("copies and freezes the exact configuration before returning the selector", () => {
    const mutable = { ...captureTarget }
    const select = createActiveReviewedFillCaptureSelector(mutable)
    mutable.userId = "changed-after-creation"
    mutable.constraintHash = "c".repeat(64)
    expect(select(scope)).toBe(true)
    expect(select({ ...scope, userId: mutable.userId })).toBe(false)
  })

  it("locks the exact live canonical Turn and Root before the filler fence", async () => {
    const fake = fakeClient()

    await expect(lockActiveReviewedFillSubmitGeneration(fake.client, scope)).resolves.toEqual(candidate)

    expect(sourceFence).toHaveBeenCalledWith(fake.client, [scope.userId])
    const sessionLock = fake.calls.findIndex(call => call.sql.includes('FROM "agent_sessions"') && call.sql.includes("FOR UPDATE"))
    const turnLock = fake.calls.findIndex(call => call.sql.includes('FROM "agent_turns"') && call.sql.includes("FOR UPDATE"))
    const rootLock = fake.calls.findIndex(call => call.sql.includes('FROM "sub_agent_tasks"') && !call.sql.includes("filler.") && call.sql.includes("FOR UPDATE"))
    const fillerLock = fake.calls.findIndex(call => call.sql.includes("filler.") && call.sql.includes("FOR UPDATE"))
    expect(sessionLock).toBeLessThan(turnLock)
    expect(turnLock).toBeLessThan(rootLock)
    expect(rootLock).toBeLessThan(fillerLock)
    expect(fake.calls[rootLock]?.sql).toContain('"status"=\'running\'')
    expect(fake.calls[rootLock]?.sql).toContain('"leaseExpiresAt">clock_timestamp()')
    expect(fake.calls[rootLock]?.sql).toContain('"role"=\'orchestrator\'')
  })

  it.each([
    ["legacy source", { selection: { kind: "absent" } }],
    ["selector drift", { selection: { kind: "selected", sourceTurnId: "other-source" } }],
    ["noncanonical Turn", { turn: { ...turn, executionMode: "legacy" } }],
    ["parked Root", { root: { ...root, status: "waiting" } }],
    ["foreign Root owner", { root: { ...root, leaseOwner: "old-owner" } }],
    ["ambiguous filler", { fillerCount: 2 }],
  ] as const)("does not nominate %s", async (_label, options) => {
    const dbOptions = "turn" in options ? { turn: options.turn }
      : "root" in options ? { root: options.root }
        : "fillerCount" in options ? { fillerCount: options.fillerCount } : {}
    const fake = fakeClient(dbOptions)
    if ("selection" in options) {
      readSelection.mockResolvedValueOnce({ kind: "selected", sourceTurnId: proof.sourceTurnId })
        .mockResolvedValueOnce(options.selection)
    }

    await expect(lockActiveReviewedFillSubmitGeneration(fake.client, scope)).resolves.toBeNull()
  })

  it("records the exact current start marker and live generation as a closed private event", async () => {
    const fake = fakeClient()
    const locked = await lockActiveReviewedFillSubmitGeneration(fake.client, scope)
    expect(locked).toEqual(candidate)

    const recorded = await recordActiveReviewedFillSubmitGeneration(fake.client, scope, proof, locked!)
    expect(fake.inserted?.id).toBe("evt_reviewed_submit_generation_execution-1")
    expect(recorded).toBe(true)

    const insert = fake.calls.find(call => call.sql.startsWith('INSERT INTO "application_task_events"'))
    expect(insert?.sql).toContain('app."checkpoint"=\'submission_request_started\'')
    expect(insert?.sql).toContain('t."leaseVersion"=$14')
    expect(insert?.sql).toContain('t."leaseExpiresAt">clock_timestamp()')
    expect(insert?.sql).toContain('r."attemptCount"=$18')
    expect(insert?.sql).toContain('"type"=\'submission_execution_started\'')
    expect(insert?.sql).toContain('NOT EXISTS (SELECT 1 FROM "application_task_events"')
    expect(insert?.sql).toContain('prior."id"=$1 OR prior."data"->>\'fillTurnId\'=$9')
    expect(insert?.sql).toContain('prior."data"->>\'workerTaskId\'=$10')
    expect(insert?.sql).toContain('prior."data"->>\'approvalId\'=$25')
    expect(insert?.sql).toContain('prior."data"->>\'executionId\'=$26')
    expect(insert?.values?.[1]).toBe(ACTIVE_REVIEWED_FILL_SUBMIT_GENERATION_EVENT)
    expect(insert?.values?.[0]).toBe("evt_reviewed_submit_generation_execution-1")
    const saved = fake.inserted?.data as Record<string, unknown>
    expect(saved).toMatchObject({
      schemaVersion: ACTIVE_REVIEWED_FILL_SUBMIT_GENERATION_SCHEMA, ...candidate,
      userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId, fillTurnId: scope.fillTurnId,
      applicationTaskId: scope.applicationTaskId, jobId: scope.jobId, workerTaskId: scope.workerTaskId,
      approvalId: scope.approvalId, constraintHash: scope.constraintHash, reservationId: proof.reservationId,
      artifactHash: proof.artifactHash, consumedAt: proof.consumedAt, executionId: scope.executionId,
      startEventId: "evt_execution-1",
    })
    expect(Object.keys(saved).sort()).toEqual([
      "applicationTaskId","approvalId","artifactHash","constraintHash","consumedAt","executionId","fillTurnId","fillerAttemptCount",
      "fillerTaskId","jobId","reservationId","rootAttemptCount","rootLeaseExpiresAt","rootLeaseOwnerId","rootTaskId","schemaVersion",
      "sessionId","sourceTurnId","startEventId","turnId","turnLeaseExpiresAt","turnLeaseStartedAt","turnLeaseVersion","turnOwnerId",
      "turnRevision","userId","workerTaskId",
    ].sort())
    expect(saved).not.toHaveProperty("content")
    expect(saved).not.toHaveProperty("reviewedCoverLetter")
  })

  it("reads only one exact same-owner, same-approval receipt", async () => {
    const fake = fakeClient()
    const locked = await lockActiveReviewedFillSubmitGeneration(fake.client, scope)
    await recordActiveReviewedFillSubmitGeneration(fake.client, scope, proof, locked!)

    await expect(readActiveReviewedFillSubmitGenerationReceipt(fake.client, scope, proof)).resolves.toMatchObject({
      ...candidate, schemaVersion: ACTIVE_REVIEWED_FILL_SUBMIT_GENERATION_SCHEMA, executionId: scope.executionId,
    })
    await expect(readActiveReviewedFillSubmitGenerationReceipt(fake.client, { ...scope, userId: "other-user" }, proof)).resolves.toBeNull()
    await expect(readActiveReviewedFillSubmitGenerationReceipt(fake.client, scope, { ...proof, reservationId: "other" })).resolves.toBeNull()
    await expect(readActiveReviewedFillSubmitGenerationReceipt(fake.client, scope, { kind: "legacy" })).resolves.toBeNull()
  })

  it("allows an acknowledged disjoint predecessor while binding the successor to its current attempt", async () => {
    const priorScope = { ...scope, turnId: "turn-before", fillTurnId: "turn-before", workerTaskId: "worker-before",
      approvalId: "approval-before", executionId: "execution-before" }
    const priorProof = { ...proof, sourceTurnId: "source-before", reservationId: "reservation-before",
      artifactHash: "c".repeat(64), consumedAt: "2030-01-01T00:01:00.000Z" }
    const prior = receiptRow(priorScope, priorProof, { ...candidate, sourceTurnId: priorProof.sourceTurnId })
    const recoveryAcknowledgement = { id: "recovery-event-1", actor: "user",
      body: "Candidate confirmed after checking the employer site that no application was present; this is a user attestation, not provider proof.",
      data: { applicationTaskId: scope.applicationTaskId, userId: scope.userId, jobId: scope.jobId, sessionId: scope.sessionId,
        oldFillTurnId: priorScope.fillTurnId, approvalId: priorScope.approvalId, receiptId: priorScope.approvalId,
        constraintHash: priorScope.constraintHash, workerTaskId: priorScope.workerTaskId, requestId: "recovery-request-1",
        confirmedNotReceived: true, newFillTurnId: scope.fillTurnId } }

    const writer = fakeClient({ receiptRows: [prior] })
    await expect(recordActiveReviewedFillSubmitGeneration(writer.client, scope, proof, candidate)).resolves.toBe(true)
    const insert = writer.calls.find(call => call.sql.startsWith('INSERT INTO "application_task_events"'))
    expect(insert?.values?.slice(8, 10)).toEqual([scope.fillTurnId, scope.workerTaskId])
    expect(insert?.values?.[24]).toBe(scope.approvalId)
    expect(insert?.values?.[25]).toBe(scope.executionId)
    expect(recoveryAcknowledgement.data).toMatchObject({ oldFillTurnId: priorScope.fillTurnId, newFillTurnId: scope.fillTurnId,
      workerTaskId: priorScope.workerTaskId, approvalId: priorScope.approvalId, confirmedNotReceived: true })

    const reader = fakeClient({ receiptRows: [prior, receiptRow(scope)] })
    await expect(readActiveReviewedFillSubmitGenerationReceipt(reader.client, scope, proof)).resolves.toMatchObject({
      fillTurnId: scope.fillTurnId, workerTaskId: scope.workerTaskId, approvalId: scope.approvalId, executionId: scope.executionId,
    })
    const read = reader.calls.find(call => call.sql.startsWith('SELECT "id","actor","body","data"'))
    expect(read?.sql).toContain('"id"=$3 OR "data"->>\'fillTurnId\'=$4')
    expect(read?.sql).toContain('"data"->>\'executionId\'=$7')
  })

  it("fails closed for a duplicate, partially overlapping, or malformed current receipt", async () => {
    const duplicate = receiptRow(scope)
    const partial = receiptRow({ ...scope, executionId: "execution-old" })
    const malformed = { ...duplicate, data: { schemaVersion: "future", fillTurnId: scope.fillTurnId } }
    for (const receiptRows of [[duplicate, duplicate], [partial], [malformed]]) {
      const variant = fakeClient({ receiptRows })
      await expect(recordActiveReviewedFillSubmitGeneration(variant.client, scope, proof, candidate)).resolves.toBe(false)
      await expect(readActiveReviewedFillSubmitGenerationReceipt(variant.client, scope, proof)).resolves.toBeNull()
    }
  })

  it("rejects duplicate, unknown-schema, and open-ended receipt data", async () => {
    const fake = fakeClient()
    const locked = await lockActiveReviewedFillSubmitGeneration(fake.client, scope)
    await recordActiveReviewedFillSubmitGeneration(fake.client, scope, proof, locked!)
    const good = fake.inserted!
    const unknown = { ...(good.data as object), schemaVersion: "future" }
    const extra = { ...(good.data as object), material: "must-not-be-persisted" }
    const differentOwner = { ...(good.data as object), rootLeaseOwnerId: "old-owner" }
    for (const receiptRows of [[good, good], [{ ...good, data: unknown }], [{ ...good, data: extra }], [{ ...good, data: differentOwner }]]) {
      const variant = fakeClient({ receiptRows })
      await expect(readActiveReviewedFillSubmitGenerationReceipt(variant.client, scope, proof)).resolves.toBeNull()
    }
  })

  it("does not commit when the exact marker or a unique witness insert is absent", async () => {
    const fake = fakeClient({ insertCount: 0 })
    const locked = await lockActiveReviewedFillSubmitGeneration(fake.client, scope)
    await expect(recordActiveReviewedFillSubmitGeneration(fake.client, scope, proof, locked!)).resolves.toBe(false)
    await expect(recordActiveReviewedFillSubmitGeneration(fake.client, scope, { kind: "legacy" }, locked!)).resolves.toBe(false)
  })
})
