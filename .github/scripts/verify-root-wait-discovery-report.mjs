import { readFileSync } from "node:fs"
import { basename, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT_WAIT_REPORT_FILE = "root-budget-wait-production.pg.integration.test.ts"

export const ROOT_WAIT_DISCOVERY_CASE_TITLES = Object.freeze([
  "discovers two owners through the fixed function despite a forged scanner GUC and denies direct table reads",
  "denies non-scanner function execution and rejects a GUC-only owner mismatch in tenant revalidation",
  "rejects unsafe role attributes, membership paths, and direct table grants",
  "fails closed on candidate policy/ACL, function, trigger, and Wait-table ownership drift",
  "keeps Session-to-Wait resolution, scanner acknowledgement, and Wait deletion deadlock-free",
  "rotates fair pages, serializes scanner claims, reclaims expired leases, and rejects stale tokens",
  "durably defers a poison candidate before cursor acknowledgement and removes only a later successful retry",
  "keeps low-key arrivals outside the frozen sequence cycle until the next rotation",
  "keeps delete rollback and recreated Wait retries bound to non-reused sequences",
  "replays a durably deferred page after an uncertain handoff acknowledgement and cleans up on success",
  "terminalizes closed and interrupted Waits once, replays a pending page, then scans only resumable work",
  "keeps waiting, ready, timed-out, and scope-conflict v1 Waits eligible on fresh pages",
  "retains an unknown terminal protocol in the durable retry queue without calling the v1 resolver",
  "reports retry-capacity pressure without leaving an unacknowledgeable fresh page",
  "reserves capacity for all fresh identities in a persisted lease across scanner reclaim",
])

const expectedTitles = new Set(ROOT_WAIT_DISCOVERY_CASE_TITLES)

function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null
}

export function isExactPassingRootWaitDiscoveryReport(value) {
  const report = record(value)
  if (!report || report.success !== true || report.numPassedTests !== expectedTitles.size
    || report.numFailedTests !== 0 || report.numPendingTests !== 0) return false

  const suites = Array.isArray(report.testResults) ? report.testResults : []
  if (suites.length !== 1) return false
  const suite = record(suites[0])
  if (!suite || typeof suite.name !== "string" || basename(suite.name) !== ROOT_WAIT_REPORT_FILE
    || suite.status !== "passed" || !Array.isArray(suite.assertionResults)
    || suite.assertionResults.length !== expectedTitles.size) return false

  const assertions = suite.assertionResults.map(record)
  if (assertions.some(assertion => !assertion)) return false
  const titles = assertions.map(assertion => assertion.title)
  return titles.every(title => typeof title === "string" && expectedTitles.has(title))
    && new Set(titles).size === expectedTitles.size
    && assertions.every(assertion => assertion.status === "passed")
}

function main() {
  const reportPath = process.argv[2]
  if (!reportPath) {
    process.stderr.write("Root Wait discovery Vitest report path is required.\n")
    process.exitCode = 1
    return
  }

  let report
  try {
    report = JSON.parse(readFileSync(reportPath, "utf8"))
  } catch {
    process.stderr.write("Root Wait discovery Vitest report was missing or unreadable.\n")
    process.exitCode = 1
    return
  }

  if (!isExactPassingRootWaitDiscoveryReport(report)) {
    process.stderr.write("Restricted Root Wait discovery witnesses did not all execute and pass without skips.\n")
    process.exitCode = 1
    return
  }
  process.stdout.write(`Verified all ${expectedTitles.size} restricted Root Wait discovery witnesses passed without skips.\n`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
