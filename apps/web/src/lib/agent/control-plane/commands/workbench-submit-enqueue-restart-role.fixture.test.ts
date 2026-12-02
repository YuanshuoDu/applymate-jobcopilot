import { Prisma } from "@prisma/client"
import { describe, expect, it } from "vitest"

import { artifactReadColumns } from "../../approval/workbench-submit-enqueue-role.fixture"
import { assertWorkbenchRestartRoleTarget, workbenchRestartRoleGrants } from "./workbench-submit-enqueue-restart-role.fixture"

const target = "postgresql://postgres:postgres@127.0.0.1:5432/applymate_agent_brain_ci"
const env = { CI: "true", DATABASE_URL: target, AGENT_RUNTIME_PG_TEST_URL: target, AGENT_RUNTIME_PG_TEST_REQUIRED: "true",
  AGENT_RUNTIME_PG_TEST_DISPOSABLE: "true", APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED: "true" }
const scope = { userId: "owner", sessionId: "session", jobId: "job", applicationTaskId: "task", approvalId: "approval:fill:turn" }

describe("protected Workbench restart role bounds", () => {
  it("requires the exact pre-existing disposable Linux runner", () => {
    expect(() => assertWorkbenchRestartRoleTarget(target, env, "linux")).not.toThrow()
    expect(() => assertWorkbenchRestartRoleTarget(target, env, "win32")).toThrow()
    expect(() => assertWorkbenchRestartRoleTarget(target, { ...env, APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED: "false" }, "linux")).toThrow()
    expect(() => assertWorkbenchRestartRoleTarget(target, { ...env, DATABASE_URL: target + "_other" }, "linux")).toThrow()
  })

  it("uses the material-only column grants and keeps the publisher read-only", () => {
    const { web, publisher } = workbenchRestartRoleGrants(scope)
    for (const [table, select] of Object.entries(artifactReadColumns)) {
      expect(web.find(grant => grant.table === table)).toMatchObject({ select })
      expect(web.find(grant => grant.table === table)?.predicate).toContain("'owner'")
    }
    expect(publisher.map(grant => grant.table)).toEqual(["agent_sessions", "agent_outbox"])
    expect(publisher.every(grant => !grant.update && !grant.insert)).toBe(true)
    expect(publisher[1]?.predicate).toContain("application.submit.enqueue-handoff.v1")
    expect(publisher[1]?.predicate).not.toContain("application.submit.dispatch")
  })

  it("limits the Prisma entitlement lookup to its projected and filtered columns for the exact owner", () => {
    const { web, publisher } = workbenchRestartRoleGrants(scope)
    const overrides = web.find(grant => grant.table === "user_feature_overrides")
    expect(overrides).toMatchObject({
      select: ["id", "userId", "featureKey", "enabled", "limit", "expiresAt"],
      predicate: `NULLIF(current_setting('app.user_id', true), '') = 'owner' AND ("userId" = 'owner')`,
    })
    expect(overrides?.insert).toBeUndefined()
    expect(overrides?.update).toBeUndefined()
    expect(publisher.some(grant => grant.table === "user_feature_overrides")).toBe(false)
  })

  it("grants only the runtime feature lookup's projected and filtered columns to the Web role", () => {
    const { web, publisher } = workbenchRestartRoleGrants(scope)
    const flag = web.find(grant => grant.table === "PlatformFeatureFlag")
    expect(flag?.select).toEqual(["id", "key", "environment", "enabled", "rolloutPercent", "targetPlans", "targetUserIds", "status", "rollbackAt"])
    expect(flag?.insert).toBeUndefined()
    expect(flag?.update).toBeUndefined()
    expect(publisher.some(grant => grant.table === "PlatformFeatureFlag")).toBe(false)
  })

  it("targets only physical columns from the migrated Prisma schema", () => {
    const { web, publisher } = workbenchRestartRoleGrants(scope)
    for (const grant of [...web, ...publisher]) {
      const model = Prisma.dmmf.datamodel.models.find(model => (model.dbName ?? model.name) === grant.table)
      expect(model, grant.table).toBeDefined()
      const fields = model?.fields.filter(field => field.kind !== "object").map(field => field.dbName ?? field.name)
      expect(fields, grant.table).toEqual(expect.arrayContaining([
        ...(grant.select === true ? [] : grant.select), ...(grant.insert ?? []), ...(grant.update ?? []),
      ]))
    }
  })

  it("allows only scoped lock and mutation operations needed by the actual writer", () => {
    const { web } = workbenchRestartRoleGrants(scope)
    expect(web.filter(grant => grant.lockOnly).map(grant => [grant.table, grant.update]))
      .toEqual([["agent_sessions", ["id"]], ["agent_turns", ["id"]], ["agent_approvals", ["id"]]])
    expect(web.filter(grant => grant.insert).map(grant => [grant.table, grant.insert])).toEqual([
      ["application_task_events", ["id", "taskId", "type", "actor", "body", "data", "createdAt"]],
      ["agent_outbox", ["id", "aggregateId", "idempotencyKey", "topic", "payload", "attemptCount", "createdAt"]],
      ["Activity", ["id", "userId", "jobId", "type", "text", "color", "createdAt"]],
    ])
    expect(web.find(grant => grant.table === "agent_outbox")).toMatchObject({ update: ["publishedAt"] })
    expect(() => workbenchRestartRoleGrants({ ...scope, approvalId: "invalid'scope" })).toThrow()
    expect(() => workbenchRestartRoleGrants({ ...scope, userId: "owner:wrong" })).toThrow()
  })
})