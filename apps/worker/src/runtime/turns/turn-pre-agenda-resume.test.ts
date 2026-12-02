import type pg from "pg"
import { describe, expect, it, vi } from "vitest"
import { preAgendaProfileKey, readPreAgendaSuccessor } from "./turn-pre-agenda-resume.js"

const scope = { userId: "owner", sessionId: "session", turnId: "turn", rootTaskId: "root" }
const previous = { id: "step-a", ordinal: 4, cursor: 9n, inputIds: ["original"] }
const latest = { id: "step-b", ordinal: 6, cursor: 13n, inputIds: ["steer"] }
const snapshot = { provider: "fixture", model: "model-a", nativeTools: true }
const start = { ...scope, id: "started-b", taskId: scope.rootTaskId, actor: "orchestrator", itemId: null,
  correlationId: latest.id, idempotencyKey: "turn:turn:event:step-started:step-b", sequence: "12",
  payload: { stepId: latest.id, ordinal: latest.ordinal, taskId: scope.rootTaskId }, modelProfileSnapshot: snapshot }

describe("private pre-agenda successor proof", () => {
  it("binds the persisted profile and original causal event while allowing a child ordinal between Root Steps", async () => {
    const query = vi.fn(async (_sql: string, _values?: readonly unknown[]) => ({ rows: [start] }))
    const client = { query } as unknown as Pick<pg.PoolClient, "query">
    await expect(readPreAgendaSuccessor(client, scope, previous, latest, 11n)).resolves.toEqual({
      eventId: start.id, sequence: 12n, profileKey: preAgendaProfileKey(snapshot),
    })
    expect(query.mock.calls[0]?.[0]).toContain('step."modelProfileSnapshot"')
    expect(query.mock.calls[0]?.[0]).toContain('AND (other."taskId" IS NULL OR other."taskId" = $3)')
    expect(query.mock.calls[0]?.[1]?.slice(0, 7)).toEqual(["session", "turn", "root", latest.id, 6, "13", '["steer"]'])
  })

  it.each([{ ...start, sequence: "11" }, { ...start, actor: "user" }, { ...start, modelProfileSnapshot: null }])(
    "rejects a stale start, incorrect actor or missing model snapshot", async row => {
      const client = { query: vi.fn(async () => ({ rows: [row] })) } as unknown as Pick<pg.PoolClient, "query">
      await expect(readPreAgendaSuccessor(client, scope, previous, latest, 11n)).resolves.toBeNull()
    },
  )
})
