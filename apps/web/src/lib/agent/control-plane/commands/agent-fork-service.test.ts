import { describe, expect, it, vi } from "vitest"
import type { PrismaClient } from "@prisma/client"

import { AgentForkService } from "./agent-fork-service"
import { agentForkTurnSelect } from "../store/turn-select"

describe("AgentForkService Turn projection", () => {
  it("loads only the historical Turn fields copied into a fork", async () => {
    const completedAt = new Date("2026-10-01T00:00:00.000Z")
    const source = {
      id: "source-session", userId: "owner", goal: "Goal", source: "user", memorySummary: null,
      searchFootprintMemoryEnabledAtCreation: false, searchFootprintMemoryConsentVersionAtCreation: 1,
      turns: [{ id: "turn-1", source: "user", status: "completed", input: { goal: "Goal" }, finalResponse: "Done",
        error: null, modelProfileSnapshot: {}, inputTokens: 1, outputTokens: 2, estimatedCostUsd: 0,
        durationMs: 10, startedAt: completedAt, completedAt, createdAt: completedAt }],
      items: [], events: [], contextSnapshots: [],
    }
    const findFirst = vi.fn(async (args: { where: { id: string } }) => args.where.id === source.id ? source : null)
    const tx = {
      $queryRaw: vi.fn(async () => [{ id: source.id }]),
      user: { findUnique: vi.fn(async () => ({ agentSearchFootprintMemoryEnabled: true, agentSearchFootprintMemoryConsentVersion: 8 })) },
      agentSession: { findFirst, create: vi.fn(async () => ({})), update: vi.fn(async () => ({})) },
      agentEvent: { findFirst: vi.fn(async () => null), create: vi.fn(async () => ({})) },
      agentTurn: { createMany: vi.fn(async () => ({ count: 1 })) },
      agentItem: { createMany: vi.fn(async () => ({ count: 0 })) },
    }
    const db = { $transaction: vi.fn(async (work: (value: typeof tx) => Promise<unknown>) => work(tx)) } as unknown as PrismaClient

    const result = await new AgentForkService(db).fork({
      sessionId: source.id, userId: source.userId, clientMessageId: "fork-request", source: "user", lastTurnId: "turn-1",
    })

    expect(result.disposition).toBe("forked")
    expect(tx.agentSession.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      searchFootprintMemoryEnabledAtCreation: true, searchFootprintMemoryConsentVersionAtCreation: 8,
    }) })
    const sourceRead = findFirst.mock.calls[1]?.[0] as unknown as { select: { turns: { select: unknown } } }
    expect(sourceRead.select.turns.select).toEqual(agentForkTurnSelect)
    expect(Object.keys(agentForkTurnSelect)).not.toContain("nativeSemanticProgressMode")
  })

  it("excludes private issuance and memory while keeping visible question and session history", async () => {
    const at = new Date("2026-10-01T00:00:00.000Z")
    const questionId = "a".repeat(64), questionItemId = `agent-wait:question:${questionId}`, toolCallId = "location-call"
    const questionContent = {
      waitKind: "question", questionId, toolCallId, stage: "user_input", question: "Which location should the Analyst focus on?",
      options: [{ label: "berlin", value: `objective-location:v1_${"b".repeat(64)}` }, { label: "dublin", value: `objective-location:v1_${"d".repeat(64)}` }],
      answer: `objective-location:v1_${"d".repeat(64)}`, answerAvailable: true, answeredAt: at.toISOString(),
    }
    const answerPayload = { waitKind: "question", waitId: questionId, itemId: questionItemId, turnId: "turn-1",
      toolCallId, status: "answered", nextTurnRevision: 7, answerAvailable: true }
    const source = {
      id: "source-session", userId: "owner", goal: "Goal", source: "user", memorySummary: null,
      turns: [{ id: "turn-1", source: "user", status: "completed", input: { goal: "Goal" }, finalResponse: "Done",
        error: null, modelProfileSnapshot: {}, inputTokens: 1, outputTokens: 2, estimatedCostUsd: 0,
        durationMs: 10, startedAt: at, completedAt: at, createdAt: at }],
      items: [
        { id: "visible-item", turnId: "turn-1", type: "user_message", status: "completed", phase: "input", revision: 1,
          content: { parts: [{ type: "text", text: "Visible user history" }] }, startedAt: at, completedAt: at, createdAt: at },
        { id: questionItemId, turnId: "turn-1", type: "question", status: "completed", phase: "commentary", revision: 1,
          content: questionContent, startedAt: at, completedAt: at, createdAt: at },
      ],
      events: [
        { id: "snapshot-event", sessionId: "source-session", turnId: "turn-1", itemId: null, taskId: "root-1", sequence: BigInt(1),
          type: "agent.plan.discovery_persona_snapshot", actor: "worker", correlationId: "turn-1", causationId: null,
          idempotencyKey: "discovery-persona-snapshot:source-session:v1",
          payload: { projection: { facts: [{ factId: "fact-1", value: "PRIVATE_DISCOVERY_FACT_VALUE" }] } } },
        { id: "overflow-event", sessionId: "source-session", turnId: "turn-1", itemId: null, taskId: "root-1", sequence: BigInt(2),
          type: "agent.plan.discovery_persona_overflow", actor: "worker", correlationId: "turn-1", causationId: null,
          idempotencyKey: "discovery-persona-overflow:source-session:turn-1:v1",
          payload: { observedFactCount: 33, rawValue: "PRIVATE_OVERFLOW_VALUE" } },
        { id: "history-authorization-event", sessionId: "source-session", turnId: "turn-1", itemId: null, taskId: "root-1", sequence: BigInt(3),
          type: "agent.plan.root_task_history_session_authorization", actor: "worker", correlationId: "turn-1", causationId: null,
          idempotencyKey: "root-task-history-authorization:source-session:v1",
          payload: { consentVersion: 12, enabled: true, snapshotKey: "PRIVATE_HISTORY_AUTHORIZATION_KEY" } },
        { id: "history-snapshot-event", sessionId: "source-session", turnId: "turn-1", itemId: null, taskId: "root-1", sequence: BigInt(4),
          type: "agent.plan.root_task_history_memory_snapshot", actor: "worker", correlationId: "turn-1", causationId: null,
          idempotencyKey: "root-task-history-snapshot:source-session:v1",
          payload: { id: "root-task-history", value: "PRIVATE_ROOT_TASK_HISTORY_EVENT" } },
        { id: "search-footprint-snapshot-event", sessionId: "source-session", turnId: "turn-1", itemId: null, taskId: "root-1", sequence: BigInt(5),
          type: "agent.plan.root_task_history_search_footprint_snapshot", actor: "worker", correlationId: "turn-1", causationId: null,
          idempotencyKey: "root-task-history-search-footprint-snapshot:source-session:v1",
          payload: { schemaVersion: "agent-harness.v2.root-task-history-search-footprint-snapshot.v1", searchFootprints: {
            roles: ["PRIVATE_SEARCH_FOOTPRINT_EVENT_ROLE"], locations: ["PRIVATE_SEARCH_FOOTPRINT_EVENT_LOCATION"], atsSources: ["PRIVATE_SEARCH_FOOTPRINT_EVENT_SOURCE"],
          } } },
        { id: "turn-start-event", sessionId: "source-session", turnId: "turn-1", itemId: null, taskId: "root-1", sequence: BigInt(6),
          type: "turn.started", actor: "orchestrator", correlationId: "turn-1", causationId: null,
          idempotencyKey: "turn:turn-1:event:turn-started", payload: { taskId: "root-1", rootTaskId: "root-1" } },
        { id: "history-chronology-event", sessionId: "source-session", turnId: "turn-1", itemId: null, taskId: "root-1", sequence: BigInt(7),
          type: "agent.plan.root_task_history_chronology_witness", actor: "orchestrator", correlationId: "root-1", causationId: "turn-start-event",
          idempotencyKey: "root-task-history-chronology-witness:turn_start:turn-start-event:v1",
          payload: { schemaVersion: "agent-harness.v2.root-task-history-chronology-witness.v1", boundary: "turn_start", boundaryEventId: "turn-start-event", xid8: "90000000000000001" } },
        { id: "visible-event", sessionId: "source-session", turnId: "turn-1", itemId: "visible-item", taskId: null, sequence: BigInt(8),
          type: "item.completed", actor: "worker", correlationId: "turn-1", causationId: null,
          idempotencyKey: "visible-item:completed", payload: { status: "completed" } },
        { id: "location-issuance-event", sessionId: "source-session", turnId: "turn-1", itemId: null, taskId: "root-1", sequence: BigInt(9),
          type: "agent.plan.objective_location_question", actor: "orchestrator", correlationId: "turn-1", causationId: null,
          idempotencyKey: `turn:turn-1:event:objective-location-question:${questionId}`,
          payload: { questionItemId, waitId: questionId, objectiveScopeDigest: "PRIVATE_OBJECTIVE_SCOPE_DIGEST" } },
        { id: "question-started", sessionId: "source-session", turnId: "turn-1", itemId: questionItemId, taskId: "root-1", sequence: BigInt(10),
          type: "item.started", actor: "orchestrator", correlationId: questionItemId, causationId: questionId,
          idempotencyKey: `agent-wait:${questionItemId}:started`, payload: { itemId: questionItemId, waitKind: "question", questionId, toolCallId } },
        { id: "question-answered", sessionId: "source-session", turnId: "turn-1", itemId: questionItemId, taskId: null, sequence: BigInt(11),
          type: "question.answered", actor: "user", correlationId: questionId, causationId: questionItemId,
          idempotencyKey: "question-answer:location", payload: answerPayload },
        { id: "objective-planning-snapshot-event", sessionId: "source-session", turnId: "turn-1", itemId: null, taskId: "root-1", sequence: BigInt(12),
          type: "agent.plan.objective_planning_persona_snapshot", actor: "orchestrator", correlationId: "root-1", causationId: null,
          idempotencyKey: "objective-planning-persona-snapshot:source-session:v1",
          payload: { schemaVersion: "applymate.objective-planning-persona.v1", status: "accepted", purpose: "objective_planning",
            projection: { facts: [{ factId: "private-fact", value: "PRIVATE_OBJECTIVE_PLANNING_FACT_VALUE" }] },
            instructionOrigins: { schemaVersion: "applymate.objective-planning-persona-origins.v1", digest: "PRIVATE_OBJECTIVE_ORIGIN_DIGEST",
              entries: [{ factId: "private-instruction-fact", selector: { sourceKind: "agent_input", sourceId: "PRIVATE_OBJECTIVE_ORIGIN_SELECTOR" },
                sourceSessionId: "PRIVATE_OBJECTIVE_ORIGIN_SESSION", sourceTurnId: "PRIVATE_OBJECTIVE_ORIGIN_TURN", delivery: "follow_up", acceptedSequence: "15" }] } } },
        { id: "PRIVATE_OBJECTIVE_OVERFLOW_EVENT_ID", sessionId: "source-session", turnId: "turn-1", itemId: null, taskId: "root-1", sequence: BigInt(13),
          type: "agent.plan.objective_planning_persona_overflow", actor: "orchestrator", correlationId: "root-1", causationId: null,
          idempotencyKey: "objective-planning-persona-overflow:source-session:turn-1:v1",
          payload: { schemaVersion: "applymate.objective-planning-persona.v1", status: "overflow", reason: "fact_limit",
            observedFactCount: 33, rawValue: "PRIVATE_OBJECTIVE_OVERFLOW_SENTINEL" } },
        { id: "similar-objective-planning-event", sessionId: "source-session", turnId: "turn-1", itemId: null, taskId: "root-1", sequence: BigInt(14),
          type: "agent.plan.objective_planning_persona_snapshot.detail", actor: "orchestrator", correlationId: "root-1", causationId: null,
          idempotencyKey: "objective-planning-persona-snapshot-detail:source-session:v1",
          payload: { detail: "similar objective persona fork event remains visible" } },
      ],
      contextSnapshots: [{
        id: "history-context-snapshot", throughSequence: BigInt(5), schemaVersion: "agent-harness.context.v1",
        content: { context: { toolObservations: [
          { id: "root-task-history", content: { kind: "root_task_history", value: "PRIVATE_ROOT_TASK_HISTORY_SNAPSHOT" } },
          { id: "root-task-history-search-footprint", content: {
            kind: "root_task_history_search_footprint", historical: true, informationalOnly: true,
            advisoryOnly: true, notCurrentEvidence: true,
            roles: ["PRIVATE_SEARCH_FOOTPRINT_SNAPSHOT_ROLE"], locations: ["PRIVATE_SEARCH_FOOTPRINT_SNAPSHOT_LOCATION"],
            atsSources: ["PRIVATE_SEARCH_FOOTPRINT_SNAPSHOT_SOURCE"],
          } },
          { id: "same-session-observation", content: { value: "Visible same-session observation" } },
        ] } },
        summary: "Visible fork summary", inputTokens: 4, outputTokens: 2, estimatedCostUsd: 0, tokenAccounting: {},
      }],
    }
    const findFirst = vi.fn(async (args: { where: { id: string } }) => args.where.id === source.id ? source : null)
    const copiedEvents = vi.fn(async (_input: { data: Array<{ type: string; payload: unknown }> }) => ({ count: 1 }))
    const copiedItems = vi.fn(async (_input: { data: Array<{ content: unknown }> }) => ({ count: 1 }))
    const copiedSnapshot = vi.fn(async (_input: { data: { content: unknown } }) => ({}))
    const tx = {
      $queryRaw: vi.fn(async () => [{ id: source.id }]),
      agentSession: { findFirst, create: vi.fn(async () => ({})), update: vi.fn(async () => ({})) },
      agentEvent: { findFirst: vi.fn(async () => null), create: vi.fn(async () => ({})), createMany: copiedEvents },
      agentContextSnapshot: { create: copiedSnapshot },
      agentTurn: { createMany: vi.fn(async () => ({ count: 1 })) },
      agentItem: { createMany: copiedItems },
    }
    const db = { $transaction: vi.fn(async (work: (value: typeof tx) => Promise<unknown>) => work(tx)) } as unknown as PrismaClient

    const result = await new AgentForkService(db).fork({
      sessionId: source.id, userId: source.userId, clientMessageId: "privacy-fork", source: "user", lastTurnId: "turn-1",
    })

    expect(result.disposition).toBe("forked")
    const copied = copiedEvents.mock.calls[0]?.[0] as unknown as { data: Array<{ type: string; payload: unknown }> }
    expect(copied.data.map(event => event.type)).toEqual([
      "turn.started", "item.completed", "item.started", "question.answered", "agent.plan.objective_planning_persona_snapshot.detail",
    ])
    expect(copied.data.find(event => event.type === "question.answered")?.payload).toEqual(answerPayload)
    const visible = copiedItems.mock.calls[0]?.[0] as unknown as { data: Array<{ content: unknown }> }
    expect(JSON.stringify(visible.data)).toContain("Visible user history")
    expect(visible.data.map(item => item.content)).toContainEqual(questionContent)
    const serialized = JSON.stringify({ copied: copied.data.map(({ type, payload }) => ({ type, payload })), visible: visible.data })
    expect(serialized).not.toContain("PRIVATE_OBJECTIVE_SCOPE_DIGEST")
    expect(serialized).not.toContain("PRIVATE_OBJECTIVE_PLANNING_FACT_VALUE")
    expect(serialized).not.toContain("PRIVATE_OBJECTIVE_ORIGIN_DIGEST")
    expect(serialized).not.toContain("PRIVATE_OBJECTIVE_ORIGIN_SELECTOR")
    expect(serialized).not.toContain("PRIVATE_OBJECTIVE_ORIGIN_SESSION")
    expect(serialized).not.toContain("PRIVATE_OBJECTIVE_OVERFLOW_SENTINEL")
    expect(serialized).not.toContain("PRIVATE_OBJECTIVE_OVERFLOW_EVENT_ID")
    expect(serialized).toContain("similar objective persona fork event remains visible")
    expect(serialized).not.toContain("PRIVATE_DISCOVERY_FACT_VALUE")
    expect(serialized).not.toContain("PRIVATE_OVERFLOW_VALUE")
    expect(serialized).not.toContain("PRIVATE_HISTORY_AUTHORIZATION_KEY")
    expect(serialized).not.toContain("PRIVATE_ROOT_TASK_HISTORY_EVENT")
    expect(serialized).not.toContain("PRIVATE_SEARCH_FOOTPRINT_EVENT_ROLE")
    expect(serialized).not.toContain("PRIVATE_SEARCH_FOOTPRINT_EVENT_LOCATION")
    expect(serialized).not.toContain("PRIVATE_SEARCH_FOOTPRINT_EVENT_SOURCE")
    expect(serialized).not.toContain("agent.plan.root_task_history_search_footprint_snapshot")
    expect(serialized).not.toContain("agent.plan.root_task_history_session_authorization")
    expect(serialized).not.toContain("agent.plan.root_task_history_memory_snapshot")
    expect(serialized).not.toContain("agent.plan.root_task_history_chronology_witness")
    expect(serialized).not.toContain("90000000000000001")
    expect(serialized).not.toContain("history-chronology-event")

    expect(copiedSnapshot).toHaveBeenCalledOnce()
    const snapshotContent = copiedSnapshot.mock.calls[0]?.[0].data.content
    const snapshotText = JSON.stringify(snapshotContent)
    expect(snapshotText).not.toContain("root-task-history")
    expect(snapshotText).not.toContain("PRIVATE_ROOT_TASK_HISTORY_SNAPSHOT")
    expect(snapshotText).not.toContain("PRIVATE_SEARCH_FOOTPRINT_SNAPSHOT_ROLE")
    expect(snapshotText).not.toContain("PRIVATE_SEARCH_FOOTPRINT_SNAPSHOT_LOCATION")
    expect(snapshotText).not.toContain("PRIVATE_SEARCH_FOOTPRINT_SNAPSHOT_SOURCE")
    expect(snapshotText).toContain("Visible same-session observation")
  })
})
