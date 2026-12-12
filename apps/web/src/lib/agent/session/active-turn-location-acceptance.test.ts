import { describe, expect, it, vi } from "vitest"
import {
  OBJECTIVE_LOCATION_STEER_ACCEPTED_EVENT_TYPE, OBJECTIVE_LOCATION_STEER_SCHEMA_VERSION,
  formatObjectiveLocationSteerMessage,
} from "@jobcopilot/agent-protocol"
import { parseActiveTurnLocationAcceptance, readActiveTurnLocationAcceptances, type ActiveTurnLocationScope } from "./active-turn-location-acceptance"
import type { CommandTransaction } from "../control-plane/commands/transaction"

const scope: ActiveTurnLocationScope = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1" }
const inputId = "11111111-1111-4111-8111-111111111111"
const clientMessageId = "location-request-1"
const parts = [{ type: "text", text: formatObjectiveLocationSteerMessage(["dublin"]) }]

function acceptedFacts(patch: Record<string, unknown> = {}) {
  return {
    id: inputId, inputSessionId: scope.sessionId, inputTargetTurnId: scope.turnId, inputUserId: scope.userId,
    clientMessageId, delivery: "steer", status: "queued", inputContent: parts, acceptedSequence: BigInt(4),
    consumedByStepId: null, consumedAt: null, cancelledAt: null,
    acceptedEventId: "event-accepted-1", acceptedEventSessionId: scope.sessionId, acceptedEventTurnId: scope.turnId,
    acceptedEventSequence: BigInt(4), acceptedType: "input.accepted", acceptedActor: "user", acceptedEventTaskId: null,
    acceptedEventCorrelationId: scope.turnId, acceptedEventCausationId: null, acceptedItemId: "item-accepted-1",
    acceptedPayload: { clientMessageId, delivery: "steer", disposition: "steered", inputId, source: "user" },
    acceptedItemRowId: "item-accepted-1", acceptedItemSessionId: scope.sessionId, acceptedItemTurnId: scope.turnId,
    acceptedItemStepId: null, acceptedItemType: "user_message", acceptedItemTaskId: null, acceptedItemStatus: "completed",
    acceptedItemContent: { clientMessageId, disposition: "steered", parts, source: "user" },
    ...patch,
  }
}

function receipt(patch: Record<string, unknown> = {}) {
  return {
    id: "event-location-1", sessionId: scope.sessionId, turnId: scope.turnId, taskId: scope.rootTaskId,
    type: OBJECTIVE_LOCATION_STEER_ACCEPTED_EVENT_TYPE, actor: "user", correlationId: scope.turnId,
    causationId: "event-accepted-1", itemId: null, idempotencyKey: `agent-objective-locations:${clientMessageId}:4`, sequence: BigInt(6),
    payload: { schemaVersion: OBJECTIVE_LOCATION_STEER_SCHEMA_VERSION, acceptedInputSequence: 4, locations: ["dublin"] },
    ...patch,
  }
}

function sqlText(value: unknown): string {
  if (!value || typeof value !== "object" || !("sql" in value)) return ""
  const sql = (value as { sql?: unknown }).sql
  return typeof sql === "string" ? sql : ""
}

describe("active Turn location acceptance proof", () => {
  it("binds a canonical typed confirmation to its accepted user input and exact Turn Root", () => {
    expect(parseActiveTurnLocationAcceptance(receipt(), acceptedFacts(), scope)).toMatchObject({
      inputId, acceptedInputSequence: BigInt(4), receiptSequence: BigInt(6), locations: ["dublin"], consumed: false,
    })
  })

  it.each([
    ["ordinary prose", {}, { inputContent: [{ type: "text", text: "Please search near Dublin" }], acceptedItemContent: {
      clientMessageId, disposition: "steered", parts: [{ type: "text", text: "Please search near Dublin" }], source: "user",
    } }],
    ["foreign owner", {}, { inputUserId: "user-2" }],
    ["stale accepted-event causation", { causationId: "other-event" }, {}],
    ["noncanonical location spelling", { payload: { schemaVersion: OBJECTIVE_LOCATION_STEER_SCHEMA_VERSION, acceptedInputSequence: 4, locations: ["Dublin"] } }, {}],
    ["foreign Root", { taskId: "root-2" }, {}],
    ["wrong actor", { actor: "system" }, {}],
  ])("rejects %s as an adopted confirmation", (_name, eventPatch, factsPatch) => {
    expect(parseActiveTurnLocationAcceptance(receipt(eventPatch), acceptedFacts(factsPatch), scope)).toBeNull()
  })

  it("keeps accepted but unconsumed input pending and never treats it as applied", () => {
    expect(parseActiveTurnLocationAcceptance(receipt(), acceptedFacts({ status: "accepted" }), scope)?.consumed).toBe(false)
  })

  it("rejects a consumed input without its exact Root Step identity", () => {
    expect(parseActiveTurnLocationAcceptance(receipt(), acceptedFacts({
      status: "consumed", consumedByStepId: null, consumedAt: new Date(),
    }), scope)).toBeNull()
  })

  it.each([
    ["missing itemId", (() => { const { itemId: _itemId, ...row } = receipt(); return row })()],
    ["non-null itemId", receipt({ itemId: "unexpected-item" })],
  ])("rejects a location receipt with %s", (_name, event) => {
    expect(parseActiveTurnLocationAcceptance(event, acceptedFacts(), scope)).toBeNull()
  })

  it("selects and validates the persisted null itemId from SQL-shaped rows", async () => {
    const statements: unknown[] = []
    const event = receipt()
    const tx = {
      $queryRaw: vi.fn(async (query: unknown) => {
        statements.push(query)
        const sql = sqlText(query)
        if (sql.includes('SELECT event."causationId"')) return [{ causationId: "event-accepted-1", count: 1 }]
        if (sql.includes('FROM "agent_events" AS event')) {
          if (!sql.includes('event."itemId"')) {
            const { itemId: _itemId, ...selectedColumns } = event
            return [selectedColumns]
          }
          return [event]
        }
        if (sql.includes('FROM "agent_events" AS accepted_event')) return [acceptedFacts()]
        throw new Error("unexpected location acceptance query")
      }),
    } as unknown as CommandTransaction

    const result = await readActiveTurnLocationAcceptances(tx, scope)

    expect(sqlText(statements[0])).toContain('event."itemId"')
    expect(result).toMatchObject([{ locations: ["dublin"], acceptedInputSequence: BigInt(4), receiptSequence: BigInt(6) }])
  })
})
