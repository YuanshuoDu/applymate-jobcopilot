import { describe, expect, it, vi } from "vitest"
import { createOrphanEffectAuthorityFixture, orphanEffectAuthorityNames } from "./turn-orphan-model-effect-authority.pg.fixture.js"

describe("disposable effect authority fixture construction", () => {
  it("rejects unsafe identifiers and tokens before any SQL", async () => {
    const client = { query: vi.fn() }
    expect(() => orphanEffectAuthorityNames('x";drop')).toThrow("effect_fixture_suffix_invalid")
    await expect(createOrphanEffectAuthorityFixture(client as never, "safe", "private"))
      .rejects.toThrow("effect_fixture_token_invalid")
    expect(client.query).not.toHaveBeenCalled()
  })

  it("creates isolated owner-only proof and fixed-path one-way routines in a transaction", async () => {
    const calls: Array<{ sql: string; args: unknown }> = []
    const client = { query: vi.fn(async (sql: string, args?: unknown) => { calls.push({ sql, args }); return { rows: [], command: sql } }) }
    const secret = "a".repeat(64)
    const fixture = await createOrphanEffectAuthorityFixture(client as never, "abc123", secret)
    const ddl = calls.map(call => call.sql).join("\n")
    expect(calls[0]?.sql).toBe("BEGIN")
    expect(calls.at(-1)?.sql).toBe("COMMIT")
    expect(fixture.schema).toBe('"oef_abc123"')
    expect(fixture.table).toBe('"oef_abc123"."proof"')
    expect(fixture.origin).toBe('"oef_abc123"."origin"')
    expect(fixture.events).toBe('"oef_abc123"."events"')
    expect(ddl).toContain("SECURITY DEFINER SET search_path = pg_catalog, \"oef_abc123\"")
    expect(ddl).toContain("REVOKE ALL ON ALL TABLES IN SCHEMA")
    expect(ddl).toContain("REVOKE ALL ON ALL FUNCTIONS IN SCHEMA")
    expect(ddl).toContain("BEFORE INSERT OR UPDATE OR DELETE")
    expect(ddl).toContain("clock_timestamp()")
    expect(ddl).toContain("state='effect_seen'")
    expect(ddl).toContain("state='reclaimed'")
    expect(ddl).toContain('FROM "oef_abc123"."origin" AS origin')
    expect(ddl).toContain("proof_token text NOT NULL UNIQUE CHECK(proof_token ~ '^[0-9a-f]{64}$')")
    expect(ddl.match(/origin\.proof_token=\$1/g)).toHaveLength(2)
    expect(ddl).toContain("origin.proof_token=$8")
    expect(ddl.match(/FROM "oef_abc123"\."events" AS event WHERE/g)).toHaveLength(2)
    expect(ddl.match(/event\.root_attempt,event\.lease_owner,event\.lease_version,event\.lease_started_at/g)).toHaveLength(2)
    expect(ddl.match(/NOT "oef_abc123"\."token_ok"\(\$1\)/g)).toHaveLength(1)
    expect(ddl.indexOf('INSERT INTO "oef_abc123"."events"')).toBeLessThan(ddl.indexOf('INSERT INTO "oef_abc123"."start"'))
    expect(ddl.indexOf('INSERT INTO "oef_abc123"."start"')).toBeLessThan(ddl.indexOf('INSERT INTO "oef_abc123"."proof"'))
    expect(ddl).not.toContain(secret)
    expect(calls.filter(call => Array.isArray(call.args) && call.args.includes(secret))).toHaveLength(1)
    const cleanup = { query: vi.fn(async (_sql: string) => ({ rows: [] })) }
    await fixture.dispose(cleanup as never)
    expect(cleanup.query).toHaveBeenCalledTimes(4)
    expect(cleanup.query.mock.calls[0]?.[0]).toContain("DROP SCHEMA")
  })

  it("rolls back a partial creation without hiding the failure", async () => {
    const calls: string[] = []
    const client = { query: vi.fn(async (sql: string) => {
      calls.push(sql)
      if (sql.startsWith("CREATE TABLE")) throw new Error("fixture_create_failed")
      return { rows: [] }
    }) }
    await expect(createOrphanEffectAuthorityFixture(client as never, "abc", "a".repeat(64))).rejects.toThrow("fixture_create_failed")
    expect(calls.at(-1)).toBe("ROLLBACK")
    expect(calls).not.toContain("COMMIT")
  })

  it("rejects a COMMIT that PostgreSQL reports as rolled back", async () => {
    const calls: string[] = []
    const client = { query: vi.fn(async (sql: string) => {
      calls.push(sql)
      return { rows: [], command: sql === "COMMIT" ? "ROLLBACK" : sql }
    }) }
    await expect(createOrphanEffectAuthorityFixture(client as never, "abc", "a".repeat(64)))
      .rejects.toThrow("effect_fixture_commit_unconfirmed")
    expect(calls.at(-1)).toBe("ROLLBACK")
  })
})
