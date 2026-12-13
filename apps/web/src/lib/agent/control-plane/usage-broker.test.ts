import { createHash } from "node:crypto"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocked = vi.hoisted(() => ({
  getEffectiveEntitlements: vi.fn(), loadAgentRoute: vi.fn(), loadAutoApplyRoute: vi.fn(),
}))
vi.mock("@/lib/entitlements", () => ({ getEffectiveEntitlements: mocked.getEffectiveEntitlements }))
vi.mock("@jobcopilot/shared/llm", async importOriginal => ({
  ...await importOriginal<typeof import("@jobcopilot/shared/llm")>(),
  loadWorkerAgentAiRoute: mocked.loadAgentRoute,
  loadWorkerAiConfig: mocked.loadAutoApplyRoute,
}))

import { admitAiUsage, admitAiUsageInTransaction, admitWorkerAiUsage, settleAiUsage, settleAiUsageInTransaction, startAiUsage, startAiUsageInTransaction,
  type UsageAdmissionInput, type UsageBrokerDatabase, type UsageBrokerQuery, type UsageStartInput } from "./usage-broker"
import { normalizeUsageOwner } from "./usage-owner-fence"
import type { RootUsageReservationRef } from "./agent-root-usage-reservations"
// Preload the Worker-only module so its first cold import does not land inside a timed assertion.
import "./usage-model-admission"

const input: UsageAdmissionInput = {
  userId: "user-1", sessionId: "session-1", turnId: "turn-1", stepId: "step-1", leaseOwnerId: "worker-1", leaseVersion: 4,
  featureKey: "agent", provider: "minimax", model: "MiniMax-M3", attemptId: "provider-attempt-1", credentialSource: "user",
}

function sqlText(query: unknown): string {
  return query && typeof query === "object" && "text" in query ? String((query as { text: unknown }).text) : ""
}

type StoredAdmission = {
  foreignSession?: boolean; missingModelRow?: boolean
  fittedRead?: boolean
  turn?: { leaseVersion?: number; modelProfileSnapshot?: unknown }
  child?: { attemptCount?: number; role: string; taskType: string; modelProfileSnapshot: unknown }
}

function database(
  query: (...args: unknown[]) => Promise<unknown>, serialize = false, admission: UsageAdmissionInput = input, childValid = true,
  root = { budgetSnapshot: {}, outputTokenReservationVersion: null as number | null },
  stored: StoredAdmission = {},
) {
  const tx = { $queryRaw: vi.fn(query) }
  const statements: string[] = []
  const owner = admission.executionOwner ?? { kind: "turn" as const, leaseOwnerId: admission.leaseOwnerId, leaseVersion: admission.leaseVersion }
  const rootTaskId = owner.kind === "task" ? owner.rootTaskId : "root-1"
  const typedTx: UsageBrokerQuery = {
    $queryRaw: async <T>(raw: Parameters<UsageBrokerQuery["$queryRaw"]>[0]): Promise<T> => {
      const text = sqlText(raw)
      statements.push(text)
      if (stored.fittedRead && (text.includes('WITH recent AS') || text.includes('FROM "agent_root_usage_reservations"'))) {
        return await tx.$queryRaw(raw) as T
      }
      if (text.includes('"modelProfileSnapshot"')) {
        // Old broker callers can run where only the original lock columns exist.
        if (text.includes("FOR UPDATE") || (!stored.turn && !stored.child && !stored.missingModelRow)) {
          throw new Error("unexpected model column in compatibility query")
        }
        if (stored.missingModelRow) return [] as T
        return (text.includes('FROM "agent_turns"')
          ? [{ modelProfileSnapshot: stored.turn?.modelProfileSnapshot }]
          : [stored.child]) as T
      }
      if (text.includes('FROM "agent_sessions"')) return (stored.foreignSession ? [] : [{ id: admission.sessionId, status: "running" }]) as T
      if (text.includes('FROM "agent_turns"')) return [{
        id: admission.turnId, rootTaskId, status: "in_progress", leaseOwnerId: input.leaseOwnerId,
        leaseVersion: stored.turn?.leaseVersion ?? input.leaseVersion, leaseValid: true,
      }] as T
      if (text.includes('FROM "sub_agent_tasks"') && text.includes('"budgetSnapshot"')) return [{
        id: rootTaskId, ...root, status: "running", interruptRequestedAt: null,
        attemptCount: 1, leaseOwner: input.leaseOwnerId, leaseValid: true,
      }] as T
      if (text.includes('FROM "sub_agent_tasks"') && owner.kind === "task") {
        if (!childValid) { await tx.$queryRaw(raw); return [] as T }
        return [{ id: owner.taskId, rootTaskId, turnId: admission.turnId, status: "running", interruptRequestedAt: null,
          attemptCount: stored.child?.attemptCount ?? owner.attemptCount, leaseOwner: owner.ownerId, leaseValid: true }] as T
      }
      if (text.includes('FROM "agent_steps"')) {
        await tx.$queryRaw(raw)
        return [{ id: admission.stepId, taskId: owner.kind === "task" ? owner.taskId : stored.fittedRead ? rootTaskId : null,
          attempt: owner.kind === "task" ? owner.attemptCount : 1, status: "streaming" }] as T
      }
      if (text.includes("SUM(CASE WHEN")) return await tx.$queryRaw(raw) as T
      if (text.includes('FROM "agent_root_usage_reservations"')) return [] as T
      return await tx.$queryRaw(raw) as T
    },
  }
  let tail = Promise.resolve()
  const db: UsageBrokerDatabase = {
    $transaction: async <T>(work: (value: UsageBrokerQuery) => Promise<T>) => {
      if (!serialize) return work(typedTx)
      const previous = tail
      let unlock!: () => void
      tail = new Promise<void>(resolve => { unlock = resolve })
      await previous
      try { return await work(typedTx) } finally { unlock() }
    },
  }
  return { tx, db, typedTx, statements }
}

function startInput(admission: UsageAdmissionInput = input): UsageStartInput {
  const owner = normalizeUsageOwner(admission)
  const ownerIdentity = owner.kind === "task" ? [owner.kind, owner.taskId, owner.rootTaskId, owner.ownerId, owner.attemptCount] : [owner.kind, owner.leaseOwnerId, owner.leaseVersion]
  const identity = [admission.userId, admission.sessionId, admission.turnId, admission.stepId, ...ownerIdentity,
    admission.attemptId ?? "1", admission.featureKey, admission.provider, admission.model, 1].join("\u001f")
  return { ...admission, startProtocolVersion: 1, operationId: `agent-usage-${createHash("sha256").update(identity).digest("hex")}` }
}

const fittedInput: UsageAdmissionInput = {
  ...input, featureKey: "autoApply", attemptId: "route-1", startProtocolVersion: 1, fittedOutput: true,
  requestedOutputTokens: 1407, modelSettingsVersion: "739", outputBudgetClassificationVersion: 1,
}

function fittedDatabase(limited: boolean, eligible = true) {
  let reservation: (RootUsageReservationRef & { idempotencyKey: string }) | undefined
  let event: { id: string; userId: string; provider: string; model: string; status: string; outputReservationRequired: boolean
    startProtocolVersion: number; credentialSource: string; providerStartedAt: Date | null; errorCode: string | null } | undefined
  let creditChanges = 0, claims = 0, aggregateReads = 0
  const { db } = database(async raw => {
    const text = sqlText(raw)
    const values = (raw as Parameters<UsageBrokerQuery["$queryRaw"]>[0]).values
    if (text.includes("WITH recent AS")) return [{ eligible }]
    if (text.includes('FROM "sub_agent_tasks"')) return [{ id: "root-1" }]
    if (text.includes('SUM("actualOutputTokens")')) { aggregateReads++; return [{ settled: 64, active: 0 }] }
    if (text.includes('FROM "agent_root_usage_reservations" AS r')) return []
    if (text.includes('FROM "agent_root_usage_reservations"')) {
      return reservation && reservation.id === values[0] && reservation.userId === values[1] ? [{ ...reservation }] : []
    }
    if (text.includes('INSERT INTO "agent_root_usage_reservations"')) {
      const [id, userId, sessionId, turnId, rootTaskId, taskId, stepId, executionOwnerKind, executionOwnerId,
        executionOwnerVersion, attempt, attemptId, provider, model, outputReservationRequired, reservedOutputTokens, idempotencyKey] = values
      reservation = { id, userId, sessionId, turnId, rootTaskId, taskId, stepId, executionOwnerKind, executionOwnerId,
        executionOwnerVersion, attempt, attemptId, provider, model, outputReservationRequired, reservedOutputTokens, idempotencyKey,
        status: "reserved", actualOutputTokens: null, outcomeStatus: null, errorCode: null } as typeof reservation
      return []
    }
    if (text.includes('UPDATE "agent_root_usage_reservations" SET "status"')) {
      if (!reservation || reservation.id !== values[0] || reservation.status !== "reserved") return []
      if (text.includes("SET \"status\" = 'released'")) { reservation.status = "released"; return [] }
      if (text.includes("NOT starts_with")) {
        if (reservation.idempotencyKey.startsWith(String(values[1]))) return []
      } else if (reservation.idempotencyKey !== values[1] || !reservation.outputReservationRequired ||
          reservation.reservedOutputTokens < 1 || reservation.reservedOutputTokens > Number(values[2])) return []
      reservation.status = "started"
      return [{ reservedOutputTokens: reservation.reservedOutputTokens }]
    }
    if (text.includes("FROM ai_usage_events")) return event?.id === values[0] ? [{ ...event }] : []
    if (text.includes("INSERT INTO ai_usage_events")) {
      const [id, userId, ,provider, model, outputReservationRequired, errorCode, credentialSource, startProtocolVersion] = values
      event = { id, userId, provider, model, status: "reserved", outputReservationRequired, startProtocolVersion, credentialSource,
        providerStartedAt: null, errorCode } as typeof event
      return [{ id }]
    }
    if (text.includes("UPDATE ai_usage_events SET provider_started_at") && event) {
      event.providerStartedAt = new Date()
      claims++
      return [{ id: event.id }]
    }
    if (text.includes("UPDATE ai_usage_events SET status = 'released'") && event) { event.status = "released"; return [] }
    if (text.includes("UPDATE ai_budgets SET used")) {
      creditChanges += text.includes("GREATEST") ? -1 : 1
      return [{ used: 1, userId: input.userId }]
    }
    return []
  }, true, fittedInput, true, { budgetSnapshot: limited ? { limits: { maxOutputTokens: 768 } } : {}, outputTokenReservationVersion: 1 },
  { fittedRead: true, turn: { modelProfileSnapshot: {} } })
  return { db, inspect: () => ({ reservation, event, creditChanges, claims, aggregateReads }) }
}

type StartFenceState = Partial<{
  sessionStatus: string; turnStatus: string; turnLeaseOwnerId: string; turnLeaseVersion: number; turnLeaseValid: boolean
  rootStatus: string; rootLeaseOwner: string; rootLeaseValid: boolean; rootInterruptRequestedAt: Date | null
  taskStatus: string; taskLeaseOwner: string; taskAttemptCount: number; taskLeaseValid: boolean; taskInterruptRequestedAt: Date | null
  stepStatus: string; stepAttempt: number
}>

function startDatabase(start: UsageStartInput, required = false, fence: StartFenceState = {}, includeReservation = true) {
  let eventStarted = false, reservationStatus = "reserved"
  const owner = normalizeUsageOwner(start)
  const rootTaskId = owner.kind === "task" ? owner.rootTaskId : "root-1"
  const taskId = owner.kind === "task" ? owner.taskId : rootTaskId
  const reservation = {
    id: start.operationId, userId: start.userId, sessionId: start.sessionId, turnId: start.turnId, rootTaskId, taskId,
    stepId: start.stepId, executionOwnerKind: owner.kind,
    executionOwnerId: owner.kind === "turn" ? owner.leaseOwnerId : owner.ownerId,
    executionOwnerVersion: owner.kind === "turn" ? owner.leaseVersion : owner.attemptCount,
    outputReservationRequired: required, attempt: owner.kind === "task" ? owner.attemptCount : fence.stepAttempt ?? 1,
    attemptId: start.attemptId ?? "1", provider: start.provider, model: start.model, reservedOutputTokens: 32,
    actualOutputTokens: null, status: reservationStatus, outcomeStatus: null, errorCode: null,
  }
  const tx = { $queryRaw: vi.fn(async (raw: unknown): Promise<unknown> => {
    const text = sqlText(raw)
    if (text.includes('"modelProfileSnapshot"')) throw new Error("unexpected model column in the provider start fence")
    if (text.includes("set_config('app.user_id'")) return []
    if (text.includes('FROM "agent_sessions"')) return [{ id: start.sessionId, status: fence.sessionStatus ?? "running" }]
    if (text.includes('FROM "agent_turns"')) return [{
      id: start.turnId, rootTaskId, status: fence.turnStatus ?? "in_progress",
      leaseOwnerId: fence.turnLeaseOwnerId ?? (owner.kind === "turn" ? owner.leaseOwnerId : "turn-worker"),
      leaseVersion: fence.turnLeaseVersion ?? (owner.kind === "turn" ? owner.leaseVersion : 3), leaseValid: fence.turnLeaseValid ?? true,
    }]
    if (text.includes('FROM "sub_agent_tasks"') && text.includes('"budgetSnapshot"')) return [{
      id: rootTaskId, budgetSnapshot: required ? { limits: { maxOutputTokens: 64 } } : {},
      outputTokenReservationVersion: required ? 1 : null, status: fence.rootStatus ?? "running",
      interruptRequestedAt: fence.rootInterruptRequestedAt ?? null, attemptCount: 1,
      leaseOwner: fence.rootLeaseOwner ?? (owner.kind === "turn" ? owner.leaseOwnerId : "root-worker"), leaseValid: fence.rootLeaseValid ?? true,
    }]
    if (text.includes('FROM "sub_agent_tasks"') && owner.kind === "task") return [{
      id: owner.taskId, rootTaskId, turnId: start.turnId, status: fence.taskStatus ?? "running",
      interruptRequestedAt: fence.taskInterruptRequestedAt ?? null, attemptCount: fence.taskAttemptCount ?? owner.attemptCount,
      leaseOwner: fence.taskLeaseOwner ?? owner.ownerId, leaseValid: fence.taskLeaseValid ?? true,
    }]
    if (text.includes('FROM "sub_agent_tasks"')) return [{ id: rootTaskId }]
    if (text.includes('FROM "agent_steps"')) return [{
      id: start.stepId, taskId: owner.kind === "task" ? owner.taskId : null,
      attempt: fence.stepAttempt ?? (owner.kind === "task" ? owner.attemptCount : 1), status: fence.stepStatus ?? "streaming",
    }]
    if (text.includes('FROM "agent_root_usage_reservations"')) return includeReservation ? [{ ...reservation, status: reservationStatus }] : []
    if (text.includes("SELECT output_reservation_required")) return [{ outputReservationRequired: required,
      startProtocolVersion: 1, status: "reserved", credentialSource: start.credentialSource ?? "platform",
      providerStartedAt: eventStarted ? new Date("2026-11-13T00:00:00.000Z") : null }]
    if (text.includes('UPDATE "agent_root_usage_reservations"')) {
      if (reservationStatus !== "reserved") return []
      reservationStatus = "started"
      return [{ reservedOutputTokens: required ? 32 : 0 }]
    }
    if (text.includes("UPDATE ai_usage_events SET provider_started_at")) {
      if (eventStarted) return []
      eventStarted = true
      return [{ id: start.operationId }]
    }
    if (text.includes("FROM ai_usage_events")) return [{
      userId: start.userId, provider: start.provider, model: start.model, status: "reserved", errorCode: null, startProtocolVersion: 1,
      providerStartedAt: eventStarted ? new Date("2026-11-13T00:00:00.000Z") : null,
    }]
    return []
  }) }
  const db: UsageBrokerDatabase = { $transaction: async work => work(tx as unknown as UsageBrokerQuery) }
  return { tx, db }
}

describe("AI usage broker", () => {
  beforeEach(() => mocked.getEffectiveEntitlements.mockReset())

  it.each([{ limited: false, grant: 1407 }, { limited: true, grant: 704 }])
    ("persists and starts exactly one fitted attempt with cap $grant", async ({ limited, grant }) => {
    mocked.getEffectiveEntitlements.mockResolvedValue({ limits: { ai_credits: 50 } })
    mocked.loadAgentRoute.mockResolvedValue({ source: "agent", settingsVersion: "739", config: {
      provider: input.provider, model: input.model, credentialSource: "user", apiKey: "fixture",
    } })
    const { db, inspect } = fittedDatabase(limited)
    const { fittedOutput: _mode, ...ordinaryInput } = fittedInput
    const authorized = await admitWorkerAiUsage(db, fittedInput)
    expect(authorized).toEqual({ operationId: startInput(ordinaryInput).operationId, startProtocolVersion: 2,
      outputReservationRequired: true, maxOutputTokens: grant, modelSettingsVersion: "739" })
    expect(inspect()).toMatchObject({ aggregateReads: limited ? 1 : 0, creditChanges: 1, claims: 0,
      reservation: { id: authorized.operationId, outputReservationRequired: true, reservedOutputTokens: grant, status: "reserved",
        idempotencyKey: `fitted-output:2:${authorized.operationId}:1407` },
      event: { id: authorized.operationId, startProtocolVersion: 1, outputReservationRequired: true, credentialSource: "user" } })
    await expect(admitWorkerAiUsage(db, ordinaryInput)).rejects.toMatchObject({ code: "usage_attempt_in_flight" })
    await expect(admitWorkerAiUsage(db, { ...fittedInput, requestedOutputTokens: 1408 })).rejects.toMatchObject({ code: "usage_attempt_in_flight" })
    const normalStart = startInput(ordinaryInput)
    const fittedStart = { ...normalStart, fittedOutput: true as const }
    await expect(startAiUsage(db, normalStart)).rejects.toMatchObject({ status: 409 })
    await expect(startAiUsage(db, { ...fittedStart, requestedOutputTokens: 1408 })).rejects.toMatchObject({ status: 409 })
    const { executionOwner: _executionOwner, ...wrongLease } = fittedStart
    await expect(startAiUsage(db, { ...wrongLease, leaseOwnerId: "worker-1", leaseVersion: 99 })).rejects.toMatchObject({ status: 409 })
    await expect(startAiUsage(db, { ...fittedStart, stepId: "other-step" })).rejects.toMatchObject({ status: 409 })
    expect(inspect()).toMatchObject({ creditChanges: 1, claims: 0, reservation: { status: "reserved" } })
    await expect(startAiUsage(db, fittedStart)).resolves.toEqual({ startProtocolVersion: 2, outputReservationRequired: true, maxOutputTokens: grant })
    await expect(startAiUsage(db, fittedStart)).rejects.toMatchObject({ code: "usage_start_replayed" })
    expect(inspect()).toMatchObject({ creditChanges: 1, claims: 1, reservation: { status: "started" } })
  })

  it("uses the v1 lifecycle to release a fitted authorization and blocks fitted start against an ordinary reservation", async () => {
    mocked.getEffectiveEntitlements.mockResolvedValue({ limits: { ai_credits: 50 } })
    mocked.loadAgentRoute.mockResolvedValue({ source: "agent", settingsVersion: "739", config: {
      provider: input.provider, model: input.model, credentialSource: "user", apiKey: "fixture",
    } })
    const fitted = fittedDatabase(false)
    const { fittedOutput: _mode, ...ordinaryInput } = fittedInput
    const start = startInput(ordinaryInput)
    await admitWorkerAiUsage(fitted.db, fittedInput)
    await settleAiUsage(fitted.db, { ...ordinaryInput, status: "released" })
    expect(fitted.inspect()).toMatchObject({ creditChanges: 0, reservation: { status: "released" }, event: { status: "released" } })

    const ordinary = fittedDatabase(false)
    await expect(admitWorkerAiUsage(ordinary.db, ordinaryInput)).resolves.toMatchObject({
      startProtocolVersion: 1, outputReservationRequired: false, maxOutputTokens: null,
    })
    await expect(admitWorkerAiUsage(ordinary.db, fittedInput)).rejects.toMatchObject({ code: "usage_attempt_in_flight" })
    await expect(startAiUsage(ordinary.db, { ...start, fittedOutput: true })).rejects.toMatchObject({ status: 409 })
    await expect(startAiUsage(ordinary.db, start)).resolves.toEqual({ startProtocolVersion: 1, outputReservationRequired: false, maxOutputTokens: null })
    expect(ordinary.inspect()).toMatchObject({ claims: 1, creditChanges: 1 })
  })

  it("requires the closed prior Step before reserving fitted output and denies stale model settings", async () => {
    mocked.getEffectiveEntitlements.mockResolvedValue({ limits: { ai_credits: 50 } })
    mocked.loadAgentRoute.mockResolvedValue({ source: "agent", settingsVersion: "739", config: {
      provider: input.provider, model: input.model, credentialSource: "user", apiKey: "fixture",
    } })
    const { db, inspect } = fittedDatabase(false, false)
    await expect(admitWorkerAiUsage(db, fittedInput)).rejects.toMatchObject({ code: "usage_fence_rejected" })
    await expect(admitWorkerAiUsage(db, { ...fittedInput, modelSettingsVersion: "738" })).rejects.toMatchObject({ code: "model_settings_version_conflict" })
    await expect(admitAiUsage(db, fittedInput)).rejects.toMatchObject({ code: "usage_fence_rejected" })
    expect(inspect()).toMatchObject({ reservation: undefined, event: undefined, claims: 0, creditChanges: 0 })
  })

  it("claims a non-output-reserved provider start once and refuses release after that claim", async () => {
    const start = startInput()
    const { db, tx } = startDatabase(start)
    await expect(startAiUsageInTransaction(tx as unknown as UsageBrokerQuery, start))
      .resolves.toEqual({ startProtocolVersion: 1, outputReservationRequired: false, maxOutputTokens: null })
    await expect(startAiUsage(db, start)).rejects.toMatchObject({ code: "usage_start_replayed", status: 409 })
    await expect(settleAiUsage(db, { ...start, status: "released" })).rejects.toMatchObject({ code: "usage_attempt_started", status: 409 })
  })

  it("uses the persisted BYOK authorization when the Worker start contract omits credential source", async () => {
    const authorized = startInput()
    const workerStart = { ...authorized }
    delete workerStart.credentialSource
    const { db } = startDatabase(authorized)

    await expect(startAiUsage(db, workerStart)).resolves.toEqual({
      startProtocolVersion: 1, outputReservationRequired: false, maxOutputTokens: null,
    })
  })

  it("fails closed when the credential source changes between admission and start", async () => {
    const start = startInput()
    const { db, tx } = startDatabase(start)

    await expect(startAiUsage(db, { ...start, credentialSource: "platform" }))
      .rejects.toMatchObject({ code: "usage_attempt_conflict", status: 409 })
    expect(tx.$queryRaw.mock.calls.some(([raw]) => sqlText(raw).includes('UPDATE "agent_root_usage_reservations"'))).toBe(false)
    expect(tx.$queryRaw.mock.calls.some(([raw]) => sqlText(raw).includes("UPDATE ai_usage_events SET provider_started_at"))).toBe(false)
  })

  it("keeps the started Root output hold when any usage dimension is unknown", async () => {
    const start = startInput()
    const { db, tx } = startDatabase(start, true)
    await startAiUsage(db, start)

    await expect(settleAiUsage(db, { ...start, status: "success", inputTokens: 8, outputTokens: 4,
      estimatedCostUsd: null })).resolves.toBeUndefined()

    expect(tx.$queryRaw.mock.calls.some(([raw]) => sqlText(raw).includes(`SET "status" = 'settled'`))).toBe(false)
    expect(tx.$queryRaw.mock.calls.some(([raw]) => sqlText(raw).includes("UPDATE ai_usage_events SET status"))).toBe(false)
  })

  it("settles known usage through the caller-owned transaction", async () => {
    const start = startInput()
    const { db, tx } = startDatabase(start, true)
    await startAiUsage(db, start)

    await expect(settleAiUsageInTransaction(tx as unknown as UsageBrokerQuery, { ...start, status: "success",
      inputTokens: 8, outputTokens: 4, estimatedCostUsd: 0.01 })).resolves.toBeUndefined()

    expect(tx.$queryRaw.mock.calls.some(([raw]) => sqlText(raw).includes(`SET "status" = 'settled'`))).toBe(true)
    expect(tx.$queryRaw.mock.calls.some(([raw]) => sqlText(raw).includes("UPDATE ai_usage_events SET status"))).toBe(true)
  })

  it("fails closed when the usage event requires an output hold but its hold is missing", async () => {
    const start = startInput()
    const { db } = startDatabase(start, true, {}, false)
    await expect(startAiUsage(db, start))
      .rejects.toMatchObject({ code: "usage_attempt_missing", status: 409 })
  })

  it("rejects a stale owner, expired lease, terminal turn, or terminal step before claiming a start", async () => {
    const start = startInput()
    const invalid: StartFenceState[] = [
      { turnLeaseOwnerId: "reclaimed-worker" }, { turnLeaseVersion: 5 }, { turnLeaseValid: false },
      { turnStatus: "completed" }, { stepStatus: "completed" },
    ]
    for (const fence of invalid) {
      const { db, tx } = startDatabase(start, true, fence)
      await expect(startAiUsage(db, start)).rejects.toMatchObject({ code: "usage_fence_rejected", status: 409 })
      expect(tx.$queryRaw.mock.calls.some(([raw]) => sqlText(raw).includes('UPDATE "agent_root_usage_reservations"'))).toBe(false)
      expect(tx.$queryRaw.mock.calls.some(([raw]) => sqlText(raw).includes("UPDATE ai_usage_events SET provider_started_at"))).toBe(false)
    }
  })

  it("rejects reclaimed, expired, or terminal child Task leases before a start", async () => {
    const { leaseOwnerId: _leaseOwnerId, leaseVersion: _leaseVersion, ...common } = input
    const child: UsageAdmissionInput = { ...common, executionOwner: { kind: "task", taskId: "child-1", rootTaskId: "root-1", ownerId: "child-worker", attemptCount: 2 } }
    const start = startInput(child)
    const invalid: StartFenceState[] = [
      { taskLeaseOwner: "reclaimed-child" }, { taskAttemptCount: 3 }, { taskLeaseValid: false }, { taskStatus: "completed" },
    ]
    for (const fence of invalid) {
      const { db, tx } = startDatabase(start, true, fence)
      await expect(startAiUsage(db, start)).rejects.toMatchObject({ code: "usage_fence_rejected", status: 409 })
      expect(tx.$queryRaw.mock.calls.some(([raw]) => sqlText(raw).includes('UPDATE "agent_root_usage_reservations"'))).toBe(false)
    }
  })

  it("binds operation IDs to the original Turn owner and fences explicit non-strict starts too", async () => {
    const valid = startInput()
    const { db: staleDb, tx: staleTx } = startDatabase(valid)
    await expect(startAiUsage(staleDb, { ...valid, operationId: "another-owner-operation" })).rejects.toMatchObject({ code: "usage_attempt_conflict", status: 409 })
    expect(staleTx.$queryRaw).not.toHaveBeenCalled()

    const { db, tx } = startDatabase(valid, false, { turnLeaseValid: false })
    await expect(startAiUsage(db, valid)).rejects.toMatchObject({ code: "usage_fence_rejected", status: 409 })
    expect(tx.$queryRaw.mock.calls.some(([raw]) => sqlText(raw).includes("UPDATE ai_usage_events SET provider_started_at"))).toBe(false)
  })

  it("atomically admits a fenced provider attempt and one monthly credit", async () => {
    mocked.getEffectiveEntitlements.mockResolvedValue({ limits: { ai_credits: 2 } })
    let step = 0
    const { db, tx } = database(async () => {
      step += 1
      if (step === 2) return [{ id: input.stepId }]
      if (step === 4) return [{ id: "agent-usage-inserted" }]
      if (step === 6) return [{ used: 1 }]
      return []
    })

    const result = await admitAiUsage(db, input, new Date("2026-09-07T12:00:00.000Z"))
    expect(result.operationId).toMatch(/^agent-usage-[a-f0-9]{64}$/)
    const inserted = tx.$queryRaw.mock.calls.map(([raw]) => raw).find(raw => sqlText(raw).includes("INSERT INTO ai_usage_events")) as { text: string; values: unknown[] }
    expect(inserted.text).toContain("usage_start_protocol_version")
    expect(inserted.values).toContain(0)
    expect(inserted.values).toEqual(expect.arrayContaining([input.userId, input.featureKey, input.provider, input.model]))
  })

  it("does not change the deterministic admission identity when only classification is negotiated", async () => {
    mocked.getEffectiveEntitlements.mockResolvedValue({ limits: { ai_credits: 2 } })
    const strict = { ...input, startProtocolVersion: 1 as const, requestedOutputTokens: 80 }
    const resultFor = async (admission: UsageAdmissionInput) => {
      const { db } = database(async (...args) => {
        const text = sqlText(args[0])
        if (text.includes("INSERT INTO ai_usage_events")) return [{ id: "agent-usage-inserted" }]
        if (text.includes("UPDATE ai_budgets SET used")) return [{ used: 1 }]
        return []
      }, false, admission)
      return admitAiUsage(db, admission, new Date("2026-09-07T12:00:00.000Z"))
    }
    const legacy = await resultFor(strict)
    const negotiated = await resultFor({ ...strict, outputBudgetClassificationVersion: 1 })
    expect(negotiated.operationId).toBe(legacy.operationId)
  })

  it("admits inside a caller-owned transaction without opening a nested transaction", async () => {
    mocked.getEffectiveEntitlements.mockResolvedValue({ limits: { ai_credits: 2 } })
    let step = 0
    const { tx, typedTx } = database(async () => {
      step += 1
      if (step === 2) return [{ id: input.stepId }]
      if (step === 4) return [{ id: "agent-usage-inserted" }]
      if (step === 6) return [{ used: 1 }]
      return []
    })
    const scopedTx: UsageBrokerQuery = typedTx

    const result = await admitAiUsageInTransaction(scopedTx, input, new Date("2026-09-07T12:00:00.000Z"))

    expect(result.operationId).toMatch(/^agent-usage-[a-f0-9]{64}$/)
    expect(tx.$queryRaw.mock.calls.some(([raw]) => sqlText(raw).includes("INSERT INTO ai_usage_events"))).toBe(true)
  })

  it("returns the serialized Root output allowance and persists that admitted ceiling", async () => {
    mocked.getEffectiveEntitlements.mockResolvedValue({ limits: { ai_credits: 2 } })
    const strictInput = { ...input, startProtocolVersion: 1 as const, requestedOutputTokens: 80 }
    const { db, tx } = database(async raw => {
      const text = sqlText(raw)
      if (text.includes("SUM(CASE WHEN")) return [{ used: 18 }]
      if (text.includes("INSERT INTO ai_usage_events")) return [{ id: "usage-event-1" }]
      if (text.includes("UPDATE ai_budgets SET used")) return [{ used: 1 }]
      return []
    }, false, strictInput, true, { budgetSnapshot: { limits: { maxOutputTokens: 50 } }, outputTokenReservationVersion: 1 })

    await expect(admitAiUsage(db, strictInput)).resolves.toMatchObject({ outputReservationRequired: true, maxOutputTokens: 32 })
    const rootInsert = tx.$queryRaw.mock.calls.map(([raw]) => raw).find(raw => sqlText(raw).includes('INSERT INTO "agent_root_usage_reservations"')) as { values: unknown[] }
    expect(rootInsert.values).toContain(32)
    const usageInsert = tx.$queryRaw.mock.calls.map(([raw]) => raw).find(raw => sqlText(raw).includes("INSERT INTO ai_usage_events")) as { text: string; values: unknown[] }
    expect(usageInsert.text).toContain("output_reservation_required")
    expect(usageInsert.values).toContain(true)
  })

  it("rejects a repeated admission for a reserved or already settled attempt", async () => {
    mocked.getEffectiveEntitlements.mockResolvedValue({ limits: { ai_credits: 2 } })
    const reserved = database(async () => {
      const count = reserved.tx.$queryRaw.mock.calls.length
      if (count === 2) return [{ id: input.stepId }]
      return [{ id: "agent-usage-existing", userId: input.userId, provider: input.provider, model: input.model, status: "reserved" }]
    })
    await expect(admitAiUsage(reserved.db, input)).rejects.toMatchObject({ code: "usage_attempt_in_flight", status: 409 })
    expect(reserved.tx.$queryRaw).toHaveBeenCalledTimes(3)

    const settled = database(async () => {
      const count = settled.tx.$queryRaw.mock.calls.length
      if (count === 2) return [{ id: input.stepId }]
      return [{ id: "agent-usage-existing", userId: input.userId, provider: input.provider, model: input.model, status: "success" }]
    })
    await expect(admitAiUsage(settled.db, input)).rejects.toMatchObject({ code: "usage_attempt_settled", status: 409 })
  })

  it("admits a running child Task fence and distinguishes its captured attempts", async () => {
    mocked.getEffectiveEntitlements.mockResolvedValue({ limits: { ai_credits: 2 } })
    const { leaseOwnerId: _leaseOwnerId, leaseVersion: _leaseVersion, ...common } = input
    const child = {
      ...common,
      executionOwner: { kind: "task" as const, taskId: "child-1", rootTaskId: "root-1", ownerId: "child-worker", attemptCount: 2 },
    }
    const admitChild = async (attemptCount: number) => {
      const ownerInput = { ...child, executionOwner: { ...child.executionOwner, attemptCount } }
      const { db, tx } = database(async () => {
        const count = tx.$queryRaw.mock.calls.length
        if (count === 2) return [{ id: child.stepId }]
        if (count === 4) return [{ id: "agent-usage-inserted" }]
        if (count === 6) return [{ used: 1 }]
        return []
      }, false, ownerInput)
      return admitAiUsage(db, ownerInput, new Date("2026-09-07T12:00:00.000Z"))
    }
    const first = await admitChild(2)
    const second = await admitChild(3)
    expect(first.operationId).not.toBe(second.operationId)
  })

  it("rejects an unowned or expired child fence before reserving credit", async () => {
    mocked.getEffectiveEntitlements.mockResolvedValue({ limits: { ai_credits: 2 } })
    const { leaseOwnerId: _leaseOwnerId, leaseVersion: _leaseVersion, ...common } = input
    const child = {
      ...common,
      executionOwner: { kind: "task" as const, taskId: "child-1", rootTaskId: "root-1", ownerId: "child-worker", attemptCount: 2 },
    }
    const { db, tx } = database(async () => [], false, child, false)
    await expect(admitAiUsage(db, child)).rejects.toMatchObject({ code: "usage_fence_rejected", status: 409 })
    expect(tx.$queryRaw).toHaveBeenCalledTimes(2)
  })

  it("settles a reserved attempt idempotently and refuses a conflicting outcome", async () => {
    const operationId = "agent-usage-test"
    const settlement = { operationId, userId: input.userId, provider: input.provider, model: input.model, status: "success" as const, inputTokens: 10, outputTokens: 4, estimatedCostUsd: 0.01 }
    let status = "reserved"
    const { db } = database(async raw => {
      const text = sqlText(raw)
      if (text.includes("usage_start_protocol_version")) return [{ startProtocolVersion: 0, providerStartedAt: null, status }]
      if (text.includes("input_tokens AS")) return [{ userId: input.userId, provider: input.provider, model: input.model, status,
        inputTokens: status === "reserved" ? 0 : 10, outputTokens: status === "reserved" ? 0 : 4,
        estimatedCostUsd: status === "reserved" ? 0 : 0.01, errorCode: null }]
      if (text.includes("UPDATE ai_usage_events SET status")) status = settlement.status
      return []
    })
    await settleAiUsage(db, settlement)
    await settleAiUsage(db, settlement)
    await expect(settleAiUsage(db, { ...settlement, status: "error", errorCode: "provider_error" })).rejects.toMatchObject({ code: "usage_attempt_settled", status: 409 })
  })

  it("rejects a repeated terminal settlement with different usage facts", async () => {
    const settlement = { operationId: "agent-usage-test-2", userId: input.userId, provider: input.provider, model: input.model, status: "success" as const, inputTokens: 1, outputTokens: 2, estimatedCostUsd: 0.01 }
    const { db } = database(async raw => sqlText(raw).includes("usage_start_protocol_version")
      ? [{ startProtocolVersion: 0, providerStartedAt: null, status: "success" }]
      : [{ userId: input.userId, provider: input.provider, model: input.model, status: "success", inputTokens: 9, outputTokens: 9, estimatedCostUsd: 0.09, errorCode: null }])
    await expect(settleAiUsage(db, settlement)).rejects.toMatchObject({ code: "usage_settlement_conflict", status: 409 })
  })

  it("refunds a finite-credit reservation once across concurrent and replayed releases", async () => {
    mocked.getEffectiveEntitlements.mockResolvedValue({ limits: { ai_credits: 2 } })
    const release = { ...input, status: "released" as const }
    let status = "reserved", refunds = 0
    const { db } = database(async raw => {
      const text = sqlText(raw)
      if (text.includes("usage_start_protocol_version")) return [{ userId: input.userId, provider: input.provider, model: input.model, startProtocolVersion: 0, providerStartedAt: null, status,
        errorCode: status === "reserved" ? "credit_reserved_2026-09" : "cancelled_before_provider" }]
      if (text.includes("UPDATE ai_budgets")) { refunds += 1; return [{ userId: input.userId }] }
      if (text.includes("UPDATE ai_usage_events SET status = 'released'")) { status = "released"; return [{ id: "event-1" }] }
      return []
    }, true)

    await Promise.all([settleAiUsage(db, release), settleAiUsage(db, release)])
    await settleAiUsage(db, release)
    expect(status).toBe("released")
    expect(refunds).toBe(1)
  })

  it("does not decrement finite credits for an unlimited-budget reservation", async () => {
    const release = { ...input, status: "released" as const }
    let status = "reserved"
    const { db } = database(async raw => {
      const text = sqlText(raw)
      if (text.includes("usage_start_protocol_version")) return [{ userId: input.userId, provider: input.provider, model: input.model, startProtocolVersion: 0, providerStartedAt: null, status, errorCode: null }]
      if (text.includes("UPDATE ai_usage_events SET status = 'released'")) { status = "released"; return [{ id: "event-1" }] }
      return []
    })

    await settleAiUsage(db, release)
    expect(status).toBe("released")
  })

  it("does not refund a provider-started or terminal operation", async () => {
    const release = { ...input, status: "released" as const }
    const { db } = database(async raw => {
      if (sqlText(raw).includes("usage_start_protocol_version")) return [{ userId: input.userId, provider: input.provider, model: input.model, startProtocolVersion: 0, providerStartedAt: null, status: "success", errorCode: null }]
      return []
    })
    await expect(settleAiUsage(db, release)).rejects.toMatchObject({ code: "usage_attempt_settled", status: 409 })
  })

  it("leaves a deterministic release tombstone when release beats admission", async () => {
    mocked.getEffectiveEntitlements.mockResolvedValue({ limits: { ai_credits: 2 } })
    let row: { id: string; userId: string; provider: string; model: string; status: string; startProtocolVersion: number; providerStartedAt: Date | null; errorCode: string | null } | null = null
    const { db, tx } = database(async () => {
      const calls = tx.$queryRaw.mock.calls
      const text = sqlText(calls.at(-1)?.[0])
      if (text.includes('SELECT user_id AS "userId"') && text.includes("usage_start_protocol_version")) return row ? [{ ...row, errorCode: row.errorCode }] : []
      if (text.includes("INSERT INTO ai_usage_events")) { row = { id: "released-tombstone", userId: input.userId, provider: input.provider,
        model: input.model, status: "released", startProtocolVersion: 0, providerStartedAt: null, errorCode: "cancelled_before_provider" }; return [{ id: row.id }] }
      if (text.includes("FROM ai_usage_events") && row) return [{ ...row }]
      return []
    })

    await settleAiUsage(db, { ...input, status: "released" })
    const tombstone = tx.$queryRaw.mock.calls[2]?.[0] as { text: string; values: unknown[] }
    expect(tombstone.text).toContain("usage_start_protocol_version")
    expect(tombstone.text).toContain("'released', 'cancelled_before_provider'")
    expect(tombstone.values).toEqual(expect.arrayContaining([input.userId, input.featureKey, input.provider, input.model]))
    await expect(admitAiUsage(db, input)).rejects.toMatchObject({ code: "usage_attempt_released", status: 409 })
  })

  it("classifies an insert race against a release tombstone without reserving another credit", async () => {
    mocked.getEffectiveEntitlements.mockResolvedValue({ limits: { ai_credits: 2 } })
    let count = 0
    const { db, tx } = database(async () => {
      count += 1
      if (count === 2) return [{ id: input.stepId }]
      if (count === 4) return []
      if (count === 5) return [{ id: "released-tombstone", userId: input.userId, provider: input.provider, model: input.model, status: "released" }]
      return []
    })
    await expect(admitAiUsage(db, input)).rejects.toMatchObject({ code: "usage_attempt_released", status: 409 })
    expect(tx.$queryRaw).toHaveBeenCalledTimes(5)
  })
})

describe("Worker route admission under the usage fence", () => {
  const agentRoute = { provider: "anthropic", model: "current-agent-model", credentialSource: "user" }
  const autoApplyRoute = { provider: "minimax", model: "autoapply-model", credentialSource: "platform" }
  const turnRequest: UsageAdmissionInput = {
    ...input, startProtocolVersion: 1, featureKey: "autoApply", provider: "anthropic", model: "pinned-root-model",
    modelSettingsVersion: "739", credentialSource: "platform",
  }
  const { leaseOwnerId: _leaseOwnerId, leaseVersion: _leaseVersion, ...childCommon } = turnRequest
  const childRequest = {
    ...childCommon, model: "pinned-child-model",
    executionOwner: { kind: "task" as const, taskId: "child-1", rootTaskId: "root-1", ownerId: "child-worker", attemptCount: 1 },
  }
  const storedChild = { role: "analyst", taskType: "objective_analyst", modelProfileSnapshot: { provider: "anthropic", model: childRequest.model } }
  const rootBudget = { budgetSnapshot: {}, outputTokenReservationVersion: null }

  function expectSingleReservation(statements: readonly string[], relation: string) {
    const locks = statements.filter(sql => sql.includes("FOR UPDATE"))
    const stepLock = locks.find(sql => sql.includes('FROM "agent_steps"'))
    const reads = statements.filter(sql => sql.includes('"modelProfileSnapshot"'))
    expect(reads).toHaveLength(1)
    expect(reads[0]).toContain(`FROM "${relation}"`)
    expect(statements.indexOf(reads[0])).toBe(statements.indexOf(stepLock!) + 1)
    for (const effect of ['INSERT INTO "agent_root_usage_reservations"', "INSERT INTO ai_usage_events", "UPDATE ai_budgets SET used"]) {
      expect(statements.filter(sql => sql.includes(effect))).toHaveLength(1)
    }
  }

  beforeEach(() => {
    mocked.getEffectiveEntitlements.mockReset().mockResolvedValue({ limits: { ai_credits: 2 } })
    mocked.loadAgentRoute.mockReset().mockResolvedValue({ source: "agent", config: agentRoute, settingsVersion: "739" })
    mocked.loadAutoApplyRoute.mockReset().mockResolvedValue(autoApplyRoute)
  })

  it.each([4, 5])("authorizes a Root with its persisted Turn snapshot at lease version %i", async leaseVersion => {
    const request = { ...turnRequest, leaseVersion }
    const turn = { leaseVersion, modelProfileSnapshot: { provider: "anthropic", model: request.model } }
    const { db, tx, statements } = database(async raw => {
      const sql = sqlText(raw)
      if (sql.includes("INSERT INTO ai_usage_events")) return [{ id: "inserted" }]
      if (sql.includes("UPDATE ai_budgets SET used")) return [{ used: 1 }]
      return []
    }, false, request, true, rootBudget, { turn })
    const transaction = vi.spyOn(db, "$transaction")
    await expect(admitWorkerAiUsage(db, request)).resolves.toMatchObject({
      operationId: startInput(request).operationId, modelSettingsVersion: "739",
    })
    expect(transaction).toHaveBeenCalledOnce()
    expectSingleReservation(statements, "agent_turns")
    const insert = tx.$queryRaw.mock.calls.find(([raw]) => sqlText(raw).includes("INSERT INTO ai_usage_events"))?.[0]
    expect(insert).toMatchObject({ values: expect.arrayContaining(["user", request.model, "autoApply"]) })
    expect(mocked.loadAgentRoute).toHaveBeenCalledExactlyOnceWith(request.userId, { expectedVersion: "739" })
    expect(mocked.loadAutoApplyRoute).not.toHaveBeenCalled()
  })

  it.each([1, 2])("authorizes a native Child with its own snapshot at attempt %i", async attemptCount => {
    const request = { ...childRequest, executionOwner: { ...childRequest.executionOwner, attemptCount } }
    const turn = { modelProfileSnapshot: { model: turnRequest.model } }
    const { db, tx, statements } = database(async raw => {
      const sql = sqlText(raw)
      if (sql.includes("INSERT INTO ai_usage_events")) return [{ id: "inserted" }]
      if (sql.includes("UPDATE ai_budgets SET used")) return [{ used: 1 }]
      return []
    }, false, request, true, rootBudget, { turn, child: { ...storedChild, attemptCount } })
    const transaction = vi.spyOn(db, "$transaction")
    await expect(admitWorkerAiUsage(db, request)).resolves.toMatchObject({
      operationId: startInput(request).operationId, modelSettingsVersion: "739",
    })
    expect(transaction).toHaveBeenCalledOnce()
    expectSingleReservation(statements, "sub_agent_tasks")
    const insert = tx.$queryRaw.mock.calls.find(([raw]) => sqlText(raw).includes("INSERT INTO ai_usage_events"))?.[0]
    expect(insert).toMatchObject({ values: expect.arrayContaining(["user", request.model, "autoApply"]) })
    expect(mocked.loadAgentRoute).toHaveBeenCalledExactlyOnceWith(request.userId, { expectedVersion: "739" })
    expect(mocked.loadAutoApplyRoute).not.toHaveBeenCalled()
  })

  it.each([
    { request: turnRequest, stored: { foreignSession: true } },
    { request: turnRequest, stored: { turn: { leaseVersion: 5 } } },
    { request: childRequest, stored: { child: { ...storedChild, attemptCount: 2 } } },
  ])("rejects a foreign or stale execution before loading model credentials", async ({ request, stored }) => {
    const { db, tx, statements } = database(async () => [], false, request, true, rootBudget, stored)
    await expect(admitWorkerAiUsage(db, request)).rejects.toMatchObject({ code: "usage_fence_rejected", status: 409 })
    expect(statements.some(sql => sql.includes('"modelProfileSnapshot"'))).toBe(false)
    expect(mocked.loadAgentRoute).not.toHaveBeenCalled()
    expect(mocked.loadAutoApplyRoute).not.toHaveBeenCalled()
    expect(tx.$queryRaw.mock.calls.some(([raw]) => /INSERT|UPDATE/.test(sqlText(raw).replace("FOR UPDATE", "")))).toBe(false)
  })

  it.each([
    { model: agentRoute.model, credentialSource: "platform" },
    { model: "replacement-model", credentialSource: "user" },
  ])("denies a settings change before reserving usage, then accepts the independently reloaded route", async change => {
    const request = { ...turnRequest, model: agentRoute.model, credentialSource: "user" as const }
    mocked.loadAgentRoute.mockResolvedValue({ source: "agent", config: { ...agentRoute, ...change }, settingsVersion: "740" })
    const { db, statements, tx } = database(async raw => {
      const sql = sqlText(raw)
      if (sql.includes("INSERT INTO ai_usage_events")) return [{ id: "inserted" }]
      if (sql.includes("UPDATE ai_budgets SET used")) return [{ used: 1 }]
      return []
    }, false, request, true, rootBudget, { turn: { modelProfileSnapshot: {} } })
    await expect(admitWorkerAiUsage(db, request)).rejects.toMatchObject({ code: "model_settings_version_conflict", status: 409 })
    expect(statements.some(sql => /INSERT|UPDATE/.test(sql.replace("FOR UPDATE", "")))).toBe(false)
    const current = { ...request, model: change.model, modelSettingsVersion: "740" }
    await expect(admitWorkerAiUsage(db, current)).resolves.toMatchObject({
      operationId: startInput(current).operationId, modelSettingsVersion: "740",
    })
    const effects = tx.$queryRaw.mock.calls.map(([raw]) => raw).filter(raw => sqlText(raw).includes("INSERT INTO ai_usage_events"))
    expect(effects).toHaveLength(1)
    expect(effects[0]).toMatchObject({ values: expect.arrayContaining([change.credentialSource, change.model]) })
  })

  it.each([undefined, "739"])("rejects older explicit selections after fallback at the same model with proof %s", async modelSettingsVersion => {
    const request = { ...turnRequest, modelSettingsVersion, model: agentRoute.model }
    mocked.loadAgentRoute.mockResolvedValue({
      source: "legacy", config: { ...agentRoute, credentialSource: "platform" }, settingsVersion: "740",
    })
    const { db, statements } = database(async raw => {
      const sql = sqlText(raw)
      if (sql.includes("INSERT INTO ai_usage_events")) return [{ id: "inserted" }]
      if (sql.includes("UPDATE ai_budgets SET used")) return [{ used: 1 }]
      return []
    }, false, request, true, rootBudget, { turn: { modelProfileSnapshot: {} } })
    await expect(admitWorkerAiUsage(db, request)).rejects.toMatchObject({ code: "model_settings_version_conflict", status: 409 })
    expect(statements.some(sql => /INSERT|UPDATE/.test(sql.replace("FOR UPDATE", "")))).toBe(false)
    await expect(admitWorkerAiUsage(db, { ...request, modelSettingsVersion: "740" }))
      .resolves.toMatchObject({ modelSettingsVersion: "740" })
  })

  it("keeps the existing start grant after a later settings change", async () => {
    const { modelSettingsVersion: _authorizationOnly, ...request } = turnRequest
    const authorized = startInput({ ...request, credentialSource: "user" })
    const { db } = startDatabase(authorized)
    mocked.loadAgentRoute.mockRejectedValue(new Error("settings changed after authorization"))
    await expect(startAiUsage(db, authorized)).resolves.toEqual({
      startProtocolVersion: 1, outputReservationRequired: false, maxOutputTokens: null,
    })
    expect(mocked.loadAgentRoute).not.toHaveBeenCalled()
  })

  it("denies missing locked model metadata before loading configuration or reserving usage", async () => {
    const { db, statements } = database(async () => [], false, turnRequest, true, rootBudget, { missingModelRow: true })
    await expect(admitWorkerAiUsage(db, turnRequest)).rejects.toMatchObject({ code: "model_not_authorized", status: 403 })
    expect(statements.filter(sql => sql.includes('"modelProfileSnapshot"'))).toHaveLength(1)
    expect(statements.some(sql => /INSERT|UPDATE/.test(sql.replace("FOR UPDATE", "")))).toBe(false)
    expect(mocked.loadAgentRoute).not.toHaveBeenCalled()
  })

  it.each([
    { provider: "anthropic", model: "other-model", snapshot: { model: turnRequest.model } },
    { provider: "minimax", model: turnRequest.model, snapshot: { model: turnRequest.model } },
    { provider: "anthropic", model: turnRequest.model, snapshot: { model: turnRequest.model, apiKey: null } },
  ])("denies mismatched model or invalid snapshot before ledger and output reservations", async ({ snapshot, provider, model }) => {
    const request = { ...turnRequest, provider, model }
    const { db, tx } = database(async () => [], false, request, true, rootBudget, { turn: { modelProfileSnapshot: snapshot } })
    await expect(admitWorkerAiUsage(db, request)).rejects.toMatchObject({ code: "model_not_authorized", status: 403 })
    expect(mocked.loadAgentRoute).toHaveBeenCalledExactlyOnceWith(request.userId, { expectedVersion: "739" })
    expect(tx.$queryRaw.mock.calls.some(([raw]) => /INSERT|UPDATE/.test(sqlText(raw).replace("FOR UPDATE", "")))).toBe(false)
  })
})
