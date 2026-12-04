import type pg from "pg"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import {
  EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION, EXPLICIT_OBJECTIVE_HISTORY_ORIGIN,
  EXPLICIT_OBJECTIVE_INCOMPATIBLE_INPUT_KEYS,
} from "./root-task-history-origin.js"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import { ROOT_TASK_HISTORY_CHRONOLOGY_WITNESS_SCHEMA_VERSION } from "./root-task-history-chronology-witness.js"
import { readRootTaskHistoryEligibleSource } from "./root-task-history-eligible-window-source.js"
import { rootTaskHistoryEligibleScopeKey } from "./root-task-history-eligible-window.js"
import { rootTaskHistoryObjectiveDigest } from "./root-task-history-fence.js"
import { buildRootTaskHistoryCrossSessionWindow } from "./root-task-history-source-window.js"

const mocks = vi.hoisted(() => ({
  assertTransaction: vi.fn(),
  validTerminalReceipt: vi.fn(),
  readTerminalReceipt: vi.fn(),
  lockLocator: vi.fn(),
}))
vi.mock("./root-task-history-chronology-witness.js", async importOriginal => {
  const actual = await importOriginal<typeof import("./root-task-history-chronology-witness.js")>()
  return { ...actual, assertRootTaskHistoryChronologyTransaction: mocks.assertTransaction,
    readVerifiedRootTerminalChronologyReceipt: mocks.readTerminalReceipt }
})
vi.mock("./root-task-history-chronology-locator.js", async importOriginal => {
  const actual = await importOriginal<typeof import("./root-task-history-chronology-locator.js")>()
  return { ...actual, lockRootTerminalChronologyLocator: mocks.lockLocator }
})
vi.mock("./objective-history-projection.js", async importOriginal => {
  const actual = await importOriginal<typeof import("./objective-history-projection.js")>()
  return { ...actual, isValidRootObjectiveHistoryTerminalReceipt: mocks.validTerminalReceipt }
})

const owner = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1" }
const lock = { userId: owner.userId } as Parameters<typeof readRootTaskHistoryEligibleSource>[2]
const objective = { goal: "Compare matching roles", successCriteria: ["Report a result"] }
const digest = rootTaskHistoryObjectiveDigest(objective, objective)!
const version = OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION
const terminalId = `turn:${owner.turnId}:event:turn-failed:no_progress`
const witnessId = "agent-root-task-history-chronology-witness-1"
const xid8 = "18446744073709551614"
type Call = { sql: string; args: readonly unknown[] }
type Options = {
  noSession?: boolean; sessionUser?: string; sessionStatus?: string; noTurn?: boolean; noRaw?: boolean; duplicateRaw?: boolean
  source?: string; input?: unknown; executionMode?: string; digest?: string; encoding?: string; locator?: "missing" | "stale"
  receiptValid?: boolean; receiptXid8?: string; receiptEventId?: string
}

function fixture(options: Options = {}) {
  const calls: Call[] = []
  const sourceRow = { ...objective, input: options.input ?? objective, source: options.source ?? "user", status: "failed",
    objectiveDigest: options.digest ?? digest, objectiveIndexSemanticsVersion: version, executionMode: options.executionMode,
    serverEncoding: options.encoding ?? "UTF8" }
  const rawRow = { terminalEventId: terminalId, witnessEventId: witnessId, xid8 }
  const client = { query: vi.fn(async (sql: string, args: readonly unknown[] = []) => {
    calls.push({ sql, args })
    if (sql.startsWith('SELECT "id", "userId", "status"')) return { rows: options.noSession ? [] : [{ id: owner.sessionId,
      userId: options.sessionUser ?? owner.userId, status: options.sessionStatus ?? "completed" }] }
    if (sql.startsWith('SELECT turn."input"')) return { rows: options.noTurn ? [] : [sourceRow] }
    if (sql.startsWith('SELECT event."id" AS "terminalEventId"')) return { rows: options.noRaw ? [] : options.duplicateRaw
      ? [rawRow, { ...rawRow, terminalEventId: "other-event" }] : [rawRow] }
    throw new Error(`Unexpected source proof query: ${sql}`)
  }) }
  mocks.lockLocator.mockImplementation(async (boundClient: unknown, scope: Record<string, unknown>) => {
    expect(boundClient).toBe(client)
    expect(scope).toEqual({ ...owner, status: "failed" })
    if (options.locator === "missing") return undefined
    return { terminalEventId: terminalId, terminalWitnessEventId: witnessId,
      terminalWitnessXid8: options.locator === "stale" ? "17" : xid8 }
  })
  mocks.validTerminalReceipt.mockImplementation(async (boundClient: unknown, scope: Record<string, unknown>, id: string) => {
    expect(boundClient).toBe(client)
    expect(scope).toEqual({ ...owner, status: "failed" })
    expect(id).toBe(terminalId)
    return options.receiptValid ?? true
  })
  mocks.readTerminalReceipt.mockImplementation(async (boundClient: unknown, scope: Record<string, unknown>, id: string) => {
    expect(boundClient).toBe(client)
    expect(scope).toEqual({ ...owner, status: "failed" })
    expect(id).toBe(terminalId)
    return { terminalEventId: terminalId, witness: { eventId: options.receiptEventId ?? witnessId, xid8: options.receiptXid8 ?? xid8 } }
  })
  return { client, calls }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.assertTransaction.mockResolvedValue(undefined)
})

describe("eligible history source proof", () => {
  it("matches the exact schema emitted by the chronology writer in both source windows", async () => {
    const fake = fixture()
    await readRootTaskHistoryEligibleSource(fake.client as unknown as pg.PoolClient, owner, lock)
    const eligibleSql = fake.calls[2]!.sql
    const crossSessionSql = buildRootTaskHistoryCrossSessionWindow({ currentSessionId: owner.sessionId,
      userId: owner.userId, currentTurnId: owner.turnId, currentStartXid8: "200", scheduledCriteria: null,
      objectiveDigest: digest, semanticsVersion: version, canonicalOrigin: JSON.stringify(["user", "none"]), limit: 1 }).sql
    const exactPredicate = `witness.payload = jsonb_build_object('schemaVersion', '${ROOT_TASK_HISTORY_CHRONOLOGY_WITNESS_SCHEMA_VERSION}'`
    const mistypedSchema = "agent-harness.v2.root_task_history_chronology_witness.v1"
    for (const sql of [eligibleSql, crossSessionSql]) {
      expect(sql).toContain(exactPredicate)
      expect(sql).not.toContain(mistypedSchema)
    }
  })

  it("returns only the exact closed tuple from the caller's client and performs no index writes", async () => {
    const fake = fixture()
    const result = await readRootTaskHistoryEligibleSource(fake.client as unknown as pg.PoolClient, owner, lock)
    const key = rootTaskHistoryEligibleScopeKey({ semanticsVersion: version, objectiveDigest: digest,
      canonicalOrigin: JSON.stringify(["user", "none"]), scheduledCriteria: null })
    expect(result).toEqual({ status: "proved", source: { ...owner, terminalEventId: terminalId, witnessEventId: witnessId,
      xid8, semanticsVersion: version, scopeKey: key } })
    expect(mocks.assertTransaction).toHaveBeenCalledWith(fake.client, owner.userId, lock)
    expect(fake.calls.map(call => call.sql.split("\n")[0])).toEqual([
      'SELECT "id", "userId", "status" FROM "agent_sessions"',
      'SELECT turn."input", turn."source", turn."status", turn."objectiveDigest",',
      'SELECT event."id" AS "terminalEventId", witness."id" AS "witnessEventId",',
    ])
    const sourceLock = fake.calls[0]!.sql
    expect(sourceLock).toContain('"id" = $1 AND "userId" = $2 FOR UPDATE')
    expect(fake.calls[1]!.sql).toContain("FOR UPDATE OF turn, root")
    const raw = fake.calls[2]!
    expect(raw.args).toEqual([owner.sessionId, owner.userId, owner.turnId, owner.rootTaskId, null, version, digest])
    expect(raw.sql).toContain('FROM "agent_items" AS graph_item')
    expect(raw.sql).toContain("LIMIT 2")
    expect(raw.sql).not.toContain('turn."terminalEventId"')
    expect(raw.sql).toContain("selectedJobPreparation")
    expect(fake.calls.every(call => !/^\s*(INSERT|UPDATE|DELETE|CREATE|ALTER)\b/i.test(call.sql))).toBe(true)
    expect(fake.calls.some(call => call.sql.includes("agent_root_history_eligible"))).toBe(false)
    expect(mocks.readTerminalReceipt).toHaveBeenCalledWith(fake.client, { ...owner, status: "failed" }, terminalId)
  })

  it.each([
    { ...objective, intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT },
    { input: { ...objective, intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } },
  ])("proves an exact Objective in its own raw domain with one persisted intent", async input => {
    const semanticsVersion = EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION
    const fake = fixture({ input, executionMode: "canonical_task_graph" })
    const key = rootTaskHistoryEligibleScopeKey({ semanticsVersion, objectiveDigest: digest,
      canonicalOrigin: EXPLICIT_OBJECTIVE_HISTORY_ORIGIN, scheduledCriteria: null })
    await expect(readRootTaskHistoryEligibleSource(fake.client as unknown as pg.PoolClient, owner, lock, semanticsVersion))
      .resolves.toEqual({ status: "proved", source: { ...owner, terminalEventId: terminalId, witnessEventId: witnessId,
        xid8, semanticsVersion, scopeKey: key } })
    expect(fake.calls[1]?.sql).toContain('turn."executionMode"')
    const raw = fake.calls[2]!
    expect(raw.args).toEqual([owner.sessionId, owner.userId, owner.turnId, owner.rootTaskId, null, version, digest,
      JSON.stringify(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT), EXPLICIT_OBJECTIVE_INCOMPATIBLE_INPUT_KEYS])
    expect(raw.sql).toContain(`((turn."input" ? 'intent') <> COALESCE((turn."input"->'input') ? 'intent', FALSE))`)
    expect(raw.sql).toContain('turn."executionMode" = \'canonical_task_graph\'')
    expect(raw.sql).toContain('turn."input"->\'intent\' = $8::jsonb')
    expect(raw.sql).toContain('(turn."input"->\'input\')->\'intent\' = $8::jsonb')
    expect(raw.sql).toContain('NOT (turn."input" ?| $9::text[])')
    expect(mocks.readTerminalReceipt).toHaveBeenCalledWith(fake.client, { ...owner, status: "failed" }, terminalId)
  })

  it.each<Options>([
    {}, { executionMode: "legacy" }, { source: "automation", executionMode: "canonical_task_graph" },
    { input: { ...objective, intent: { kind: "objective_task_graph_execution", version: 1, extra: true } }, executionMode: "canonical_task_graph" },
    { input: { ...objective, intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, jobId: "hidden" }, executionMode: "canonical_task_graph" },
    { input: { ...objective, intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT,
      input: { ...objective, intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } }, executionMode: "canonical_task_graph" },
  ])("holds the explicit source proof closed even if SQL yields a tuple for %j", async options => {
    const fake = fixture({ input: { ...objective, intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT }, ...options })
    await expect(readRootTaskHistoryEligibleSource(fake.client as unknown as pg.PoolClient, owner, lock,
      EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION)).resolves.toEqual({ status: "incompatible", reason: "invalid_scope" })
    expect(mocks.readTerminalReceipt).not.toHaveBeenCalled()
  })

  it("does not interpret an explicit Objective as covered by the old domain", async () => {
    const fake = fixture({ input: { ...objective, intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT }, executionMode: "canonical_task_graph", noRaw: true })
    await expect(readRootTaskHistoryEligibleSource(fake.client as unknown as pg.PoolClient, owner, lock))
      .resolves.toEqual({ status: "ineligible" })
    expect(fake.calls[2]?.sql).not.toContain('turn."executionMode" = \'canonical_task_graph\'')
    expect(fake.calls[2]?.args).toHaveLength(7)
  })

  it.each<Options>([{ noRaw: true }, { sessionStatus: "archived" }, { noTurn: true }])(
    "keeps absent or excluded source positions ineligible: %j", async options => {
      const fake = fixture(options)
      await expect(readRootTaskHistoryEligibleSource(fake.client as unknown as pg.PoolClient, owner, lock))
        .resolves.toEqual({ status: "ineligible" })
      expect(mocks.readTerminalReceipt).not.toHaveBeenCalled()
    },
  )

  it.each<{ options: Options; reason: string }>([
    { options: { duplicateRaw: true }, reason: "ambiguous_raw_candidates" },
    { options: { locator: "missing" }, reason: "locator_mismatch" },
    { options: { locator: "stale" }, reason: "locator_mismatch" },
    { options: { digest: "b".repeat(64) }, reason: "invalid_scope" },
    { options: { source: "x".repeat(300) }, reason: "invalid_scope" },
    { options: { encoding: "SQL_ASCII" }, reason: "invalid_scope" },
    { options: { receiptValid: false }, reason: "invalid_receipt" },
    { options: { receiptXid8: "17" }, reason: "invalid_receipt" },
    { options: { receiptEventId: "other-witness" }, reason: "invalid_receipt" },
  ])("fails closed for mismatched evidence: $options", async ({ options, reason }) => {
    const fake = fixture(options)
    await expect(readRootTaskHistoryEligibleSource(fake.client as unknown as pg.PoolClient, owner, lock))
      .resolves.toEqual({ status: "incompatible", reason })
    expect(fake.calls.every(call => !/^\s*(INSERT|UPDATE|DELETE)\b/i.test(call.sql))).toBe(true)
  })

  it("uses skip-locked only for the private exact source mode", async () => {
    const fake = fixture()
    const result = await readRootTaskHistoryEligibleSource(fake.client as unknown as pg.PoolClient, owner, lock, undefined, { lockMode: "skip_locked" })
    expect(result.status).toBe("proved")
    expect(fake.calls[0]!.sql).toContain('"id" = $1 AND "userId" = $2 FOR UPDATE SKIP LOCKED')
    expect(fake.calls[1]!.sql).toContain("FOR UPDATE OF turn, root SKIP LOCKED")
    expect(fake.calls[0]!.args).toEqual([owner.sessionId, owner.userId])
    expect(fake.calls[1]!.args).toEqual([owner.sessionId, owner.userId, owner.turnId, owner.rootTaskId])
  })

  it("keeps the explicit v3 source domain when private source locks are nonblocking", async () => {
    const fake = fixture({ input: { ...objective, intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT }, executionMode: "canonical_task_graph" })
    const result = await readRootTaskHistoryEligibleSource(fake.client as unknown as pg.PoolClient, owner, lock,
      EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION, { lockMode: "skip_locked" })
    expect(result).toMatchObject({ status: "proved", source: { semanticsVersion: EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION } })
    expect(fake.calls[0]!.sql).toContain("FOR UPDATE SKIP LOCKED")
    expect(fake.calls[1]!.sql).toContain("FOR UPDATE OF turn, root SKIP LOCKED")
    expect(fake.calls[2]!.sql).toContain('turn."executionMode" = \'canonical_task_graph\'')
  })

  it.each([{ noSession: true }, { noTurn: true }])("fails closed without further proof when a private source lock is skipped: %j", async options => {
    const fake = fixture(options)
    await expect(readRootTaskHistoryEligibleSource(fake.client as unknown as pg.PoolClient, owner, lock, undefined, { lockMode: "skip_locked" }))
      .resolves.toEqual({ status: "ineligible" })
    expect(mocks.lockLocator).not.toHaveBeenCalled()
    expect(mocks.readTerminalReceipt).not.toHaveBeenCalled()
    expect(fake.calls).toHaveLength(options.noSession ? 1 : 2)
  })

  it("retains blocking defaults and rejects a malformed private mode", async () => {
    const ordinary = fixture()
    await readRootTaskHistoryEligibleSource(ordinary.client as unknown as pg.PoolClient, owner, lock)
    expect(ordinary.calls[0]!.sql).not.toContain("SKIP LOCKED")
    expect(ordinary.calls[1]!.sql).not.toContain("SKIP LOCKED")
    const malformed = fixture()
    await expect(readRootTaskHistoryEligibleSource(malformed.client as unknown as pg.PoolClient, owner, lock, undefined,
      { lockMode: "other" } as unknown as { lockMode: "skip_locked" })).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(malformed.calls).toHaveLength(0)
    const foreign = fixture({ sessionUser: "foreign" })
    await expect(readRootTaskHistoryEligibleSource(foreign.client as unknown as pg.PoolClient, owner, lock, undefined,
      { lockMode: "skip_locked" })).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(foreign.calls).toHaveLength(1)
  })

  it("rejects a foreign Session before reading Turn or locator evidence", async () => {
    const fake = fixture({ sessionUser: "user-other" })
    await expect(readRootTaskHistoryEligibleSource(fake.client as unknown as pg.PoolClient, owner, lock))
      .rejects.toMatchObject({ code: "persistence_conflict" })
    expect(fake.calls).toHaveLength(1)
    expect(mocks.lockLocator).not.toHaveBeenCalled()
  })
})
