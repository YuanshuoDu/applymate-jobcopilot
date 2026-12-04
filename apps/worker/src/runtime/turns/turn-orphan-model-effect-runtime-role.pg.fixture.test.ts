import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { assertCanonicalRuntimeRole, installCanonicalRuntimeRole } from "./turn-orphan-model-effect-runtime-role.pg.fixture.js"
const url = "postgresql://postgres:postgres@127.0.0.1:5432/applymate_agent_brain_ci"
const scope = { workerRole: "oefcw_abc", ownerRole: "oefco_abc", userId: "oefc-abc-user", sessionId: "oefc-abc-session", turnId: "oefc-abc-turn", rootTaskId: "oefc-abc-root" }
function db(prior: Array<{ sql: string; args?: unknown[] }> = []) {
 const calls: Array<{ sql: string; args?: unknown[] }> = []
 return { calls, query: vi.fn(async (sql: string, args?: unknown[]) => {
   calls.push({ sql, args })
   if (sql.includes("current_database()")) return { rows: [{ valid: true }], command: "SELECT" }
   if (sql.includes("relrowsecurity")) {
    const table = String(args?.[0]), names = prior.filter(call => call.sql.startsWith("CREATE POLICY ") && call.sql.includes(` ON ${table} `))
      .map(call => /^CREATE POLICY "([^"]+)"/.exec(call.sql)![1]!).sort()
    return { rows: [{ active: prior.length > 0 || table === 'public."agent_turns"', forced: false, names }], command: "SELECT" }
   }
   if (sql.includes("row_security_active")) return { rows: [{ valid: true }], command: "SELECT" }
   return { rows: [], command: sql }
 }) }
}
describe("canonical restricted runtime role", () => {
 beforeEach(() => { vi.stubEnv("AGENT_RUNTIME_PG_TEST_URL", url); vi.stubEnv("DATABASE_URL", url); vi.stubEnv("AGENT_RUNTIME_PG_TEST_DISPOSABLE", "true"); vi.stubEnv("AGENT_RUNTIME_PG_TEST_REQUIRED", "true") })
 afterEach(() => vi.unstubAllEnvs())
 it("rejects unsafe role/scope and an unguarded database before SQL", async () => {
  const client = db()
  await expect(installCanonicalRuntimeRole(client as never, { ...scope, ownerRole: "other" })).rejects.toThrow("scope")
  await expect(installCanonicalRuntimeRole(client as never, { ...scope, userId: "real-user" })).rejects.toThrow("scope")
  vi.stubEnv("DATABASE_URL", "postgresql://example.invalid/db")
  await expect(installCanonicalRuntimeRole(client as never, scope)).rejects.toThrow("guard")
  expect(client.query).not.toHaveBeenCalled()
 })
 it("installs fixed scope and restricted lock-only checks for worker and authority owner, then cleans in reverse", async () => {
  const client = db(), result = await installCanonicalRuntimeRole(client as never, scope), sql = client.calls.map(c => c.sql).join("\n")
  expect(client.calls[0]?.sql).toBe("BEGIN"); expect(client.calls.at(-1)?.sql).toBe("COMMIT")
  const identity = client.calls.find(call => call.sql.includes("current_database()"))?.sql
  expect(identity).toContain("current_database()='applymate_agent_brain_ci'")
  expect(identity).toContain("current_user='postgres'")
  expect(identity).toContain("session_user='postgres'")
  expect(identity).toContain("inet_server_port()=5432")
  expect(identity).not.toContain("inet_server_addr()")
  expect(sql).toContain('GRANT UPDATE ("id") ON public."agent_outbox" TO "oefcw_abc"')
  expect(sql).toContain('FOR UPDATE TO "oefcw_abc" USING ("aggregateId"=\'oefc-abc-session\'')
  expect(sql).toContain('FOR UPDATE TO "oefco_abc" USING ("aggregateId"=\'oefc-abc-session\'')
  const step = client.calls.filter(c => c.sql.includes(' ON public."agent_steps" ') && c.sql.startsWith("CREATE POLICY"))
  const stepSelect = step.filter(c => c.sql.includes(" FOR SELECT "))
  const stepWrite = step.filter(c => c.sql.includes(" FOR INSERT ") || c.sql.includes(" FOR UPDATE TO \"oefcw_abc\""))
  expect(stepSelect).toHaveLength(4)
  expect(stepSelect.every(c => c.sql.includes(`("taskId"='oefc-abc-root' OR "taskId" IS NULL)`))).toBe(true)
  expect(stepWrite).toHaveLength(4)
  expect(stepWrite.every(c => c.sql.includes(`WITH CHECK ("sessionId"='oefc-abc-session' AND "turnId"='oefc-abc-turn'`)
    && c.sql.includes(`AND "taskId"='oefc-abc-root')`))).toBe(true)
  expect(stepWrite.every(c => !c.sql.split("WITH CHECK (")[1]?.includes('"taskId" IS NULL'))).toBe(true)
  expect(sql).toContain("WITH CHECK (false)"); expect(sql).toContain('GRANT UPDATE ("inputThroughSequence", "consumedInputIds")')
  expect(sql).toContain('GRANT SELECT ("id", "topic", "aggregateId", "idempotencyKey", "payload") ON public."agent_outbox"')
  expect(sql).toContain('GRANT SELECT ON public."sub_agent_tasks"')
  expect(sql).toContain("AS RESTRICTIVE FOR SELECT"); expect(sql).toContain("AS PERMISSIVE FOR SELECT")
  expect(sql).not.toContain('ALTER TABLE public."agent_turns" ENABLE ROW LEVEL SECURITY')
  const clean = db(client.calls); await result.dispose(clean as never)
  const cleanup = clean.calls.map(c => c.sql); expect(cleanup[0]).toBe("BEGIN"); expect(cleanup.at(-1)).toBe("COMMIT")
  expect(cleanup).not.toContain('ALTER TABLE public."agent_turns" DISABLE ROW LEVEL SECURITY')
  expect(cleanup.findIndex(s => s.startsWith("DROP POLICY"))).toBeLessThan(cleanup.findIndex(s => s.startsWith("ALTER TABLE")))
  const checks = clean.calls.filter(c => c.sql.includes("relrowsecurity"))
  expect(checks).toHaveLength(10)
  for (const check of checks) {
    const index = clean.calls.indexOf(check), table = String(check.args?.[0])
    expect(clean.calls[index - 1]?.sql).toBe(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`)
  }
  expect(cleanup.map(s => s.startsWith("LOCK TABLE")).lastIndexOf(true)).toBeLessThan(cleanup.findIndex(s => s.startsWith("DROP POLICY")))
  expect(cleanup).toContain('REVOKE UPDATE ("id") ON public."agent_outbox" FROM "oefcw_abc"')
 })
 it.each([
  ["AGENT_RUNTIME_PG_TEST_URL", "postgresql://example.invalid/db"],
  ["DATABASE_URL", "postgresql://example.invalid/db"],
  ["AGENT_RUNTIME_PG_TEST_DISPOSABLE", "false"],
  ["AGENT_RUNTIME_PG_TEST_REQUIRED", "false"],
 ])("requires the exact disposable guard %s", async (name, value) => {
  const client = db(); vi.stubEnv(name, value)
  await expect(installCanonicalRuntimeRole(client as never, scope)).rejects.toThrow("guard")
  expect(client.query).not.toHaveBeenCalled()
 })
 it("rejects an incorrect database, admin identity, or server port before granting access", async () => {
  const client = db(); client.query.mockImplementation(async (sql: string) => {
   client.calls.push({ sql }); return { rows: sql.includes("current_database()") ? [{ valid: false }] : [], command: sql }
  })
  await expect(installCanonicalRuntimeRole(client as never, scope)).rejects.toThrow("canonical_runtime_role_database")
  expect(client.calls.at(-1)?.sql).toBe("ROLLBACK")
  expect(client.calls.some(call => call.sql.startsWith("GRANT"))).toBe(false)
 })
 it("rejects dormant policies and refuses destructive cleanup when policies drift", async () => {
  const dormant = db(); dormant.query.mockImplementation(async (sql: string) => {
    dormant.calls.push({ sql }); if (sql.includes("current_database()")) return { rows: [{ valid: true }], command: "SELECT" }
    if (sql.includes("relrowsecurity")) return { rows: [{ active: false, forced: false, names: ["other_policy"] }], command: "SELECT" }
    return { rows: [], command: sql }
  })
  await expect(installCanonicalRuntimeRole(dormant as never, scope)).rejects.toThrow("dormant_policy")
  expect(dormant.calls.at(-1)?.sql).toBe("ROLLBACK")
  const installed = db(), handle = await installCanonicalRuntimeRole(installed as never, scope), changed = db(installed.calls)
  changed.query.mockImplementation(async (sql: string) => {
    changed.calls.push({ sql }); if (sql.includes("current_database()")) return { rows: [{ valid: true }], command: "SELECT" }
    if (sql.includes("relrowsecurity")) return { rows: [{ active: true, forced: true, names: [] }], command: "SELECT" }
    return { rows: [], command: sql }
  })
  await expect(handle.dispose(changed as never)).rejects.toThrow("rls_drift")
  expect(changed.calls.at(-1)?.sql).toBe("ROLLBACK")
  expect(changed.calls.some(call => call.sql.startsWith("ALTER TABLE"))).toBe(false)
 })
 it("does not return a handle when COMMIT is not confirmed", async () => {
  const client = db(), original = client.query.getMockImplementation()!
  client.query.mockImplementation(async (sql: string, args?: unknown[]) => {
    if (sql === "COMMIT") { client.calls.push({ sql, args }); return { rows: [], command: "ROLLBACK" } }
    return original(sql, args)
  })
  await expect(installCanonicalRuntimeRole(client as never, scope)).rejects.toThrow("commit_unconfirmed")
  expect(client.calls.at(-1)?.sql).toBe("COMMIT")
 })
 it("requires current restricted role and rolls back a failed installation", async () => {
  const client = db(); await assertCanonicalRuntimeRole(client as never, scope)
  expect(client.calls[0]?.sql).toContain("row_security_active"); expect(client.calls[0]?.sql).toContain("current_role::text=$1")
  const failed = db(); failed.query.mockImplementation(async (sql: string) => {
   failed.calls.push({ sql }); if (sql.includes("current_database()")) return { rows: [{ valid: true }], command: "SELECT" }
   if (sql.includes("relrowsecurity")) throw new Error("catalog_failure")
   return { rows: [], command: sql }
  })
  await expect(installCanonicalRuntimeRole(failed as never, scope)).rejects.toThrow("catalog_failure")
  expect(failed.calls.at(-1)?.sql).toBe("ROLLBACK")
 })
})
