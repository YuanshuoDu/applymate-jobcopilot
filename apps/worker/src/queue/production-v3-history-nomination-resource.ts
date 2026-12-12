import { Client, Pool, type PoolClient } from "pg"
import type { ProductionAgentFlags } from "../runtime/production-agent-flags.js"
import { ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE } from "./root-task-history-eligible-owner-build-job.js"
import {
  hasExplicitOwnerBuildNominationCapability,
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_NOMINATION_ROLE,
} from "./root-task-history-explicit-owner-build-dispatch-mode.js"
import type {
  RootTaskHistoryEligibleOwnerBuildDispatcherOptions,
  RootTaskHistoryEligibleOwnerBuildNominationPool,
} from "./root-task-history-eligible-owner-build-dispatcher.js"

const MODE_ENV = "AGENT_PRIVATE_ROOT_HISTORY_BUILD_MODE"
const NOMINATION_DSN_ENV = "AGENT_PRIVATE_ROOT_HISTORY_NOMINATION_DSN"
const TENANT_DSN_ENV = "DATABASE_URL"
const UNAVAILABLE = "owner_history_nomination_resource_unavailable"
const IDENTITY_QUERY_KEYS = new Set(["user", "host", "port"])
const UNSUPPORTED_DATABASE_QUERY_KEYS = new Set(["database", "dbname", "db"])

type Input = Readonly<{
  env: Record<string, string | undefined>
  productionFlags: ProductionAgentFlags
}>
type DatabaseAddress = Readonly<{ hostname: string; port: string; database: string; login: string }>
type Resource = Readonly<{
  dispatcherOptions: RootTaskHistoryEligibleOwnerBuildDispatcherOptions
  close(): Promise<void>
}>

function invalidConfiguration(): never {
  throw new Error(UNAVAILABLE)
}

function safeIdentityOverrides(url: URL): boolean {
  const seen = new Set<string>()
  for (const [rawKey, value] of url.searchParams) {
    const key = rawKey.toLowerCase()
    if (UNSUPPORTED_DATABASE_QUERY_KEYS.has(key)) return false
    if (!IDENTITY_QUERY_KEYS.has(key)) continue
    if (rawKey !== key || seen.has(key) || value.length === 0) return false
    seen.add(key)
  }
  return true
}

function canonicalHost(host: string): string {
  return host.startsWith("/") ? host : host.toLowerCase()
}

function databaseAddress(value: unknown): DatabaseAddress | undefined {
  if (typeof value !== "string" || value.length > 8192 || value.trim() !== value) return
  try {
    const url = new URL(value)
    if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") return
    if (!safeIdentityOverrides(url)) return
    if ((!url.username && !url.searchParams.get("user"))
      || (!url.hostname && !url.searchParams.get("host"))
      || !url.pathname || url.pathname === "/") return
    const client = new Client({ connectionString: value })
    if (typeof client.user !== "string" || !client.user || typeof client.host !== "string" || !client.host
      || typeof client.database !== "string" || !client.database || !Number.isSafeInteger(Number(client.port))) return
    return { hostname: canonicalHost(client.host), port: String(client.port), database: client.database, login: client.user }
  } catch { return }
}

function readNominationDsn(input: Input): string | undefined {
  const mode = input.env[MODE_ENV]
  if (mode === undefined) return
  if (mode !== ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE
    || input.productionFlags.taskGraphPlanningEnabled !== true
    || input.productionFlags.crossSessionRootTaskHistoryEnabled !== true) invalidConfiguration()
  const nominationValue = input.env[NOMINATION_DSN_ENV], tenant = databaseAddress(input.env[TENANT_DSN_ENV])
  const nomination = databaseAddress(nominationValue)
  if (!nominationValue || !tenant || !nomination || nomination.login === tenant.login
    || nomination.hostname !== tenant.hostname
    || nomination.port !== tenant.port || nomination.database !== tenant.database) invalidConfiguration()
  return nominationValue
}

function setFixedRole(pool: Pool): RootTaskHistoryEligibleOwnerBuildNominationPool {
  return Object.freeze({
    async connect() {
      let client: PoolClient | undefined
      try {
        client = await pool.connect()
        const role = await client.query(`SET ROLE "${ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_NOMINATION_ROLE}"`)
        if (role.command !== "SET") throw new Error()
        return client
      } catch {
        client?.release(true)
        throw new Error(UNAVAILABLE)
      }
    },
  })
}

async function attest(pool: RootTaskHistoryEligibleOwnerBuildNominationPool): Promise<void> {
  let client: PoolClient | undefined
  try {
    const checkedOutClient = await pool.connect()
    client = checkedOutClient
    if (!await hasExplicitOwnerBuildNominationCapability(checkedOutClient)) throw new Error()
    checkedOutClient.release()
  } catch {
    client?.release(true)
    throw new Error(UNAVAILABLE)
  }
}

/** Prepare the private v3 reader only when its explicit host mode is enabled. */
export async function prepareProductionV3HistoryNominationResource(input: Input): Promise<Resource | undefined> {
  const connectionString = readNominationDsn(input)
  if (connectionString === undefined) return undefined
  let pool: Pool | undefined
  try {
    const createdPool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 5_000,
      application_name: "applymate-worker-v3-history-nomination" })
    pool = createdPool
    let idleErrorReported = false
    createdPool.on("error", () => {
      if (idleErrorReported) return
      idleErrorReported = true
      console.error("[owner-history-v3-nomination] idle connection error")
    })
    const nominationPool = setFixedRole(createdPool)
    await attest(nominationPool)
    const dispatcherOptions = Object.freeze({ nominationPool, mode: ROOT_TASK_HISTORY_OWNER_BUILD_EXPLICIT_MODE })
    let closing: Promise<void> | undefined
    return Object.freeze({
      dispatcherOptions,
      close() {
        return closing ??= createdPool.end().catch(() => { throw new Error(UNAVAILABLE) })
      },
    })
  } catch {
    if (pool) await pool.end().catch(() => undefined)
    throw new Error(UNAVAILABLE)
  }
}
