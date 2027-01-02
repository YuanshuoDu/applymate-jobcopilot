import { beforeEach, describe, expect, it, vi } from "vitest"
import { Type } from "@sinclair/typebox"
import type pg from "pg"
import type { HarnessModelRequest } from "@jobcopilot/agent-model"
import type { TurnExecutionOwnerFence } from "../execution-owner.js"
import type { StepContext } from "../context/step-context-builder.js"
import type { RootBudgetWaitTransactionCapability } from "../subagents/root-budget-wait-consumer.js"

const mocks = vi.hoisted(() => ({
  lockTurn: vi.fn(), lockWait: vi.fn(), validateAnchor: vi.fn(), assertLatest: vi.fn(),
  withTransaction: vi.fn(), bindLease: vi.fn(), consume: vi.fn(),
}))

vi.mock("../subagents/root-budget-wait-db.js", () => ({
  lockRootBudgetWaitScope: mocks.lockWait, validateRootBudgetWaitAnchor: mocks.validateAnchor, assertLatestRootBudgetWait: mocks.assertLatest,
}))
vi.mock("../subagents/root-budget-wait-consumer.js", () => ({
  withRootBudgetWaitConsumerTransaction: mocks.withTransaction,
  bindRootBudgetWaitConsumerLease: mocks.bindLease,
  consumeRootBudgetWaitOutcomes: mocks.consume,
}))
vi.mock("./root-budget-wait-step-store.js", () => ({ lockRootBudgetWaitTurnScope: mocks.lockTurn }))

import { canonicalJson } from "../context/context-compaction-canonical.js"
import { rootBudgetWaitContextBlock, rootBudgetWaitContextInputFromOutcome, rootBudgetWaitModelRequestDigest } from "../subagents/root-budget-wait-model-request.js"
import { rootBudgetWaitCandidateStepId, rootBudgetWaitOutcomeDigest, ROOT_BUDGET_WAIT_PROTOCOL_V1 } from "../subagents/root-budget-wait-protocol.js"
import { bindRootBudgetWakeCandidate } from "./root-budget-wait-binding-store.js"

const owner: TurnExecutionOwnerFence = {
  kind: "turn", userId: "user-1", sessionId: "session-1", turnId: "turn-1", taskId: "root-1", rootTaskId: "root-1",
  ownerId: "worker-1", leaseVersion: 3, leaseExpiresAt: new Date("2026-12-07T10:05:00.000Z"),
}
const candidateId = rootBudgetWaitCandidateStepId("wait-1")!
const now = new Date("2026-12-07T10:03:00.000Z")
const turn = { id: owner.turnId, userId: owner.userId, sessionId: owner.sessionId, rootTaskId: owner.rootTaskId, status: "in_progress",
  leaseOwnerId: owner.ownerId, leaseVersion: owner.leaseVersion, leaseStartedAt: new Date("2026-12-07T10:00:00.000Z"), leaseExpiresAt: owner.leaseExpiresAt }
const lease = { turnId: owner.turnId, userId: owner.userId, sessionId: owner.sessionId, ownerId: owner.ownerId,
  leaseVersion: owner.leaseVersion, leaseStartedAt: turn.leaseStartedAt, leaseExpiresAt: turn.leaseExpiresAt }
const wait = { id: "wait-1", userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.rootTaskId,
  stepId: "wait-step", protocolVersion: 1, status: "ready", suspendedAt: new Date("2026-12-07T10:01:00Z"),
  resolvedAt: new Date("2026-12-07T10:02:00Z"), consumedAt: null }
const outcome = { protocol: ROOT_BUDGET_WAIT_PROTOCOL_V1, waitId: wait.id, status: "ready", errorCode: null,
  deadlineAt: "2026-12-07T11:00:00.000Z", targetTaskIds: ["target-1"], matchedTaskIds: ["target-1"],
  tasks: [{ taskId: "target-1", status: "completed", role: "researcher", subtreeComplete: true, pendingDescendantCount: 0,
    resultSummary: null, failureReason: null }] }
const contextInput = rootBudgetWaitContextInputFromOutcome(outcome)!
const projection = contextInput.projection
const outcomeDigest = rootBudgetWaitOutcomeDigest(outcome)!
const block = rootBudgetWaitContextBlock(contextInput)!
const messageText = `[harness context layer=tool_observation trust=UNTRUSTED_DATA source=root_budget_wait]\n${canonicalJson(block.content)}`
const context = {
  schemaVersion: "agent-harness.v2" as const, sessionId: owner.sessionId, turnId: owner.turnId, stepId: candidateId,
  inputThroughSequence: 8n, consumedInputIds: ["input-1"], blocks: [block], canonicalJson: "{}",
} as StepContext
function makeRequest(signal: AbortSignal = new AbortController().signal): HarnessModelRequest {
  return {
    schemaVersion: "agent-harness.v2", provider: "fixture", model: "fixture-model",
    messages: [{ role: "user", content: [{ type: "text", text: messageText }] }],
    tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object", properties: { query: { type: "string" } } } } }],
    capabilities: { nativeTools: true, structuredOutput: false, streaming: true }, signal,
    metadata: { sessionId: owner.sessionId, turnId: owner.turnId, stepId: candidateId, taskId: owner.rootTaskId, traceId: "trace-safe" },
  } as unknown as HarnessModelRequest
}

type ConsumerContext = { transaction: RootBudgetWaitTransactionCapability; client: pg.PoolClient }
function fixture(options: { candidateStatus?: string; consumedAt?: Date | null; inputRows?: readonly Record<string, unknown>[] } = {}) {
  const operations: string[] = [], calls: { sql: string; values: readonly unknown[] }[] = []
  const actualInputs = options.inputRows ?? [{ id: "input-1", sessionId: owner.sessionId, targetTurnId: owner.turnId, userId: owner.userId,
    delivery: "steer", status: "consumed", acceptedSequence: "8", consumedByStepId: candidateId, consumedAt: now }]
  const client = { async query<T>(sql: string, values: readonly unknown[] = []) {
    calls.push({ sql, values })
    if (sql.includes('FROM "agent_steps"')) return { rows: [{ id: candidateId, sessionId: owner.sessionId, turnId: owner.turnId,
      taskId: owner.rootTaskId, ordinal: 4, attempt: 1, status: options.candidateStatus ?? "queued",
      inputThroughSequence: "8", consumedInputIds: ["input-1"], modelProfileSnapshot: { provider: "fixture", model: "fixture-model" } }] as T[], rowCount: 1 }
    if (sql.includes('FROM "agent_inputs"')) return { rows: actualInputs as T[], rowCount: actualInputs.length }
    if (sql.includes('INSERT INTO "agent_root_budget_wait_bindings"')) { operations.push("binding"); return { rows: [], rowCount: 1 } }
    if (sql.includes('UPDATE "agent_root_budget_waits"')) { operations.push("wait-consumed"); return { rows: [], rowCount: 1 } }
    if (sql.includes('UPDATE "agent_steps"') && sql.includes("'completed'")) { operations.push("wait-step-completed"); return { rows: [], rowCount: 1 } }
    if (sql.includes('UPDATE "agent_steps"') && sql.includes("'streaming'")) { operations.push("candidate-streaming"); return { rows: [], rowCount: 1 } }
    throw new Error(`unexpected SQL: ${sql}`)
  } }
  return { calls, operations, client: client as unknown as pg.PoolClient }
}

function setup(options: Parameters<typeof fixture>[0] = {}) {
  const db = fixture(options)
  const transaction = {} as RootBudgetWaitTransactionCapability
  mocks.lockTurn.mockResolvedValue({ turn, now })
  mocks.lockWait.mockResolvedValue({ wait: { ...wait, consumedAt: options.consumedAt ?? null }, turn, session: {}, root: {} })
  mocks.validateAnchor.mockResolvedValue(true)
  mocks.assertLatest.mockResolvedValue(undefined)
  mocks.withTransaction.mockImplementation(async (input: { work: (context: ConsumerContext) => Promise<unknown> }) =>
    input.work({ transaction, client: db.client }))
  mocks.bindLease.mockResolvedValue({ transaction, lease, turn, now })
  mocks.consume.mockResolvedValue([{ kind: "unbound_candidate", waitId: wait.id, stepId: candidateId, outcomeDigest, projection }])
  return { db, transaction }
}

async function bind(preparedRequest: HarnessModelRequest) {
  return bindRootBudgetWakeCandidate({ connect: vi.fn() } as never, { owner, waitId: wait.id, context, preparedRequest })
}

describe("root budget wake candidate binding store", () => {
  beforeEach(() => vi.clearAllMocks())

  it("binds and returns one detached frozen request graph", async () => {
    const { db } = setup(), request = makeRequest(), digest = rootBudgetWaitModelRequestDigest(request)!
    const result = await bind(request)

    expect(result).toMatchObject({ kind: "bound", step: { id: candidateId, ordinal: 4 }, waitId: wait.id,
      outcomeDigest, contextDigest: digest, projection })
    expect(result.preparedRequest).not.toBe(request)
    expect(result.preparedRequest.signal).toBe(request.signal)
    expect(Object.isFrozen(result.preparedRequest)).toBe(true)
    expect(Object.isFrozen(result.preparedRequest.messages)).toBe(true)
    expect(Object.isFrozen(result.preparedRequest.messages[0])).toBe(true)
    expect(Object.isFrozen(result.preparedRequest.messages[0]!.content)).toBe(true)
    expect(Object.isFrozen(result.preparedRequest.tools)).toBe(true)
    expect(Object.isFrozen(result.preparedRequest.tools[0])).toBe(true)
    expect(Object.isFrozen(result.preparedRequest.metadata)).toBe(true)
    expect(mocks.consume).toHaveBeenCalledWith(expect.objectContaining({ transaction: {}, lease, turn, now, stepId: candidateId }))
    expect(db.operations).toEqual(["binding", "wait-consumed", "wait-step-completed", "candidate-streaming"])
  })

  it("preserves JSON-visible TypeBox tool schemas while dropping only TypeBox metadata", async () => {
    setup()
    const tool = { name: "schema-tool", version: "1", capabilities: ["read"],
      inputSchema: Type.Object({ required: Type.String(), optional: Type.Optional(Type.String()),
        readonly: Type.Readonly(Type.Number()) }, { additionalProperties: false }),
      outputSchema: Type.Object({ ok: Type.Boolean() }, { additionalProperties: false }) }
    const request = { ...makeRequest(), tools: [tool] } as unknown as HarnessModelRequest
    const expectedJson = JSON.stringify(request.tools)
    const pending = bind(request)
    ;(tool.inputSchema.properties.required as { type: string }).type = "integer"

    const result = await pending
    const frozenTool = result.preparedRequest.tools[0] as typeof tool
    expect(JSON.parse(JSON.stringify(result.preparedRequest.tools))).toEqual(JSON.parse(expectedJson))
    expect(frozenTool.inputSchema.properties.required.type).toBe("string")
    expect(Reflect.ownKeys(frozenTool.inputSchema)).not.toContain(Symbol.for("TypeBox.Kind"))
    expect(Reflect.ownKeys(frozenTool.inputSchema.properties.required)).not.toContain(Symbol.for("TypeBox.Kind"))
    expect(Object.isFrozen(frozenTool.inputSchema.properties.optional)).toBe(true)
    expect(Reflect.ownKeys(frozenTool.inputSchema.properties.optional)).not.toContain(Symbol.for("TypeBox.Kind"))
    expect(Reflect.ownKeys(frozenTool.inputSchema.properties.optional)).not.toContain(Symbol.for("TypeBox.Optional"))
    expect(Reflect.ownKeys(frozenTool.inputSchema.properties.readonly)).not.toContain(Symbol.for("TypeBox.Readonly"))
    expect(Object.isFrozen(frozenTool.outputSchema.properties.ok)).toBe(true)
  })

  it("uses the frozen request when the caller mutates nested messages, tools, and provider across an await", async () => {
    const { db, transaction } = setup(), request = makeRequest(), originalDigest = rootBudgetWaitModelRequestDigest(request)!
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    mocks.withTransaction.mockImplementation(async (input: { work: (context: ConsumerContext) => Promise<unknown> }) => {
      await gate
      return input.work({ transaction, client: db.client })
    })
    const pending = bind(request)
    const mutable = request as unknown as { provider: string; messages: Array<Record<string, unknown>>; tools: Array<Record<string, unknown>> }
    mutable.provider = "tampered-provider"
    const firstMessage = mutable.messages[0]!, parts = firstMessage.content as Array<Record<string, unknown>>
    parts[0]!.text = "tampered message"
    const functionTool = mutable.tools[0]!.function as Record<string, unknown>
    const parameters = functionTool.parameters as Record<string, unknown>, properties = parameters.properties as Record<string, unknown>
    const query = properties.query as Record<string, unknown>
    query.type = "integer"
    release()

    const result = await pending
    expect(result.preparedRequest.provider).toBe("fixture")
    expect(result.preparedRequest.messages[0]!.content[0]).toMatchObject({ text: messageText })
    expect(result.preparedRequest.tools[0]).toMatchObject({ function: { parameters: { properties: { query: { type: "string" } } } } })
    expect(result.contextDigest).toBe(originalDigest)
    expect(rootBudgetWaitModelRequestDigest(result.preparedRequest)).toBe(originalDigest)
    expect(db.operations).toEqual(["binding", "wait-consumed", "wait-step-completed", "candidate-streaming"])
  })

  it("retains cancellation through the same unfrozen AbortSignal", async () => {
    const { db, transaction } = setup(), controller = new AbortController(), request = makeRequest(controller.signal)
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    mocks.withTransaction.mockImplementation(async (input: { work: (context: ConsumerContext) => Promise<unknown> }) => {
      await gate
      return input.work({ transaction, client: db.client })
    })
    const pending = bind(request)
    controller.abort("stop")
    release()

    const result = await pending
    expect(result.preparedRequest.signal).toBe(controller.signal)
    expect(result.preparedRequest.signal.aborted).toBe(true)
    expect(Object.isFrozen(result.preparedRequest.signal)).toBe(false)
  })

  it("rejects proxy and custom-toJSON semantic objects before opening a transaction", async () => {
    const proxyRequest = makeRequest(), proxyMessages = new Proxy(proxyRequest.messages, {})
    const proxied = { ...proxyRequest, messages: proxyMessages } as unknown as HarnessModelRequest
    await expect(bind(proxied)).rejects.toThrow("root_budget_wait_request_snapshot_invalid")

    const toJsonRequest = makeRequest()
    const content = toJsonRequest.messages[0]!.content[0] as unknown as Record<string, unknown>
    Object.defineProperty(content, "toJSON", { enumerable: true, value: () => "changed" })
    await expect(bind(toJsonRequest)).rejects.toThrow("root_budget_wait_request_snapshot_invalid")
    expect(mocks.withTransaction).not.toHaveBeenCalled()
  })

  it("rejects unrelated symbols and malformed TypeBox metadata in tool definitions", async () => {
    const unrelatedTool = { name: "lookup", inputSchema: { type: "object" } }
    Object.defineProperty(unrelatedTool, Symbol.for("private-tool-metadata"), { enumerable: true, value: "private" })
    await expect(bind({ ...makeRequest(), tools: [unrelatedTool] } as unknown as HarnessModelRequest))
      .rejects.toThrow("root_budget_wait_request_snapshot_invalid")

    const malformedSchema = { type: "string" }
    Object.defineProperty(malformedSchema, Symbol.for("TypeBox.Optional"), { enumerable: true, value: true })
    await expect(bind({ ...makeRequest(), tools: [{ name: "lookup", inputSchema: malformedSchema }] } as unknown as HarnessModelRequest))
      .rejects.toThrow("root_budget_wait_request_snapshot_invalid")
    expect(mocks.withTransaction).not.toHaveBeenCalled()
  })

  it("rejects a request whose serialized wait block differs from the durable projection", async () => {
    const { db } = setup(), request = makeRequest()
    const wrongRequest = { ...request, messages: [{ role: "user", content: [{ type: "text", text: "wrong wait result" }] }] } as unknown as HarnessModelRequest

    await expect(bind(wrongRequest)).rejects.toThrow("root_budget_wait_context_mismatch")
    expect(db.operations).toEqual([])
  })

  it("requires every checkpoint ID to be a real consumed input in this exact Step scope", async () => {
    const { db } = setup({ inputRows: [{ id: "other-input", sessionId: owner.sessionId, targetTurnId: owner.turnId, userId: owner.userId,
      delivery: "steer", status: "consumed", acceptedSequence: "8", consumedByStepId: candidateId, consumedAt: now }] })

    await expect(bind(makeRequest())).rejects.toThrow("root_budget_wait_input_fence_invalid")
    expect(mocks.consume).not.toHaveBeenCalled()
    expect(db.operations).toEqual([])
  })

  it("replays only the exact persisted binding and returns a detached request", async () => {
    setup({ candidateStatus: "streaming", consumedAt: now })
    const request = makeRequest(), contextDigest = rootBudgetWaitModelRequestDigest(request)!
    mocks.consume.mockResolvedValue([{ kind: "bound_replay", waitId: wait.id, stepId: candidateId, outcomeDigest,
      contextDigest, projection }])

    const result = await bind(request)
    expect(result.kind).toBe("bound_replay")
    expect(result.preparedRequest).not.toBe(request)
    expect(rootBudgetWaitModelRequestDigest(result.preparedRequest)).toBe(contextDigest)
  })

  it("fails closed when a bound replay digest differs from the frozen semantic request", async () => {
    const { db } = setup({ candidateStatus: "streaming", consumedAt: now })
    mocks.consume.mockResolvedValue([{ kind: "bound_replay", waitId: wait.id, stepId: candidateId, outcomeDigest,
      contextDigest: "d".repeat(64), projection }])

    await expect(bind(makeRequest())).rejects.toThrow("root_budget_wait_binding_replay_mismatch")
    expect(db.operations).toEqual([])
  })

  it("rejects a stale owner before reading or writing a candidate binding", async () => {
    const { db } = setup()
    mocks.lockTurn.mockRejectedValue(new Error("root_budget_wait_turn_fenced"))

    await expect(bind(makeRequest())).rejects.toThrow("root_budget_wait_turn_fenced")
    expect(mocks.consume).not.toHaveBeenCalled()
    expect(db.operations).toEqual([])
  })
})
