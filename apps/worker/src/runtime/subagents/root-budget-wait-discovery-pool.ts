import { Pool } from "pg"

import { postgresRootBudgetWaitDiscovery, type RootBudgetWaitDiscovery,
  type RootBudgetWaitDiscoveryPool } from "./root-budget-wait-discovery-capability.js"

export const ROOT_BUDGET_WAIT_DISCOVERY_ENABLED_ENV = "AGENT_ROOT_BUDGET_WAIT_DISCOVERY_ENABLED"
export const ROOT_BUDGET_WAIT_DISCOVERY_DATABASE_URL_ENV = "AGENT_ROOT_BUDGET_WAIT_DISCOVERY_DATABASE_URL"
const SCANNER_ROLE = "applymate_root_wait_discovery_login"

export type RootBudgetWaitDiscoveryRuntime = Readonly<{
  discovery: RootBudgetWaitDiscovery
  close: () => Promise<void>
}>

type Environment = Readonly<Record<string, string | undefined>>

function parsedEndpoint(value: string): string {
  let url: URL
  try { url = new URL(value) } catch { throw new Error("root_budget_wait_discovery_database_endpoint_invalid") }
  if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname || !url.pathname || url.hash) {
    throw new Error("root_budget_wait_discovery_database_endpoint_invalid")
  }
  const options = [...url.searchParams.entries()].sort(([a], [b]) => a.localeCompare(b))
  return JSON.stringify([url.protocol, url.hostname.toLowerCase(), url.port || "5432", decodeURIComponent(url.pathname), options])
}

/** Compares logical DB endpoint settings without retaining or logging credentials. */
export function rootBudgetWaitDiscoveryEndpointsMatch(workerUrl: string, scannerUrl: string): boolean {
  try {
    const worker = new URL(workerUrl), scanner = new URL(scannerUrl)
    return worker.username !== scanner.username && scanner.username === SCANNER_ROLE
      && parsedEndpoint(workerUrl) === parsedEndpoint(scannerUrl)
  } catch { return false }
}

export function rootBudgetWaitDiscoveryEnabled(environment: Environment = process.env): boolean {
  return environment[ROOT_BUDGET_WAIT_DISCOVERY_ENABLED_ENV] === "true"
}

/** Creates the separate EXECUTE-only connection; the ordinary Worker pool is never reused. */
export function createRootBudgetWaitDiscoveryRuntime(candidatePool: RootBudgetWaitDiscoveryPool,
  environment: Environment = process.env): RootBudgetWaitDiscoveryRuntime {
  if (!rootBudgetWaitDiscoveryEnabled(environment)) throw new Error("root_budget_wait_discovery_disabled")
  const workerUrl = environment.DATABASE_URL, scannerUrl = environment[ROOT_BUDGET_WAIT_DISCOVERY_DATABASE_URL_ENV]
  if (!workerUrl || !scannerUrl || !rootBudgetWaitDiscoveryEndpointsMatch(workerUrl, scannerUrl)) {
    throw new Error("root_budget_wait_discovery_database_endpoint_invalid")
  }
  const scannerPool = new Pool({ connectionString: scannerUrl, max: 2, connectionTimeoutMillis: 5_000, idleTimeoutMillis: 30_000 })
  return {
    discovery: postgresRootBudgetWaitDiscovery(scannerPool, candidatePool),
    async close() { await scannerPool.end() },
  }
}
