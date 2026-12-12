import type pg from "pg"
import { describe, expect, it, vi } from "vitest"
import { assertDurableWaitCreatePools, DurableWaitCreateConfigError, inspectDurableWaitCreatePools, resolveDurableWaitCreateConfig } from "./durable-wait-create-config.js"

type Identity = {
  databaseName: string; databaseOid: string; serverAddress: string | null; serverPort: number | null; postmasterStartedAt: string
  login: string; sessionLogin: string; elevated: boolean; functionInstalled: boolean; canExecute: boolean; capabilityMember: boolean
  directCapabilityMember: boolean; capabilityAdmin: boolean; capabilityRoleSafe: boolean; tablesReady: boolean; directTableAccess: boolean
  capabilitySchemaCreate: boolean; definerRoleSafe: boolean; gateReadReady: boolean
}
const base: Identity = { databaseName: "test", databaseOid: "123", serverAddress: "127.0.0.1", serverPort: 55439,
  postmasterStartedAt: "2026-12-11T00:00:00Z", login: "worker_login", sessionLogin: "worker_login", elevated: false,
  functionInstalled: true, canExecute: false, capabilityMember: false, directCapabilityMember: false, capabilityAdmin: false,
  capabilityRoleSafe: true, tablesReady: true, directTableAccess: false, capabilitySchemaCreate: false, definerRoleSafe: true, gateReadReady: true }
type IdentityQuery = Readonly<{ sql: string; values: readonly unknown[] }>
function pool(row: Identity, capture?: (query: IdentityQuery) => void): Pick<pg.Pool, "connect"> {
  const client = { query: vi.fn(async (sql: string, values: readonly unknown[] = []) => {
    capture?.({ sql, values }); return { rows: [row] }
  }), release: vi.fn() }
  return { connect: vi.fn(async () => client) } as unknown as Pick<pg.Pool, "connect">
}
const capability: Identity = { ...base, login: "wait_login", sessionLogin: "wait_login", canExecute: true,
  capabilityMember: true, directCapabilityMember: true }

describe("durable Wait create runtime configuration", () => {
  it("keeps capability disabled when both settings are absent", () => {
    expect(resolveDurableWaitCreateConfig({} as NodeJS.ProcessEnv)).toBeUndefined()
  })
  it.each([
    { DURABLE_WAIT_CREATE_DATABASE_URL: "postgresql://wait:secret@localhost/test" },
    { DURABLE_WAIT_CREATE_HMAC_KEY_HEX: "a".repeat(64) },
    { DURABLE_WAIT_CREATE_DATABASE_URL: "postgresql://wait:secret@localhost/test", DURABLE_WAIT_CREATE_HMAC_KEY_HEX: "a".repeat(62) },
    { DURABLE_WAIT_CREATE_DATABASE_URL: "https://wait:secret@localhost/test", DURABLE_WAIT_CREATE_HMAC_KEY_HEX: "a".repeat(64) },
  ])("rejects partial or malformed opt-in without exposing its value", values => {
    expect(() => resolveDurableWaitCreateConfig(values as NodeJS.ProcessEnv)).toThrow(DurableWaitCreateConfigError)
  })
  it("accepts a complete server-side configuration", () => {
    const config = resolveDurableWaitCreateConfig({ DURABLE_WAIT_CREATE_DATABASE_URL: "postgresql://wait:secret@localhost/test",
      DURABLE_WAIT_CREATE_HMAC_KEY_HEX: "ab".repeat(32) } as NodeJS.ProcessEnv)
    expect(config?.key.byteLength).toBe(32)
    expect(config?.databaseUrl).toContain("localhost/test")
  })
  it("requires distinct non-elevated logins on the same live database with no table grants", async () => {
    await expect(assertDurableWaitCreatePools({ workerPool: pool(base), capabilityPool: pool(capability) })).resolves.toBeUndefined()
  })
  it("checks definer ownership against protected app tables while allowing its private key and nonce tables", async () => {
    const calls: IdentityQuery[] = []
    const readiness = await inspectDurableWaitCreatePools({ workerPool: pool(base, query => calls.push(query)), capabilityPool: pool(capability) })
    const query = calls[0]
    const appTables = ["agent_sessions", "agent_turns", "agent_steps", "sub_agent_tasks", "agent_wait_conditions",
      "agent_executions", "agent_items", "agent_events", "agent_outbox", "agent_tool_result_references",
      "agent_artifact_version", "agent_artifact"]
    const privateTables = ["agent_durable_wait_create_key_v1", "agent_durable_wait_create_nonce_v1"]
    expect(readiness.workerDefinerRoleSafe && readiness.capabilityDefinerRoleSafe).toBe(true)
    expect(query?.sql).toContain('relation.relname = ANY($6::text[]) AND relation.relowner = owner.oid')
    expect(query?.sql).toContain('FROM unnest($3::text[]) AS table_name')
    expect(query?.values[1]).toEqual(["agent_sessions", "agent_turns", "agent_steps", "sub_agent_tasks", "agent_wait_conditions"])
    expect(query?.values[2]).toEqual([...appTables, ...privateTables])
    expect(query?.values[5]).toEqual(appTables)
    expect(query?.values[5]).not.toEqual(expect.arrayContaining(privateTables))
  })
  it.each([
    ["different database", { capability: { ...capability, databaseOid: "other" } }],
    ["worker is elevated", { worker: { ...base, elevated: true } }],
    ["worker can call capability", { worker: { ...base, canExecute: true } }],
    ["cap login is elevated", { capability: { ...capability, elevated: true } }],
    ["cap login has inherited table rights", { capability: { ...capability, directTableAccess: true } }],
    ["cap login can create in a capability schema", { capability: { ...capability, capabilitySchemaCreate: true } }],
    ["definer role has a direct or indirect SET ROLE member", { capability: { ...capability, definerRoleSafe: false } }],
    ["Scheduled Gate read views or functions are unavailable", { capability: { ...capability, gateReadReady: false } }],
    ["capability role can login", { capability: { ...capability, capabilityRoleSafe: false } }],
    ["capability role is inherited", { capability: { ...capability, directCapabilityMember: false } }],
    ["function or RLS setup is missing", { capability: { ...capability, tablesReady: false } }],
  ] as const)("fails closed when %s", async (_label, patch) => {
    const worker = { ...base, ...("worker" in patch ? patch.worker : {}) }
    const cap = { ...capability, ...("capability" in patch ? patch.capability : {}) }
    await expect(assertDurableWaitCreatePools({ workerPool: pool(worker), capabilityPool: pool(cap) })).rejects.toThrow(DurableWaitCreateConfigError)
  })
})
