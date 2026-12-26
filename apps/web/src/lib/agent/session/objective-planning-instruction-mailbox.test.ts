import { beforeEach, describe, expect, it, vi } from "vitest"
import { AGENT_STREAM_SCHEMA_VERSION } from "@jobcopilot/agent-protocol"

import { listObjectivePlanningMailboxSources, readObjectivePlanningMailboxSource } from "./objective-planning-instruction-mailbox"

const messageId = "123e4567-e89b-42d3-a456-426614174000", itemId = "123e4567-e89b-42d3-a456-426614174001"
const sessionId = "session-1", turnId = "turn-1", userId = "owner-1", rootTaskId = "task-root", taskId = "task-child"
const clientMessageId = "client-1", text = "Please verify the result", createdAt = new Date("2026-10-24T12:00:00.000Z")
const message = { id: messageId, sessionId, turnId, fromTaskId: null, toTaskId: taskId, kind: "human_follow_up",
  targetAttemptCount: 3, payload: { text }, idempotencyKey: `human-follow-up:${clientMessageId}`, createdAt }
const identity = { id: taskId, sessionId, turnId, rootTaskId, parentTaskId: rootTaskId, path: `/${rootTaskId}/${taskId}`, depth: 1,
  attemptCount: 3, turnIdFromTurn: turnId, turnSessionId: sessionId, turnUserId: userId, turnSource: "user",
  executionMode: "canonical_task_graph", turnRootTaskId: rootTaskId, rootId: rootTaskId, rootSessionId: sessionId,
  rootTurnId: turnId, rootRootTaskId: rootTaskId, rootParentTaskId: null, rootPath: `/${rootTaskId}`, rootDepth: 0,
  rootRole: "orchestrator", rootTaskType: "root" }
const lineage = [
  { id: rootTaskId, sessionId, turnId, rootTaskId, parentTaskId: null, path: `/${rootTaskId}`, depth: 0 },
  { id: taskId, sessionId, turnId, rootTaskId, parentTaskId: rootTaskId, path: `/${rootTaskId}/${taskId}`, depth: 1 },
]
const item = { id: itemId, sessionId, turnId, taskId, stepId: null, type: "user_message", status: "completed", phase: "commentary", revision: 0,
  content: { clientMessageId, source: "user", delivery: "follow_up", disposition: "queued_follow_up", targetAttemptCount: 3,
    parts: [{ type: "text", text }] } }
const eventItem = { schemaVersion: AGENT_STREAM_SCHEMA_VERSION, id: itemId, sessionId, turnId, stepId: null, taskId,
  type: "user_message", status: "completed", phase: "commentary", revision: 0, content: "[REDACTED]",
  startedAt: createdAt.toISOString(), completedAt: createdAt.toISOString(), createdAt: createdAt.toISOString(), updatedAt: createdAt.toISOString() }
const event = { sessionId, turnId, itemId, taskId, type: "input.accepted", actor: "user", correlationId: turnId, causationId: null,
  idempotencyKey: `agent-task-follow-up-accepted:${sessionId}:${clientMessageId}`, sequence: BigInt(9),
  payload: { messageId, clientMessageId, delivery: "follow_up", source: "user", disposition: "queued_follow_up",
    targetAttemptCount: 3, item: eventItem } }

type Options = {
  ownerRows?: readonly { id: string }[]; messages?: readonly unknown[]; identityRows?: readonly unknown[]; lineageRows?: readonly unknown[]
  events?: readonly unknown[]; items?: readonly unknown[]
}
function client(options: Options = {}) {
  const queries: string[] = []
  const tx = {
    $queryRaw: vi.fn(async (query: { sql?: string; strings?: readonly string[] }) => {
      const sql = query.sql ?? query.strings?.join("") ?? ""; queries.push(sql)
      if (sql.includes('FROM "agent_sessions"')) return options.ownerRows ?? [{ id: sessionId }]
      if (sql.includes("WITH RECURSIVE lineage")) return options.lineageRows ?? lineage
      return options.identityRows ?? [identity]
    }),
    agentMailboxMessage: { findMany: vi.fn().mockResolvedValue(options.messages ?? [message]) },
    agentEvent: { findMany: vi.fn().mockResolvedValue(options.events ?? [event]) },
    agentItem: { findMany: vi.fn().mockResolvedValue(options.items ?? [item]) },
  }
  return { tx, queries }
}
function db(tx: ReturnType<typeof client>["tx"]) { return tx as never }

describe("objective planning task mailbox source proof", () => {
  beforeEach(() => vi.clearAllMocks())

  it("returns the exact user-authored child follow-up after owner, lineage, item, and accepted-event proof", async () => {
    const { tx, queries } = client()
    await expect(readObjectivePlanningMailboxSource(db(tx), userId, sessionId, messageId)).resolves.toEqual({
      sourceKind: "task_mailbox", sourceId: messageId, sourceSessionId: sessionId, turnId, taskId, attempt: 3,
      delivery: "follow_up", text, acceptedSequence: "9", createdAt: createdAt.toISOString(),
    })
    expect(queries).toHaveLength(3)
    expect(queries[0]).toContain('FROM "agent_sessions"')
    expect(queries[0]).toContain('"userId"')
    expect(queries[0]).toContain("FOR UPDATE")
    expect(queries[1]).toContain("FOR UPDATE OF task, turn, root")
    expect(queries[2]).toContain("WITH RECURSIVE lineage")
    expect(tx.agentEvent.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { sessionId, idempotencyKey: event.idempotencyKey }, take: 2,
    }))
  })

  it("lists only verified task-targeted follow-ups within the owned session", async () => {
    const invalid = { ...message, id: "223e4567-e89b-42d3-a456-426614174002", kind: "assistant_message" }
    const { tx, queries } = client({ messages: [message, invalid] })
    await expect(listObjectivePlanningMailboxSources(db(tx), userId, sessionId)).resolves.toEqual([{
      sourceKind: "task_mailbox", sourceId: messageId, sourceSessionId: sessionId, turnId, taskId, attempt: 3,
      delivery: "follow_up", text, acceptedSequence: "9", createdAt: createdAt.toISOString(),
    }])
    expect(queries.every(sql => !sql.includes("FOR UPDATE"))).toBe(true)
    expect(tx.agentMailboxMessage.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { sessionId, fromTaskId: null, toTaskId: { not: null }, kind: "human_follow_up" }, take: 65,
    }))
  })

  it("keeps exact identity checks on a read-only historical snapshot without acquiring row locks", async () => {
    const { tx, queries } = client()
    await expect(readObjectivePlanningMailboxSource(db(tx), userId, sessionId, messageId,
      { historical: true, lockRows: false })).resolves.toMatchObject({ sourceKind: "task_mailbox", sourceId: messageId })
    expect(queries).toHaveLength(3)
    expect(queries.every(sql => !sql.includes("FOR UPDATE"))).toBe(true)
  })

  it.each([
    ["foreign owner session", { ownerRows: [] }],
    ["root-directed message", { messages: [{ ...message, toTaskId: null }] }],
    ["root task follow-up", { messages: [{ ...message, toTaskId: rootTaskId }],
      identityRows: [{ ...identity, id: rootTaskId, parentTaskId: null, path: `/${rootTaskId}`, depth: 0 }], lineageRows: [lineage[0]] }],
    ["task-authored message", { messages: [{ ...message, fromTaskId: "task-child" }] }],
    ["duplicate mailbox identity", { messages: [message, { ...message }] }],
    ["foreign or missing task lineage", { identityRows: [] }],
    ["different root", { identityRows: [{ ...identity, rootId: "other-root" }] }],
    ["foreign Turn owner", { identityRows: [{ ...identity, turnUserId: "other-owner" }] }],
    ["non-user Turn", { identityRows: [{ ...identity, turnSource: "automation" }] }],
    ["non-canonical Turn", { identityRows: [{ ...identity, executionMode: "legacy" }] }],
    ["task attempt beyond the current attempt", { messages: [{ ...message, targetAttemptCount: 4 }] }],
    ["wrong accepted-event task", { events: [{ ...event, taskId: "other-task" }] }],
    ["wrong accepted-event Turn", { events: [{ ...event, turnId: "other-turn" }] }],
    ["non-user accepted event", { events: [{ ...event, actor: "assistant" }] }],
    ["forged accepted-event idempotency key", { events: [{ ...event, idempotencyKey: "another-key" }] }],
    ["duplicate accepted events", { events: [event, { ...event, sequence: BigInt(10) }] }],
    ["missing accepted event", { events: [] }],
    ["mismatched event message and attempt", { events: [{ ...event, payload: { ...event.payload, messageId: "223e4567-e89b-42d3-a456-426614174002", targetAttemptCount: 2 } }] }],
    ["mismatched item identity", { items: [{ ...item, taskId: "other-task" }] }],
    ["mismatched item attempt", { items: [{ ...item, content: { ...item.content, targetAttemptCount: 2 } }] }],
    ["attachment-bearing item", { items: [{ ...item, content: { ...item.content, parts: [...item.content.parts, { type: "attachment", id: "file-1" }] } }] }],
    ["attachment-bearing mailbox payload", { messages: [{ ...message, payload: { text, attachmentId: "file-1" } }] }],
    ["broken ancestry order", { lineageRows: [lineage[1], lineage[0]] }],
  ] as const)("rejects %s without projecting a source", async (_label, options) => {
    const { tx } = client(options)
    await expect(readObjectivePlanningMailboxSource(db(tx), userId, sessionId, messageId)).resolves.toBeNull()
  })
})
