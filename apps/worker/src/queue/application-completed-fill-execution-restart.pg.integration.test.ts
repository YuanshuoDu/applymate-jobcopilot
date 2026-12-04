import { randomBytes } from "node:crypto"
import { Pool } from "pg"
import { describe, expect, it } from "vitest"

// Permission prototype only: this does not implement a production ledger or prove restart.
function disposableDatabase(): string | null {
  if (process.env.COMPLETED_FILL_LEDGER_ROLE_TEST_DISPOSABLE !== "1") {
    if (process.env.COMPLETED_FILL_LEDGER_ROLE_TEST_REQUIRED === "1") throw new Error("completed_fill_role_test_unavailable")
    return null
  }
  const raw = process.env.AGENT_RUNTIME_PG_TEST_URL
  if (!raw || process.env.CI !== "true" || process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true") {
    throw new Error("completed_fill_role_test_unavailable")
  }
  let url: URL
  try { url = new URL(raw) } catch { throw new Error("completed_fill_role_test_unavailable") }
  if (url.protocol !== "postgresql:" || url.hostname !== "127.0.0.1" || url.port !== "5432"
    || url.username !== "postgres" || url.password !== "postgres" || url.pathname !== "/applymate_agent_brain_ci"
    || url.search || url.hash) throw new Error("completed_fill_role_test_unavailable")
  return raw
}

const databaseUrl = disposableDatabase()
const describePg = databaseUrl ? describe : describe.skip

function loginUrl(adminUrl: string, username: string, password: string): string {
  const url = new URL(adminUrl)
  url.username = username
  url.password = password
  return url.toString()
}

async function denied(work: () => Promise<unknown>): Promise<boolean> {
  try { await work(); return false } catch (error) {
    return typeof error === "object" && error !== null && "code" in error && error.code === "42501"
  }
}

describePg("completed Fill isolated database role prototype", () => {
  it("separates Web and Worker logins and permits only the private scoped function", async () => {
    const suffix = randomBytes(8).toString("hex")
    const schema = `cf_test_${suffix}`, webRole = `cf_web_${suffix}`, workerRole = `cf_worker_${suffix}`
    const webPassword = randomBytes(24).toString("hex"), workerPassword = randomBytes(24).toString("hex")
    const admin = new Pool({ connectionString: databaseUrl!, max: 1 })
    const web = new Pool({ connectionString: loginUrl(databaseUrl!, webRole, webPassword), max: 1 })
    const worker = new Pool({ connectionString: loginUrl(databaseUrl!, workerRole, workerPassword), max: 1 })
    let webCreated = false, workerCreated = false, schemaCreated = false, failed = false, creationPending = false
    try {
      // These settings apply only to this disposable admin session, before synthetic credentials exist in SQL.
      await admin.query(`SET log_statement = 'none'; SET log_min_duration_statement = -1;
        SET log_min_error_statement = 'panic'; SET log_parameter_max_length = 0; SET log_parameter_max_length_on_error = 0`)
      const audit = await admin.query<{ present: boolean }>(`SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pgaudit') AS present`)
      if (audit.rows[0]?.present !== false) throw new Error("completed_fill_role_test_unavailable")
      creationPending = true
      await admin.query(`CREATE ROLE "${webRole}" LOGIN PASSWORD '${webPassword}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS`)
      webCreated = true
      creationPending = false
      creationPending = true
      await admin.query(`CREATE ROLE "${workerRole}" LOGIN PASSWORD '${workerPassword}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS`)
      workerCreated = true
      creationPending = false
      creationPending = true
      await admin.query(`CREATE SCHEMA "${schema}"`)
      schemaCreated = true
      creationPending = false
      await admin.query(`CREATE TABLE "${schema}".ledger (owner_key text NOT NULL, attempt_key text NOT NULL, state text NOT NULL)`)
      await admin.query(`INSERT INTO "${schema}".ledger VALUES ('fixture_owner', 'fixture_attempt', 'ready')`)
      await admin.query(`CREATE FUNCTION "${schema}".claim(p_owner text, p_attempt text) RETURNS boolean
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
        BEGIN UPDATE "${schema}".ledger SET state = 'claimed'
          WHERE owner_key = p_owner AND attempt_key = p_attempt AND state = 'ready'; RETURN FOUND; END; $$`)
      await admin.query(`REVOKE ALL ON SCHEMA "${schema}" FROM PUBLIC`)
      await admin.query(`REVOKE ALL ON TABLE "${schema}".ledger FROM PUBLIC`)
      await admin.query(`REVOKE ALL ON FUNCTION "${schema}".claim(text, text) FROM PUBLIC`)
      await admin.query(`GRANT USAGE ON SCHEMA "${schema}" TO "${webRole}", "${workerRole}"`)
      await admin.query(`GRANT EXECUTE ON FUNCTION "${schema}".claim(text, text) TO "${workerRole}"`)
      const webIdentity = await web.query<{ exact: boolean; same_database: boolean; member: boolean }>(
        `SELECT session_user::text = $1 AS exact, current_database() = 'applymate_agent_brain_ci' AS same_database,
          pg_has_role(session_user, $2::name, 'member') AS member`, [webRole, workerRole])
      const workerIdentity = await worker.query<{ exact: boolean; same_database: boolean }>(
        `SELECT session_user::text = $1 AS exact, current_database() = 'applymate_agent_brain_ci' AS same_database`, [workerRole])
      expect(webIdentity.rows[0]).toEqual({ exact: true, same_database: true, member: false })
      expect(workerIdentity.rows[0]).toEqual({ exact: true, same_database: true })
      expect(await denied(() => web.query(`SET ROLE "${workerRole}"`))).toBe(true)
      expect(await denied(() => web.query(`SELECT "${schema}".claim('fixture_owner', 'fixture_attempt')`))).toBe(true)
      expect(await denied(() => web.query(`SELECT * FROM "${schema}".ledger`))).toBe(true)
      expect(await denied(() => web.query(`UPDATE "${schema}".ledger SET state = 'claimed'`))).toBe(true)
      expect(await denied(() => worker.query(`SELECT * FROM "${schema}".ledger`))).toBe(true)
      expect(await denied(() => worker.query(`UPDATE "${schema}".ledger SET state = 'claimed'`))).toBe(true)
      expect((await worker.query<{ claimed: boolean }>(`SELECT "${schema}".claim($1, $2) AS claimed`, ["wrong_owner", "fixture_attempt"])).rows[0]?.claimed).toBe(false)
      expect((await worker.query<{ claimed: boolean }>(`SELECT "${schema}".claim($1, $2) AS claimed`, ["fixture_owner", "fixture_attempt"])).rows[0]?.claimed).toBe(true)
      expect((await worker.query<{ claimed: boolean }>(`SELECT "${schema}".claim($1, $2) AS claimed`, ["fixture_owner", "fixture_attempt"])).rows[0]?.claimed).toBe(false)
    } catch {
      // Do not leak credentials, connection strings or role names through the reporter.
      failed = true
      if (creationPending) console.error("completed_fill_role_test_creation_unconfirmed")
      throw new Error("completed_fill_role_test_failed")
    } finally {
      await Promise.all([web.end(), worker.end()]).catch(() => undefined)
      try {
        if (schemaCreated) await admin.query(`DROP SCHEMA "${schema}" CASCADE`)
        if (workerCreated) await admin.query(`DROP ROLE "${workerRole}"`)
        if (webCreated) await admin.query(`DROP ROLE "${webRole}"`)
      } catch {
        if (failed) console.error("completed_fill_role_test_cleanup_failed")
        else throw new Error("completed_fill_role_test_cleanup_failed")
      }
      finally { await admin.end() }
    }
  }, 30_000)
})
