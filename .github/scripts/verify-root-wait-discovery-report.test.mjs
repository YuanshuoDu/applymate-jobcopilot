import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import test from "node:test"

import {
  isExactPassingRootWaitDiscoveryReport,
  ROOT_WAIT_DISCOVERY_CASE_TITLES,
} from "./verify-root-wait-discovery-report.mjs"

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)))
const suiteName = `/worker/root-budget-wait-production.pg.integration.test.ts`
const rootWaitTestSource = readFileSync(resolve(root,
  "apps/worker/src/runtime/subagents/root-budget-wait-production.pg.integration.test.ts"), "utf8")

function syntheticReport(titles = ROOT_WAIT_DISCOVERY_CASE_TITLES) {
  return {
    success: true,
    numPassedTests: titles.length,
    numFailedTests: 0,
    numPendingTests: 0,
    testResults: [{
      name: suiteName,
      status: "passed",
      assertionResults: titles.map(title => ({ title, status: "passed" })),
    }],
  }
}

test("accepts the exact fifteen named Root Wait discovery cases", () => {
  assert.equal(ROOT_WAIT_DISCOVERY_CASE_TITLES.length, 15)
  assert.equal(isExactPassingRootWaitDiscoveryReport(syntheticReport()), true)
})

test("rejects a missing case", () => {
  const missing = syntheticReport(ROOT_WAIT_DISCOVERY_CASE_TITLES.slice(0, -1))
  assert.equal(isExactPassingRootWaitDiscoveryReport(missing), false)
})

test("rejects a duplicate case even when the report count is fifteen", () => {
  const duplicateTitles = [...ROOT_WAIT_DISCOVERY_CASE_TITLES]
  duplicateTitles[duplicateTitles.length - 1] = duplicateTitles[0]
  assert.equal(isExactPassingRootWaitDiscoveryReport(syntheticReport(duplicateTitles)), false)
})

test("rejects a skipped case", () => {
  const skipped = syntheticReport()
  skipped.numPassedTests = 14
  skipped.numPendingTests = 1
  skipped.testResults[0].assertionResults[14].status = "skipped"
  assert.equal(isExactPassingRootWaitDiscoveryReport(skipped), false)
})

test("rejects a failed case", () => {
  const failed = syntheticReport()
  failed.numPassedTests = 14
  failed.numFailedTests = 1
  failed.testResults[0].assertionResults[14].status = "failed"
  assert.equal(isExactPassingRootWaitDiscoveryReport(failed), false)
})

test("rejects an unexpected suite or extra case", () => {
  const wrongSuite = syntheticReport()
  wrongSuite.testResults[0].name = "/worker/unrelated.pg.integration.test.ts"
  assert.equal(isExactPassingRootWaitDiscoveryReport(wrongSuite), false)
  assert.equal(isExactPassingRootWaitDiscoveryReport(syntheticReport([
    ...ROOT_WAIT_DISCOVERY_CASE_TITLES,
    "unexpected extra case",
  ])), false)
})

test("CLI accepts a complete report and rejects a skipped report", () => {
  const directory = mkdtempSync(join(tmpdir(), "root-wait-report-"))
  const reportPath = join(directory, "report.json")
  const scriptPath = resolve(root, ".github/scripts/verify-root-wait-discovery-report.mjs")
  try {
    writeFileSync(reportPath, JSON.stringify(syntheticReport()))
    const complete = spawnSync(process.execPath, [scriptPath, reportPath], { encoding: "utf8" })
    assert.equal(complete.status, 0)
    assert.match(complete.stdout, /Verified all 15 restricted Root Wait discovery witnesses/)

    const skipped = syntheticReport()
    skipped.numPassedTests = 14
    skipped.numPendingTests = 1
    skipped.testResults[0].assertionResults[14].status = "skipped"
    writeFileSync(reportPath, JSON.stringify(skipped))
    const incomplete = spawnSync(process.execPath, [scriptPath, reportPath], { encoding: "utf8" })
    assert.equal(incomplete.status, 1)
    assert.match(incomplete.stderr, /did not all execute and pass without skips/)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("verifies the gate titles and real restricted scanner login match the production fixture", () => {
  const sourceTitles = [...rootWaitTestSource.matchAll(/^\s*it\("([^"]+)",/gm)].map(match => match[1])
  assert.deepEqual(sourceTitles, ROOT_WAIT_DISCOVERY_CASE_TITLES)
  assert.match(rootWaitTestSource, /ALTER ROLE.*PASSWORD/)
  assert.match(rootWaitTestSource, /scannerUrl\.username = SCANNER_ROLE/)
  assert.match(rootWaitTestSource, /new Pool\(\{ connectionString: scannerUrl\.toString\(\), max: 1 \}\)/)
  assert.match(rootWaitTestSource, /SET ROLE applymate_candidate/)
  assert.match(rootWaitTestSource, /expect\(await discovery\.verify\(\)\)\.toBe\(true\)/)
})

test("dedicated and combined workflows keep the same disposable migration and suite gates", () => {
  const workflow = readFileSync(resolve(root, ".github/workflows/agent-root-wait-discovery-pg.yml"), "utf8")
  const combined = readFileSync(resolve(root, ".github/workflows/ci.yml"), "utf8")
  assert.match(workflow, /^on:\r?\n  pull_request:\r?$/m)
  assert.doesNotMatch(workflow, /^\s+branches:/m)
  assert.match(workflow, /image: pgvector\/pgvector:pg16/)
  assert.match(workflow, /POSTGRES_DB: applymate_agent_brain_ci/)
  assert.match(workflow, /POSTGRES_USER: postgres/)
  assert.match(workflow, /POSTGRES_PASSWORD: postgres/)
  assert.match(workflow, /DATABASE_URL: postgresql:\/\/postgres:postgres@127\.0\.0\.1:5432\/applymate_agent_brain_ci/)
  assert.match(workflow, /AGENT_RUNTIME_PG_TEST_DISPOSABLE: "true"/)
  assert.match(workflow, /AGENT_RUNTIME_PG_TEST_REQUIRED: "true"/)
  assert.match(workflow, /prepare-root-wait-candidate-role-preflight\.mjs/)
  assert.match(workflow, /prisma migrate deploy/)
  assert.match(workflow, /prisma generate/)
  assert.match(workflow, /pnpm turbo build --filter=@jobcopilot\/worker/)
  assert.match(workflow, /src\/runtime\/subagents\/root-budget-wait-production\.pg\.integration\.test\.ts/)
  assert.match(workflow, /verify-root-wait-discovery-report\.mjs/)
  assert.match(combined, /src\/runtime\/subagents\/root-budget-wait-production\.pg\.integration\.test\.ts/)
  assert.match(workflow, /All 15 Root Wait discovery cases on disposable PostgreSQL/)
  assert.match(workflow, /Verify all 15 Root Wait discovery cases on disposable PostgreSQL/)
  assert.match(combined, /Verify all 15 Root Wait discovery cases on disposable PostgreSQL/)
  assert.match(combined, /verify-root-wait-discovery-report\.mjs/)
})
