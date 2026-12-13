import { Prisma } from "@prisma/client"
import { describe, expect, it } from "vitest"
import { assertWorkbenchRestartRoleTarget } from "./workbench-submit-enqueue-restart-role.fixture"
import { parkedSettledFillRoleGrants, parkedSettledFillUpdatePolicy, sanitizeParkedSettledFillTimeoutEvidence }
  from "./application-task-full-loop.parked-settled-fill.fixture"
import { shouldEnableParkedSettledFillRls } from "./application-task-full-loop.parked-settled-fill.fixture"

const target = "postgresql://postgres:postgres@127.0.0.1:5432/applymate_agent_brain_ci"
const env = { CI: "true", DATABASE_URL: target, AGENT_RUNTIME_PG_TEST_URL: target,
  AGENT_RUNTIME_PG_TEST_REQUIRED: "true", AGENT_RUNTIME_PG_TEST_DISPOSABLE: "true",
  APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED: "true" }

describe("parked settled Fill fixture roles", () => {
  it("distinguishes rows not checked from rows absent in the scoped read", () => {
    expect(sanitizeParkedSettledFillTimeoutEvidence({ turn: "not_checked", root: "missing", filler: "missing" }))
      .toEqual({ turn: "not_checked", root: "missing", filler: "missing" })
    expect(sanitizeParkedSettledFillTimeoutEvidence({ turn: "in_progress", root: "retry_scheduled", filler: "closed" }))
      .toEqual({ turn: "in_progress", root: "retry_scheduled", filler: "closed" })
    expect(sanitizeParkedSettledFillTimeoutEvidence({ turn: null, root: undefined, filler: "not_checked" }))
      .toEqual({ turn: "unavailable", root: "unavailable", filler: "not_checked" })
  })

  it("normalizes unexpected values without returning private row content", () => {
    const secret = "private-row-value-must-not-escape"
    const evidence = sanitizeParkedSettledFillTimeoutEvidence({ turn: secret, root: "failed", filler: { status: secret, error: secret } })
    expect(evidence).toEqual({ turn: "unavailable", root: "failed", filler: "unavailable" })
    expect(JSON.stringify(evidence)).not.toContain(secret)
  })

  it("reuses only the existing protected disposable Linux PostgreSQL target", () => {
    expect(() => assertWorkbenchRestartRoleTarget(target, env, "linux")).not.toThrow()
    expect(() => assertWorkbenchRestartRoleTarget(target, env, "win32")).toThrow()
    expect(() => assertWorkbenchRestartRoleTarget(target, { ...env, APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED: "false" }, "linux")).toThrow()
    expect(() => assertWorkbenchRestartRoleTarget(target, { ...env, DATABASE_URL: target + "_other" }, "linux")).toThrow()
  })

  it("keeps the readiness Worker role separate from metadata-only nomination", () => {
    const { worker, nomination } = parkedSettledFillRoleGrants("owner")
    const wait = worker.find(grant => grant.table === "agent_wait_conditions")
    expect(wait?.select).toEqual(["id", "userId", "sessionId", "consumedAt"])
    expect(wait?.insert).toBeUndefined()
    expect(wait?.update).toBeUndefined()
    expect(worker.find(grant => grant.table === "agent_approvals")?.select).toContain("impact")
    expect(worker.find(grant => grant.table === "agent_outbox")?.select).toContain("payload")
    expect(nomination.map(grant => [grant.table, grant.select])).toEqual([
      ["agent_sessions", ["id", "userId"]], ["agent_outbox", ["id", "aggregateId", "topic", "publishedAt"]],
    ])
    expect(nomination.every(grant => !grant.insert && !grant.update)).toBe(true)
    expect(nomination.find(grant => grant.table === "agent_outbox")?.select).not.toContain("payload")
    expect(nomination.find(grant => grant.table === "agent_outbox")?.predicate).toContain("'owner'")
  })

  it("uses only physical schema columns for every scoped role grant", () => {
    const grants = parkedSettledFillRoleGrants("owner")
    for (const grant of [...grants.worker, ...grants.nomination]) {
      const model = Prisma.dmmf.datamodel.models.find(candidate => (candidate.dbName ?? candidate.name) === grant.table)
      expect(model, grant.table).toBeDefined()
      const columns = model?.fields.filter(field => field.kind !== "object").map(field => field.dbName ?? field.name)
      expect(columns, grant.table).toEqual(expect.arrayContaining([
        ...grant.select, ...(grant.insert ?? []), ...(grant.update ?? []),
      ]))
      expect(grant.predicate, grant.table).toContain("current_setting('app.user_id'")
    }
  })

  it("contains the lock-only submit-attempt update and rejects invalid tenant identifiers", () => {
    const lockOnly = parkedSettledFillRoleGrants("owner").worker.filter(grant => grant.lockOnly)
    const attempt = lockOnly.find(grant => grant.table === "submission_attempt")
    expect(lockOnly.map(grant => grant.table)).toEqual([
      "agent_items", "agent_events", "agent_approvals", "application_task_events", "User", "submission_attempt", "Resume", "persona_facts",
    ])
    expect(lockOnly.every(grant => grant.update?.length === 1 && grant.update[0] === "id")).toBe(true)
    for (const grant of lockOnly) expect(parkedSettledFillUpdatePolicy(grant)).toEqual({ using: grant.predicate, check: "false" })
    expect(attempt).toMatchObject({ update: ["id"], lockOnly: true })
    expect(attempt?.predicate).toContain("'owner'")
    expect(() => parkedSettledFillRoleGrants("owner' OR true --")).toThrow()
    expect(() => parkedSettledFillRoleGrants(" owner")).toThrow()
  })

  it("enables RLS only for fixed scoped relations when the catalog says it is disabled", () => {
    expect(shouldEnableParkedSettledFillRls("agent_sessions", false)).toBe(true)
    expect(shouldEnableParkedSettledFillRls("agent_sessions", true)).toBe(false)
    expect(() => shouldEnableParkedSettledFillRls("agent_sessions", undefined)).toThrow()
    expect(() => shouldEnableParkedSettledFillRls("other_table", false)).toThrow()
  })
})
