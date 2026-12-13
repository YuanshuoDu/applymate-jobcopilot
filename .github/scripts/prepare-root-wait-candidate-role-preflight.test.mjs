import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"

import {
  candidateRoleIsSafe,
  candidateRolePreflightIdentityMatches,
  candidateRolePreflightTarget,
  extractCandidateRolePreflightStatements,
} from "./prepare-root-wait-candidate-role-preflight.mjs"

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)))
const roleGrantsSql = readFileSync(resolve(root, "apps/web/prisma/rls/role-grants.sql"), "utf8")

test("preflight extracts only the existing candidate definition, membership, and schema usage", () => {
  const statements = extractCandidateRolePreflightStatements(roleGrantsSql)
  assert.equal(statements.length, 3)
  assert.match(statements[0], /NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS/)
  assert.equal(statements[1], "GRANT applymate_candidate TO CURRENT_USER;")
  assert.equal(statements[2], "GRANT USAGE ON SCHEMA public TO applymate_candidate;")
  assert.equal(statements.some(sql => /GRANT .* ON TABLE/i.test(sql)), false)
})

test("preflight rejects role-grants drift instead of executing a changed privilege closure", () => {
  assert.throws(() => extractCandidateRolePreflightStatements(roleGrantsSql.replace("NOBYPASSRLS", "BYPASSRLS")))
  assert.throws(() => extractCandidateRolePreflightStatements(`${roleGrantsSql}\nGRANT USAGE ON SCHEMA public TO applymate_candidate;`))
})

test("preflight permits only fixed disposable loopback database identities", () => {
  const targets = [
    ["postgresql://postgres:postgres@127.0.0.1:5432/applymate_agent_brain_ci", "applymate_agent_brain_ci", "postgres", {
      AGENT_RUNTIME_PG_TEST_URL: "postgresql://postgres:postgres@127.0.0.1:5432/applymate_agent_brain_ci",
      AGENT_RUNTIME_PG_TEST_DISPOSABLE: "true", AGENT_RUNTIME_PG_TEST_REQUIRED: "true",
    }],
    ["postgresql://nested_fixture:nested_fixture_only@127.0.0.1:5432/applymate_nested_delegation_ci", "applymate_nested_delegation_ci", "nested_fixture", {
      AGENT_RUNTIME_PG_TEST_URL: "postgresql://nested_fixture:nested_fixture_only@127.0.0.1:5432/applymate_nested_delegation_ci",
      AGENT_RUNTIME_PG_TEST_DISPOSABLE: "true", AGENT_RUNTIME_PG_TEST_REQUIRED: "true",
    }],
    ["postgresql://postgres:postgres@127.0.0.1:5432/applymate_custom_agent_role_ci", "applymate_custom_agent_role_ci", "postgres", {
      CUSTOM_AGENT_ROLE_PG_TEST_URL: "postgresql://postgres:postgres@127.0.0.1:5432/applymate_custom_agent_role_ci",
      CUSTOM_AGENT_ROLE_PG_TEST_DISPOSABLE: "true", CUSTOM_AGENT_ROLE_PG_TEST_REQUIRED: "true",
    }],
    ["postgresql://postgres:postgres@127.0.0.1:5432/applymate_wait_rls_ci", "applymate_wait_rls_ci", "postgres", {
      WAIT_RLS_ADMIN_URL: "postgresql://postgres:postgres@127.0.0.1:5432/postgres",
    }],
  ]
  for (const [url, database, username, guards] of targets) {
    const target = candidateRolePreflightTarget({ CI: "true", GITHUB_ACTIONS: "true", DATABASE_URL: url, ...guards })
    assert.deepEqual(target, { database, username })
  }
  for (const url of [
    "postgresql://postgres:postgres@example.com:5432/applymate_agent_brain_ci",
    "postgresql://postgres:postgres@127.0.0.1:5433/applymate_agent_brain_ci",
    "postgresql://postgres:postgres@127.0.0.1:5432/applymate_agent_brain_ci?sslmode=require",
    "postgresql://postgres:postgres@127.0.0.1:5432/production",
  ]) {
    assert.throws(() => candidateRolePreflightTarget({ CI: "true", GITHUB_ACTIONS: "true", DATABASE_URL: url }))
  }
  assert.throws(() => candidateRolePreflightTarget({ CI: "false", GITHUB_ACTIONS: "true", DATABASE_URL: targets[0][0] }))
})

test("preflight checks the actual database login and exact candidate role attributes", () => {
  const target = { database: "applymate_agent_brain_ci", username: "postgres" }
  assert.equal(candidateRolePreflightIdentityMatches({ database: target.database, sessionUser: "postgres", currentUser: "postgres" }, target), true)
  assert.equal(candidateRolePreflightIdentityMatches({ database: target.database, sessionUser: "other", currentUser: "postgres" }, target), false)
  const safe = { canLogin: false, superuser: false, createDb: false, createRole: false, inherit: false, replication: false,
    bypassRls: false, isMemberOfAnyRole: false, currentUserHasAdminOption: false }
  assert.equal(candidateRoleIsSafe(safe), true)
  assert.equal(candidateRoleIsSafe({ ...safe, bypassRls: true }), false)
  assert.equal(candidateRoleIsSafe({ ...safe, isMemberOfAnyRole: true }), false)
  assert.equal(candidateRoleIsSafe({ ...safe, currentUserHasAdminOption: true }), false)
})

test("every full-migration PostgreSQL workflow provisions the candidate role first", () => {
  const workflowsDirectory = resolve(root, ".github/workflows")
  const workflowNames = readdirSync(workflowsDirectory).filter(name => name.endsWith(".yml") || name.endsWith(".yaml"))
  for (const name of workflowNames) {
    const source = readFileSync(resolve(workflowsDirectory, name), "utf8")
    const migrations = [...source.matchAll(/prisma migrate deploy/g)].map(match => match.index)
    if (migrations.length === 0) continue
    const preflights = [...source.matchAll(/\.github\/scripts\/prepare-root-wait-candidate-role-preflight\.mjs/g)]
      .map(match => match.index)
    assert.equal(preflights.length, migrations.length, name + " must preflight every full migration")
    for (let index = 0; index < migrations.length; index += 1) {
      assert.ok(preflights[index] < migrations[index], name + " preflight must precede each migration")
    }
    if (name !== "ci.yml") continue
    const lines = source.split(/\r?\n/)
    for (let index = 0; index < lines.length; index += 1) {
      if (lines[index].trim() === "- *apply-agent-runtime-migrations") {
        assert.equal(lines[index - 1]?.trim(), "- *prepare-agent-runtime-candidate-role")
      }
    }
  }
})
