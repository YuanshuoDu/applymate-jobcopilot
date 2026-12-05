import type { Prisma } from "@prisma/client"
import { describe, expect, it, vi } from "vitest"

import { readProviderResultUnknownTurnIds } from "./provider-result-unknown-turn-proof"

const scope = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", stepId: "step-1" }
const agendaEventId = "agenda-1"
const digest = "a".repeat(64)
const step = { id: scope.stepId, sessionId: scope.sessionId, turnId: scope.turnId, taskId: scope.rootTaskId,
  status: "failed", errorCode: "provider_result_unknown", attempt: 1, completedAt: new Date("2026-12-01T10:00:00Z"),
  finishReason: null, providerResponseId: null, providerConversationId: null }

function receiptEvent(overrides: { event?: Record<string, unknown>; payload?: Record<string, unknown> } = {}) {
  const prefix = `turn:${scope.turnId}:event:`
  return {
    id: `${prefix}provider-result-unknown:${scope.stepId}`, sessionId: scope.sessionId, turnId: scope.turnId,
    taskId: scope.rootTaskId, itemId: null, type: "agent.plan.provider_result_unknown_receipt", actor: "orchestrator",
    correlationId: scope.stepId, causationId: `${prefix}turn-failed:provider_result_unknown`,
    idempotencyKey: `${prefix}provider-result-unknown:${scope.stepId}`,
    payload: {
      schemaVersion: "agent-harness.v2.provider-result-unknown.v1", ...scope, terminalOwnerId: "terminal-owner",
      terminalLeaseVersion: 7, agendaEventId, contextDigest: digest, modelStartedEventId: "model-start-1",
      modelFailedEventId: null, usage: "unknown",
    },
    ...overrides.event,
    ...(overrides.payload ? { payload: { ...overrides.payload } } : {}),
  }
}

function contextRow(overrides: { row?: Record<string, unknown>; payload?: Record<string, unknown> } = {}) {
  return {
    id: `agent-outbox-step-context:${agendaEventId}`, topic: "agent.private.step-context-binding.v1", aggregateId: scope.sessionId,
    idempotencyKey: `agent-step-context-binding:v1:${agendaEventId}`, publishedAt: null, attemptCount: 0, lastError: null,
    payload: { schemaVersion: "agent-harness.step-context-binding.v1", ...scope, agendaEventId, digest,
      ownerId: "agenda-owner", leaseVersion: 2 },
    ...overrides.row,
    ...(overrides.payload ? { payload: { ...overrides.payload } } : {}),
  }
}

function fixture(input: { steps?: unknown[]; events?: unknown[]; contexts?: unknown[] } = {}) {
  const tx = {
    agentStep: { findMany: vi.fn().mockResolvedValue(input.steps ?? [step]) },
    agentEvent: { findMany: vi.fn().mockResolvedValue(input.events ?? [receiptEvent()]) },
    agentOutbox: { findMany: vi.fn().mockResolvedValue(input.contexts ?? [contextRow()]) },
  }
  return { tx: tx as unknown as Prisma.TransactionClient, ...tx }
}

describe("unknown provider result Session projection proof", () => {
  it("requires one exact failed Step, private terminal receipt and original context binding", async () => {
    const fake = fixture()
    await expect(readProviderResultUnknownTurnIds(fake.tx, { userId: scope.userId, sessionId: scope.sessionId,
      targets: [{ turnId: scope.turnId, rootTaskId: scope.rootTaskId, leaseVersion: 7 }] })).resolves.toEqual(new Set([scope.turnId]))
    expect(fake.agentEvent.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { OR: [{ sessionId: scope.sessionId, turnId: scope.turnId, taskId: scope.rootTaskId }],
        type: "agent.plan.provider_result_unknown_receipt" }, take: 3,
    }))
    expect(fake.agentOutbox.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 3 }))
  })

  it("allows a later recovery lease to terminalize an earlier agenda binding", async () => {
    const fake = fixture({
      events: [receiptEvent({ payload: { terminalOwnerId: "recovery-worker" } })],
      contexts: [contextRow({ payload: { ownerId: "agenda-worker", leaseVersion: 6 } })],
    })
    await expect(readProviderResultUnknownTurnIds(fake.tx, { userId: scope.userId, sessionId: scope.sessionId,
      targets: [{ turnId: scope.turnId, rootTaskId: scope.rootTaskId, leaseVersion: 7 }] })).resolves.toEqual(new Set([scope.turnId]))
  })

  it("requires matching owners when context and terminal share one lease", async () => {
    const differentOwner = fixture({
      events: [receiptEvent({ payload: { terminalOwnerId: "recovery-worker", terminalLeaseVersion: 7 } })],
      contexts: [contextRow({ payload: { ownerId: "agenda-worker", leaseVersion: 7 } })],
    })
    const sameOwner = fixture({
      events: [receiptEvent({ payload: { terminalOwnerId: "recovery-worker", terminalLeaseVersion: 7 } })],
      contexts: [contextRow({ payload: { ownerId: "recovery-worker", leaseVersion: 7 } })],
    })
    const args = { userId: scope.userId, sessionId: scope.sessionId,
      targets: [{ turnId: scope.turnId, rootTaskId: scope.rootTaskId, leaseVersion: 7 }] }
    await expect(readProviderResultUnknownTurnIds(differentOwner.tx, args)).resolves.toEqual(new Set())
    await expect(readProviderResultUnknownTurnIds(sameOwner.tx, args)).resolves.toEqual(new Set([scope.turnId]))
  })

  it.each([
    ["duplicate Step", { steps: [step, { ...step, id: "duplicate-step" }] }],
    ["incomplete Step", { steps: [{ ...step, completedAt: null }] }],
    ["foreign receipt", { events: [receiptEvent({ event: { sessionId: "foreign-session" } })] }],
    ["wrong receipt cause", { events: [receiptEvent({ event: { causationId: "other-event" } })] }],
    ["malformed receipt", { events: [receiptEvent({ payload: { usage: "zero" } })] }],
    ["missing context binding", { contexts: [] }],
    ["context digest drift", { contexts: [contextRow({ payload: { digest: "b".repeat(64) } })] }],
    ["context owner missing", { contexts: [contextRow({ payload: { ownerId: "" } })] }],
    ["context already published", { contexts: [contextRow({ row: { publishedAt: new Date() } })] }],
    ["duplicate context identity", { contexts: [contextRow(), contextRow({ row: { id: "different-context-row" } })] }],
  ])("fails closed for %s", async (_label, input) => {
    const fake = fixture(input)
    await expect(readProviderResultUnknownTurnIds(fake.tx, { userId: scope.userId, sessionId: scope.sessionId,
      targets: [{ turnId: scope.turnId, rootTaskId: scope.rootTaskId, leaseVersion: 7 }] })).resolves.toEqual(new Set())
  })

  it("does not query when there is no candidate and rejects duplicate target scopes", async () => {
    const fake = fixture()
    const args = { userId: scope.userId, sessionId: scope.sessionId,
      targets: [{ turnId: scope.turnId, rootTaskId: scope.rootTaskId, leaseVersion: 7 }] }
    await expect(readProviderResultUnknownTurnIds(fake.tx, { ...args, targets: [] })).resolves.toEqual(new Set())
    await expect(readProviderResultUnknownTurnIds(fake.tx, { ...args, targets: [...args.targets, ...args.targets] })).resolves.toEqual(new Set())
    expect(fake.agentStep.findMany).not.toHaveBeenCalled()
  })

  it("rejects receipt lease drift and non-first or measured Steps", async () => {
    const args = { userId: scope.userId, sessionId: scope.sessionId,
      targets: [{ turnId: scope.turnId, rootTaskId: scope.rootTaskId, leaseVersion: 7 }] }
    const nonFirst = fixture({ steps: [{ ...step, attempt: 2 }] })
    await expect(readProviderResultUnknownTurnIds(nonFirst.tx, args)).resolves.toEqual(new Set())
    const measured = fixture({ steps: [{ ...step, providerResponseId: "response-1" }] })
    await expect(readProviderResultUnknownTurnIds(measured.tx, args)).resolves.toEqual(new Set())
    const leaseDrift = fixture({ events: [receiptEvent({ payload: { terminalLeaseVersion: 8 } })] })
    await expect(readProviderResultUnknownTurnIds(leaseDrift.tx, args)).resolves.toEqual(new Set())
  })

  it("rejects a context binding from a lease newer than the terminal lease", async () => {
    const fake = fixture({ contexts: [contextRow({ payload: { leaseVersion: 8 } })] })
    await expect(readProviderResultUnknownTurnIds(fake.tx, { userId: scope.userId, sessionId: scope.sessionId,
      targets: [{ turnId: scope.turnId, rootTaskId: scope.rootTaskId, leaseVersion: 7 }] })).resolves.toEqual(new Set())
  })
})
