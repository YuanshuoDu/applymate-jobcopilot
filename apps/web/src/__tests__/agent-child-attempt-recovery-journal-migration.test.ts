import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const migration = readFileSync(fileURLToPath(new URL("../../prisma/migrations/20261206150000_add_child_attempt_recovery_journal/migration.sql", import.meta.url)), "utf8")
const schema = readFileSync(fileURLToPath(new URL("../../prisma/schema.prisma", import.meta.url)), "utf8")

describe("child attempt recovery journal storage contract", () => {
  it("stores the complete child, Turn lease, Step attempt, and original model-start identity", () => {
    for (const column of ["userId", "sessionId", "turnId", "rootTaskId", "taskId", "taskAttempt", "leaseOwnerId",
      "turnLeaseVersion", "stepId", "stepAttempt", "modelStartedEventId", "throughSequence"]) expect(migration).toContain(`"${column}"`)
    expect(migration).toContain('"throughSequence" BETWEEN 0 AND 10000')
    expect(migration).toContain('"taskAttempt" > 0 AND "stepAttempt" > 0 AND "turnLeaseVersion" >= 0')
    expect(migration).toContain('UNIQUE ("modelStartedEventId")')
    expect(migration).toContain('PRIMARY KEY ("journalId", "sequence")')
  })

  it("keeps record shape finite and does not cascade with mutable runtime rows", () => {
    expect(migration).toContain('"kind" IN (')
    expect(migration).toContain('"sequence" BETWEEN 1 AND 10000')
    expect(migration).toContain('"routeAttemptId" IS NOT NULL')
    expect(migration).toContain('"outcome" IS NOT NULL')
    expect(migration).toContain('"settlement" IS NOT NULL')
    expect(migration).toContain('"resultDigest" IS NOT NULL')
    expect(migration).toContain('ON DELETE RESTRICT ON UPDATE RESTRICT')
    expect(migration).not.toMatch(/ON DELETE\s+CASCADE/i)
    expect(migration).not.toMatch(/\b(prompt|transcript|credential|secret|modelOutput|responseText)\s+(TEXT|JSONB|VARCHAR)/i)
  })

  it("does not grant a runtime writer and removes PUBLIC, candidate, and default-ACL grants", () => {
    expect(migration).toMatch(/aclexplode\(COALESCE\(relation\.relacl, acldefault\('r', relation\.relowner\)\)\)/)
    expect(migration).toContain("privileges.grantee <> relation.relowner")
    expect(migration).toContain('REVOKE ALL PRIVILEGES ON TABLE "agent_child_attempt_recovery_journals" FROM PUBLIC')
    expect(migration).toContain('REVOKE ALL PRIVILEGES ON TABLE "agent_child_attempt_recovery_journal_records" FROM PUBLIC')
    expect(migration).toContain("REVOKE ALL PRIVILEGES ON TABLE %I FROM PUBLIC CASCADE")
    expect(migration).toContain("REVOKE ALL PRIVILEGES ON TABLE %I FROM applymate_candidate CASCADE")
    expect(migration).not.toMatch(/^\s*GRANT\s+/im)
    expect(migration).not.toMatch(/CREATE\s+(ROLE|FUNCTION)|SECURITY\s+DEFINER/i)
    expect(migration).toContain('ALTER TABLE "agent_child_attempt_recovery_journals" FORCE ROW LEVEL SECURITY')
    expect(migration).toContain('ALTER TABLE "agent_child_attempt_recovery_journal_records" FORCE ROW LEVEL SECURITY')
  })

  it("keeps the models unavailable to generated application clients", () => {
    for (const modelName of ["AgentChildAttemptRecoveryJournal", "AgentChildAttemptRecoveryJournalRecord"]) {
      const start = schema.indexOf(`model ${modelName} {`)
      expect(start).toBeGreaterThanOrEqual(0)
      const end = schema.indexOf("\n}", start)
      expect(schema.slice(start, end)).toContain("@@ignore")
      if (modelName === "AgentChildAttemptRecoveryJournal") {
        expect(schema.slice(start, end)).toContain("throughSequence       Int      @default(0)")
      }
    }
  })
})
