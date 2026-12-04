import { createHmac } from "node:crypto"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import { describe, expect, it, vi } from "vitest"
import { prepareOrphanModelStartWitness } from "./turn-orphan-model-start-binding.js"
import "./turn-ordinary-objective-agenda-admission.js"
import { installCanonicalEffectSql, type CanonicalEffectSqlScope } from "./turn-orphan-model-effect-canonical-sql.pg.fixture.js"

const scope: CanonicalEffectSqlScope = { schema: "oef_test", ownerRole: "owner_test", workerRole: "worker_test",
  userId: "user", sessionId: "session", turnId: "turn", rootTaskId: "root" }
function fixture(namespace = "public") {
  const query = vi.fn(async (sql: string) => sql.includes("FROM pg_extension") ? { rows: [{ namespace }] } : { rows: [] })
  return { query, client: { query } as never }
}

describe("canonical effect SQL fixture", () => {
  it("locks real rows, binds signed bytes and INSERT witness, and grants only narrow transitions", async () => {
    const f = fixture(); await installCanonicalEffectSql(f.client, scope)
    const sql = f.query.mock.calls.map(([text]) => text).join("\n")
    for (const table of ["agent_sessions", "agent_turns", "sub_agent_tasks", "agent_steps", "agent_events", "agent_outbox"])
      expect(sql).toContain(`public."${table}"`)
    expect(sql).toContain(`"public".hmac`)
    expect(sql).toContain(`convert_to('applymate.orphan-model-start-binding.v1:mac','UTF8') || decode('00','hex') || $10`)
    expect(sql).toContain("jsonb_object_keys(outbox_row.\"payload\")")
    expect(sql).toContain("compact IS DISTINCT FROM jsonb_build_array")
    for (const parameter of ["$5", "$6", "$7"]) {
      expect(sql).toContain(`${parameter} IS NULL OR char_length(${parameter}) NOT BETWEEN 1 AND 256`)
      expect(sql).toContain(`(${parameter} COLLATE "C") !~ '^[A-Za-z0-9._:-]+$'`)
    }
    expect(sql).not.toContain("{1,256}")
    expect(sql).toContain("e.\"actor\"='orchestrator'")
    expect(sql).toContain("event_id=$6 AND xid=pg_current_xact_id()::text")
    expect(sql).toContain('FROM "oef_test"."outbox_witness" WHERE outbox_id=actual_outbox_id')
    expect(sql).toContain("AND xid=pg_current_xact_id()::text FOR SHARE")
    expect(sql).toContain("SELECT o.\"id\" INTO STRICT actual_outbox_id")
    expect(sql).toContain("RAISE EXCEPTION 'canonical_effect_registration_fenced'")
    expect(sql).toContain("RAISE EXCEPTION 'canonical_effect_close_fenced'")
    expect(sql).not.toContain("xmin")
    expect(sql).toContain("state='eligible'")
    expect(sql).toContain("state='effect_seen'")
    expect(sql).toContain('REVOKE ALL ON FUNCTION "oef_test"."validate"')
    expect(sql).toContain('GRANT EXECUTE ON FUNCTION "oef_test"."register"')
    expect(sql).not.toContain('GRANT EXECUTE ON FUNCTION "oef_test"."validate"')
  })
  it("matches Worker compact signed bytes and Node HMAC without executing PostgreSQL", async () => {
    const secret = "synthetic-test-secret", startedAt = new Date("2026-12-01T10:00:00.000Z")
    const event = { owner: { kind: "turn" as const, userId: "user", sessionId: "session", turnId: "turn",
      rootTaskId: "root", taskId: "root", ownerId: "worker", leaseVersion: 4, leaseExpiresAt: new Date("2026-12-01T10:01:00.000Z") },
      id: "model-start", type: "model.started", itemId: null, correlationId: "step", causationId: "agenda",
      idempotencyKey: "turn:turn:event:model-started:step", payload: { taskId: "root", provider: "fixture", model: "fixture" } }
    let payload: Record<string, unknown> | undefined, locator: string | undefined, idempotencyKey: string | undefined
    const query = vi.fn(async (sql: string, values?: unknown[]) => {
      if (sql.startsWith("INSERT")) { locator = String(values?.[0]); idempotencyKey = String(values?.[3]); payload = JSON.parse(String(values?.[4])) as Record<string, unknown>; return { rows: [], rowCount: 1 } }
      return { rows: [{ source: "user", executionMode: "canonical_task_graph", rootTaskId: "root", eventExists: false,
        leaseStartedAt: startedAt, input: { goal: "Find work", clientMessageId: "start",
          content: [{ type: "text", text: "Find work" }], intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } }], rowCount: 1 }
    })
    vi.stubEnv("AGENT_WORKER_SECRET", secret)
    try {
      const record = await prepareOrphanModelStartWitness({ query } as never, event)
      expect(record).toBeTypeOf("function")
      await record!(event.id)
      const fields = ["schemaVersion", "userId", "sessionId", "turnId", "rootTaskId", "rootAttempt", "stepId",
        "modelStartedEventId", "leaseOwnerId", "leaseVersion", "leaseStartedAt"] as const
      expect(Object.keys(payload!).sort()).toEqual([...fields, "mac"].sort())
      expect(fields.every(key => typeof payload![key] === "number" || (typeof payload![key] === "string" && String(payload![key]).trim().length > 0))).toBe(true)
      const bytes = Buffer.from(JSON.stringify(fields.map(key => payload![key])), "utf8")
      const mac = createHmac("sha256", secret).update(Buffer.concat([
        Buffer.from("applymate.orphan-model-start-binding.v1:mac", "utf8"), Buffer.from([0]), bytes,
      ])).digest("hex")
      expect(payload!.mac).toBe(mac)
      const identity = [payload!.userId, payload!.sessionId, payload!.turnId, payload!.rootTaskId, payload!.stepId, payload!.leaseVersion]
      const compactIdentity = `[${identity.map(value => JSON.stringify(value)).join(",")}]`
      expect(compactIdentity).toBe(JSON.stringify(identity))
      const identityHash = createHmac("sha256", secret).update(Buffer.concat([
        Buffer.from("applymate.orphan-model-start-binding.v1:identity", "utf8"), Buffer.from([0]), Buffer.from(compactIdentity, "utf8"),
      ])).digest("hex")
      expect(locator).toBe(`agent-orphan-model-start-${identityHash}`)
      expect(idempotencyKey).toBe(`orphan-model-start:${identityHash}`)
    } finally { vi.unstubAllEnvs() }
  })
  it("rejects unsafe identifier and unavailable pgcrypto before installing functions", async () => {
    const f = fixture()
    await expect(installCanonicalEffectSql(f.client, { ...scope, schema: 'bad;drop' })).rejects.toThrow("identifier_invalid")
    expect(f.query).not.toHaveBeenCalled()
    const missing = { query: vi.fn(async () => ({ rows: [] })) }
    await expect(installCanonicalEffectSql(missing as never, scope)).rejects.toThrow("pgcrypto_unavailable")
    expect(missing.query).toHaveBeenCalledOnce()
  })
})
