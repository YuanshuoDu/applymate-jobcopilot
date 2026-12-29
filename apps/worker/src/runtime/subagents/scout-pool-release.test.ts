import { AsyncLocalStorage } from "node:async_hooks"
import { readFileSync } from "node:fs"
import { runInNewContext } from "node:vm"
import { expect, it } from "vitest"

type Release = (error?: Error) => void
type Client = { processID: number, release: Release }
type Checkout = (error: Error | null, client: Client, release: Release) => void

// Run only the pool hook. Importing the fixture starts a worker.
const source = readFileSync(new URL("./task-graph-resume-process-restart.fixture.mjs", import.meta.url), "utf8")
const hook = source.slice(source.indexOf("function observeScoutPoolOperationClient("),
  source.indexOf("const scoutClaimObservedPool ="))

for (const form of ["callback", "distinct callback", "client"]) {
  for (const failed of [false, true]) {
    it(`Scout clears ${form} release before reuse (${failed ? "error" : "success"})`, () => {
      const client: Client = { processID: 1, release: () => {} }
      const labels = new Map<number, string>()
      const current = () => labels.get(client.processID) ?? "unobserved"
      const context = new AsyncLocalStorage<string>()
      const error = failed ? new Error("synthetic") : undefined
      const calls: [string, Error?][] = []
      const pool = {
        connect(callback: Checkout) {
          client.release = (...args) => { calls.push([current(), ...args]) }
          const release = client.release
          return callback(null, client, form === "distinct callback" ? (...args) => release(...args) : release)
        },
      }
      runInNewContext(hook, {
        pool, scoutPoolOperationContext: context, scoutPoolBackendOperations: labels,
        SCOUT_POOL_OPERATIONS: new Set(["subagent_claim"]),
        SCOUT_POOL_WORKER_INSTANCES: { worker_one: true }, workerPoolInstance: "worker_one",
      })
      context.run("subagent_claim", () => pool.connect((err, checkedOut, release) => {
        expect(err).toBeNull()
        expect(current()).toBe("subagent_claim")
        if (form !== "client") release(error)
        else checkedOut.release(error)
      }))
      pool.connect((err, reused, release) => {
        expect(err).toBeNull()
        expect(reused).toBe(client)
        expect(current()).toBe("unobserved")
        release()
      })
      expect(calls).toStrictEqual([["unobserved", error], ["unobserved"]])
    })
  }
}
