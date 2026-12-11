import { describe, expect, it } from "vitest"

import { createRootBudgetWaitDiscoveryRuntime, rootBudgetWaitDiscoveryEnabled,
  rootBudgetWaitDiscoveryEndpointsMatch, ROOT_BUDGET_WAIT_DISCOVERY_DATABASE_URL_ENV,
  ROOT_BUDGET_WAIT_DISCOVERY_ENABLED_ENV } from "./root-budget-wait-discovery-pool.js"

const workerUrl = "postgresql://candidate:worker-secret@127.0.0.1:5432/applymate_agent_brain_ci?sslmode=disable"
const scannerUrl = "postgresql://applymate_root_wait_discovery_login:scan-secret@127.0.0.1:5432/applymate_agent_brain_ci?sslmode=disable"

describe("Root budget Wait discovery pool configuration", () => {
  it("keeps the dedicated scanner disabled unless explicitly enabled", () => {
    expect(rootBudgetWaitDiscoveryEnabled({})).toBe(false)
    expect(() => createRootBudgetWaitDiscoveryRuntime({ connect: async () => { throw new Error("unused") } }, {})).toThrow("root_budget_wait_discovery_disabled")
    expect(ROOT_BUDGET_WAIT_DISCOVERY_ENABLED_ENV).toBe("AGENT_ROOT_BUDGET_WAIT_DISCOVERY_ENABLED")
  })

  it("accepts only the same database endpoint with the fixed scanner login", () => {
    expect(rootBudgetWaitDiscoveryEndpointsMatch(workerUrl, scannerUrl)).toBe(true)
    expect(rootBudgetWaitDiscoveryEndpointsMatch(workerUrl, scannerUrl.replace("applymate_root_wait_discovery_login", "applymate_candidate"))).toBe(false)
    expect(rootBudgetWaitDiscoveryEndpointsMatch(workerUrl, scannerUrl.replace("5432", "5433"))).toBe(false)
    expect(rootBudgetWaitDiscoveryEndpointsMatch(workerUrl, scannerUrl.replace("applymate_agent_brain_ci", "other_db"))).toBe(false)
    expect(rootBudgetWaitDiscoveryEndpointsMatch(workerUrl, scannerUrl.replace("sslmode=disable", "sslmode=require"))).toBe(false)
    expect(ROOT_BUDGET_WAIT_DISCOVERY_DATABASE_URL_ENV).toBe("AGENT_ROOT_BUDGET_WAIT_DISCOVERY_DATABASE_URL")
  })

  it("does not surface credential values in invalid configuration errors", async () => {
    const environment = { [ROOT_BUDGET_WAIT_DISCOVERY_ENABLED_ENV]: "true", DATABASE_URL: workerUrl,
      [ROOT_BUDGET_WAIT_DISCOVERY_DATABASE_URL_ENV]: scannerUrl.replace("applymate_root_wait_discovery_login", "applymate_candidate") }
    let thrown: unknown
    try { createRootBudgetWaitDiscoveryRuntime({ connect: async () => { throw new Error("unused") } }, environment) }
    catch (error: unknown) { thrown = error }
    expect(thrown).toBeInstanceOf(Error)
    expect((thrown as Error).message).toBe("root_budget_wait_discovery_database_endpoint_invalid")
    expect(String(thrown)).not.toContain("scan-secret")
    expect(rootBudgetWaitDiscoveryEndpointsMatch(workerUrl, "not-a-url-private-password")).toBe(false)
    const valid = createRootBudgetWaitDiscoveryRuntime({ connect: async () => { throw new Error("unused") } }, {
      [ROOT_BUDGET_WAIT_DISCOVERY_ENABLED_ENV]: "true", DATABASE_URL: workerUrl,
      [ROOT_BUDGET_WAIT_DISCOVERY_DATABASE_URL_ENV]: scannerUrl,
    })
    await valid.close()
  })
})
