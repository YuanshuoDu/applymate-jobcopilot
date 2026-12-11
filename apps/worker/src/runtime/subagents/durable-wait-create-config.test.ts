import type pg from "pg"
import { describe, expect, it, vi } from "vitest"
import { assertDurableWaitCreatePools, DurableWaitCreateConfigError, resolveDurableWaitCreateConfig } from "./durable-wait-create-config.js"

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
function pool(row: Identity): Pick<pg.Pool, "connect"> {
  const client = { query: vi.fn(async () => ({ rows: [row] })), release: vi.fn() }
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
