import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { canonicalEffectAuthorityNames, createCanonicalEffectAuthorityFixture } from "./turn-orphan-model-effect-canonical.pg.fixture.js"

const dependencies = vi.hoisted(() => ({ install: vi.fn(async () => undefined) }))
vi.mock("./turn-orphan-model-effect-canonical-sql.pg.fixture.js", () => ({ installCanonicalEffectSql: dependencies.install }))
const fixedUrl = "postgresql://postgres:postgres@127.0.0.1:5432/applymate_agent_brain_ci"
const scope = { userId: "oefc-abc-user", sessionId: "oefc-abc-session", turnId: "oefc-abc-turn", rootTaskId: "oefc-abc-root", secret: "a".repeat(64) }
function client() {
  const calls: Array<{ sql: string; args: unknown }> = []
  return { calls, query: vi.fn(async (sql: string, args?: unknown) => { calls.push({ sql, args }); return { rows: [], command: sql } }) }
}
describe("disposable canonical effect authority fixture", () => {
  beforeEach(() => {
    vi.stubEnv("AGENT_RUNTIME_PG_TEST_URL", fixedUrl); vi.stubEnv("DATABASE_URL", fixedUrl)
    vi.stubEnv("AGENT_RUNTIME_PG_TEST_DISPOSABLE", "true"); vi.stubEnv("AGENT_RUNTIME_PG_TEST_REQUIRED", "true")
    dependencies.install.mockClear()
  })
  afterEach(() => vi.unstubAllEnvs())
  it("rejects unsafe identifiers, non-synthetic scope, and unsafe database before SQL", async () => {
    const db = client()
    expect(() => canonicalEffectAuthorityNames('x";DROP')).toThrow("suffix_invalid")
    await expect(createCanonicalEffectAuthorityFixture(db as never, "abc", { ...scope, userId: "real-user" })).rejects.toThrow("scope_invalid")
    await expect(createCanonicalEffectAuthorityFixture(db as never, "abc", { ...scope, secret: "short" })).rejects.toThrow("scope_invalid")
    await expect(createCanonicalEffectAuthorityFixture(db as never, "abc", { ...scope, turnId: scope.sessionId })).rejects.toThrow("scope_invalid")
    await expect(createCanonicalEffectAuthorityFixture(db as never, "abc", { ...scope, turnId: "oefc-abc-" })).rejects.toThrow("scope_invalid")
    for (const suffix of ['"x', "\\x", "é", "space x", "\n"]) {
      await expect(createCanonicalEffectAuthorityFixture(db as never, "abc", { ...scope, turnId: `oefc-abc-${suffix}` })).rejects.toThrow("scope_invalid")
    }
    vi.stubEnv("DATABASE_URL", "postgresql://example.invalid/anything")
    await expect(createCanonicalEffectAuthorityFixture(db as never, "abc", scope)).rejects.toThrow("requires_disposable_database")
    expect(db.query).not.toHaveBeenCalled()
  })
  it("creates fixed-scope insert-only witness and private authority inside an acknowledged transaction", async () => {
    const db = client(), value = await createCanonicalEffectAuthorityFixture(db as never, "abc", scope)
    const ddl = db.calls.map(x => x.sql).join("\n")
    expect(value).toMatchObject({ schema: "oefc_abc", ownerRole: "oefco_abc", workerRole: "oefcw_abc", webRole: "oefca_abc" })
    expect(db.calls[0]?.sql).toBe("BEGIN"); expect(db.calls.at(-1)?.sql).toBe("COMMIT")
    expect(ddl).toContain('AFTER INSERT ON public."agent_events"')
    expect(ddl).toContain('pg_current_xact_id()::text')
    expect(ddl).toContain('AFTER INSERT ON public."agent_outbox"')
    expect(ddl).toContain("NEW.\"topic\"='agent.turn.orphan_model_start'")
    expect(ddl).toContain('count(*)=12 FROM jsonb_object_keys')
    expect(ddl).toContain(`NEW."type"='model.started' AND NEW."actor"='orchestrator' AND NEW."itemId" IS NULL`)
    expect(ddl).toContain('NEW."idempotencyKey" = \'turn:\' || NEW."turnId" || \':event:model-started:\' || NEW."correlationId"')
    expect(ddl).toContain('session."userId"=cfg.user_id'); expect(ddl).toContain('NEW."taskId"=cfg.root_id')
    expect(ddl).toContain('REVOKE ALL ON ALL TABLES IN SCHEMA'); expect(ddl).toContain('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA')
    expect(ddl).toContain('GRANT EXECUTE ON FUNCTION'); expect(ddl).not.toContain('xmin')
    expect(ddl).not.toContain(scope.secret); expect(ddl).not.toContain(scope.userId)
    expect(db.calls.filter(x => Array.isArray(x.args) && x.args.includes(scope.secret))).toHaveLength(1)
    expect(dependencies.install).toHaveBeenCalledWith(db, expect.objectContaining({ schema: value.schema, userId: scope.userId }))
    const cleanup = client(); await value.dispose(cleanup as never)
    expect(cleanup.calls[0]?.sql).toBe("BEGIN"); expect(cleanup.calls[1]?.sql).toContain('DROP TRIGGER "oefct_abc" ON public."agent_events"')
    expect(cleanup.calls[2]?.sql).toContain('DROP TRIGGER "oefcoxt_abc" ON public."agent_outbox"')
    expect(cleanup.calls.some(call => call.sql === 'DROP SCHEMA "oefc_abc" CASCADE')).toBe(true)
    for (const role of ['"oefca_abc"', '"oefcw_abc"', '"oefco_abc"']) {
      expect(cleanup.calls.some(call => call.sql === `DROP OWNED BY ${role}`)).toBe(true)
      expect(cleanup.calls.some(call => call.sql === `DROP ROLE ${role}`)).toBe(true)
    }
    expect(cleanup.calls.at(-1)?.sql).toBe("COMMIT")
  })
  it("rolls back setup failures and fails closed on an unconfirmed COMMIT", async () => {
    const fail = client(); fail.query.mockImplementation(async (sql: string) => {
      fail.calls.push({ sql, args: undefined }); if (sql.startsWith("CREATE TABLE")) throw new Error("fixture_failed")
      return { rows: [], command: sql }
    })
    await expect(createCanonicalEffectAuthorityFixture(fail as never, "abc", scope)).rejects.toThrow("fixture_failed")
    expect(fail.calls.at(-1)?.sql).toBe("ROLLBACK")
    const ambiguous = client(); ambiguous.query.mockImplementation(async (sql: string) => {
      ambiguous.calls.push({ sql, args: undefined }); return { rows: [], command: sql === "COMMIT" ? "ROLLBACK" : sql }
    })
    await expect(createCanonicalEffectAuthorityFixture(ambiguous as never, "abc", scope)).rejects.toThrow("commit_unconfirmed")
    expect(ambiguous.calls.at(-1)?.sql).toBe("COMMIT")
  })
})
