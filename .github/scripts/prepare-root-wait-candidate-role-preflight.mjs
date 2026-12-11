import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ROLE_GRANTS_PATH = "apps/web/prisma/rls/role-grants.sql"
const EXPECTED_ROLE_BLOCK = `DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'applymate_candidate') THEN
    CREATE ROLE applymate_candidate NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;
END $$;`
const EXPECTED_MEMBERSHIP = "GRANT applymate_candidate TO CURRENT_USER;"
const EXPECTED_SCHEMA_USAGE = "GRANT USAGE ON SCHEMA public TO applymate_candidate;"
const TARGETS = new Map([
  ["applymate_agent_brain_ci", "postgresql://postgres:postgres@127.0.0.1:5432/applymate_agent_brain_ci"],
  ["applymate_nested_delegation_ci", "postgresql://nested_fixture:nested_fixture_only@127.0.0.1:5432/applymate_nested_delegation_ci"],
  ["applymate_custom_agent_role_ci", "postgresql://postgres:postgres@127.0.0.1:5432/applymate_custom_agent_role_ci"],
  ["applymate_wait_rls_ci", "postgresql://postgres:postgres@127.0.0.1:5432/applymate_wait_rls_ci"],
])
const normalize = (sql) => sql.replace(/\s+/g, " ").trim()

function exactlyOne(matches, label) {
  if (matches.length !== 1) throw new Error(`expected one ${label}`)
  return matches[0]
}

export function extractCandidateRolePreflightStatements(roleGrantsSql) {
  const roleBlock = exactlyOne([...roleGrantsSql.matchAll(/DO \$\$[\s\S]*?CREATE ROLE applymate_candidate[\s\S]*?END \$\$;/g)]
    .map(match => match[0]), "candidate role definition")
  const membership = exactlyOne([...roleGrantsSql.matchAll(/^GRANT applymate_candidate TO CURRENT_USER;$/gm)]
    .map(match => match[0]), "candidate membership grant")
  const schemaUsage = exactlyOne([...roleGrantsSql.matchAll(/^GRANT USAGE ON SCHEMA public TO applymate_candidate;$/gm)]
    .map(match => match[0]), "candidate public-schema grant")
  if (normalize(roleBlock) !== normalize(EXPECTED_ROLE_BLOCK) || membership !== EXPECTED_MEMBERSHIP
    || schemaUsage !== EXPECTED_SCHEMA_USAGE) throw new Error("candidate role preflight SQL differs from the reviewed statements")
  return [roleBlock, membership, schemaUsage]
}

export function candidateRolePreflightTarget(env) {
  if (env.CI !== "true" || env.GITHUB_ACTIONS !== "true" || typeof env.DATABASE_URL !== "string") {
    throw new Error("guarded CI environment required")
  }
  let url
  try { url = new URL(env.DATABASE_URL) } catch { throw new Error("invalid disposable database URL") }
  const database = decodeURIComponent(url.pathname.slice(1))
  const expected = TARGETS.get(database)
  if (!expected || env.DATABASE_URL !== expected || url.protocol !== "postgresql:" || url.hostname !== "127.0.0.1"
    || url.port !== "5432" || url.search || url.hash) throw new Error("database URL is outside the disposable allowlist")
  const username = database === "applymate_nested_delegation_ci" ? "nested_fixture" : "postgres"
  if (decodeURIComponent(url.username) !== username) throw new Error("unexpected migration login")

  if (database === "applymate_agent_brain_ci" || database === "applymate_nested_delegation_ci") {
    if (env.AGENT_RUNTIME_PG_TEST_URL !== expected || env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true"
      || env.AGENT_RUNTIME_PG_TEST_REQUIRED !== "true") throw new Error("Agent Runtime disposable guard mismatch")
  } else if (database === "applymate_custom_agent_role_ci") {
    if (env.CUSTOM_AGENT_ROLE_PG_TEST_URL !== expected || env.CUSTOM_AGENT_ROLE_PG_TEST_DISPOSABLE !== "true"
      || env.CUSTOM_AGENT_ROLE_PG_TEST_REQUIRED !== "true") throw new Error("Custom role disposable guard mismatch")
  } else if (env.WAIT_RLS_ADMIN_URL !== "postgresql://postgres:postgres@127.0.0.1:5432/postgres") {
    throw new Error("task-wait RLS admin guard mismatch")
  }
  return { database, username }
}

export function candidateRolePreflightIdentityMatches(row, target) {
  return Boolean(row && row.database === target.database && row.sessionUser === target.username
    && row.currentUser === target.username)
}

export function candidateRoleIsSafe(row) {
  return Boolean(row && row.canLogin === false && row.superuser === false && row.createDb === false
    && row.createRole === false && row.inherit === false && row.replication === false && row.bypassRls === false
    && row.isMemberOfAnyRole === false && row.currentUserHasAdminOption === false)
}

function workspaceRoot() {
  return process.env.GITHUB_WORKSPACE || resolve(dirname(fileURLToPath(import.meta.url)), "../..")
}

async function main() {
  const workspace = workspaceRoot()
  const target = candidateRolePreflightTarget(process.env)
  const statements = extractCandidateRolePreflightStatements(readFileSync(resolve(workspace, ROLE_GRANTS_PATH), "utf8"))
  const requireFromWorker = createRequire(resolve(workspace, "apps/worker/package.json"))
  const { Client } = requireFromWorker("pg")
  const client = new Client({ connectionString: process.env.DATABASE_URL })
  await client.connect()
  try {
    await client.query("BEGIN")
    const identity = await client.query(`SELECT current_database() AS database,
      session_user::text AS "sessionUser", current_user::text AS "currentUser"`)
    if (!candidateRolePreflightIdentityMatches(identity.rows[0], target)) throw new Error("database identity mismatch")
    for (const statement of statements) await client.query(statement)
    const safety = await client.query(`SELECT role.rolcanlogin AS "canLogin", role.rolsuper AS "superuser",
      role.rolcreatedb AS "createDb", role.rolcreaterole AS "createRole", role.rolinherit AS "inherit",
      role.rolreplication AS "replication", role.rolbypassrls AS "bypassRls",
      EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members AS membership WHERE membership.member = role.oid)
        AS "isMemberOfAnyRole",
      EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members AS membership
        JOIN pg_catalog.pg_roles AS caller ON caller.rolname = session_user
        WHERE membership.roleid = role.oid AND membership.member = caller.oid AND membership.admin_option)
        AS "currentUserHasAdminOption"
      FROM pg_catalog.pg_roles AS role WHERE role.rolname = 'applymate_candidate'`)
    if (safety.rows.length !== 1 || !candidateRoleIsSafe(safety.rows[0])) throw new Error("candidate role attributes are unsafe")
    await client.query("COMMIT")
  } catch {
    await client.query("ROLLBACK").catch(() => undefined)
    throw new Error("candidate preflight did not establish the exact disposable role prerequisite")
  } finally {
    await client.end().catch(() => undefined)
  }
}

if (resolve(process.argv[1] || "") === fileURLToPath(import.meta.url)) {
  main().catch(() => {
    process.stderr.write("Root Wait disposable candidate-role preflight failed.\n")
    process.exitCode = 1
  })
}
