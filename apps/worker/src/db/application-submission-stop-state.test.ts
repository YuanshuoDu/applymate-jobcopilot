import type { Pool, PoolClient } from "pg"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  APPLICATION_SUBMISSION_STOP_PROTOCOL_SCHEMA,
  applicationSubmissionStopEventId,
  type ApplicationSubmissionStopAttempt,
  type ApplicationSubmissionStopStage,
} from "@jobcopilot/shared/application-submission-stop-protocol"

const mocks = vi.hoisted(() => ({ inspect: vi.fn(), withFence: vi.fn() }))
vi.mock("../runtime/approval/pg-store.js", () => ({
  createPgApprovalStore: vi.fn(() => ({ inspectSubmissionInTransaction: mocks.inspect })),
}))
vi.mock("./submission-guard.js", () => ({ withExactSubmissionClientWrite: mocks.withFence }))

import {
  hasExactApplicationSubmissionDispatchGrantWithClient,
  hasExactApplicationSubmissionStopBeforeGrantWithClient,
  recordApplicationSubmissionStopStage,
} from "./application-submission-stop-state.js"
import { markSubmissionRequestStarted, type ApplicationSubmissionStartScope } from "./application-task-state.js"

const scope: ApplicationSubmissionStartScope = {
  sessionId: "session-1", fillTurnId: "turn-1", turnId: "turn-1", applicationTaskId: "application-1",
  userId: "user-1", jobId: "job-1", approvalId: "approval-1", constraintHash: "a".repeat(64),
  workerTaskId: "worker-1", executionId: "execution-1",
}
const attempt: ApplicationSubmissionStopAttempt = {
  sessionId: scope.sessionId, fillTurnId: scope.fillTurnId, applicationTaskId: scope.applicationTaskId,
  userId: scope.userId, jobId: scope.jobId, approvalId: scope.approvalId, receiptId: scope.approvalId,
  constraintHash: scope.constraintHash, workerTaskId: scope.workerTaskId, executionId: scope.executionId,
}
const startData = {
  applicationTaskId: scope.applicationTaskId, approvalId: scope.approvalId, constraintHash: scope.constraintHash,
  executionId: scope.executionId, fillTurnId: scope.fillTurnId, jobId: scope.jobId, sessionId: scope.sessionId,
  userId: scope.userId, workerTaskId: scope.workerTaskId,
}
const startEvent = { taskId: scope.applicationTaskId, type: "submission_execution_started", actor: "worker", data: startData }
const { executionId: _executionId, ...stopEventKey } = attempt

function stageRow(stage: ApplicationSubmissionStopStage, overrides: Record<string, unknown> = {}) {
  const { executionId: _executionId, ...key } = attempt
  return {
    id: applicationSubmissionStopEventId(key, stage), taskId: scope.applicationTaskId,
    type: "submission_stop_protocol", actor: stage === "stop_requested" ? "user" : "worker",
    body: "Application submission Stop protocol state recorded.",
    data: { ...attempt, schemaVersion: APPLICATION_SUBMISSION_STOP_PROTOCOL_SCHEMA, stage }, ...overrides,
  }
}

function conflicts(data: unknown, approvalId: unknown, workerTaskId: unknown, executionId: unknown, stop: boolean, taskId: unknown, userId: unknown, jobId: unknown): boolean {
  if (!data || typeof data !== "object" || Array.isArray(data)) return true
  const row = data as Record<string, unknown>
  return ["sessionId", "fillTurnId", "applicationTaskId", "userId", "jobId", "constraintHash", "approvalId", "workerTaskId", "executionId", ...(stop ? ["receiptId"] : [])]
    .some(key => typeof row[key] !== "string" || !(row[key] as string).trim() || (row[key] as string).trim() !== row[key])
    || !/^[a-f0-9]{64}$/.test(String(row.constraintHash)) || (stop && row.receiptId !== row.approvalId)
    || row.applicationTaskId !== taskId || row.userId !== userId || row.jobId !== jobId
    || row.approvalId === approvalId || row.workerTaskId === workerTaskId || row.executionId === executionId
}

function harness(options: {
  taskRows?: readonly unknown[]; attemptRows?: readonly unknown[]; approval?: unknown | null; startedRows?: readonly unknown[]; extraStarts?: readonly unknown[]; events?: readonly unknown[]
} = {}) {
  const events = [...(options.events ?? [])] as Array<Record<string, unknown>>
  const calls: Array<{ sql: string; values: unknown[] }> = []
  const query = vi.fn(async (sql: string, values: unknown[] = []) => {
    calls.push({ sql, values })
    if (sql.includes("FROM application_tasks")) return { rows: options.taskRows ?? [{ status: "filling", checkpoint: "submission_request_started", workerTaskId: scope.workerTaskId }], rowCount: 1 }
    if (sql.includes('FROM "submission_attempt"')) return { rows: options.attemptRows ?? [{ artifactHash: "artifact-hash", state: "reserved" }], rowCount: 1 }
    if (sql.includes('WHERE "id" = $1') && sql.includes('FROM "application_task_events"')) return { rows: options.startedRows ?? [startEvent], rowCount: 1 }
    if (sql.includes('"type" = \'submission_execution_started\' AND "id" <> $2')) {
      const rows = (options.extraStarts ?? []) as Array<{ data?: unknown }>
      return { rows: rows.filter(row => conflicts(row.data, values[2], values[3], values[4], false, values[0], values[5], values[6])).slice(0, 1) }
    }
    if (sql.includes('NOT ("id" = ANY($3::text[]))')) {
      const ids = values[2] as string[]
      return { rows: events.filter(row => row.taskId === values[0] && row.type === values[1] && !ids.includes(String(row.id))
        && conflicts(row.data, values[3], values[4], values[5], true, values[0], values[6], values[7])).slice(0, 1) }
    }
    if (sql.includes('WHERE "id" = ANY($1::text[])')) {
      const ids = values[0] as string[]
      return { rows: events.filter(row => ids.includes(String(row.id))), rowCount: events.length }
    }
    if (sql.includes('INSERT INTO "application_task_events"')) {
      events.push({ id: values[0], taskId: values[1], type: values[2], actor: "worker", body: values[3], data: JSON.parse(String(values[4])) as unknown })
      return { rows: [{ id: values[0] }], rowCount: 1 }
    }
    throw new Error(`Unexpected SQL in stop adapter test: ${sql}`)
  })
  return { pool: {} as Pool, client: { query } as unknown as PoolClient, calls, events, query }
}

beforeEach(() => {
  mocks.inspect.mockReset().mockImplementation(async () => ({ status: "consumed", consumedAt: "2026-11-21T00:00:00.000Z", scope: { resourceHash: "artifact-hash" } }))
  mocks.withFence.mockReset().mockImplementation(async (
    _client: unknown, _identity: unknown, _phase: unknown, write: () => Promise<unknown>,
  ) => ({ kind: "current", value: await write() }))
})

describe("Worker application submission Stop storage", () => {
  it("proves only a unique exact start with armed and user Stop and no other protocol event", async () => {
    const test = harness({ events: [stageRow("armed"), stageRow("stop_requested")] })
    await expect(hasExactApplicationSubmissionStopBeforeGrantWithClient(test.client, scope)).resolves.toBe(true)
    expect(test.calls.find(call => call.sql.includes('NOT ("id" = ANY'))?.sql).toContain("FOR UPDATE")
    expect(test.calls.some(call => call.sql.includes("INSERT"))).toBe(false)
  })
  it.each([
    ["missing armed", [stageRow("stop_requested")]],
    ["missing stop", [stageRow("armed")]],
    ["grant", [stageRow("armed"), stageRow("stop_requested"), stageRow("dispatch_granted")]],
    ["duplicate", [stageRow("armed"), stageRow("armed"), stageRow("stop_requested")]],
    ["foreign execution", [stageRow("armed"), stageRow("stop_requested", { data: { ...attempt, executionId: "foreign", schemaVersion: APPLICATION_SUBMISSION_STOP_PROTOCOL_SCHEMA, stage: "stop_requested" } })]],
    ["wrong actor", [stageRow("armed"), stageRow("stop_requested", { actor: "worker" })]],
    ["noncanonical conflicting row", [stageRow("armed"), stageRow("stop_requested"), stageRow("dispatch_granted", { id: "unexpected" })]],
  ] as const)("rejects %s before granting Stop settlement", async (_label, events) => {
    const test = harness({ events })
    await expect(hasExactApplicationSubmissionStopBeforeGrantWithClient(test.client, scope)).resolves.toBe(false)
  })
  it.each([{ startedRows: [] }, { startedRows: [startEvent, startEvent] }, { startedRows: [{ ...startEvent, actor: "user" }] }, { startedRows: [{ ...startEvent, data: { ...startData, executionId: "foreign" } }] }])(
    "rejects missing, duplicate or foreign execution start", async ({ startedRows }) => {
      const test = harness({ events: [stageRow("armed"), stageRow("stop_requested")], startedRows })
      await expect(hasExactApplicationSubmissionStopBeforeGrantWithClient(test.client, scope)).resolves.toBe(false)
    },
  )
  it("rejects an additional noncanonical start for the same execution", async () => {
    const test = harness({ events: [stageRow("armed"), stageRow("stop_requested")], extraStarts: [{ id: "extra", data: startData }] })
    await expect(hasExactApplicationSubmissionStopBeforeGrantWithClient(test.client, scope)).resolves.toBe(false)
  })
  it("ignores a fully identified distinct historical attempt", async () => {
    const history = { ...attempt, approvalId: "old-approval", receiptId: "old-approval", workerTaskId: "old-worker", executionId: "old-execution" }
    const test = harness({ events: [stageRow("armed"), stageRow("stop_requested"), stageRow("dispatch_granted", {
      id: "historical-stop", data: { ...history, schemaVersion: APPLICATION_SUBMISSION_STOP_PROTOCOL_SCHEMA, stage: "dispatch_granted" },
    })], extraStarts: [{ id: "historical-start", data: history }] })
    await expect(hasExactApplicationSubmissionStopBeforeGrantWithClient(test.client, scope)).resolves.toBe(true)
  })
  it.each(["approvalId", "workerTaskId", "executionId"] as const)("rejects an extra stop with matching or missing %s", async key => {
    const history = { ...attempt, approvalId: "old-approval", workerTaskId: "old-worker", executionId: "old-execution" }
    for (const value of [attempt[key], undefined, " "]) {
      const row = stageRow("dispatch_granted", { id: "extra", data: { ...history, [key]: value } })
      const test = harness({ events: [stageRow("armed"), stageRow("stop_requested"), row] })
      await expect(hasExactApplicationSubmissionStopBeforeGrantWithClient(test.client, scope)).resolves.toBe(false)
    }
  })
  it.each(["approvalId", "workerTaskId", "executionId"] as const)("rejects an extra start with matching or missing %s", async key => {
    const history = { ...attempt, approvalId: "old-approval", workerTaskId: "old-worker", executionId: "old-execution" }
    for (const value of [attempt[key], undefined, " "]) {
      const test = harness({ events: [stageRow("armed"), stageRow("stop_requested")], extraStarts: [{ id: "extra", data: { ...history, [key]: value } }] })
      await expect(hasExactApplicationSubmissionStopBeforeGrantWithClient(test.client, scope)).resolves.toBe(false)
    }
  })
  it.each(["userId", "sessionId", "fillTurnId", "applicationTaskId", "jobId", "constraintHash"] as const)("rejects an otherwise distinct history missing %s", async key => {
    const history = { ...attempt, approvalId: "old-approval", receiptId: "old-approval", workerTaskId: "old-worker", executionId: "old-execution", [key]: undefined }
    const stop = harness({ events: [stageRow("armed"), stageRow("stop_requested"), stageRow("armed", { id: "old", data: history })] })
    const start = harness({ events: [stageRow("armed"), stageRow("stop_requested")], extraStarts: [{ id: "old", data: history }] })
    await expect(hasExactApplicationSubmissionStopBeforeGrantWithClient(stop.client, scope)).resolves.toBe(false)
    await expect(hasExactApplicationSubmissionStopBeforeGrantWithClient(start.client, scope)).resolves.toBe(false)
  })
  it("rejects a distinct Stop row whose receipt and approval do not agree", async () => {
    const history = { ...attempt, approvalId: "old-approval", receiptId: "different", workerTaskId: "old-worker", executionId: "old-execution" }
    const test = harness({ events: [stageRow("armed"), stageRow("stop_requested"), stageRow("armed", { id: "old", data: history })] })
    await expect(hasExactApplicationSubmissionStopBeforeGrantWithClient(test.client, scope)).resolves.toBe(false)
  })
  it.each(["applicationTaskId", "userId", "jobId"] as const)("rejects a distinct historical attempt with foreign %s", async key => {
    const history = { ...attempt, approvalId: "old-approval", receiptId: "old-approval", workerTaskId: "old-worker", executionId: "old-execution", [key]: "foreign" }
    const stop = harness({ events: [stageRow("armed"), stageRow("stop_requested"), stageRow("armed", { id: "old", data: history })] })
    const start = harness({ events: [stageRow("armed"), stageRow("stop_requested")], extraStarts: [{ id: "old", data: history }] })
    await expect(hasExactApplicationSubmissionStopBeforeGrantWithClient(stop.client, scope)).resolves.toBe(false)
    await expect(hasExactApplicationSubmissionStopBeforeGrantWithClient(start.client, scope)).resolves.toBe(false)
  })
  it.each(["sessionId", "fillTurnId", "applicationTaskId", "userId", "jobId", "approvalId", "workerTaskId", "executionId", "receiptId", "constraintHash"] as const)("rejects a noncanonical historical %s", async key => {
    const history = { ...attempt, approvalId: "old-approval", receiptId: "old-approval", workerTaskId: "old-worker", executionId: "old-execution" }
    const value = key === "constraintHash" ? "z".repeat(64) : ` ${history[key]}`
    const stop = harness({ events: [stageRow("armed"), stageRow("stop_requested"), stageRow("armed", { id: "old", data: { ...history, [key]: value } })] })
    await expect(hasExactApplicationSubmissionStopBeforeGrantWithClient(stop.client, scope)).resolves.toBe(false)
    if (key !== "receiptId") {
      const start = harness({ events: [stageRow("armed"), stageRow("stop_requested")], extraStarts: [{ id: "old", data: { ...history, [key]: value } }] })
      await expect(hasExactApplicationSubmissionStopBeforeGrantWithClient(start.client, scope)).resolves.toBe(false)
    }
  })
  it("reads only the exact canonical armed and grant stages under the held transaction", async () => {
    const test = harness({ events: [stageRow("armed"), stageRow("dispatch_granted")] })
    await expect(hasExactApplicationSubmissionDispatchGrantWithClient(test.client, scope)).resolves.toBe(true)
    const read = test.calls.find(call => call.sql.includes('WHERE "id" = ANY($1::text[])'))
    expect(read?.sql).toContain("FOR UPDATE")
    expect(read?.values[0]).toEqual([
      ...(["armed", "stop_requested", "dispatch_granted"] as const).map(stage => applicationSubmissionStopEventId(stopEventKey, stage)),
    ])
    expect(test.calls.some(call => call.sql.includes("INSERT"))).toBe(false)
  })

  it.each([
    ["missing armed stage", [stageRow("dispatch_granted")]],
    ["missing grant stage", [stageRow("armed")]],
    ["Stop alongside grant", [stageRow("armed"), stageRow("dispatch_granted"), stageRow("stop_requested")]],
    ["foreign execution", [stageRow("armed"), stageRow("dispatch_granted", {
      data: { ...attempt, executionId: "foreign", schemaVersion: APPLICATION_SUBMISSION_STOP_PROTOCOL_SCHEMA, stage: "dispatch_granted" },
    })]],
    ["wrong actor", [stageRow("armed"), stageRow("dispatch_granted", { actor: "user" })]],
    ["duplicate stage", [stageRow("armed"), stageRow("armed"), stageRow("dispatch_granted")]],
  ] as const)("does not authorize a held boundary with %s", async (_label, events) => {
    const test = harness({ events })
    await expect(hasExactApplicationSubmissionDispatchGrantWithClient(test.client, scope)).resolves.toBe(false)
  })

  it("rejects a foreign Turn before reading grant rows", async () => {
    const test = harness({ events: [stageRow("armed"), stageRow("dispatch_granted")] })
    await expect(hasExactApplicationSubmissionDispatchGrantWithClient(test.client, { ...scope, turnId: "foreign" })).resolves.toBe(false)
    expect(test.calls).toEqual([])
  })

  it("records an armed marker under the exact owner fence and reserved receipt", async () => {
    const test = harness()
    await expect(recordApplicationSubmissionStopStage(test.pool, test.client, scope, "armed")).resolves.toBe("recorded")
    expect(mocks.withFence).toHaveBeenCalledOnce()
    expect(mocks.withFence.mock.calls[0]?.[1]).toMatchObject({ ...attempt })
    expect(mocks.inspect).toHaveBeenCalledWith(test.client, scope.approvalId, expect.objectContaining({
      applicationTaskId: scope.applicationTaskId, userId: scope.userId, jobId: scope.jobId,
      sessionId: scope.sessionId, fillTurnId: scope.fillTurnId, approvalId: scope.approvalId,
      constraintHash: scope.constraintHash,
    }))
    expect(test.events).toEqual([stageRow("armed")])
    expect(test.calls.find(call => call.sql.includes('WHERE "id" = ANY'))?.values[0]).toEqual([
      ...(["armed", "stop_requested", "dispatch_granted"] as const).map(stage => applicationSubmissionStopEventId(stopEventKey, stage)),
    ])
  })

  it("grants dispatch only after armed and makes exact same-stage writes idempotent", async () => {
    const test = harness()
    await expect(recordApplicationSubmissionStopStage(test.pool, test.client, scope, "armed")).resolves.toBe("recorded")
    await expect(recordApplicationSubmissionStopStage(test.pool, test.client, scope, "dispatch_granted")).resolves.toBe("recorded")
    await expect(recordApplicationSubmissionStopStage(test.pool, test.client, scope, "dispatch_granted")).resolves.toBe("duplicate")
    expect(test.events).toEqual([stageRow("armed"), stageRow("dispatch_granted")])
  })

  it("recognizes only an exact armed plus user Stop set as stopped", async () => {
    const test = harness({ events: [stageRow("armed"), stageRow("stop_requested")] })
    await expect(recordApplicationSubmissionStopStage(test.pool, test.client, scope, "dispatch_granted")).resolves.toBe("stopped")
    expect(test.events).toHaveLength(2)
  })

  it("matches the start event ID and closed data keys written by application-task-state", async () => {
    const query = vi.fn(async (_sql: string, _values?: unknown[]) => ({ rows: [], rowCount: 1 }))
    await expect(markSubmissionRequestStarted({ query } as unknown as PoolClient, scope)).resolves.toBe("started")
    const sql = String(query.mock.calls[0]?.[0])
    expect(sql).toContain("SELECT 'evt_' || $6, started.\"id\", 'submission_execution_started'")
    const objectArgs = sql.split("jsonb_build_object(")[1]?.split(") FROM started")[0] ?? ""
    expect(Array.from(objectArgs.matchAll(/'([^']+)'/g), match => match[1])).toEqual([
      "executionId", "workerTaskId", "applicationTaskId", "userId", "jobId", "sessionId", "fillTurnId", "approvalId", "constraintHash",
    ])
    expect(query.mock.calls[0]?.[1]).toEqual([
      scope.applicationTaskId, scope.userId, scope.jobId, scope.sessionId, scope.fillTurnId,
      scope.executionId, scope.workerTaskId, scope.approvalId, scope.constraintHash,
    ])
  })

  it("does not grant without armed or from a different execution", async () => {
    const withoutArmed = harness()
    await expect(recordApplicationSubmissionStopStage(withoutArmed.pool, withoutArmed.client, scope, "dispatch_granted")).resolves.toBe("fenced")
    const previousExecution = harness({ events: [stageRow("armed", { data: { ...attempt, executionId: "execution-old", schemaVersion: APPLICATION_SUBMISSION_STOP_PROTOCOL_SCHEMA, stage: "armed" } })] })
    await expect(recordApplicationSubmissionStopStage(previousExecution.pool, previousExecution.client, scope, "dispatch_granted")).resolves.toBe("fenced")
  })

  it.each([
    ["stale application task", { taskRows: [] }],
    ["missing reservation", { attemptRows: [] }],
    ["non-reserved attempt", { attemptRows: [{ artifactHash: "artifact-hash", state: "submitted" }] }],
    ["unconsumed approval", { approval: { status: "approved", scope: { resourceHash: "artifact-hash" } } }],
    ["changed approval material", { approval: { status: "consumed", consumedAt: "now", scope: { resourceHash: "other" } } }],
    ["missing start event", { startedRows: [] }],
  ] as const)("fails closed for %s", async (_label, options) => {
    const test = harness(options)
    if ("approval" in options) mocks.inspect.mockImplementation(async () => options.approval)
    await expect(recordApplicationSubmissionStopStage(test.pool, test.client, scope, "armed")).resolves.toBe("fenced")
    expect(test.events).toHaveLength(0)
  })

  it.each([
    ["actor", { actor: "user" }],
    ["body", { body: "unexpected body" }],
  ])("rejects a corrupt %s at the deterministic stage key", async (_field, change) => {
    const corrupt = stageRow("armed", change)
    const test = harness({ events: [corrupt] })
    await expect(recordApplicationSubmissionStopStage(test.pool, test.client, scope, "armed")).resolves.toBe("fenced")
    expect(test.events).toEqual([corrupt])
  })
})
