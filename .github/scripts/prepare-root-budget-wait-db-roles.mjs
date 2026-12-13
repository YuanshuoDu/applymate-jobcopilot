import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const CANDIDATE = "applymate_candidate"
const LOCKER = "applymate_root_budget_wait_binding_locker"
const CANDIDATE_GRANT = "GRANT applymate_candidate TO CURRENT_USER;"
const PUBLIC_USAGE = "GRANT USAGE ON SCHEMA public TO applymate_candidate;"
const ROLE_GRANTS_PATH = "apps/web/prisma/rls/role-grants.sql"
const LOCKER_MARKER = "-- Separate non-login owner for the Root Wait binding lock function."
const CANDIDATE_BLOCK = "DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'applymate_candidate') THEN CREATE ROLE applymate_candidate NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS; END IF; END $$;"
const LOCKER_BLOCK = `DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${LOCKER}') THEN
    CREATE ROLE ${LOCKER} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_roles AS role
    WHERE role.rolname = '${LOCKER}'
      AND (role.rolcanlogin OR role.rolsuper OR role.rolcreatedb OR role.rolcreaterole OR role.rolinherit OR role.rolbypassrls)
  ) OR EXISTS (
    SELECT 1 FROM pg_auth_members AS membership
    JOIN pg_roles AS role ON role.oid = membership.roleid OR role.oid = membership.member
    WHERE role.rolname = '${LOCKER}'
  ) THEN
    RAISE EXCEPTION 'Root Wait binding locker role attributes or membership are unsafe';
  END IF;
END $$;`
const CANDIDATE_SAFETY = `DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = '${CANDIDATE}' AND NOT rolcanlogin AND NOT rolsuper
      AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolinherit AND NOT rolbypassrls
  ) THEN RAISE EXCEPTION 'Candidate role attributes are unsafe'; END IF;
END $$;`
const LOOPBACK = "127.0.0.1"
const PORT = "5432"
const TARGETS = new Map([
  ["applymate_agent_brain_ci", "postgresql://postgres:postgres@127.0.0.1:5432/applymate_agent_brain_ci"],
  ["applymate_nested_delegation_ci", "postgresql://nested_fixture:nested_fixture_only@127.0.0.1:5432/applymate_nested_delegation_ci"],
  ["applymate_custom_agent_role_ci", "postgresql://postgres:postgres@127.0.0.1:5432/applymate_custom_agent_role_ci"],
  ["applymate_wait_rls_ci", "postgresql://postgres:postgres@127.0.0.1:5432/applymate_wait_rls_ci"],
])

function normalized(sql) { return sql.replace(/\s+/g, " ").trim() }
function exactlyOne(matches, label) {
  if (matches.length !== 1) throw new Error(`expected one ${label}`)
  return matches[0]
}

export function extractPreflightStatements(grantsSql) {
  const candidateBlock = exactlyOne([...grantsSql.matchAll(/DO \$\$[\s\S]*?CREATE ROLE applymate_candidate[\s\S]*?END \$\$;/g)]
    .map(match => match[0]), "candidate role definition")
  const lockerSection = grantsSql.slice(grantsSql.indexOf(LOCKER_MARKER))
  if (!grantsSql.includes(LOCKER_MARKER)) throw new Error("locker role definition missing")
  const lockerBlock = exactlyOne([...lockerSection.matchAll(/DO \$\$[\s\S]*?END \$\$;/g)].map(match => match[0]), "locker role definition")
  const membership = exactlyOne([...grantsSql.matchAll(/^GRANT applymate_candidate TO CURRENT_USER;$/gm)].map(match => match[0]), "candidate membership grant")
  const schemaUsage = exactlyOne([...grantsSql.matchAll(/^GRANT USAGE ON SCHEMA public TO applymate_candidate;$/gm)].map(match => match[0]), "candidate public schema usage")
  if (normalized(candidateBlock) !== CANDIDATE_BLOCK || membership !== CANDIDATE_GRANT || schemaUsage !== PUBLIC_USAGE
    || normalized(lockerBlock) !== normalized(LOCKER_BLOCK)) {
    throw new Error("role preflight statements do not match the reviewed closure")
  }
  return [candidateBlock, lockerBlock, CANDIDATE_SAFETY, membership, schemaUsage]
}

function disposableTarget(env) {
  if (env.CI !== "true" || env.GITHUB_ACTIONS !== "true" || !env.DATABASE_URL) throw new Error("CI disposable target required")
  const url = new URL(env.DATABASE_URL)
  const database = decodeURIComponent(url.pathname.slice(1))
  const expectedUrl = TARGETS.get(database)
  if (!expectedUrl || env.DATABASE_URL !== expectedUrl || url.protocol !== "postgresql:" || url.hostname !== LOOPBACK
    || url.port !== PORT || url.search || url.hash) throw new Error("database target is outside the disposable allowlist")
  if (database === "applymate_agent_brain_ci" || database === "applymate_nested_delegation_ci") {
    if (env.AGENT_RUNTIME_PG_TEST_URL !== expectedUrl || env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true"
      || env.AGENT_RUNTIME_PG_TEST_REQUIRED !== "true") throw new Error("Agent Runtime disposable guard mismatch")
  } else if (database === "applymate_custom_agent_role_ci") {
    if (env.CUSTOM_AGENT_ROLE_PG_TEST_URL !== expectedUrl || env.CUSTOM_AGENT_ROLE_PG_TEST_DISPOSABLE !== "true"
      || env.CUSTOM_AGENT_ROLE_PG_TEST_REQUIRED !== "true") throw new Error("Custom role disposable guard mismatch")
  } else if (env.WAIT_RLS_ADMIN_URL !== "postgresql://postgres:postgres@127.0.0.1:5432/postgres") {
    throw new Error("task wait RLS admin target mismatch")
  }
  if (url.username !== (database === "applymate_nested_delegation_ci" ? "nested_fixture" : "postgres")) {
    throw new Error("unexpected migration login identity")
  }
  return { database, username: decodeURIComponent(url.username) }
}

function workspaceRoot() {
  return process.env.GITHUB_WORKSPACE || resolve(dirname(fileURLToPath(import.meta.url)), "../..")
}

async function main() {
  const workspace = workspaceRoot()
  const grants = readFileSync(resolve(workspace, ROLE_GRANTS_PATH), "utf8")
  const statements = extractPreflightStatements(grants)
  if (process.argv.includes("--check-only")) {
    process.stdout.write("Root Wait role preflight SQL closure passed.\n")
    return
  }
  const target = disposableTarget(process.env)
  const requireFromWorker = createRequire(resolve(workspace, "apps/worker/package.json"))
  const { Client } = requireFromWorker("pg")
  const client = new Client({ connectionString: process.env.DATABASE_URL })
  await client.connect()
  try {
    await client.query("BEGIN")
    const identity = await client.query("SELECT current_database() AS database, session_user AS session_user, current_user AS current_user")
    const row = identity.rows[0]
    if (!row || row.database !== target.database || row.session_user !== target.username || row.current_user !== target.username) {
      throw new Error("migration identity does not match the disposable target")
    }
    for (const statement of statements) await client.query(statement)
    await client.query("COMMIT")
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined)
    throw error
  } finally {
    await client.end()
  }
}

if (resolve(process.argv[1] || "") === fileURLToPath(import.meta.url)) {
  main().catch(() => {
    process.stderr.write("Root Wait disposable role preflight failed.\n")
    process.exitCode = 1
  })
}
