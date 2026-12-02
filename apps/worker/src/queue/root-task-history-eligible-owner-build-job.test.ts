import { createHash } from "node:crypto"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "@jobcopilot/shared"
import { DelayedError, Job, QueueKeys, UnrecoverableError, Worker, type JobJsonRaw } from "bullmq"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  bindExplicitObjectiveRootTaskHistoryEligibleOwnerBuildJob, bindRootTaskHistoryEligibleOwnerBuildJob,
  createRootTaskHistoryEligibleOwnerBuildJobProcessor,
  inspectRootTaskHistoryEligibleOwnerBuildDelivery, restoreRootTaskHistoryEligibleOwnerBuildJobBinding,
  parseRootTaskHistoryEligibleOwnerBuildJobData,
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_NAME, ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA,
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V2,
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_LOCK_MS,
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_QUEUE_NAME, ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_V3_QUEUE_NAME,
  type RootTaskHistoryEligibleOwnerBuildJobBinding,
} from "./root-task-history-eligible-owner-build-job.js"
import type { RootTaskHistoryEligibleOwnerBuildIntent } from "../runtime/context/root-task-history-eligible-owner-build-step.js"
import type pg from "pg"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import {
  readRootTaskHistoryOwnerBuildStartAnchor,
  type RootTaskHistoryOwnerBuildStartAnchor,
} from "./root-task-history-owner-build-start-anchor.js"
import type { RootTaskHistoryChronologyLock } from "../runtime/context/root-task-history-chronology-witness.js"
import { ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3 } from "./root-task-history-eligible-owner-build-job-wire.js"

const { runStep, assertChronology, readWitness } = vi.hoisted(() => ({
  runStep: vi.fn(), assertChronology: vi.fn(), readWitness: vi.fn(),
}))
vi.mock("../runtime/context/root-task-history-eligible-owner-build-step.js", () => ({
  runRootTaskHistoryEligibleOwnerBuildStep: runStep,
}))
vi.mock("../runtime/context/root-task-history-chronology-witness.js", () => ({
  assertRootTaskHistoryChronologyTransaction: assertChronology,
  parseRootTaskHistoryChronologyXid8: (value: unknown) =>
    typeof value === "string" && /^[1-9][0-9]{0,19}$/.test(value) && BigInt(value) <= (1n << 64n) - 1n ? BigInt(value) : undefined,
  readRootTaskHistoryChronologyWitness: readWitness,
}))

const owner = { userId: "owner-a" }
const semantics = OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION
const advance = { kind: "advance", expectedConsentVersion: 4, expectedSourceGeneration: "9007199254740993" } as const
const bootstrap = { kind: "bootstrap", expectedConsentVersion: 4 } as const
const token = "bull-worker:15"
const nextToken = "bull-worker:16"
const advanced = (phase: "producer" | "verifier" = "producer") =>
  ({ status: "advanced", phase, sourceGeneration: advance.expectedSourceGeneration })
const exactCertificate = { userId: owner.userId, semanticsVersion: semantics,
  sourceGeneration: advance.expectedSourceGeneration, producerRevision: "3", verifierRevision: "7" }
const startLock = { userId: owner.userId, xid8: "53" } as unknown as RootTaskHistoryChronologyLock

function nativeStart(suffix: string, userId = owner.userId) {
  const source = { sessionId: `session-start-${suffix}`, turnId: `turn-start-${suffix}`,
    rootTaskId: `root-start-${suffix}`, nativeStartEventId: `start-event-${suffix}` }
  const row = { sessionId: source.sessionId, userId, sessionStatus: "running",
    turnId: source.turnId, turnUserId: userId, turnSource: "user", executionMode: "canonical_task_graph",
    intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, rootTaskId: source.rootTaskId,
    rootSessionId: source.sessionId, rootTurnId: source.turnId, rootRootTaskId: source.rootTaskId,
    parentTaskId: null, role: "orchestrator", taskType: "root" }
  return { source, row }
}
async function trustedAnchor(suffix = "a", userId = owner.userId): Promise<RootTaskHistoryOwnerBuildStartAnchor> {
  const { source, row } = nativeStart(suffix, userId)
  const rawClient = { query: vi.fn(async () => ({ command: "SELECT", rowCount: 1, rows: [row] })) }
  const client = rawClient as unknown as Pick<pg.PoolClient, "query">
  const anchor = await readRootTaskHistoryOwnerBuildStartAnchor(client, { userId }, source,
    { ...startLock, userId } as RootTaskHistoryChronologyLock)
  if (!anchor) throw new Error("test_native_start_anchor_missing")
  return anchor
}

function jobFor(binding: RootTaskHistoryEligibleOwnerBuildJobBinding, activeToken = token) {
  return {
    id: binding.id, name: binding.name, queueName: binding.queueName, token: activeToken, attemptsStarted: 1,
    repeatJobKey: undefined as string | undefined, data: structuredClone(binding.data) as unknown,
    extendLock: vi.fn(async (_token: string, _duration: number) => 1),
    moveToDelayed: vi.fn(async (_timestamp: number, _token?: string) => undefined),
  }
}
function fixture(intent: RootTaskHistoryEligibleOwnerBuildIntent = advance) {
  const binding = bindRootTaskHistoryEligibleOwnerBuildJob(owner, intent)
  const pool = { connect: vi.fn() }
  const process = createRootTaskHistoryEligibleOwnerBuildJobProcessor(pool, binding)!
  return { binding, pool, process, job: jobFor(binding) }
}
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(complete => { resolve = complete })
  return { promise, resolve }
}
beforeEach(() => {
  runStep.mockReset()
  assertChronology.mockReset().mockResolvedValue(undefined)
  readWitness.mockReset().mockImplementation(async (_client: unknown, input: { boundaryEventId: string }) => ({
    eventId: `witness-${input.boundaryEventId}`, xid8: "53",
  }))
  vi.spyOn(Date, "now").mockReturnValue(10_000)
})
afterEach(() => vi.restoreAllMocks())

describe("private owner history build job", () => {
  it("binds the private job and deterministic ID to the complete canonical envelope", () => {
    const { binding } = fixture()
    expect(binding.queueName).toBe(ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_QUEUE_NAME)
    expect(binding.name).toBe(ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_NAME)
    expect(binding.data).toEqual({ schemaVersion: ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA,
      semanticsVersion: semantics, userId: owner.userId, ...advance })
    expect(JSON.stringify(binding.data)).toBe(`{"kind":"advance","expectedConsentVersion":4,` +
      `"expectedSourceGeneration":"9007199254740993","schemaVersion":"${ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA}",` +
      `"semanticsVersion":${semantics},"userId":"${owner.userId}"}`)
    const key = [ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA, semantics, owner.userId,
      advance.expectedConsentVersion, "advance", advance.expectedSourceGeneration]
    const digest = createHash("sha256").update(JSON.stringify(key)).digest("hex")
    expect(binding.id).toBe("root-task-history-eligible-owner-build-" + digest)
    expect(binding.id).not.toContain(":")
    expect(bindRootTaskHistoryEligibleOwnerBuildJob(owner, advance).id).toBe(binding.id)
    const different = [
      bindRootTaskHistoryEligibleOwnerBuildJob({ userId: "owner-b" }, advance),
      bindRootTaskHistoryEligibleOwnerBuildJob(owner, { ...advance, expectedConsentVersion: 5 }),
      bindRootTaskHistoryEligibleOwnerBuildJob(owner, { ...advance, expectedSourceGeneration: "9007199254740994" }),
      bindRootTaskHistoryEligibleOwnerBuildJob(owner, bootstrap),
    ]
    expect(new Set([binding, ...different].map(candidate => candidate.id)).size).toBe(5)
    expect(Object.isFrozen(binding)).toBe(true)
    expect(Object.isFrozen(binding.data)).toBe(true)
  })

  it("preserves bootstrap v1 bytes and parses only the exact legacy envelope", () => {
    const binding = bindRootTaskHistoryEligibleOwnerBuildJob(owner, bootstrap)
    expect(JSON.stringify(binding.data)).toBe(`{"kind":"bootstrap","expectedConsentVersion":4,` +
      `"schemaVersion":"${ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA}",` +
      `"semanticsVersion":${semantics},"userId":"${owner.userId}"}`)
    expect(parseRootTaskHistoryEligibleOwnerBuildJobData(JSON.parse(JSON.stringify(binding.data)))).toEqual(binding.data)
    expect(parseRootTaskHistoryEligibleOwnerBuildJobData({ ...binding.data, sourceAnchor: {} })).toBeUndefined()
  })

  it("binds v2 to the exact trusted native-start and broker identity while keeping v1 separate", async () => {
    const anchor = await trustedAnchor()
    const binding = bindRootTaskHistoryEligibleOwnerBuildJob(owner, advance, anchor)
    const expectedAnchor = {
      sessionId: anchor.sessionId, turnId: anchor.turnId, rootTaskId: anchor.rootTaskId,
      nativeStartEventId: anchor.nativeStartEventId, nativeStartEventIdempotencyKey: anchor.nativeStartEventIdempotencyKey,
      nativeStartOutboxId: anchor.nativeStartOutboxId, nativeStartOutboxTopic: anchor.nativeStartOutboxTopic,
      nativeStartOutboxIdempotencyKey: anchor.nativeStartOutboxIdempotencyKey,
      startWitnessEventId: anchor.startWitnessEventId, startWitnessXid8: anchor.startWitnessXid8,
    }
    expect(binding.data.schemaVersion).toBe(ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V2)
    expect(binding.data).toMatchObject({ sourceSessionId: expectedAnchor.sessionId, sourceTurnId: expectedAnchor.turnId,
      sourceRootTaskId: expectedAnchor.rootTaskId, nativeStartEventId: expectedAnchor.nativeStartEventId,
      nativeStartEventIdempotencyKey: expectedAnchor.nativeStartEventIdempotencyKey,
      nativeStartOutboxId: expectedAnchor.nativeStartOutboxId, nativeStartOutboxTopic: expectedAnchor.nativeStartOutboxTopic,
      nativeStartOutboxIdempotencyKey: expectedAnchor.nativeStartOutboxIdempotencyKey,
      startWitnessEventId: expectedAnchor.startWitnessEventId, startWitnessXid8: expectedAnchor.startWitnessXid8 })
    expect(parseRootTaskHistoryEligibleOwnerBuildJobData(JSON.parse(JSON.stringify(binding.data)))).toEqual(binding.data)
    const v1 = bindRootTaskHistoryEligibleOwnerBuildJob(owner, advance)
    expect(binding.id).not.toBe(v1.id)
    const key = [ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V2, semantics, owner.userId,
      advance.expectedConsentVersion, "advance", advance.expectedSourceGeneration,
      expectedAnchor.sessionId, expectedAnchor.turnId, expectedAnchor.rootTaskId, expectedAnchor.nativeStartEventId,
      expectedAnchor.nativeStartEventIdempotencyKey, expectedAnchor.nativeStartOutboxId,
      expectedAnchor.nativeStartOutboxTopic, expectedAnchor.nativeStartOutboxIdempotencyKey,
      expectedAnchor.startWitnessEventId, expectedAnchor.startWitnessXid8]
    expect(binding.id).toBe("root-task-history-eligible-owner-build-" +
      createHash("sha256").update(JSON.stringify(key)).digest("hex"))
    expect(bindRootTaskHistoryEligibleOwnerBuildJob(owner, advance, await trustedAnchor()).id).toBe(binding.id)
    expect(bindRootTaskHistoryEligibleOwnerBuildJob(owner, advance, await trustedAnchor("b")).id).not.toBe(binding.id)
    const foreign = await trustedAnchor("foreign", "owner-b")
    expect(() => bindRootTaskHistoryEligibleOwnerBuildJob(owner, advance, foreign))
      .toThrow("root_task_history_owner_build_binding_invalid")
  })

  it("rejects unknown, hybrid, or mismatched v2 source identity fields", async () => {
    const binding = bindRootTaskHistoryEligibleOwnerBuildJob(owner, advance, await trustedAnchor())
    const data = JSON.parse(JSON.stringify(binding.data)) as Record<string, unknown>
    expect(parseRootTaskHistoryEligibleOwnerBuildJobData({ ...data, unknown: true })).toBeUndefined()
    expect(parseRootTaskHistoryEligibleOwnerBuildJobData({ ...data, nativeStartOutboxIdempotencyKey: "agent-event:forged" }))
      .toBeUndefined()
    expect(parseRootTaskHistoryEligibleOwnerBuildJobData({ ...data, nativeStartOutboxTopic: "other" })).toBeUndefined()
    expect(parseRootTaskHistoryEligibleOwnerBuildJobData({ ...data,
      schemaVersion: ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA })).toBeUndefined()
    expect(parseRootTaskHistoryEligibleOwnerBuildJobData({ ...data,
      semanticsVersion: semantics + 1 })).toBeUndefined()
  })

  it("binds v3 to the branded native anchor and explicit coverage semantics without changing v2 IDs", async () => {
    const anchor = await trustedAnchor()
    const binding = bindExplicitObjectiveRootTaskHistoryEligibleOwnerBuildJob(owner, advance, anchor)
    const expectedAnchor = {
      sessionId: anchor.sessionId, turnId: anchor.turnId, rootTaskId: anchor.rootTaskId,
      nativeStartEventId: anchor.nativeStartEventId, nativeStartEventIdempotencyKey: anchor.nativeStartEventIdempotencyKey,
      nativeStartOutboxId: anchor.nativeStartOutboxId, nativeStartOutboxTopic: anchor.nativeStartOutboxTopic,
      nativeStartOutboxIdempotencyKey: anchor.nativeStartOutboxIdempotencyKey,
      startWitnessEventId: anchor.startWitnessEventId, startWitnessXid8: anchor.startWitnessXid8,
    }
    expect(binding.data.schemaVersion).toBe(ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3)
    expect(binding.data.semanticsVersion).toBe(3)
    expect(binding.queueName).toBe(ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_V3_QUEUE_NAME)
    expect(binding.data).toMatchObject({ sourceSessionId: expectedAnchor.sessionId, sourceTurnId: expectedAnchor.turnId,
      sourceRootTaskId: expectedAnchor.rootTaskId, nativeStartEventId: expectedAnchor.nativeStartEventId,
      nativeStartEventIdempotencyKey: expectedAnchor.nativeStartEventIdempotencyKey,
      nativeStartOutboxId: expectedAnchor.nativeStartOutboxId, nativeStartOutboxTopic: expectedAnchor.nativeStartOutboxTopic,
      nativeStartOutboxIdempotencyKey: expectedAnchor.nativeStartOutboxIdempotencyKey,
      startWitnessEventId: expectedAnchor.startWitnessEventId, startWitnessXid8: expectedAnchor.startWitnessXid8 })
    expect(JSON.stringify(binding.data)).toBe(`{"kind":"advance","expectedConsentVersion":4,` +
      `"expectedSourceGeneration":"9007199254740993","schemaVersion":"${ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3}",` +
      `"semanticsVersion":3,"userId":"${owner.userId}","sourceSessionId":"${expectedAnchor.sessionId}",` +
      `"sourceTurnId":"${expectedAnchor.turnId}","sourceRootTaskId":"${expectedAnchor.rootTaskId}",` +
      `"nativeStartEventId":"${expectedAnchor.nativeStartEventId}",` +
      `"nativeStartEventIdempotencyKey":"${expectedAnchor.nativeStartEventIdempotencyKey}",` +
      `"nativeStartOutboxId":"${expectedAnchor.nativeStartOutboxId}","nativeStartOutboxTopic":"agent.events",` +
      `"nativeStartOutboxIdempotencyKey":"${expectedAnchor.nativeStartOutboxIdempotencyKey}",` +
      `"startWitnessEventId":"${expectedAnchor.startWitnessEventId}","startWitnessXid8":"${expectedAnchor.startWitnessXid8}"}`)
    expect(parseRootTaskHistoryEligibleOwnerBuildJobData(JSON.parse(JSON.stringify(binding.data)))).toEqual(binding.data)
    expect(restoreRootTaskHistoryEligibleOwnerBuildJobBinding(JSON.parse(JSON.stringify(binding.data)))).toMatchObject({
      id: binding.id, name: binding.name, queueName: ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_V3_QUEUE_NAME, data: binding.data,
    })
    const v2 = bindRootTaskHistoryEligibleOwnerBuildJob(owner, advance, anchor)
    expect(v2.queueName).toBe(ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_QUEUE_NAME)
    expect(binding.id).not.toBe(v2.id)
    const different = [
      bindExplicitObjectiveRootTaskHistoryEligibleOwnerBuildJob(owner, { ...advance, expectedConsentVersion: 5 }, anchor),
      bindExplicitObjectiveRootTaskHistoryEligibleOwnerBuildJob(owner, { ...advance, expectedSourceGeneration: "9007199254740994" }, anchor),
      bindExplicitObjectiveRootTaskHistoryEligibleOwnerBuildJob(owner, bootstrap, anchor),
      bindExplicitObjectiveRootTaskHistoryEligibleOwnerBuildJob(owner, advance, await trustedAnchor("b")),
      bindExplicitObjectiveRootTaskHistoryEligibleOwnerBuildJob({ userId: "owner-b" }, advance, await trustedAnchor("foreign", "owner-b")),
    ]
    expect(new Set([binding, ...different].map(candidate => candidate.id)).size).toBe(6)
    expect(Object.isFrozen(binding.data)).toBe(true)
    expect(() => bindExplicitObjectiveRootTaskHistoryEligibleOwnerBuildJob(owner, advance,
      { ...anchor } as RootTaskHistoryOwnerBuildStartAnchor)).toThrow("root_task_history_owner_build_binding_invalid")
  })

  it("refuses parsed v3 before the v2 processor extends a lock or executes a build step", async () => {
    const binding = bindExplicitObjectiveRootTaskHistoryEligibleOwnerBuildJob(owner, advance, await trustedAnchor())
    const pool = { connect: vi.fn() }, admission = vi.fn(async () => true)
    const process = createRootTaskHistoryEligibleOwnerBuildJobProcessor(pool, binding, admission)
    const job = jobFor(binding)
    await expect(process(job, token)).rejects.toMatchObject({ name: "UnrecoverableError",
      message: "root_task_history_owner_build_v3_requires_explicit_processor" })
    expect(job.extendLock).not.toHaveBeenCalled()
    expect(runStep).not.toHaveBeenCalled()
    expect(admission).not.toHaveBeenCalled()
    expect(pool.connect).not.toHaveBeenCalled()
  })

  it("requires exact current-intent revalidation for a private v2 processor", async () => {
    const binding = bindRootTaskHistoryEligibleOwnerBuildJob(owner, advance, await trustedAnchor())
    expect(() => createRootTaskHistoryEligibleOwnerBuildJobProcessor({ connect: vi.fn() }, binding))
      .toThrow("root_task_history_owner_build_v2_anchor_required")
    const pool = { connect: vi.fn() }, requireCurrentIntent = vi.fn(async () => true)
    const process = createRootTaskHistoryEligibleOwnerBuildJobProcessor(pool, binding, requireCurrentIntent)
    const job = jobFor(binding)
    runStep.mockResolvedValueOnce({ status: "ready", certificate: exactCertificate, replayed: false })
    await expect(process(job, token)).resolves.toEqual({ status: "ready", replayed: false })
    expect(runStep).toHaveBeenCalledExactlyOnceWith(pool, owner, advance, requireCurrentIntent)
    expect(pool.connect).not.toHaveBeenCalled()
  })

  it("exposes only the exact durable lookup selector from a current BullMQ delivery", () => {
    const { binding, job } = fixture()
    expect(inspectRootTaskHistoryEligibleOwnerBuildDelivery(job, token)).toEqual({ jobId: binding.id, userId: owner.userId })
    expect(() => inspectRootTaskHistoryEligibleOwnerBuildDelivery({ ...job, attemptsStarted: 0 }, token))
      .toThrow(UnrecoverableError)
    expect(() => inspectRootTaskHistoryEligibleOwnerBuildDelivery(job, nextToken))
      .toThrow("root_task_history_owner_build_lock_unconfirmed")
    expect(job.extendLock).not.toHaveBeenCalled()
    expect(runStep).not.toHaveBeenCalled()
  })

  it("is disabled without a private binding and rejects a copy carrying the same descriptor", () => {
    const { pool, binding, job } = fixture()
    expect(createRootTaskHistoryEligibleOwnerBuildJobProcessor(pool)).toBeUndefined()
    expect(() => createRootTaskHistoryEligibleOwnerBuildJobProcessor(pool, { ...binding })).toThrow("root_task_history_owner_build_binding_invalid")
    expect(pool.connect).not.toHaveBeenCalled()
    expect(runStep).not.toHaveBeenCalled()
    expect(job.extendLock).not.toHaveBeenCalled()
    expect(job.moveToDelayed).not.toHaveBeenCalled()
  })

  it.each([
    { userId: " owner-a" }, { userId: "owner\0a" }, { userId: "x".repeat(257) }, { userId: "\ud800" },
  ])("rejects a noncanonical owner before issuing a private binding", scope => {
    expect(() => bindRootTaskHistoryEligibleOwnerBuildJob(scope, advance)).toThrow("root_task_history_owner_build_binding_invalid")
  })

  it.each([
    { kind: "bootstrap", expectedConsentVersion: 4, expectedSourceGeneration: "1" },
    { kind: "advance", expectedConsentVersion: 4, expectedSourceGeneration: "01" },
    { kind: "advance", expectedConsentVersion: 4, expectedSourceGeneration: "9223372036854775808" },
    { kind: "advance", expectedConsentVersion: 2_147_483_648, expectedSourceGeneration: "1" },
    { kind: "bootstrap", expectedConsentVersion: -0 },
  ])("rejects noncanonical or mixed intent %j", intent => {
    expect(() => bindRootTaskHistoryEligibleOwnerBuildJob(owner, intent as RootTaskHistoryEligibleOwnerBuildIntent))
      .toThrow("root_task_history_owner_build_binding_invalid")
  })

  it.each([
    { id: "wrong-job" }, { name: "unrelated-job" }, { queueName: "agent-turns" }, { repeatJobKey: "repeat" },
  ])("rejects a different delivery identity before touching BullMQ or the database", async drift => {
    const db = fixture()
    await expect(db.process({ ...db.job, ...drift }, token)).rejects.toBeInstanceOf(UnrecoverableError)
    expect(db.job.extendLock).not.toHaveBeenCalled()
    expect(db.job.moveToDelayed).not.toHaveBeenCalled()
    expect(runStep).not.toHaveBeenCalled()
  })

  it.each([
    { userId: "owner-b" }, { expectedConsentVersion: 5 }, { expectedSourceGeneration: "9007199254740994" },
    { schemaVersion: "unsupported" }, { semanticsVersion: -1 }, { kind: "bootstrap" }, { modelText: "unexpected" },
  ])("rejects a forged or drifted Redis envelope even when the job ID is retained", async drift => {
    const db = fixture()
    db.job.data = { ...db.binding.data, ...drift }
    await expect(db.process(db.job, token)).rejects.toBeInstanceOf(UnrecoverableError)
    expect(db.job.extendLock).not.toHaveBeenCalled()
    expect(runStep).not.toHaveBeenCalled()
  })

  it("rejects non-enumerable identity facts that a serialized BullMQ envelope cannot retain", async () => {
    const hiddenConsent = Object.defineProperty({ ...advance }, "expectedConsentVersion", { value: 4, enumerable: false })
    expect(() => bindRootTaskHistoryEligibleOwnerBuildJob(owner, hiddenConsent)).toThrow("root_task_history_owner_build_binding_invalid")
    const { process, binding, job } = fixture()
    job.data = Object.defineProperty({ ...binding.data }, "userId", { value: owner.userId, enumerable: false })
    await expect(process(job, token)).rejects.toBeInstanceOf(UnrecoverableError)
    expect(job.extendLock).not.toHaveBeenCalled()
  })

  it("rejects an accessor in the envelope without invoking it", async () => {
    const { process, binding, job } = fixture()
    const access = vi.fn(() => owner.userId)
    job.data = Object.defineProperty({ ...binding.data }, "userId", { get: access })
    await expect(process(job, token)).rejects.toBeInstanceOf(UnrecoverableError)
    expect(access).not.toHaveBeenCalled()
    expect(runStep).not.toHaveBeenCalled()
  })

  it.each([undefined, "", "0", " token", nextToken])("requires the actual Worker token before any lock confirmation", async supplied => {
    const { process, job } = fixture()
    await expect(process(job, supplied)).rejects.toThrow("root_task_history_owner_build_lock_unconfirmed")
    expect(job.extendLock).not.toHaveBeenCalled()
    expect(job.moveToDelayed).not.toHaveBeenCalled()
    expect(runStep).not.toHaveBeenCalled()
  })

  it("requires a confirmed current BullMQ lock and propagates transport errors", async () => {
    const { process, job } = fixture()
    job.extendLock.mockResolvedValueOnce(0)
    await expect(process(job, token)).rejects.toThrow("root_task_history_owner_build_lock_unconfirmed")
    const transport = new Error("could not confirm lock")
    job.extendLock.mockRejectedValueOnce(transport)
    await expect(process(job, token)).rejects.toBe(transport)
    expect(runStep).not.toHaveBeenCalled()
    expect(job.moveToDelayed).not.toHaveBeenCalled()
  })

  it("rechecks the delivery envelope after waiting for Redis lock confirmation", async () => {
    const { process, binding, job } = fixture()
    job.extendLock.mockImplementationOnce(async () => {
      job.data = { ...binding.data, expectedConsentVersion: 5 }
      return 1
    })
    await expect(process(job, token)).rejects.toThrow("root_task_history_owner_build_lock_unconfirmed")
    expect(runStep).not.toHaveBeenCalled()
  })

  it("awaits the same job's park acknowledgement before signaling DelayedError", async () => {
    const { process, job, pool } = fixture()
    const parked = deferred(), ack = deferred()
    runStep.mockResolvedValueOnce(advanced())
    job.moveToDelayed.mockImplementationOnce(async () => { parked.resolve(); await ack.promise })
    const running = process(job, token)
    let settled = false
    const markSettled = () => { settled = true }
    void running.then(markSettled, markSettled)
    const outcome = expect(running).rejects.toBeInstanceOf(DelayedError)
    try {
      await parked.promise
      await Promise.resolve()
      expect(settled).toBe(false)
      expect(job.extendLock).toHaveBeenCalledExactlyOnceWith(token, ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_LOCK_MS)
      expect(runStep).toHaveBeenCalledExactlyOnceWith(pool, owner, advance)
      expect(job.moveToDelayed).toHaveBeenCalledExactlyOnceWith(10_500, token)
      expect(job.extendLock.mock.invocationCallOrder[0]).toBeLessThan(runStep.mock.invocationCallOrder[0]!)
      expect(runStep.mock.invocationCallOrder[0]).toBeLessThan(job.moveToDelayed.mock.invocationCallOrder[0]!)
    } finally { ack.resolve() }
    await outcome
  })

  it("uses the immutable authorized scope and intent and returns only a confirmed ready status", async () => {
    const mutableOwner = { ...owner }, mutableIntent = { ...advance, expectedConsentVersion: 4 }
    const binding = bindRootTaskHistoryEligibleOwnerBuildJob(mutableOwner, mutableIntent)
    const pool = { connect: vi.fn() }, job = jobFor(binding)
    const process = createRootTaskHistoryEligibleOwnerBuildJobProcessor(pool, binding)!
    mutableOwner.userId = "foreign"
    mutableIntent.expectedConsentVersion = 5
    runStep.mockResolvedValueOnce({ status: "ready", certificate: exactCertificate, replayed: true })
    await expect(process(job, token)).resolves.toEqual({ status: "ready", replayed: true })
    expect(runStep).toHaveBeenCalledExactlyOnceWith(pool, owner, advance)
    expect(job.moveToDelayed).not.toHaveBeenCalled()
  })

  it("ends an unavailable stale or revoked binding without deferral or a replacement request", async () => {
    const { process, job, pool } = fixture()
    runStep.mockResolvedValueOnce({ status: "unavailable" })
    await expect(process(job, token)).resolves.toEqual({ status: "unavailable" })
    expect(runStep).toHaveBeenCalledExactlyOnceWith(pool, owner, advance)
    expect(job.moveToDelayed).not.toHaveBeenCalled()
  })

  it.each([false, true])("ends a confirmed bootstrap even when generation one was already initialized (%s)", async replayed => {
    const { process, job, pool } = fixture(bootstrap)
    runStep.mockResolvedValueOnce({ status: "bootstrapped", sourceGeneration: "1", replayed })
    await expect(process(job, token)).resolves.toEqual({ status: "bootstrapped", replayed })
    expect(runStep).toHaveBeenCalledExactlyOnceWith(pool, owner, bootstrap)
    expect(job.moveToDelayed).not.toHaveBeenCalled()
  })

  it("never advances, parks or marks ready on a bootstrap delivery with an unexpected result", async () => {
    const { process, job } = fixture(bootstrap)
    runStep.mockResolvedValueOnce(advanced())
      .mockResolvedValueOnce({ status: "ready", certificate: exactCertificate, replayed: false })
      .mockResolvedValueOnce({ status: "bootstrapped", sourceGeneration: "2", replayed: false })
    for (let delivery = 1; delivery <= 3; delivery++) {
      job.attemptsStarted = delivery
      await expect(process(job, token)).rejects.toThrow("root_task_history_owner_build_result_invalid")
    }
    expect(job.moveToDelayed).not.toHaveBeenCalled()
  })

  it.each([
    { ...advanced(), sourceGeneration: "1" },
    { ...advanced(), phase: "certificate" },
    { status: "done" },
    { status: "unavailable", details: "unexpected" },
    { status: "bootstrapped", sourceGeneration: "1", replayed: false },
    { status: "ready", replayed: true, certificate: { ...exactCertificate, userId: "foreign" } },
    { status: "ready", replayed: false, certificate: { ...exactCertificate, sourceGeneration: "1" } },
    { status: "ready", replayed: false, certificate: { ...exactCertificate, verifierRevision: "0" } },
  ])("rejects unexpected step results without delaying or returning success", async result => {
    const { process, job } = fixture()
    runStep.mockResolvedValueOnce(result)
    await expect(process(job, token)).rejects.toThrow("root_task_history_owner_build_result_invalid")
    expect(runStep).toHaveBeenCalledTimes(1)
    expect(job.moveToDelayed).not.toHaveBeenCalled()
  })

  it("propagates loss of park acknowledgement and re-enters the real step on the same job after a restart", async () => {
    const { binding, process, job, pool } = fixture()
    const parkAckLost = new Error("park acknowledgement lost")
    runStep.mockResolvedValueOnce(advanced("producer")).mockResolvedValueOnce(advanced("verifier"))
    job.moveToDelayed.mockRejectedValueOnce(parkAckLost)
    await expect(process(job, token)).rejects.toBe(parkAckLost)
    expect(job.moveToDelayed).toHaveBeenCalledExactlyOnceWith(10_500, token)
    const redelivery = jobFor(binding, nextToken)
    redelivery.attemptsStarted = 2
    const restart = createRootTaskHistoryEligibleOwnerBuildJobProcessor(pool,
      bindRootTaskHistoryEligibleOwnerBuildJob(owner, advance))!
    await expect(restart(redelivery, nextToken)).rejects.toBeInstanceOf(DelayedError)
    expect(redelivery.id).toBe(job.id)
    expect(redelivery.moveToDelayed).toHaveBeenCalledExactlyOnceWith(10_500, nextToken)
    expect(runStep.mock.calls).toEqual([[pool, owner, advance], [pool, owner, advance]])
  })

  it("propagates all operational step failures and re-enters from the durable state on BullMQ redelivery", async () => {
    const { binding, process, job, pool } = fixture()
    const exhaustedCommit = new Error("database commit acknowledgement lost")
    let committed = false
    runStep.mockImplementation(async () => {
      if (!committed) {
        committed = true
        throw exhaustedCommit
      }
      return { status: "ready", replayed: true, certificate: exactCertificate }
    })
    await expect(process(job, token)).rejects.toBe(exhaustedCommit)
    expect(job.moveToDelayed).not.toHaveBeenCalled()
    const redelivery = jobFor(binding, nextToken)
    redelivery.attemptsStarted = 2
    await expect(process(redelivery, nextToken)).resolves.toEqual({ status: "ready", replayed: true })
    expect(redelivery.moveToDelayed).not.toHaveBeenCalled()
    expect(runStep.mock.calls).toEqual([[pool, owner, advance], [pool, owner, advance]])
  })

  it("does not park a different job identity or worker token after the step commits", async () => {
    const { process, job } = fixture()
    runStep.mockImplementation(async () => {
      job.token = nextToken
      return advanced()
    })
    await expect(process(job, token)).rejects.toThrow("root_task_history_owner_build_lock_unconfirmed")
    expect(job.moveToDelayed).not.toHaveBeenCalled()
  })

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])("rejects an invalid started-attempt count (%s) before locking", async attempts => {
    const { process, job } = fixture()
    job.attemptsStarted = attempts
    await expect(process(job, token)).rejects.toBeInstanceOf(UnrecoverableError)
    expect(job.extendLock).not.toHaveBeenCalled()
    expect(runStep).not.toHaveBeenCalled()
  })

  it("uses the real BullMQ delivery token and advances once on delivery 513", async () => {
    const { binding, process, pool } = fixture()
    runStep.mockResolvedValueOnce(advanced())
    const queueKeys = new QueueKeys("bull")
    const toKey = (part: string) => queueKeys.toKey(binding.queueName, part)
    const runCommand = vi.fn(async (command: string, args: readonly unknown[]) => {
      if (command === "extendLock:5.81.3") return args[2] === token ? 1 : 0
      if (command === "moveToDelayed:5.81.3") return 0
      throw new Error("Unexpected BullMQ command")
    })
    // Use the real loader, Job and processor dispatch. No Worker or Redis connection is constructed.
    const worker = Object.assign(Object.create(Worker.prototype) as {
      nextJobFromJobData(raw: JobJsonRaw, id: string, token: string): Promise<Job>
      callProcessJob(job: Job, token: string): Promise<unknown>
    }, {
      name: binding.queueName, opts: { prefix: "bull" }, toKey,
      keys: queueKeys.getKeys(binding.queueName), qualifiedName: queueKeys.getQueueQualifiedName(binding.queueName),
      connection: { client: Promise.resolve({ runCommand }) }, processFn: process, emit: vi.fn(),
    })
    const active = await worker.nextJobFromJobData({
      id: binding.id, name: binding.name, data: JSON.stringify(binding.data), opts: "{}",
      ats: "513", delay: "0", progress: "0", priority: "0", timestamp: "10000", failedReason: "", returnvalue: "null",
    }, binding.id, token)
    expect(active).toBeInstanceOf(Job)
    expect(active.token).toBe(token)
    expect(active.attemptsStarted).toBe(513)
    await expect(worker.callProcessJob(active, token)).rejects.toBeInstanceOf(DelayedError)
    expect(runStep).toHaveBeenCalledExactlyOnceWith(pool, owner, advance)
    expect(runCommand.mock.calls.map(([command]) => command)).toEqual(["extendLock:5.81.3", "moveToDelayed:5.81.3"])
    expect(runCommand.mock.calls[0]?.[1]).toEqual([toKey(binding.id) + ":lock", toKey("stalled"),
      token, ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_LOCK_MS, binding.id])
    expect(runCommand.mock.calls[1]?.[1].slice(13, 18)).toEqual([10_000, binding.id, token, 500, "1"])
  })
})
