import { describe, expect, it } from "vitest"
import { PARKED_SETTLED_SOURCE_GRANTS } from "./application-task-full-loop.parked-settled-source-grants.fixture"
import { parkedSettledFillRoleGrants } from "./application-task-full-loop.parked-settled-fill.fixture"

describe("parked settled source fixture grants", () => {
  it("keeps source reads owner scoped and row-lock updates non-mutating", () => {
    expect(PARKED_SETTLED_SOURCE_GRANTS.map(grant => grant.table)).toEqual([
      "Resume", "persona_facts", "agent_artifact_review", "agent_artifact_version",
    ])
    for (const grant of PARKED_SETTLED_SOURCE_GRANTS) expect(grant.scope).toBe("owner")
    expect(PARKED_SETTLED_SOURCE_GRANTS.filter(grant => grant.lockOnly).map(grant => grant.table)).toEqual([
      "Resume", "persona_facts",
    ])
    expect(PARKED_SETTLED_SOURCE_GRANTS.filter(grant => grant.update && !grant.lockOnly)).toEqual([])
    expect(PARKED_SETTLED_SOURCE_GRANTS.flatMap(grant => grant.insert ?? [])).toEqual([])
  })

  it("adds only the source columns to the disposable Worker role", () => {
    const { worker, nomination } = parkedSettledFillRoleGrants("owner")
    for (const grant of PARKED_SETTLED_SOURCE_GRANTS) {
      const actual = worker.find(candidate => candidate.table === grant.table)
      expect(actual).toMatchObject({ scope: "owner", select: grant.select })
      expect(actual?.update).toEqual(grant.update)
      expect(actual?.insert).toBeUndefined()
      expect(actual?.lockOnly).toBe(grant.lockOnly)
      expect(nomination.some(candidate => candidate.table === grant.table)).toBe(false)
    }
    expect(nomination.map(grant => [grant.table, grant.select])).toEqual([
      ["agent_sessions", ["id", "userId"]], ["agent_outbox", ["id", "aggregateId", "topic", "publishedAt"]],
    ])
  })
})
