import type pg from "pg"
import { describe, expect, it, vi } from "vitest"
import { acquireRootTaskHistoryChronologyLock } from "./root-task-history-chronology-witness.js"
import {
  classifyRootTaskHistoryExplicitConsentGenerationStamp, readRootTaskHistoryExplicitConsentGeneration,
  runRootTaskHistoryExplicitConsentGenerationBuild,
  type RootTaskHistoryExplicitConsentBuildIntent,
} from "./root-task-history-explicit-consent-generation.js"

type Client = Pick<pg.PoolClient, "query">
type State = { generation: string; consentVersion: number } | undefined
type Row = Record<string, unknown>
const userId = "owner-1"
const table = '"agent_root_history_eligible_source_generations"'
const rows = (items: Row[] = [], command = "SELECT") => ({ rows: items, rowCount: items.length, command })

function fixture(initial?: State) {
  let generation = initial, epoch = 4, enabled = true, xid = "481516"
  const trace: string[] = []
  const query = vi.fn(async (sql: string, values: readonly unknown[] = []) => {
    if (sql.includes("pg_advisory_xact_lock")) {
      trace.push(values.length === 2 ? "chronology-lock" : "consent-lock")
      return rows([{}])
    }
    if (sql.includes("pg_current_xact_id")) return rows([{ xid8: xid }])
    if (sql.includes('FROM "User"')) {
      trace.push("consent-read")
      expect(values).toEqual([userId])
      return rows(enabled ? [{ id: userId, agentTaskHistoryMemoryEnabled: true,
        agentTaskHistoryMemoryConsentVersion: epoch }] : [])
    }
    if (sql.includes(`FROM ${table}`)) {
      trace.push(sql.includes("FOR UPDATE") ? "generation-lock" : "generation-read")
      expect(values).toEqual([userId, 3])
      return rows(generation ? [{ userId, semanticsVersion: 3, ...generation }] : [])
    }
    if (sql.startsWith(`INSERT INTO ${table}`)) {
      trace.push("generation-insert")
      expect(sql).toContain('("userId", "semanticsVersion", "generation", "consentVersion")')
      expect(values).toEqual([userId, 3, epoch])
      if (generation) return rows([])
      generation = { generation: "1", consentVersion: epoch }
      return rows([{ userId, semanticsVersion: 3, ...generation }], "INSERT")
    }
    if (sql.startsWith(`UPDATE ${table}`)) {
      trace.push("generation-rebind")
      expect(sql).toContain('existing."consentVersion" = $4')
      expect(sql).toContain('existing."generation" < 9223372036854775807::bigint')
      const [owner, semanticsVersion, priorGeneration, priorEpoch, nextEpoch] = values
      if (owner !== userId || !generation || generation.generation !== priorGeneration
        || semanticsVersion !== 3 || generation.consentVersion !== priorEpoch
        || generation.generation === "9223372036854775807") return rows([])
      generation = { generation: (BigInt(generation.generation) + 1n).toString(), consentVersion: Number(nextEpoch) }
      return rows([{ userId, semanticsVersion: 3, ...generation }], "UPDATE")
    }
    throw new Error("Unexpected explicit consent generation query")
  })
  return {
    client: { query } as unknown as Client, query, trace,
    setEpoch(value: number) { epoch = value }, setEnabled(value: boolean) { enabled = value },
    setGeneration(value: State) { generation = value }, setXid(value: string) { xid = value },
    generation: () => generation,
  }
}

async function lock(fake: ReturnType<typeof fixture>) {
  return acquireRootTaskHistoryChronologyLock(fake.client, userId)
}
const bootstrap: RootTaskHistoryExplicitConsentBuildIntent = { kind: "bootstrap", expectedConsentVersion: 4 }
const authorize = async () => true

describe("private explicit Objective consent generation", () => {
  it("classifies absent, older, current, and future stamps without changing the generation", async () => {
    const fake = fixture(), chronology = await lock(fake)
    await expect(classifyRootTaskHistoryExplicitConsentGenerationStamp(fake.client, userId, 4, chronology))
      .resolves.toEqual({ status: "absent" })
    fake.setGeneration({ generation: "8", consentVersion: 3 })
    await expect(classifyRootTaskHistoryExplicitConsentGenerationStamp(fake.client, userId, 4, chronology))
      .resolves.toEqual({ status: "older", sourceGeneration: "8", consentVersion: 3 })
    fake.setGeneration({ generation: "9", consentVersion: 4 })
    await expect(classifyRootTaskHistoryExplicitConsentGenerationStamp(fake.client, userId, 4, chronology))
      .resolves.toEqual({ status: "current", sourceGeneration: "9", consentVersion: 4 })
    fake.setGeneration({ generation: "10", consentVersion: 5 })
    await expect(classifyRootTaskHistoryExplicitConsentGenerationStamp(fake.client, userId, 4, chronology))
      .resolves.toEqual({ status: "future", sourceGeneration: "10", consentVersion: 5 })
    expect(fake.trace.filter(value => value === "generation-insert" || value === "generation-rebind")).toEqual([])
  })

  it("stamps first bootstrap, replays the same epoch, and advances only with that exact stamp", async () => {
    const fake = fixture(), chronology = await lock(fake)
    const first = await runRootTaskHistoryExplicitConsentGenerationBuild(fake.client, userId, bootstrap, chronology,
      async () => { fake.trace.push("native-anchor"); return true }, async () => "unexpected")
    expect(first).toEqual({ status: "bootstrapped", sourceGeneration: "1", replayed: false })
    expect(fake.generation()).toEqual({ generation: "1", consentVersion: 4 })
    expect(fake.trace.indexOf("consent-lock")).toBeLessThan(fake.trace.indexOf("consent-read"))
    expect(fake.trace.indexOf("generation-lock")).toBeLessThan(fake.trace.indexOf("native-anchor"))
    expect(fake.trace.indexOf("native-anchor")).toBeLessThan(fake.trace.indexOf("generation-insert"))

    fake.trace.length = 0
    await expect(runRootTaskHistoryExplicitConsentGenerationBuild(fake.client, userId, bootstrap, chronology, authorize,
      async () => "unexpected")).resolves.toEqual({ status: "bootstrapped", sourceGeneration: "1", replayed: true })
    expect(fake.trace).not.toContain("generation-insert")
    const advance: RootTaskHistoryExplicitConsentBuildIntent = {
      kind: "advance", expectedConsentVersion: 4, expectedSourceGeneration: "1",
    }
    await expect(runRootTaskHistoryExplicitConsentGenerationBuild(fake.client, userId, advance, chronology, authorize,
      async generation => `built-${generation}`)).resolves.toEqual({ status: "advanced", sourceGeneration: "1", value: "built-1" })
    await expect(readRootTaskHistoryExplicitConsentGeneration(fake.client, userId, 4, chronology))
      .resolves.toEqual({ status: "exact", sourceGeneration: "1", consentVersion: 4 })
    await expect(readRootTaskHistoryExplicitConsentGeneration(fake.client, userId, 5, chronology)).resolves.toEqual({ status: "unavailable" })
  })

  it("rebinds one strictly older epoch once and rejects stale delivery or a future stored epoch", async () => {
    const fake = fixture({ generation: "8", consentVersion: 4 }), chronology = await lock(fake)
    fake.setEpoch(5)
    const currentBootstrap = { ...bootstrap, expectedConsentVersion: 5 }
    await expect(runRootTaskHistoryExplicitConsentGenerationBuild(fake.client, userId, currentBootstrap, chronology,
      authorize, async () => "unexpected")).resolves.toEqual({ status: "bootstrapped", sourceGeneration: "9", replayed: false })
    expect(fake.generation()).toEqual({ generation: "9", consentVersion: 5 })
    await expect(runRootTaskHistoryExplicitConsentGenerationBuild(fake.client, userId, currentBootstrap, chronology,
      authorize, async () => "unexpected")).resolves.toEqual({ status: "bootstrapped", sourceGeneration: "9", replayed: true })
    expect(fake.trace.filter(value => value === "generation-rebind")).toHaveLength(1)

    fake.setGeneration({ generation: "10", consentVersion: 6 })
    await expect(runRootTaskHistoryExplicitConsentGenerationBuild(fake.client, userId, currentBootstrap, chronology,
      authorize, async () => "unexpected")).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(fake.generation()).toEqual({ generation: "10", consentVersion: 6 })
  })

  it("rejects stale consent and mismatched advance before native anchor or mutation", async () => {
    const fake = fixture({ generation: "8", consentVersion: 3 }), chronology = await lock(fake)
    fake.setEpoch(4)
    const stale: RootTaskHistoryExplicitConsentBuildIntent = { kind: "bootstrap", expectedConsentVersion: 3 }
    await expect(runRootTaskHistoryExplicitConsentGenerationBuild(fake.client, userId, stale, chronology,
      vi.fn(authorize), async () => "unexpected")).resolves.toEqual({ status: "unavailable" })
    const anchor = vi.fn(authorize)
    const wrongAdvance: RootTaskHistoryExplicitConsentBuildIntent = {
      kind: "advance", expectedConsentVersion: 4, expectedSourceGeneration: "7",
    }
    await expect(runRootTaskHistoryExplicitConsentGenerationBuild(fake.client, userId, wrongAdvance, chronology,
      anchor, async () => "unexpected")).resolves.toEqual({ status: "unavailable" })
    expect(anchor).not.toHaveBeenCalled()
    expect(fake.generation()).toEqual({ generation: "8", consentVersion: 3 })
    expect(fake.trace).not.toContain("generation-rebind")
  })

  it("does not reach generation admission or native anchor when consent is revoked", async () => {
    const fake = fixture(), chronology = await lock(fake), anchor = vi.fn(authorize)
    fake.setEnabled(false)
    await expect(runRootTaskHistoryExplicitConsentGenerationBuild(fake.client, userId, bootstrap, chronology,
      anchor, async () => "unexpected")).resolves.toEqual({ status: "unavailable" })
    expect(anchor).not.toHaveBeenCalled()
    expect(fake.trace).not.toContain("generation-lock")
    expect(fake.generation()).toBeUndefined()
  })

  it("keeps missing advances and missing native authority read-only and rejects malformed or max rows", async () => {
    const missing = fixture(), missingLock = await lock(missing)
    const advance: RootTaskHistoryExplicitConsentBuildIntent = {
      kind: "advance", expectedConsentVersion: 4, expectedSourceGeneration: "1",
    }
    const noAnchor = vi.fn(async () => false)
    await expect(runRootTaskHistoryExplicitConsentGenerationBuild(missing.client, userId, advance, missingLock,
      noAnchor, async () => "unexpected")).resolves.toEqual({ status: "unavailable" })
    await expect(runRootTaskHistoryExplicitConsentGenerationBuild(missing.client, userId, bootstrap, missingLock,
      noAnchor, async () => "unexpected")).resolves.toEqual({ status: "unavailable" })
    expect(noAnchor).toHaveBeenCalledTimes(1)
    expect(missing.generation()).toBeUndefined()

    const malformed = fixture({ generation: "1", consentVersion: -1 }), malformedLock = await lock(malformed)
    await expect(runRootTaskHistoryExplicitConsentGenerationBuild(malformed.client, userId, bootstrap, malformedLock,
      authorize, async () => "unexpected")).rejects.toMatchObject({ code: "persistence_conflict" })
    const full = fixture({ generation: "9223372036854775807", consentVersion: 3 }), fullLock = await lock(full)
    full.setEpoch(4)
    await expect(runRootTaskHistoryExplicitConsentGenerationBuild(full.client, userId, bootstrap, fullLock,
      authorize, async () => "unexpected")).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(full.generation()).toEqual({ generation: "9223372036854775807", consentVersion: 3 })
  })
})
