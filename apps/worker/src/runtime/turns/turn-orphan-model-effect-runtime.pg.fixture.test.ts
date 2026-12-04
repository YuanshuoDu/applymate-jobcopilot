import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { redactSensitiveText } from "@jobcopilot/shared"
import { prepareCanonicalEffectAgenda, seedCanonicalEffectRuntime } from "./turn-orphan-model-effect-runtime.pg.fixture.js"
const mocks = vi.hoisted(() => ({ claim: vi.fn(), checkpoint: vi.fn() }))
vi.mock("../context/input-claim-store.js", () => ({ createPgInputClaimStore: () => ({
  withTransaction: async (run: (tx: object) => Promise<void>) => run({ claimInputs: mocks.claim, persistCheckpoint: mocks.checkpoint }),
}) }))
const url = "postgresql://postgres:postgres@127.0.0.1:5432/applymate_agent_brain_ci"
const scope = { userId: "oefc-abc-user", sessionId: "oefc-abc-session", turnId: "oefc-abc-turn", rootTaskId: "oefc-abc-root" }
function db() { const calls: string[] = []; return { calls, query: vi.fn(async (sql: string, _values?: readonly unknown[]) => { calls.push(sql); return { rows: [], command: sql } }) } }
describe("canonical effect runtime fixture", () => {
  beforeEach(() => { vi.stubEnv("AGENT_RUNTIME_PG_TEST_URL", url); vi.stubEnv("DATABASE_URL", url); vi.stubEnv("AGENT_RUNTIME_PG_TEST_DISPOSABLE", "true"); vi.stubEnv("AGENT_RUNTIME_PG_TEST_REQUIRED", "true"); vi.clearAllMocks() })
  afterEach(() => vi.unstubAllEnvs())
  it("refuses unsafe database and non-synthetic owner before SQL", async () => {
    const client = db()
    await expect(seedCanonicalEffectRuntime(client as never, { ...scope, userId: "real-user" })).rejects.toThrow("scope")
    await expect(seedCanonicalEffectRuntime(client as never, { ...scope, turnId: "oefc-other-turn" })).rejects.toThrow("scope")
    vi.stubEnv("DATABASE_URL", "postgresql://example.invalid/real")
    await expect(seedCanonicalEffectRuntime(client as never, scope)).rejects.toThrow("guard")
    expect(client.query).not.toHaveBeenCalled()
  })
  it("seeds ordinary facts only and requires acknowledged COMMIT", async () => {
    const client = db(), fixture = await seedCanonicalEffectRuntime(client as never, scope)
    expect(fixture.owner.rootTaskId).toBe(scope.rootTaskId)
    expect(client.calls[0]).toBe("BEGIN"); expect(client.calls.at(-1)).toBe("COMMIT")
    const sql = client.calls.join("\n")
    expect(sql).toContain("input.accepted"); expect(sql).toContain("follow_up")
    expect(sql).not.toContain("model.started"); expect(sql).not.toContain('INSERT INTO "agent_steps"')
    expect(sql).not.toContain('INSERT INTO "agent_outbox"'); expect(sql).not.toContain('"proof"')
    const invalid = db(); invalid.query.mockImplementation(async (sql: string) => ({ rows: [], command: sql === "COMMIT" ? "ROLLBACK" : sql }))
    await expect(seedCanonicalEffectRuntime(invalid as never, scope)).rejects.toThrow("commit_unconfirmed")
  })
  it("redacts the accepted-event message ID while retaining the original input and message for numeric suffixes", async () => {
    const id = "oefc-12345678901234567890", scoped = { userId: `${id}-user`, sessionId: `${id}-session`, turnId: `${id}-turn`, rootTaskId: `${id}-root` }
    const client = db(), result = await seedCanonicalEffectRuntime(client as never, scoped)
    const call = client.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO "agent_events"'))
    const params = call?.[1] as unknown as unknown[]
    const event = JSON.parse(String(params[5])) as Record<string, unknown>, messageId = `${scoped.rootTaskId}:message`
    expect(redactSensitiveText(messageId)).not.toBe(messageId)
    expect(event.clientMessageId).toBe(redactSensitiveText(messageId)); expect(event.inputId).toBe(result.inputId)
    const turn = client.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO "agent_turns"'))
    expect(JSON.parse(String((turn?.[1] as unknown as unknown[])[3])).clientMessageId).toBe(messageId)
    const item = client.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO "agent_items"'))
    expect(JSON.parse(String((item?.[1] as unknown as unknown[])[3])).clientMessageId).toBe(messageId)
  })
  it("passes the mock Store agenda proof through before writing pre-model events", async () => {
    const fixture = await seedCanonicalEffectRuntime(db() as never, scope)
    const proof = { kind: "fresh_objective_agenda" as const, stepId: fixture.stepId }
    const startStep = vi.fn(async () => ({ id: fixture.stepId, ordinal: 0, ordinaryAgenda: proof }))
    const appendEvent = vi.fn(async (event: { id: string }) => ({ id: event.id }))
    mocks.claim.mockResolvedValue({ inputs: [], newlyClaimedInputIds: [fixture.inputId] }); mocks.checkpoint.mockResolvedValue(undefined)
    const result = await prepareCanonicalEffectAgenda({ startStep, appendEvent } as never, {} as never, fixture)
    expect(result.step.ordinaryAgenda).toBe(proof); expect(result.agendaEventId).toBe(`${fixture.stepId}:agenda`)
    expect(appendEvent.mock.calls.map(([event]) => event)).toEqual([
      expect.objectContaining({ type: "step.started" }), expect.objectContaining({ type: "cognitive.agenda", causationId: `${fixture.stepId}:started` }),
    ])
    expect(mocks.claim).toHaveBeenCalledOnce(); expect(mocks.checkpoint).toHaveBeenCalledOnce()
  })
})
