import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { randomUUID } from "node:crypto"
import { Client } from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

const DATABASE_NAME = "applymate_agent_brain_ci"
const migration = readFileSync(fileURLToPath(new URL("../../../../web/prisma/migrations/20261206150000_add_child_attempt_recovery_journal/migration.sql", import.meta.url)), "utf8")
const childIdentityMigration = readFileSync(fileURLToPath(new URL("../../../../web/prisma/migrations/20261207120000_child_attempt_recovery_journal_child_check/migration.sql", import.meta.url)), "utf8")

function disposableUrl(): string | null {
  const required = process.env.AGENT_RUNTIME_PG_TEST_REQUIRED === "true", value = process.env.AGENT_RUNTIME_PG_TEST_URL
  if (!value) {
    if (required) throw new Error("Child attempt journal PostgreSQL test requires the protected disposable URL")
    return null
  }
  if (process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true") throw new Error("Child attempt journal test requires AGENT_RUNTIME_PG_TEST_DISPOSABLE=true")
  const url = new URL(value)
  if (url.protocol !== "postgresql:" || url.hostname !== "127.0.0.1" || url.port !== "5432"
    || url.username !== "postgres" || url.password !== "postgres" || url.pathname !== `/${DATABASE_NAME}` || url.search || url.hash) {
    throw new Error("Child attempt journal test requires the dedicated loopback disposable URL")
  }
  return value
}

const databaseUrl = disposableUrl()
const describePg = databaseUrl ? describe : describe.skip
const suffix = randomUUID().replaceAll("-", "")
const legacyRootJournalId = `legacy-root-journal-${suffix}`
const schema = `child_journal_${suffix}`
const migrationRole = `child_journal_migrator_${suffix}`
const defaultAclRole = `child_journal_acl_${suffix}`
const runtimeRole = `child_journal_runtime_${suffix}`
let admin: Client | undefined
let candidateCreated = false
let rolesCreated = false

describePg("child attempt journal PostgreSQL ACL prototype", () => {
  beforeAll(async () => {
    admin = new Client({ connectionString: databaseUrl! })
    await admin.connect()
    const candidate = await admin.query("SELECT 1 FROM pg_roles WHERE rolname = 'applymate_candidate'")
    if (!candidate.rowCount) {
      await admin.query("CREATE ROLE applymate_candidate NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS")
      candidateCreated = true
    }
    await admin.query(`CREATE ROLE "${migrationRole}" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS`)
    await admin.query(`CREATE ROLE "${defaultAclRole}" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS`)
    await admin.query(`CREATE ROLE "${runtimeRole}" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT NOBYPASSRLS`)
    rolesCreated = true
    await admin.query(`GRANT applymate_candidate, "${defaultAclRole}" TO "${runtimeRole}"`)
    await admin.query(`CREATE SCHEMA "${schema}" AUTHORIZATION "${migrationRole}"`)
    await admin.query(`GRANT USAGE ON SCHEMA "${schema}" TO "${runtimeRole}"`)
    await admin.query(`ALTER DEFAULT PRIVILEGES FOR ROLE "${migrationRole}" IN SCHEMA "${schema}"
      GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO "${defaultAclRole}"`)

    await admin.query("BEGIN")
    try {
      await admin.query(`SET LOCAL ROLE "${migrationRole}"`)
      await admin.query(`SET LOCAL search_path TO "${schema}"`)
      await admin.query(migration)
      await admin.query("SET LOCAL ROLE NONE")
      const elevatedSession = await admin.query<{ currentIsSession: boolean; canBypassRls: boolean }>(
        `SELECT current_user = session_user AS "currentIsSession",
          (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) AS "canBypassRls"`)
      expect(elevatedSession.rows).toEqual([{ currentIsSession: true, canBypassRls: true }])
      await admin.query(`INSERT INTO "agent_child_attempt_recovery_journals"
        ("id", "schemaVersion", "throughSequence", "userId", "sessionId", "turnId", "rootTaskId", "taskId", "taskAttempt",
         "leaseOwnerId", "turnLeaseVersion", "stepId", "stepAttempt", "modelStartedEventId")
        VALUES ($1, 'agent-harness.v2.child-attempt-recovery.v1', 0, 'legacy-user', 'legacy-session', 'legacy-turn', 'legacy-root',
          'legacy-root', 1, 'legacy-worker', 0, 'legacy-step', 1, $2)`, [legacyRootJournalId, `legacy-event-${suffix}`])
      await admin.query(`SET LOCAL ROLE "${migrationRole}"`)
      const migrationIdentity = await admin.query<{ isMigrationRole: boolean }>(
        "SELECT current_user = $1 AS \"isMigrationRole\"", [migrationRole])
      expect(migrationIdentity.rows).toEqual([{ isMigrationRole: true }])
      await admin.query(childIdentityMigration)
      await admin.query("COMMIT")
    } catch (error) {
      await admin.query("ROLLBACK").catch(() => undefined)
      throw error
    }
  }, 30_000)

  afterAll(async () => {
    if (!admin) return
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined)
    if (rolesCreated) {
      await admin.query(`REVOKE applymate_candidate, "${defaultAclRole}" FROM "${runtimeRole}"`).catch(() => undefined)
      await admin.query(`DROP OWNED BY "${migrationRole}"`).catch(() => undefined)
      await admin.query(`DROP OWNED BY "${defaultAclRole}"`).catch(() => undefined)
      await admin.query(`DROP OWNED BY "${runtimeRole}"`).catch(() => undefined)
      await admin.query(`DROP ROLE IF EXISTS "${runtimeRole}", "${defaultAclRole}", "${migrationRole}"`).catch(() => undefined)
    }
    if (candidateCreated) {
      await admin.query("DROP OWNED BY applymate_candidate").catch(() => undefined)
      await admin.query("DROP ROLE IF EXISTS applymate_candidate").catch(() => undefined)
    }
    await admin.end()
  })

  it("keeps default ACL grants and inherited candidate permissions off both tables", async () => {
    const tables = ["agent_child_attempt_recovery_journals", "agent_child_attempt_recovery_journal_records"]
    const rows = await admin!.query<{ name: string; owner: string; ownerCanLogin: boolean; ownerIsSuperuser: boolean;
      ownerBypassesRls: boolean; rls: boolean; forceRls: boolean }>(
      `SELECT relation.relname AS name, pg_get_userbyid(relation.relowner) AS owner, role.rolcanlogin AS "ownerCanLogin",
          role.rolsuper AS "ownerIsSuperuser", role.rolbypassrls AS "ownerBypassesRls",
          relation.relrowsecurity AS rls, relation.relforcerowsecurity AS "forceRls"
        FROM pg_class AS relation JOIN pg_namespace AS namespace ON namespace.oid = relation.relnamespace
        JOIN pg_roles AS role ON role.oid = relation.relowner
        WHERE namespace.nspname = $1 AND relation.relname = ANY($2::text[]) ORDER BY relation.relname`, [schema, tables])
    expect(rows.rows).toHaveLength(2)
    expect(rows.rows.every(row => row.owner === migrationRole && !row.ownerCanLogin && !row.ownerIsSuperuser
      && !row.ownerBypassesRls && row.rls && row.forceRls)).toBe(true)

    for (const table of tables) {
      const target = `"${schema}"."${table}"`
      const privilege = await admin!.query<{ candidate: boolean; inheritedRuntime: boolean; defaultAcl: boolean; owner: boolean }>(
        `SELECT has_table_privilege('applymate_candidate', $1, 'SELECT') AS candidate,
          has_table_privilege($2, $1, 'SELECT') AS "inheritedRuntime",
          has_table_privilege($3, $1, 'INSERT') AS "defaultAcl",
          has_table_privilege($4, $1, 'UPDATE') AS owner`, [target, runtimeRole, defaultAclRole, migrationRole])
      expect(privilege.rows[0]).toEqual({ candidate: false, inheritedRuntime: false, defaultAcl: false, owner: true })
      const externalAcl = await admin!.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM pg_class AS relation
          CROSS JOIN LATERAL aclexplode(COALESCE(relation.relacl, acldefault('r', relation.relowner))) AS privilege
          WHERE relation.oid = $1::regclass AND privilege.grantee <> relation.relowner`, [target])
      expect(externalAcl.rows[0]?.count).toBe("0")
    }
    const inherited = await admin!.query<{ candidate: boolean; defaultAcl: boolean }>(
      `SELECT pg_has_role($1, 'applymate_candidate', 'MEMBER') AS candidate,
        pg_has_role($1, $2, 'MEMBER') AS "defaultAcl"`, [runtimeRole, defaultAclRole])
    expect(inherited.rows[0]).toEqual({ candidate: true, defaultAcl: true })
    const ownerMembership = await admin!.query<{ member: boolean }>(
      `SELECT pg_has_role($1, $2, 'MEMBER') AS member`, [runtimeRole, migrationRole])
    expect(ownerMembership.rows[0]?.member).toBe(false)
  })

  it("rejects new and updated self-root rows while retaining historical rows and delete fences", async () => {
    const constraint = await admin!.query<{ validated: boolean }>(
      `SELECT pg_constraint_row.convalidated AS "validated"
        FROM pg_constraint AS pg_constraint_row JOIN pg_class AS relation ON relation.oid = pg_constraint_row.conrelid
        JOIN pg_namespace AS namespace ON namespace.oid = relation.relnamespace
        WHERE namespace.nspname = $1 AND relation.relname = 'agent_child_attempt_recovery_journals'
          AND pg_constraint_row.conname = 'agent_child_attempt_recovery_journals_task_is_child_check'`, [schema])
    expect(constraint.rows).toEqual([{ validated: false }])
    const legacyRow = await admin!.query<{ rowCount: string }>(
      `SELECT count(*)::text AS "rowCount" FROM "${schema}"."agent_child_attempt_recovery_journals" WHERE "id" = $1`, [legacyRootJournalId])
    expect(legacyRow.rows).toEqual([{ rowCount: "1" }])
    await expect(admin!.query(`UPDATE "${schema}"."agent_child_attempt_recovery_journals"
      SET "taskId" = "rootTaskId" WHERE "id" = $1`, [legacyRootJournalId]))
      .rejects.toMatchObject({ code: "23514" })

    const journalId = `journal-${suffix}`
    await expect(admin!.query(`INSERT INTO "${schema}"."agent_child_attempt_recovery_journals"
      ("id", "schemaVersion", "throughSequence", "userId", "sessionId", "turnId", "rootTaskId", "taskId", "taskAttempt",
       "leaseOwnerId", "turnLeaseVersion", "stepId", "stepAttempt", "modelStartedEventId")
      VALUES ($1, 'agent-harness.v2.child-attempt-recovery.v1', 0, 'user-a', 'session-a', 'turn-a', 'root-a',
        'root-a', 1, 'child-worker-a', 0, 'step-a', 1, $2)`, [`root-journal-${suffix}`, `root-event-${suffix}`]))
      .rejects.toMatchObject({ code: "23514" })
    await admin!.query(`INSERT INTO "${schema}"."agent_child_attempt_recovery_journals"
      ("id", "schemaVersion", "throughSequence", "userId", "sessionId", "turnId", "rootTaskId", "taskId", "taskAttempt",
       "leaseOwnerId", "turnLeaseVersion", "stepId", "stepAttempt", "modelStartedEventId")
      VALUES ($1, 'agent-harness.v2.child-attempt-recovery.v1', 1, 'user-a', 'session-a', 'turn-a', 'root-a',
        'child-a', 1, 'child-worker-a', 0, 'step-a', 1, $2)`, [journalId, `event-${suffix}`])
    const records = `"${schema}"."agent_child_attempt_recovery_journal_records"`
    const record = (kind: string, sequence = 1, route = false) => admin!.query(
      `INSERT INTO ${records} ("journalId", "sequence", "schemaVersion", "kind"${route ? ', "routeAttemptId", "provider", "model"' : ""})
        VALUES ($1, $2, 'agent-harness.v2.child-attempt-recovery-sequence.v1', $3${route ? ", 'route-1', 'provider-a', 'model-a'" : ""})`,
      [journalId, sequence, kind])

    await expect(record("usage_settled", 1, true)).rejects.toMatchObject({ code: "23514" })
    await expect(record("budget_settlement_unknown", 1)).rejects.toMatchObject({ code: "23514" })
    await expect(record("finish_committed", 1)).rejects.toMatchObject({ code: "23514" })
    await expect(record("web_authorized", 1, true)).rejects.toMatchObject({ code: "23514" })
    await expect(admin!.query(`UPDATE "${schema}"."agent_child_attempt_recovery_journals"
      SET "throughSequence" = 10001 WHERE "id" = $1`, [journalId]))
      .rejects.toMatchObject({ code: "23514" })
    await record("checkpoint_pre_provider")
    await expect(admin!.query(`DELETE FROM "${schema}"."agent_child_attempt_recovery_journals" WHERE "id" = $1`, [journalId]))
      .rejects.toMatchObject({ code: "23503" })
  })

  it("has no foreign-key cascade from mutable task history", async () => {
    const fks = await admin!.query<{ tableName: string; constraintName: string; deleteAction: string; referencedTable: string }>(
      `SELECT relation.relname AS "tableName", pg_constraint_row.conname AS "constraintName",
          pg_constraint_row.confdeltype::text AS "deleteAction", referenced.relname AS "referencedTable"
        FROM pg_constraint AS pg_constraint_row JOIN pg_class AS relation ON relation.oid = pg_constraint_row.conrelid
        JOIN pg_class AS referenced ON referenced.oid = pg_constraint_row.confrelid
        JOIN pg_namespace AS namespace ON namespace.oid = relation.relnamespace
        WHERE namespace.nspname = $1 AND pg_constraint_row.contype = 'f'`, [schema])
    expect(fks.rows).toEqual([expect.objectContaining({
      tableName: "agent_child_attempt_recovery_journal_records", deleteAction: "r",
      referencedTable: "agent_child_attempt_recovery_journals",
    })])
  })
})
