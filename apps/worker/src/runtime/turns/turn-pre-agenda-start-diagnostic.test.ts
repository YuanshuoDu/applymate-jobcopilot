import type pg from "pg"
import { describe, expect, it, vi } from "vitest"
import { OBJECTIVE_LOCATION_STEER_ACCEPTED_EVENT_TYPE, OBJECTIVE_LOCATION_STEER_SCHEMA_VERSION } from "@jobcopilot/agent-protocol"
import type { TurnExecutionOwnerFence } from "../execution-owner.js"
import { diagnosePreAgendaStartFailure, type PreAgendaStartDiagnostic } from "./turn-pre-agenda-start-diagnostic.js"
import { rootTaskHistorySessionAuthorizationEventId } from "./turn-pre-agenda-resume.js"

const owner: TurnExecutionOwnerFence = { kind: "turn", userId: "user", sessionId: "session", turnId: "turn",
  taskId: "root", rootTaskId: "root", ownerId: "worker", leaseVersion: 3, leaseExpiresAt: new Date(0) }
const latest = { id: "step-b", ordinal: 1, cursor: 9n, inputIds: ["input-a"] }
const healthy = {
  scope_valid: true, step_present: true, step_valid: true, step_item: false, step_wait: false, sibling_step: false,
  start_present: true, start_wrong_type: false, start_ambiguous: false, start_identity_valid: true, start_boundary_valid: true,
  start_payload_valid: true, start_profile_valid: true, direct_effect: false, causal_effect: false, post_boundary_event: false,
  post_boundary_session_authorization: false,
}
function client(row: Record<string, unknown> | undefined) {
  const query = vi.fn(async (_sql: string, _values?: readonly unknown[]) => ({ rows: row ? [row] : [] }))
  return { query, client: { query } as unknown as Pick<pg.PoolClient, "query"> }
}

describe("closed pre-agenda start diagnostics", () => {
  it("uses the exact owner, lease, Step, and current admission window", async () => {
    const { client: db, query } = client(healthy)
    await expect(diagnosePreAgendaStartFailure({ client: db, owner, latest, previous: { ...latest, id: "step-a", ordinal: 0 },
      closed: 0n, committedAgendaId: "agenda" })).resolves.toEqual(["step_start_diag_unclassified"])
    expect(query).toHaveBeenCalledTimes(1)
    expect(query.mock.calls[0]?.[1]).toEqual([
      owner.sessionId, owner.turnId, owner.userId, owner.rootTaskId, owner.ownerId, owner.leaseVersion,
      latest.id, latest.ordinal, "9", '["input-a"]', "0", `turn:${owner.turnId}:event:step-started:${latest.id}`,
      0, "step-a", "agenda", null, null, null, OBJECTIVE_LOCATION_STEER_ACCEPTED_EVENT_TYPE, OBJECTIVE_LOCATION_STEER_SCHEMA_VERSION,
      rootTaskHistorySessionAuthorizationEventId(owner.sessionId),
    ])
    const sql = query.mock.calls[0]?.[0]
    expect(sql).toContain('turn."leaseOwnerId"=$5 AND turn."leaseVersion"=$6')
    expect(sql).toContain('step."sessionId"=$1 AND step."turnId"=$2 AND step."taskId"=$4 AND step."id"=$7')
    expect(sql).toContain('event."idempotencyKey"=$12')
    expect(sql).toContain('later."payload"->\'payload\'->>\'stepId\'=$7')
    expect(sql).toContain('IS NOT TRUE) AS "post_boundary_event"')
    expect(sql).toContain('later."id"=$21')
    expect(sql).toContain('agenda."sequence">later."sequence"')
    expect(sql).toContain('(other."taskId" IS NULL OR other."taskId"=$4)')
    expect(sql).toContain('(other."ordinal">=$13 OR ($15::text IS NOT NULL AND other."status"=\'streaming\'))')
  })

  it("returns only fixed categories for start, Step, and event rejection branches", async () => {
    const row = { ...healthy, step_valid: false, step_item: true, step_wait: true, sibling_step: true,
      start_identity_valid: false, start_payload_valid: false, start_profile_valid: false,
      direct_effect: true, causal_effect: true, post_boundary_event: true, post_boundary_session_authorization: true }
    const result = await diagnosePreAgendaStartFailure({ client: client(row).client, owner, latest, closed: 0n, committedAgendaId: "agenda" })
    expect(result).toEqual([
      "step_start_diag_step_state", "step_start_diag_step_item", "step_start_diag_step_wait", "step_start_diag_sibling_step", "step_start_diag_sibling_single",
      "step_start_diag_start_identity", "step_start_diag_start_payload", "step_start_diag_start_profile",
      "step_start_diag_direct_effect", "step_start_diag_causal_effect", "step_start_diag_post_boundary_event",
      "step_start_diag_post_boundary_session_authorization_present",
    ])
    expect(result.every(value => typeof value === "string" && value.startsWith("step_start_diag_"))).toBe(true)
  })

  it("classifies a single owned older streaming sibling without exposing its identity", async () => {
    const row = { ...healthy, sibling_step: true, sibling_multiple: false, sibling_root: true,
      sibling_before_prior: true, sibling_first_attempt: true, sibling_streaming: true, private_id: "do-not-expose" }
    const result = await diagnosePreAgendaStartFailure({ client: client(row).client, owner, latest, closed: 0n })
    expect(result).toEqual(["step_start_diag_sibling_step", "step_start_diag_sibling_single", "step_start_diag_sibling_root",
      "step_start_diag_sibling_before_prior", "step_start_diag_sibling_first_attempt", "step_start_diag_sibling_streaming"])
    expect(JSON.stringify(result)).not.toContain("do-not-expose")
  })

  it("reports multiple or unscoped and higher-attempt sibling evidence without changing admission", async () => {
    const row = { ...healthy, sibling_step: true, sibling_multiple: true, sibling_unscoped: true,
      sibling_at_prior: true, sibling_other_attempt: true, sibling_nonstreaming: true }
    await expect(diagnosePreAgendaStartFailure({ client: client(row).client, owner, latest, closed: 0n })).resolves.toEqual([
      "step_start_diag_sibling_step", "step_start_diag_sibling_multiple", "step_start_diag_sibling_unscoped",
      "step_start_diag_sibling_at_prior", "step_start_diag_sibling_other_attempt", "step_start_diag_sibling_nonstreaming",
    ])
  })

  it.each([
    [{ ...healthy, scope_valid: false, step_item: true }, ["step_start_diag_scope_unavailable"]],
    [{ ...healthy, step_present: false, start_present: false }, ["step_start_diag_step_missing", "step_start_diag_start_absent"]],
    [{ ...healthy, start_present: false, start_wrong_type: true }, ["step_start_diag_start_wrong_type"]],
    [{ ...healthy, start_ambiguous: true }, ["step_start_diag_start_ambiguous"]],
    [{ ...healthy, start_boundary_valid: false }, ["step_start_diag_start_boundary"]],
  ] as const)("keeps the failure discriminator closed", async (row, expected) => {
    const { client: db } = client(row as Record<string, unknown>)
    await expect(diagnosePreAgendaStartFailure({ client: db, owner, latest, closed: 0n })).resolves.toEqual(expected)
  })

  it("uses the unavailable code when the read does not yield one summary row", async () => {
    const { client: db } = client(undefined)
    await expect(diagnosePreAgendaStartFailure({ client: db, owner, latest, closed: 0n })).resolves.toEqual(["step_start_diag_unavailable"])
  })

  it("keeps all diagnostic values inside the closed union", () => {
    const values: readonly PreAgendaStartDiagnostic[] = ["step_start_diag_agenda_linkage", "step_start_diag_agenda_order"]
    expect(values).toEqual(["step_start_diag_agenda_linkage", "step_start_diag_agenda_order"])
  })
})
