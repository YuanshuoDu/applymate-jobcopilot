import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { PrismaClient } from "@prisma/client"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, schemaVersion } from "@jobcopilot/agent-protocol"
import type { ObjectiveStartCommand } from "./types"
import * as transaction from "./transaction"
import { parseObjectiveStartBody } from "../../../../app/api/agent/sessions/objective-start-route-helpers"

import { ObjectiveStartCommandService } from "./objective-start"

const command = (objective: string, source: "user" | "automation" = "user") => ({
  sessionId: "session_1", userId: "user_1", clientMessageId: "start_1", source,
  objective, content: [{ type: "text" as const, text: "Supporting context" }],
})
const ledgerMocks = vi.hoisted(() => {
  const accepted = new Map<string, { requestHash: string; sessionId: string; receipt: { inputId: string; turnId: string; sequence: string } }>()
  return {
    accepted,
    lock: vi.fn(async () => undefined),
    hash: vi.fn((value: { sessionId: string; objective: string; content: unknown; verificationRequirements?: unknown; reportScoreFloor?: number }) =>
      JSON.stringify([value.sessionId, value.objective.trim(), value.content,
        Object.hasOwn(value, "verificationRequirements") ? value.verificationRequirements : "omitted",
        Object.hasOwn(value, "reportScoreFloor") ? value.reportScoreFloor : "floor omitted"])),
    lookup: vi.fn(async (_tx: unknown, commandValue: { userId: string; clientMessageId: string; sessionId: string }, requestHash: string) => {
      const row = accepted.get(`${commandValue.userId}:${commandValue.clientMessageId}`)
      if (!row) return null
      if (row.requestHash !== requestHash || row.sessionId !== commandValue.sessionId) {
        throw Object.assign(new Error("objective start idempotency conflict"), { code: "objective_start_idempotency_conflict", status: 409 })
      }
      return row.receipt
    }),
    record: vi.fn(async (_tx: unknown, commandValue: { userId: string; clientMessageId: string }, requestHash: string, receipt: { sessionId: string; inputId: string; turnId: string; sequence: string }) => {
      accepted.set(`${commandValue.userId}:${commandValue.clientMessageId}`, { requestHash, sessionId: receipt.sessionId, receipt })
    }),
  }
})

vi.mock("./objective-start-attempt-ledger", () => ({
  lockObjectiveStartAttempt: ledgerMocks.lock,
  objectiveStartRequestHash: ledgerMocks.hash,
  lookupAttemptForStart: ledgerMocks.lookup,
  recordAcceptedObjectiveStart: ledgerMocks.record,
}))
const validRequirements = {
  schemaVersion: "agent-harness.v2.objective-requirements.v1",
  requirements: [{ id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 3 } }],
}

beforeEach(() => {
  ledgerMocks.accepted.clear()
  ledgerMocks.lock.mockClear()
  ledgerMocks.hash.mockClear()
  ledgerMocks.lookup.mockClear()
  ledgerMocks.record.mockClear()
})

afterEach(() => vi.unstubAllEnvs())

function unsafeCommand(overrides: Readonly<Record<string, unknown>>): ObjectiveStartCommand {
  return { ...command("Find Dublin roles"), ...overrides } as unknown as ObjectiveStartCommand
}

describe("ObjectiveStartCommandService validation", () => {
  it("rejects a client-supplied plan-first intent at the public request boundary", () => {
    const request = new Request("http://localhost/api/agent/sessions/session_1/start-objective", {
      method: "POST", headers: { "idempotency-key": "start_1" }, body: "{}",
    })
    const parsed = parseObjectiveStartBody({
      schemaVersion,
      clientMessageId: "start_1",
      objective: "Find Dublin roles",
      content: [{ type: "text", text: "Find Dublin roles" }],
      intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT,
    }, request, "session_1")

    expect(parsed).toMatchObject({ status: 422 })
  })

  it("trims the objective and accepts the exact 2,000-byte boundary", async () => {
    const transaction = vi.fn(async () => { throw new Error("transaction reached") })
    const service = new ObjectiveStartCommandService({ $transaction: transaction } as unknown as PrismaClient)

    await expect(service.start(command(`  ${"a".repeat(1_998)}é  `))).rejects.toThrow("transaction reached")
    expect(transaction).toHaveBeenCalledOnce()
  })

  it("preserves whitespace-only background through Root and accepted-input persistence", async () => {
    const text = " \t\r\n "
    const content = [{ type: "text" as const, text }]
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "session_1", status: "running" }]),
      agentInput: { findFirst: vi.fn().mockResolvedValue(null) },
      agentTurn: { findFirst: vi.fn().mockResolvedValue(null) },
    }
    const db = {
      $transaction: (work: (value: unknown) => Promise<unknown>) => work(tx),
    } as unknown as PrismaClient
    const createRootTurn = vi.spyOn(transaction, "createRootTurn").mockResolvedValue({
      id: "turn_1", source: "user", status: "queued", revision: 0,
    })
    const acceptInputFacts = vi.spyOn(transaction, "acceptInputFacts").mockResolvedValue({
      inputId: "input_1", turnId: "turn_1", sequence: "1",
    })
    const service = new ObjectiveStartCommandService(db)

    try {
      await service.start({ ...command("Find Dublin roles"), content })
      expect(createRootTurn.mock.calls[0]?.[2]).toEqual(content)
      expect(acceptInputFacts.mock.calls[0]?.[2]).toEqual(content)
    } finally {
      createRootTurn.mockRestore()
      acceptInputFacts.mockRestore()
    }
  })

  it("rejects malformed or oversized direct-service values before transaction", async () => {
    const transaction = vi.fn(async () => { throw new Error("transaction must not run") })
    const service = new ObjectiveStartCommandService({ $transaction: transaction } as unknown as PrismaClient)

    await expect(service.start(command("  "))).rejects.toMatchObject({ code: "invalid_command", status: 422 })
    await expect(service.start(command("界".repeat(667)))).rejects.toMatchObject({ code: "invalid_command", status: 422 })
    await expect(service.start(unsafeCommand({ objective: undefined }))).rejects.toMatchObject({ code: "invalid_command", status: 422 })
    await expect(service.start(unsafeCommand({ objective: 42 }))).rejects.toMatchObject({ code: "invalid_command", status: 422 })
    await expect(service.start(unsafeCommand({ content: [] }))).rejects.toMatchObject({ code: "invalid_command", status: 422 })
    await expect(service.start(unsafeCommand({ content: [{ type: "text", text: "" }] }))).rejects.toMatchObject({ code: "invalid_command", status: 422 })
    await expect(service.start(unsafeCommand({ content: [{ type: "text", text: "x".repeat(20_001) }] })))
      .rejects.toMatchObject({ code: "invalid_command", status: 422 })
    await expect(service.start(unsafeCommand({ content: Array.from({ length: 33 }, () => ({ type: "text", text: "ok" })) })))
      .rejects.toMatchObject({ code: "invalid_command", status: 422 })
    await expect(service.start(unsafeCommand({ content: Array.from({ length: 9 }, (_, i) => ({ type: "attachment_ref", attachmentId: `resume_${i}`, mediaType: "application/pdf" })) })))
      .rejects.toMatchObject({ code: "invalid_command", status: 422 })
    await expect(service.start(unsafeCommand({ content: Array.from({ length: 14 }, () => ({ type: "text", text: "x".repeat(20_000) })) })))
      .rejects.toMatchObject({ code: "invalid_command", status: 422 })
    await expect(service.start(unsafeCommand({ content: [{ type: "text", text: "ok", unexpected: true }] })))
      .rejects.toMatchObject({ code: "invalid_command", status: 422 })
    await expect(service.start(unsafeCommand({ content: [{ type: "attachment_ref", attachmentId: "   ", mediaType: "application/pdf" }] })))
      .rejects.toMatchObject({ code: "invalid_command", status: 422 })
    await expect(service.start(command("Find Dublin roles", "automation"))).rejects.toMatchObject({ code: "invalid_command", status: 422 })
    await expect(service.start(unsafeCommand({ ...command("Find roles"), verificationRequirements: { raw: "unknown" } })))
      .rejects.toMatchObject({ code: "invalid_command", status: 422 })
    for (const reportScoreFloor of [null, -1, 10.1, "8"]) {
      await expect(service.start(unsafeCommand({ ...command("Find roles"), reportScoreFloor })))
        .rejects.toMatchObject({ code: "invalid_command", status: 422 })
    }
    vi.stubEnv("AGENT_OBJECTIVE_LOCATION_VERIFICATION_ENABLED", "0")
    try {
      await expect(service.start(unsafeCommand({
        ...command("Find roles"),
        verificationRequirements: {
          schemaVersion: "agent-harness.v2.objective-requirements.v2",
          requirements: [{ id: "candidate-location", check: { kind: "candidate_location_in", locations: ["dublin"] } }],
        },
      }))).rejects.toMatchObject({ code: "invalid_command", status: 422 })
    } finally {
      vi.unstubAllEnvs()
    }
    expect(transaction).not.toHaveBeenCalled()
  })

  it("hands only parsed requirements to root creation and keeps absent distinct from invalid", async () => {
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "session_1", status: "running" }]),
      agentInput: { findFirst: vi.fn().mockResolvedValue(null) },
      agentTurn: { findFirst: vi.fn().mockResolvedValue(null) },
    }
    const db = {
      $transaction: (work: (value: unknown) => Promise<unknown>) => work(tx),
    } as unknown as PrismaClient
    const createRootTurn = vi.spyOn(transaction, "createRootTurn").mockResolvedValue({
      id: "turn_1", source: "user", status: "queued", revision: 0,
    })
    const acceptInputFacts = vi.spyOn(transaction, "acceptInputFacts").mockResolvedValue({
      inputId: "input_1", turnId: "turn_1", sequence: "1",
    })
    const service = new ObjectiveStartCommandService(db)

    try {
      await service.start(unsafeCommand({
        ...command("Find Dublin roles"), clientMessageId: "start_absent",
        intent: { kind: "interactive_discovery_shortlist", version: 1 },
      }))
      expect(createRootTurn.mock.calls[0]?.[6]).toBeUndefined()
      expect(createRootTurn.mock.calls[0]?.[5]).toEqual(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT)
      expect(Object.hasOwn(createRootTurn.mock.calls[0]?.[1] ?? {}, "verificationRequirements")).toBe(false)

      createRootTurn.mockClear()
      await service.start(unsafeCommand({ ...command("Find Dublin roles"), clientMessageId: "start_valid", verificationRequirements: validRequirements }))
      expect(createRootTurn.mock.calls[0]?.[6]).toEqual(validRequirements)
      expect(createRootTurn.mock.calls[0]?.[5]).toEqual(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT)

      createRootTurn.mockClear()
      const locationRequirements = {
        schemaVersion: "agent-harness.v2.objective-requirements.v2",
        requirements: [{ id: "candidate-location", check: { kind: "candidate_location_in", locations: [" Dublin ", "Berlin"] } }],
      }
      vi.stubEnv("AGENT_OBJECTIVE_LOCATION_VERIFICATION_ENABLED", "1")
      try {
        await service.start(unsafeCommand({ ...command("Find Dublin roles"), clientMessageId: "start_location", verificationRequirements: locationRequirements }))
      } finally {
        vi.unstubAllEnvs()
      }
      expect(createRootTurn.mock.calls[0]?.[6]).toEqual({
        schemaVersion: "agent-harness.v2.objective-requirements.v2",
        requirements: [{ id: "candidate-location", check: { kind: "candidate_location_in", locations: ["berlin", "dublin"] } }],
      })
      expect(createRootTurn.mock.calls[0]?.[5]).toEqual(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT)
      createRootTurn.mockClear()
      const malformed = { raw: "must not escape" }
      await expect(service.start(unsafeCommand({ ...command("Find Dublin roles"), clientMessageId: "start_invalid", verificationRequirements: malformed })))
        .rejects.toMatchObject({ code: "invalid_command", status: 422 })
      expect(createRootTurn).not.toHaveBeenCalled()
      await service.start(unsafeCommand({ ...command("Find Dublin roles"), clientMessageId: "start_null", verificationRequirements: null }))
      expect(createRootTurn.mock.calls[0]?.[6]).toBeNull()
      expect(createRootTurn.mock.calls[0]?.[5]).toEqual(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT)
      expect(createRootTurn.mock.calls[0]?.[1]).toMatchObject({ source: "user", verificationRequirements: null })
      expect(createRootTurn.mock.calls[0]?.[1]).not.toMatchObject({ verificationRequirements: malformed })
    } finally {
      createRootTurn.mockRestore()
      acceptInputFacts.mockRestore()
    }
  })

  it("passes an explicit report floor to root creation without changing verification requirements", async () => {
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "session_1", status: "running" }]),
      agentInput: { findFirst: vi.fn().mockResolvedValue(null) },
      agentTurn: { findFirst: vi.fn().mockResolvedValue(null) },
      agentOutbox: { create: vi.fn().mockResolvedValue({}) },
    }
    const db = { $transaction: (work: (value: unknown) => Promise<unknown>) => work(tx) } as unknown as PrismaClient
    const createRootTurn = vi.spyOn(transaction, "createRootTurn").mockResolvedValue({
      id: "turn_report_floor", source: "user", status: "queued", revision: 0,
    })
    const acceptInputFacts = vi.spyOn(transaction, "acceptInputFacts").mockResolvedValue({
      inputId: "input_report_floor", turnId: "turn_report_floor", sequence: "1",
    })
    vi.stubEnv("AGENT_OBJECTIVE_REPORT_SCORE_FLOOR_WRITE_ENABLED", "true")
    try {
      await new ObjectiveStartCommandService(db).start(unsafeCommand({
        ...command("Find Dublin roles"), reportScoreFloor: 0,
      }))
      expect(createRootTurn.mock.calls[0]?.[1]).toMatchObject({ reportScoreFloor: 0 })
      expect(createRootTurn.mock.calls[0]?.[6]).toBeUndefined()
    } finally {
      createRootTurn.mockRestore()
      acceptInputFacts.mockRestore()
    }
  })

  it("replays an admitted floor after the write gate closes and rejects a fresh floor request", async () => {
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "session_1", status: "running" }]),
      agentInput: { findFirst: vi.fn().mockResolvedValue(null) },
      agentTurn: { create: vi.fn().mockResolvedValue({ id: "turn_score_floor" }), findFirst: vi.fn().mockResolvedValue(null) },
      agentOutbox: { create: vi.fn().mockResolvedValue({}) },
      agentEvent: { findFirst: vi.fn().mockResolvedValue(null) },
    }
    const db = { $transaction: (work: (value: unknown) => Promise<unknown>) => work(tx) } as unknown as PrismaClient
    const createRootTurn = vi.spyOn(transaction, "createRootTurn").mockResolvedValue({
      id: "turn_score_floor", source: "user", status: "queued", revision: 0,
    })
    const acceptInputFacts = vi.spyOn(transaction, "acceptInputFacts").mockResolvedValue({
      inputId: "input_score_floor", turnId: "turn_score_floor", sequence: "1",
    })
    const service = new ObjectiveStartCommandService(db)
    const accepted = unsafeCommand({ ...command("Find Dublin roles"), reportScoreFloor: 8 })
    vi.stubEnv("AGENT_OBJECTIVE_REPORT_SCORE_FLOOR_WRITE_ENABLED", "true")
    try {
      const original = await service.start(accepted)
      expect(original.disposition).toBe("started")
      vi.stubEnv("AGENT_OBJECTIVE_REPORT_SCORE_FLOOR_WRITE_ENABLED", "false")
      await expect(service.start(accepted)).resolves.toMatchObject({
        inputId: original.inputId, turnId: original.turnId, disposition: "duplicate",
      })
      await expect(service.start(unsafeCommand({ ...accepted, clientMessageId: "start_new_floor" })))
        .rejects.toMatchObject({ code: "invalid_command", status: 422 })
      expect(createRootTurn).toHaveBeenCalledOnce()
      expect(acceptInputFacts).toHaveBeenCalledOnce()
      expect(ledgerMocks.record).toHaveBeenCalledOnce()
    } finally {
      vi.unstubAllEnvs()
      createRootTurn.mockRestore()
      acceptInputFacts.mockRestore()
    }
  })

  it("replays an identical attempt and conflicts when the same key changes requirements", async () => {
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: "session_1", status: "running" }]),
      agentInput: { findFirst: vi.fn().mockResolvedValue(null) },
      agentTurn: {
        create: vi.fn().mockResolvedValue({ id: "turn_1" }),
        findFirst: vi.fn().mockResolvedValue(null),
      },
      agentOutbox: { create: vi.fn().mockResolvedValue({}) },
      agentEvent: { findFirst: vi.fn().mockResolvedValue(null) },
    }
    const db = {
      $transaction: (work: (value: unknown) => Promise<unknown>) => work(tx),
    } as unknown as PrismaClient
    const acceptInputFacts = vi.spyOn(transaction, "acceptInputFacts").mockResolvedValue({
      inputId: "input_1", turnId: "turn_1", sequence: "1",
    })
    const service = new ObjectiveStartCommandService(db)
    const replayRequirements = {
      schemaVersion: "agent-harness.v2.objective-requirements.v1",
      requirements: [{ id: "finding-count", check: { kind: "finding_count_gte", minimum: 2 } }],
    }

    try {
      const original = await service.start(unsafeCommand({
        ...command("Find Dublin roles"), verificationRequirements: validRequirements,
      }))
      const persistedInput = tx.agentTurn.create.mock.calls[0]?.[0]?.data.input
      expect(persistedInput).toMatchObject({ verificationRequirements: validRequirements })
      expect(persistedInput).toMatchObject({ intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT })

      const replay = await service.start(unsafeCommand({
        ...command("Find Dublin roles"), verificationRequirements: validRequirements,
      }))
      expect(replay).toMatchObject({ inputId: original.inputId, turnId: original.turnId, disposition: "duplicate" })
      await expect(service.start(unsafeCommand({
        ...command("Find Dublin roles"), verificationRequirements: replayRequirements,
      }))).rejects.toMatchObject({ code: "objective_start_idempotency_conflict", status: 409 })
      await expect(service.start(unsafeCommand({
        ...command("Find Dublin roles"), verificationRequirements: validRequirements, reportScoreFloor: 0,
      }))).rejects.toMatchObject({ code: "objective_start_idempotency_conflict", status: 409 })
      expect(tx.agentTurn.create).toHaveBeenCalledOnce()
      expect(acceptInputFacts).toHaveBeenCalledOnce()
      expect(tx.agentTurn.create.mock.calls[0]?.[0]?.data.input).toEqual(persistedInput)
    } finally {
      acceptInputFacts.mockRestore()
    }
  })
})
