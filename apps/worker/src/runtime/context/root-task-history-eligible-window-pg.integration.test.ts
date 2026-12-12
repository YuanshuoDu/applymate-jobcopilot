import { createHash, randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Pool, type PoolClient } from "pg"
import {
  ROOT_TASK_HISTORY_ELIGIBLE_RAW_LANE_BUDGET,
  readRootTaskHistoryEligiblePage,
  readRootTaskHistoryEligibleWindow,
  rootTaskHistoryEligibleScopeKey,
  rootTaskHistoryEligibleSql,
  type RootTaskHistoryEligibleCandidate,
  type RootTaskHistoryEligibleCursor,
  type RootTaskHistoryEligibleScope,
} from "./root-task-history-eligible-window.js"
import { readRootTaskHistoryEligibleWitnessHorizon } from "./root-task-history-eligible-witness-horizon.js"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import {
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_INTENT_TOPIC,
} from "../../queue/root-task-history-eligible-owner-build-intent.js"
import {
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA,
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_QUEUE_NAME,
  bindRootTaskHistoryEligibleOwnerBuildJob,
} from "../../queue/root-task-history-eligible-owner-build-job.js"
import {
  parseRootTaskHistoryEligibleOwnerBuildJobDataV3, rootTaskHistoryEligibleOwnerBuildJobV3Id,
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3, type RootTaskHistoryEligibleOwnerBuildJobDataV3,
} from "../../queue/root-task-history-eligible-owner-build-job-wire.js"
import { hasExplicitOwnerBuildNominationCapability } from "../../queue/root-task-history-explicit-owner-build-dispatch-mode.js"
import { EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION } from "./root-task-history-origin.js"

const DATABASE_NAME = "applymate_agent_brain_ci"
function disposableUrl(): string | null {
  const required = process.env.AGENT_RUNTIME_PG_TEST_REQUIRED === "true", value = process.env.AGENT_RUNTIME_PG_TEST_URL
  if (process.env.CI !== "true" && !required) return null
  if (!value || process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true") {
    if (required) throw new Error("Eligible history window requires the dedicated disposable PostgreSQL URL")
    return null
  }
  const url = new URL(value)
  const expectedPort = process.env.CI === "true" ? "5432" : process.env.AGENT_RUNTIME_PG_TEST_PORT ?? "5432"
  if (!/^[1-9][0-9]{0,4}$/.test(expectedPort) || Number(expectedPort) > 65535
    || url.protocol !== "postgresql:" || url.hostname !== "127.0.0.1" || url.port !== expectedPort
    || url.username !== "postgres" || url.password !== "postgres" || url.pathname !== "/" + DATABASE_NAME || url.search || url.hash) {
    throw new Error("Eligible history window requires the loopback disposable PostgreSQL service")
  }
  return value
}

type StoredCandidate = RootTaskHistoryEligibleCandidate & Readonly<{ scopeKey: string; semanticsVersion: number }>
type PlanNode = Readonly<{ "Node Type"?: string; "Index Name"?: string; Alias?: string; "Index Cond"?: unknown;
  "Rows Removed by Filter"?: number; "Actual Rows"?: number; "Actual Loops"?: number;
  "Shared Hit Blocks"?: number; "Shared Read Blocks"?: number; Plans?: readonly PlanNode[] }>
const databaseUrl = disposableUrl(), describePg = databaseUrl ? describe : describe.skip
const suffix = randomUUID(), userId = `eligible-window-user-${suffix}`, foreignUserId = `eligible-window-foreign-${suffix}`
const sessionIds = { current: `eligible-window-current-${suffix}`, left: `eligible-window-left-${suffix}`, right: `eligible-window-right-${suffix}`, foreign: `eligible-window-foreign-session-${suffix}` }
const ordinaryScope: RootTaskHistoryEligibleScope = {
  semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION,
  objectiveDigest: "a".repeat(64), canonicalOrigin: JSON.stringify(["user", "none"]), scheduledCriteria: null,
}
const ordinaryKey = rootTaskHistoryEligibleScopeKey(ordinaryScope)
const sourceGeneration = "7"
const input = { ...ordinaryScope, userId, sourceGeneration, currentSessionId: sessionIds.current, currentStartXid8: "11900", scopeKey: ordinaryKey }
const objectiveDecoy = rootTaskHistoryEligibleScopeKey({ ...ordinaryScope, objectiveDigest: "b".repeat(64) })
const originDecoy = rootTaskHistoryEligibleScopeKey({ ...ordinaryScope, canonicalOrigin: JSON.stringify(["user", "interactive_discovery_shortlist", 1]) })
const scheduleCriteria = { targetRoles: ["Engineer"], targetLocations: ["Dublin"], minScore: 70 }
const scheduleDecoy = rootTaskHistoryEligibleScopeKey({ ...ordinaryScope,
  canonicalOrigin: JSON.stringify(["automation", "none"]), scheduledCriteria: scheduleCriteria })
const scheduleCriteriaDecoy = rootTaskHistoryEligibleScopeKey({ ...ordinaryScope,
  canonicalOrigin: JSON.stringify(["automation", "none"]), scheduledCriteria: { ...scheduleCriteria, minScore: 71 } })
let pool: Pool | undefined
let targetCandidates: StoredCandidate[] = []

function compareBytes(left: string, right: string): number { return Buffer.compare(Buffer.from(left), Buffer.from(right)) }
function cursor(row: RootTaskHistoryEligibleCandidate): RootTaskHistoryEligibleCursor {
  return { sourceGeneration: row.sourceGeneration, xid8: row.xid8, turnId: row.turnId,
    terminalEventId: row.terminalEventId, witnessEventId: row.witnessEventId }
}
function compareNewest(left: RootTaskHistoryEligibleCursor, right: RootTaskHistoryEligibleCursor): number {
  const a = BigInt(left.xid8), b = BigInt(right.xid8)
  if (a !== b) return a > b ? -1 : 1
  for (const [x, y] of [[left.turnId, right.turnId], [left.terminalEventId, right.terminalEventId], [left.witnessEventId, right.witnessEventId]]) {
    const compared = compareBytes(x, y)
    if (compared) return -compared
  }
  return 0
}
function sorted<T extends RootTaskHistoryEligibleCandidate>(rows: readonly T[]): T[] {
  return [...rows].sort((a, b) => compareNewest(cursor(a), cursor(b)))
}
function makeCandidate(index: number, sessionId: string, xid8: number, scopeKey = ordinaryKey, owner = userId,
  turnId = `eligible-window-turn-${suffix}-${index}`): StoredCandidate {
  return { userId: owner, sourceGeneration, sessionId, turnId, rootTaskId: `eligible-window-root-${suffix}-${index}`,
    terminalEventId: `eligible-window-terminal-${suffix}-${index}`, witnessEventId: `eligible-window-witness-${suffix}-${index}`,
    xid8: String(xid8), scopeKey, semanticsVersion: ordinaryScope.semanticsVersion }
}
function candidateKey(row: StoredCandidate): string {
  return JSON.stringify([row.userId, row.semanticsVersion, row.sourceGeneration, row.scopeKey, row.sessionId, row.xid8,
    row.turnId, row.terminalEventId, row.witnessEventId])
}

function seedRows(): StoredCandidate[] {
  const rows: StoredCandidate[] = []
  let index = 0
  for (let offset = 0; offset < 180; offset++) rows.push(makeCandidate(index++, sessionIds.current, 12000 - offset))
  for (let offset = 0; offset < 150; offset++) {
    const xid8 = 11000 - offset
    rows.push(makeCandidate(index++, sessionIds.current, xid8, ordinaryKey, userId, `tie-current-${String(offset).padStart(3, "0")}`))
    rows.push(makeCandidate(index++, sessionIds.left, xid8, ordinaryKey, userId, `tie-a-${String(offset).padStart(3, "0")}`))
    rows.push(makeCandidate(index++, sessionIds.right, xid8, ordinaryKey, userId, `tie-Z-${String(offset).padStart(3, "0")}`))
  }
  const ambiguous = rows.find(row => row.turnId === "tie-a-000")!
  rows.push({ ...ambiguous, terminalEventId: `eligible-window-ambiguous-terminal-${suffix}`,
    witnessEventId: `eligible-window-ambiguous-witness-${suffix}` })
  rows.push(makeCandidate(index++, sessionIds.left, 11901))
  rows.push(makeCandidate(index++, sessionIds.right, 11900))
  rows.push(makeCandidate(index++, sessionIds.left, 9500))
  rows.push(makeCandidate(index++, sessionIds.current, 9000))
  rows.push(makeCandidate(index++, sessionIds.left, 50000, objectiveDecoy))
  rows.push(makeCandidate(index++, sessionIds.left, 50000, originDecoy))
  rows.push(makeCandidate(index++, sessionIds.left, 50000, scheduleDecoy))
  rows.push(makeCandidate(index++, sessionIds.left, 50000, scheduleCriteriaDecoy))
  rows.push(makeCandidate(index++, sessionIds.foreign, 50000, ordinaryKey, foreignUserId))
  rows.push({ ...makeCandidate(index++, sessionIds.left, 50000), semanticsVersion: ordinaryScope.semanticsVersion + 1 })
  return rows
}

function valuesSql(rows: readonly (readonly unknown[])[], width: number, offset = 0): { sql: string; values: unknown[] } {
  const values = rows.flat(), tuple = (index: number) => `(${Array.from({ length: width }, (_, column) => `$${offset + index * width + column + 1}`).join(",")})`
  return { sql: rows.map((_, index) => tuple(index)).join(","), values }
}
function castValuesAsText(sql: string): string {
  return sql.replace(/\$(\d+)/g, (_match, number: string) => `$${number}::text`)
}

async function seedSessions(): Promise<void> {
  const users = [userId, foreignUserId]
  const userValues = valuesSql(users.map((id, index) => [id, `${id}@example.invalid`]), 2)
  await pool!.query(`INSERT INTO "User" ("id", "email", "updatedAt") VALUES ${userValues.sql.replace(/\(([^()]*)\)/g, "($1,CURRENT_TIMESTAMP)")}`, userValues.values)
  const sessions = Object.entries(sessionIds).map(([name, id]) => [id, name === "foreign" ? foreignUserId : userId,
    "Eligible window fixture", "running", "user", 1])
  const sessionValues = valuesSql(sessions, 6)
  await pool!.query(`INSERT INTO "agent_sessions" ("id", "userId", "goal", "status", "source", "eventSequence", "updatedAt")
    VALUES ${sessionValues.sql.replace(/\(([^()]*)\)/g, "($1,CURRENT_TIMESTAMP)")}`, sessionValues.values)
  await pool!.query(`INSERT INTO "agent_root_history_eligible_source_generations" ("userId", "semanticsVersion", "generation")
    VALUES ($1, $3, $4::bigint), ($2, $3, $4::bigint)`,
  [userId, foreignUserId, ordinaryScope.semanticsVersion, sourceGeneration])
}

async function seedTurnAndRootRows(rows: readonly StoredCandidate[]): Promise<void> {
  const identities = [...new Map(rows.map(row => [row.turnId, row])).values()]
  const turnValues = valuesSql(identities.map(row => [row.turnId, row.sessionId, row.userId, "interrupted", "user",
    JSON.stringify({ goal: "Eligible history fixture" })]), 6)
  await pool!.query(`INSERT INTO "agent_turns" ("id", "sessionId", "userId", "status", "source", "input",
    "modelProfileSnapshot", "toolPolicySnapshot", "budgetSnapshot", "completedAt", "updatedAt")
    VALUES ${turnValues.sql.replace(/\(([^()]*)\)/g, "($1,'{}'::jsonb,'{}'::jsonb,'{}'::jsonb,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)")}`, turnValues.values)
  const taskValues = valuesSql(identities.map(row => [row.rootTaskId, row.sessionId, row.turnId, "Eligible history fixture"]), 4)
  await pool!.query(`INSERT INTO "sub_agent_tasks" ("id", "sessionId", "turnId", "parentTaskId", "path", "depth", "role", "taskType", "status",
    "goal", "constraints", "successCriteria", "allowedActions", "context", "expectedOutputSchema", "modelProfileSnapshot",
    "toolPolicySnapshot", "budgetSnapshot", "attemptCount", "maxAttempts", "updatedAt")
    SELECT input."id", input."sessionId", input."turnId", NULL, '/root', 0, 'orchestrator', 'root', 'interrupted',
      input."goal", '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, 1, 1, CURRENT_TIMESTAMP
    FROM (VALUES ${castValuesAsText(taskValues.sql)}) AS input("id", "sessionId", "turnId", "goal")`, taskValues.values)
  const ids = identities.map(row => row.rootTaskId)
  await pool!.query(`UPDATE "sub_agent_tasks" SET "rootTaskId" = "id" WHERE "id" = ANY($1::text[])`, [ids])
  const taskLinks = valuesSql(identities.map(row => [row.rootTaskId, row.turnId, row.sessionId]), 3)
  await pool!.query(`UPDATE "agent_turns" AS turn SET "rootTaskId" = link."rootTaskId"
    FROM (VALUES ${castValuesAsText(taskLinks.sql)}) AS link("rootTaskId", "turnId", "sessionId")
    WHERE turn."id" = link."turnId" AND turn."sessionId" = link."sessionId"`, taskLinks.values)
}

async function insertCandidates(rows: readonly StoredCandidate[]): Promise<Map<string, string>> {
  const tuples = rows.map(row => [row.userId, row.semanticsVersion, row.sourceGeneration, row.scopeKey, row.sessionId, row.turnId,
    row.rootTaskId, row.terminalEventId, row.witnessEventId, row.xid8])
  const parameters = valuesSql(tuples, 10)
  const inserted = await pool!.query<{ candidateId: string; userId: string; semanticsVersion: number; sourceGeneration: string; scopeKey: string;
    sessionId: string; turnId: string; terminalEventId: string; terminalWitnessEventId: string; xid8: string }>(
    `INSERT INTO "agent_root_history_eligible_candidates" ("userId", "semanticsVersion", "sourceGeneration", "scopeKey", "sessionId",
      "turnId", "rootTaskId", "terminalEventId", "terminalWitnessEventId", "terminalWitnessXid8")
     VALUES ${parameters.sql}
     RETURNING "candidateId"::text AS "candidateId", "userId", "semanticsVersion", "sourceGeneration"::text AS "sourceGeneration", "scopeKey", "sessionId", "turnId",
       "terminalEventId", "terminalWitnessEventId", "terminalWitnessXid8"::text AS "xid8"`, parameters.values)
  return new Map(inserted.rows.map(row => [candidateKey({ ...row, rootTaskId: "", witnessEventId: row.terminalWitnessEventId }), row.candidateId]))
}

async function insertCertifiedCurrentRuns(rows: readonly StoredCandidate[], candidateIds: ReadonlyMap<string, string>): Promise<void> {
  const ordered = sorted(rows.filter(row => row.scopeKey === ordinaryKey && row.semanticsVersion === ordinaryScope.semanticsVersion && row.userId === userId))
  const runs: Array<readonly unknown[]> = []
  for (let offset = 0; offset < ordered.length;) {
    const sessionId = ordered[offset]!.sessionId, first = offset
    while (offset + 1 < ordered.length && ordered[offset + 1]!.sessionId === sessionId) offset++
    if (sessionId === sessionIds.current) {
      const newest = ordered[first]!, oldest = ordered[offset]!
      runs.push([userId, ordinaryScope.semanticsVersion, sourceGeneration, ordinaryKey, sessionId,
        newest.xid8, newest.turnId, newest.terminalEventId, newest.witnessEventId,
        oldest.xid8, oldest.turnId, oldest.terminalEventId, oldest.witnessEventId,
        candidateIds.get(candidateKey(newest)), candidateIds.get(candidateKey(oldest)), true])
    }
    offset++
  }
  const parameters = valuesSql(runs, 16)
  await pool!.query(`INSERT INTO "agent_root_history_session_runs" ("userId", "semanticsVersion", "sourceGeneration", "scopeKey", "sessionId",
    "newestXid8", "newestTurnId", "newestTerminalEventId", "newestWitnessEventId", "oldestXid8", "oldestTurnId",
    "oldestTerminalEventId", "oldestWitnessEventId", "newestCandidateId", "oldestCandidateId", "isCertified")
    VALUES ${parameters.sql}`, parameters.values)
}

async function insertUncertifiedScopeDecoy(rows: readonly StoredCandidate[], candidateIds: ReadonlyMap<string, string>): Promise<void> {
  const row = rows.find(candidate => candidate.scopeKey === originDecoy)!
  const candidateId = candidateIds.get(candidateKey(row))!
  await pool!.query(`INSERT INTO "agent_root_history_session_runs" ("userId", "semanticsVersion", "sourceGeneration", "scopeKey", "sessionId",
    "newestXid8", "newestTurnId", "newestTerminalEventId", "newestWitnessEventId", "oldestXid8", "oldestTurnId",
    "oldestTerminalEventId", "oldestWitnessEventId", "newestCandidateId", "oldestCandidateId")
    VALUES ($1,$2,$3::bigint,$4,$5,$6,$7,$8,$9,$6,$7,$8,$9,$10,$10)`, [row.userId, row.semanticsVersion,
    row.sourceGeneration, row.scopeKey, row.sessionId,
    row.xid8, row.turnId, row.terminalEventId, row.witnessEventId, candidateId])
}

async function insertMismatchedTurnOwner(row: StoredCandidate): Promise<void> {
  const client = await pool!.connect()
  try {
    await client.query("BEGIN")
    await client.query("SAVEPOINT mismatched_turn_owner")
    await expect(client.query(`INSERT INTO "agent_root_history_eligible_candidates" ("userId", "semanticsVersion", "sourceGeneration", "scopeKey", "sessionId",
      "turnId", "rootTaskId", "terminalEventId", "terminalWitnessEventId", "terminalWitnessXid8")
      VALUES ($1,$2,$3::bigint,$4,$5,$6,$7,$8,$9,$10::xid8)`, [userId, row.semanticsVersion, row.sourceGeneration,
      ordinaryKey, sessionIds.current, row.turnId, row.rootTaskId, row.terminalEventId, row.witnessEventId, row.xid8])).rejects.toMatchObject({ code: "23503" })
    await client.query("ROLLBACK TO SAVEPOINT mismatched_turn_owner")
    await client.query("ROLLBACK")
  } finally {
    await client.query("ROLLBACK").catch(() => undefined)
    client.release()
  }
}

function planProjection(value: unknown): { indexes: string[]; nodeTypes: string[]; indexScans: Array<{
  alias: string; index: string; candidateIdBound: boolean; xid8RangeBound: boolean; rows: number; loops: number; removedByFilter: number; hitBlocks: number; readBlocks: number
}> } {
  const parsed = typeof value === "string" ? JSON.parse(value) as unknown : value
  if (!Array.isArray(parsed) || !parsed[0] || typeof parsed[0] !== "object") throw new Error("eligible_history_plan_invalid")
  const root = (parsed[0] as { Plan?: PlanNode }).Plan
  if (!root || typeof root !== "object") throw new Error("eligible_history_plan_invalid")
  const allowedIndexes = new Set(["agent_root_history_eligible_candidates_pkey", "agent_root_history_eligible_candidate_tuple_key",
    "agent_root_history_eligible_candidate_generation_key", "agent_root_history_eligible_candidates_order_idx", "agent_root_history_session_runs_lookup_idx",
    "agent_root_history_eligible_witness_horizon_idx"])
  const allowedAliases = new Set(["candidate", "run", "newest", "oldest"])
  const label = (value: string | undefined, allowed: ReadonlySet<string>) => value && allowed.has(value) ? value : "other"
  const indexes: string[] = [], nodeTypes: string[] = [], indexScans: Array<{
    alias: string; index: string; candidateIdBound: boolean; xid8RangeBound: boolean; rows: number; loops: number; removedByFilter: number; hitBlocks: number; readBlocks: number
  }> = []
  const visit = (node: PlanNode) => {
    if (typeof node["Index Name"] === "string") {
      const index = label(node["Index Name"], allowedIndexes), alias = label(node.Alias, allowedAliases)
      const indexCondition = typeof node["Index Cond"] === "string" ? node["Index Cond"] : ""
      indexes.push(index)
      indexScans.push({ alias, index, candidateIdBound: /\bcandidateId\b/.test(indexCondition),
        xid8RangeBound: /terminalWitnessXid8"?\s*<.*::xid8/i.test(indexCondition),
        rows: node["Actual Rows"] ?? 0, loops: node["Actual Loops"] ?? 0, removedByFilter: node["Rows Removed by Filter"] ?? 0,
        hitBlocks: node["Shared Hit Blocks"] ?? 0, readBlocks: node["Shared Read Blocks"] ?? 0 })
    }
    if (typeof node["Node Type"] === "string") nodeTypes.push(node["Node Type"])
    for (const child of node.Plans ?? []) visit(child)
  }
  visit(root)
  return { indexes, nodeTypes, indexScans }
}

describePg("root task eligible history window on disposable PostgreSQL", () => {
  beforeAll(async () => {
    pool = new Pool({ connectionString: databaseUrl!, max: 3 })
    await seedSessions()
    targetCandidates = seedRows()
    await seedTurnAndRootRows(targetCandidates)
    const candidateIds = await insertCandidates(targetCandidates)
    await insertCertifiedCurrentRuns(targetCandidates, candidateIds)
    await insertUncertifiedScopeDecoy(targetCandidates, candidateIds)
    await insertMismatchedTurnOwner(targetCandidates.find(row => row.userId === foreignUserId)!)
    await pool.query(`ANALYZE "agent_root_history_eligible_candidates"`)
    await pool.query(`ANALYZE "agent_root_history_session_runs"`)
  })

  afterAll(async () => {
    if (!pool) return
    await pool.query(`DELETE FROM "User" WHERE "id" = ANY($1::text[])`, [[userId, foreignUserId]]).catch(() => undefined)
    await pool.end()
  })

  it("nominates only closed pending owner history intents from the dedicated database capability", proveOwnerHistoryNomination, 20_000)
  it("isolates pending native v3 nominations and refuses incompatible selector capability", proveExplicitOwnerHistoryNomination, 20_000)

  it("returns the exact as-of non-current order through a long prefix and proves both B-tree seeks", async () => {
    const client = await pool!.connect()
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
      const result = await readRootTaskHistoryEligibleWindow(client, input)
      const expected = sorted(targetCandidates.filter(row => row.userId === userId && row.scopeKey === ordinaryKey
        && row.semanticsVersion === ordinaryScope.semanticsVersion && row.sourceGeneration === sourceGeneration
        && row.sessionId !== sessionIds.current
        && BigInt(row.xid8) < BigInt(input.currentStartXid8))).slice(0, ROOT_TASK_HISTORY_ELIGIBLE_RAW_LANE_BUDGET)
      expect(result.rows).toEqual(expected.map(row => ({ userId: row.userId, sourceGeneration: row.sourceGeneration,
        sessionId: row.sessionId, turnId: row.turnId,
        rootTaskId: row.rootTaskId, terminalEventId: row.terminalEventId, witnessEventId: row.witnessEventId, xid8: row.xid8 })))
      expect(result.rawRowCount).toBe(ROOT_TASK_HISTORY_ELIGIBLE_RAW_LANE_BUDGET)
      expect(result.rows.some(row => BigInt(row.xid8) < 11821n)).toBe(true)
      expect(result.rows.some(row => BigInt(row.xid8) === 11900n || BigInt(row.xid8) === 11901n)).toBe(false)
      expect(result.work.candidateSeekCount).toBeLessThanOrEqual(2 * ROOT_TASK_HISTORY_ELIGIBLE_RAW_LANE_BUDGET + 2)
      expect(result.work.runContainmentSeekCount).toBeLessThanOrEqual(ROOT_TASK_HISTORY_ELIGIBLE_RAW_LANE_BUDGET + 1)
      expect(result.work.skippedCurrentSessionRuns).toBe(result.work.runContainmentSeekCount)

      const candidatePlan = await client.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${rootTaskHistoryEligibleSql("first")}`,
        [userId, ordinaryScope.semanticsVersion, sourceGeneration, ordinaryKey, input.currentStartXid8])
      const runCandidate = sorted(targetCandidates.filter(row => row.scopeKey === ordinaryKey && row.userId === userId
        && row.sessionId === sessionIds.current && BigInt(row.xid8) < BigInt(input.currentStartXid8)))[0]!
      const run = await client.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${rootTaskHistoryEligibleSql("run")}`,
        [userId, ordinaryScope.semanticsVersion, sourceGeneration, ordinaryKey, sessionIds.current, runCandidate.xid8,
          runCandidate.turnId, runCandidate.terminalEventId, runCandidate.witnessEventId])
      const candidatePlanFacts = planProjection(candidatePlan.rows[0]?.["QUERY PLAN"]), runPlanFacts = planProjection(run.rows[0]?.["QUERY PLAN"])
      expect(candidatePlanFacts.indexes).toContain("agent_root_history_eligible_candidates_order_idx")
      expect(candidatePlanFacts.indexScans.some(scan => scan.index === "agent_root_history_eligible_candidates_order_idx"
        && scan.rows <= 1 && scan.loops === 1)).toBe(true)
      expect(candidatePlanFacts.nodeTypes).toContain("Limit")
      expect(candidatePlanFacts.nodeTypes.some(node => node === "Seq Scan" || node === "Sort")).toBe(false)
      expect(runPlanFacts.indexes).toContain("agent_root_history_session_runs_lookup_idx")
      expect(runPlanFacts.indexScans.some(scan => scan.index === "agent_root_history_session_runs_lookup_idx"
        && scan.rows <= 1 && scan.loops === 1)).toBe(true)
      const endpointScans = runPlanFacts.indexScans.filter(scan => scan.alias === "newest" || scan.alias === "oldest")
      expect(endpointScans).toHaveLength(2)
      expect(endpointScans.map(scan => scan.alias).sort()).toEqual(["newest", "oldest"])
      expect(endpointScans.every(scan => (scan.index === "agent_root_history_eligible_candidates_pkey"
        || scan.index === "agent_root_history_eligible_candidate_generation_key")
        && scan.candidateIdBound && scan.rows === 1 && scan.loops === 1 && scan.removedByFilter === 0)).toBe(true)
      expect(runPlanFacts.nodeTypes).toContain("Limit")
      expect(runPlanFacts.nodeTypes.some(node => node === "Seq Scan" || node === "Sort")).toBe(false)
      await client.query("COMMIT")
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined)
      throw error
    } finally { client.release() }
  })

  it("continues the same full tuple cursor without replay and keeps scope lanes separated", async () => {
    const client = await pool!.connect()
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
      const first = await readRootTaskHistoryEligiblePage(client, input)
      const second = await readRootTaskHistoryEligiblePage(client, { ...input, afterCursor: first.cursor! })
      const joined = [...first.rows, ...second.rows]
      expect(new Set(joined.map(row => JSON.stringify(cursor(row)))).size).toBe(joined.length)
      expect(joined).toEqual((await readRootTaskHistoryEligibleWindow(client, input)).rows)
      expect(joined.some(row => row.turnId.includes("tie-a-"))).toBe(true)
      expect(joined.some(row => row.turnId.includes("tie-Z-"))).toBe(true)
      expect(joined.filter(row => row.turnId === "tie-a-000")).toHaveLength(2)
      await client.query("COMMIT")
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined)
      throw error
    } finally { client.release() }
  })

  it("keeps new run evidence uncertified by default and rejects a zero chronology locator", async () => {
    const stored = await pool!.query(`SELECT run."isCertified" FROM "agent_root_history_session_runs" AS run
      WHERE run."scopeKey" = $1 AND run."semanticsVersion" = $2 AND run."sourceGeneration" = $3::bigint`,
    [originDecoy, ordinaryScope.semanticsVersion, sourceGeneration])
    expect(stored.rows).toEqual([{ isCertified: false }])
    const invalid = targetCandidates.find(row => row.scopeKey === ordinaryKey && row.sessionId !== sessionIds.current)!
    await expect(pool!.query(`INSERT INTO "agent_root_history_eligible_candidates" ("userId", "semanticsVersion", "sourceGeneration", "scopeKey", "sessionId",
      "turnId", "rootTaskId", "terminalEventId", "terminalWitnessEventId", "terminalWitnessXid8")
      VALUES ($1,$2,$3::bigint,$4,$5,$6,$7,$8,$9,'0'::xid8)`, [invalid.userId, invalid.semanticsVersion,
      invalid.sourceGeneration, invalid.scopeKey, invalid.sessionId, invalid.turnId, invalid.rootTaskId, `zero-${suffix}`, `zero-witness-${suffix}`]))
      .rejects.toMatchObject({ code: "23514" })
  })

  it("keeps a duplicate tuple in a new generation separate and rejects cross-generation run endpoints", async () => {
    const source = targetCandidates.find(row => row.sessionId === sessionIds.current && row.xid8 === "9000")!
    const client = await pool!.connect(), nextGeneration = "8"
    try {
      await client.query("BEGIN")
      const inserted = await client.query<{ candidateId: string }>(`INSERT INTO "agent_root_history_eligible_candidates"
        ("userId", "semanticsVersion", "sourceGeneration", "scopeKey", "sessionId", "turnId", "rootTaskId",
          "terminalEventId", "terminalWitnessEventId", "terminalWitnessXid8")
        VALUES ($1,$2,$3::bigint,$4,$5,$6,$7,$8,$9,$10::xid8) RETURNING "candidateId"::text AS "candidateId"`,
      [source.userId, source.semanticsVersion, nextGeneration, source.scopeKey, source.sessionId, source.turnId,
        source.rootTaskId, source.terminalEventId, source.witnessEventId, source.xid8])
      const candidateId = inserted.rows[0]!.candidateId
      await client.query(`INSERT INTO "agent_root_history_session_runs" ("userId", "semanticsVersion", "sourceGeneration",
        "scopeKey", "sessionId", "newestXid8", "newestTurnId", "newestTerminalEventId", "newestWitnessEventId",
        "oldestXid8", "oldestTurnId", "oldestTerminalEventId", "oldestWitnessEventId", "newestCandidateId", "oldestCandidateId", "isCertified")
        VALUES ($1,$2,$3::bigint,$4,$5,$6::xid8,$7,$8,$9,$6::xid8,$7,$8,$9,$10,$10,true)`,
      [source.userId, source.semanticsVersion, nextGeneration, source.scopeKey, source.sessionId, source.xid8,
        source.turnId, source.terminalEventId, source.witnessEventId, candidateId])

      await client.query("SAVEPOINT cross_generation_endpoint")
      await expect(client.query(`INSERT INTO "agent_root_history_session_runs" ("userId", "semanticsVersion", "sourceGeneration",
        "scopeKey", "sessionId", "newestXid8", "newestTurnId", "newestTerminalEventId", "newestWitnessEventId",
        "oldestXid8", "oldestTurnId", "oldestTerminalEventId", "oldestWitnessEventId", "newestCandidateId", "oldestCandidateId")
        VALUES ($1,$2,9::bigint,$3,$4,$5::xid8,$6,$7,$8,$5::xid8,$6,$7,$8,$9,$9)`,
      [source.userId, source.semanticsVersion, source.scopeKey, source.sessionId, source.xid8, source.turnId,
        source.terminalEventId, source.witnessEventId, candidateId])).rejects.toMatchObject({ code: "23503" })
      await client.query("ROLLBACK TO SAVEPOINT cross_generation_endpoint")

      const page = await readRootTaskHistoryEligiblePage(client, { ...input, sourceGeneration: nextGeneration,
        currentStartXid8: "10000" }, 1)
      expect(page.rows).toEqual([])
      expect(page.work.runContainmentSeekCount).toBe(1)
      await client.query("ROLLBACK")
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined)
      throw error
    } finally { client.release() }
  })

  it("fails closed when the nearest certified run endpoint disagrees with its candidate row", async () => {
    const source = targetCandidates.find(row => row.sessionId === sessionIds.current)!
    const corruptScope = { ...ordinaryScope, objectiveDigest: "c".repeat(64) }
    const scopeKey = rootTaskHistoryEligibleScopeKey(corruptScope), client = await pool!.connect()
    try {
      await client.query("BEGIN")
      const inserted = await client.query<{ candidateId: string }>(`INSERT INTO "agent_root_history_eligible_candidates"
        ("userId", "semanticsVersion", "sourceGeneration", "scopeKey", "sessionId", "turnId", "rootTaskId", "terminalEventId",
          "terminalWitnessEventId", "terminalWitnessXid8")
        VALUES ($1,$2,$3::bigint,$4,$5,$6,$7,$8,$9,'7000'::xid8) RETURNING "candidateId"::text AS "candidateId"`,
      [userId, ordinaryScope.semanticsVersion, sourceGeneration, scopeKey, sessionIds.current, source.turnId, source.rootTaskId,
        `corrupt-terminal-${suffix}`, `corrupt-witness-${suffix}`])
      const candidateId = inserted.rows[0]!.candidateId, turnId = source.turnId, terminalEventId = `corrupt-terminal-${suffix}`
      const witnessEventId = `corrupt-witness-${suffix}`
      await client.query(`INSERT INTO "agent_root_history_session_runs" ("userId", "semanticsVersion", "sourceGeneration", "scopeKey", "sessionId",
        "newestXid8", "newestTurnId", "newestTerminalEventId", "newestWitnessEventId", "oldestXid8", "oldestTurnId",
        "oldestTerminalEventId", "oldestWitnessEventId", "newestCandidateId", "oldestCandidateId", "isCertified")
        VALUES ($1,$2,$3::bigint,$4,$5,'7000'::xid8,$6,$7,$8,'7000'::xid8,$9,$10,$11,$12,$12,true)`,
      [userId, ordinaryScope.semanticsVersion, sourceGeneration, scopeKey, sessionIds.current, `${turnId}z`, terminalEventId,
        witnessEventId, turnId, terminalEventId, witnessEventId, candidateId])
      await expect(readRootTaskHistoryEligiblePage(client, { ...corruptScope, userId, currentSessionId: sessionIds.current,
        sourceGeneration, currentStartXid8: "8000", scopeKey }, 1)).rejects.toThrow("root_task_history_eligible_window_invalid")
      await client.query("ROLLBACK")
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined)
      throw error
    } finally { client.release() }
  })

  it("proves same-terminal witness multiplicity at the strict XID8 horizon without a page cursor", async () => {
    const owned = targetCandidates.find(row => row.userId === userId && row.scopeKey === ordinaryKey
      && row.sessionId === sessionIds.left)!
    const foreign = targetCandidates.find(row => row.userId === foreignUserId)!
    const terminalEventId = `eligible-horizon-terminal-${suffix}`
    const rows: StoredCandidate[] = [
      { ...owned, terminalEventId, witnessEventId: `eligible-horizon-lower-${suffix}`, xid8: "10000" },
      { ...owned, terminalEventId, witnessEventId: `eligible-horizon-boundary-${suffix}`, xid8: "12000" },
      { ...foreign, terminalEventId, witnessEventId: `eligible-horizon-owner-decoy-${suffix}`, xid8: "9000" },
      { ...owned, scopeKey: objectiveDecoy, terminalEventId,
        witnessEventId: `eligible-horizon-scope-decoy-${suffix}`, xid8: "8000" },
    ]
    const parameters = valuesSql(rows.map(row => [row.userId, row.semanticsVersion, row.sourceGeneration, row.scopeKey, row.sessionId,
      row.turnId, row.rootTaskId, row.terminalEventId, row.witnessEventId, row.xid8]), 10)
    const client = await pool!.connect()
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ")
      await client.query(`INSERT INTO "agent_root_history_eligible_candidates" ("userId", "semanticsVersion", "sourceGeneration", "scopeKey", "sessionId",
        "turnId", "rootTaskId", "terminalEventId", "terminalWitnessEventId", "terminalWitnessXid8")
        VALUES ${parameters.sql}`, parameters.values)
      const candidate: RootTaskHistoryEligibleCandidate = { userId, sourceGeneration, sessionId: owned.sessionId, turnId: owned.turnId,
        rootTaskId: owned.rootTaskId, terminalEventId, witnessEventId: rows[0]!.witnessEventId, xid8: rows[0]!.xid8 }
      const captured: Array<{ sql: string; values: unknown[] }> = []
      const observedClient = { query: (sql: string, values?: unknown[]) => {
        captured.push({ sql, values: values ? [...values] : [] })
        return client.query(sql, values)
      } } as unknown as PoolClient
      const unique = await readRootTaskHistoryEligibleWitnessHorizon(observedClient, { ...ordinaryScope, userId,
        sourceGeneration, scopeKey: ordinaryKey, currentStartXid8: "12000", candidate })
      const ambiguous = await readRootTaskHistoryEligibleWitnessHorizon(observedClient, { ...ordinaryScope, userId,
        sourceGeneration, scopeKey: ordinaryKey, currentStartXid8: "12001", candidate })
      expect(unique.kind).toBe("unique")
      expect(unique.kind === "unique" && unique.candidate.witnessEventId === candidate.witnessEventId).toBe(true)
      expect(ambiguous.kind).toBe("ambiguous")
      const call = [...captured].reverse().find(({ sql }) => sql.includes('"terminalWitnessXid8" < $6::xid8')
        && sql.includes("LIMIT 2"))
      if (!call) throw new Error("eligible_horizon_query_not_captured")
      expect(call.sql.toLowerCase().includes("cursor")).toBe(false)
      expect(call.values.length === 6).toBe(true)
      const plan = await client.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${call.sql}`, call.values)
      const facts = planProjection(plan.rows[0]?.["QUERY PLAN"])
      expect(facts.indexes).toContain("agent_root_history_eligible_witness_horizon_idx")
      expect(facts.indexScans.some(scan => scan.index === "agent_root_history_eligible_witness_horizon_idx"
        && scan.xid8RangeBound && scan.rows <= 2 && scan.loops === 1)).toBe(true)
      expect(facts.nodeTypes).toContain("Limit")
      expect(facts.nodeTypes.some(node => node === "Seq Scan" || node === "Sort")).toBe(false)
      await client.query("ROLLBACK")
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined)
      throw error
    } finally { client.release() }
  })
})

const nominationSql = readFileSync(new URL("../../../../web/prisma/rls/owner-history-relay.sql", import.meta.url), "utf8")
const nominationRole = "applymate_owner_history_build_nominator"
const nominationRoutine = "public.nominate_agent_owner_history_builds(timestamptz,text,integer)"
const nominate = 'SELECT * FROM public.nominate_agent_owner_history_builds($1::timestamptz, $2::text, $3::integer)'
const outboxTopic = ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_INTENT_TOPIC
const outboxPrefix = "agent-outbox-"
const buildJobPrefix = ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_QUEUE_NAME + "-"

type Nomination = { user_id: string; job_id: string; created_at: Date; row_id: string }
type NominationFixture = Readonly<{
  id: string; jobId: string; userId: string; sessionId: string; topic: string
  idempotencyKey: string; payload: unknown; createdAt: Date; publishedAt: Date | null
}>
function nominationFixture<Payload>(
  owner: string, session: string, when: Date, jobId: string, payload: Payload,
): NominationFixture & { readonly payload: Payload } {
  const digest = createHash("sha256").update(JSON.stringify([jobId, session])).digest("hex")
  return {
    id: outboxPrefix + jobId, jobId, userId: owner, sessionId: session, idempotencyKey: outboxTopic + ":" + digest,
    topic: outboxTopic, payload, createdAt: when, publishedAt: null,
  }
}
function nominatedFixture(owner: string, session: string, version: number, when: Date, sourceGeneration?: string): NominationFixture {
  const { id, data } = bindRootTaskHistoryEligibleOwnerBuildJob({ userId: owner }, sourceGeneration
    ? { kind: "advance", expectedConsentVersion: version, expectedSourceGeneration: sourceGeneration }
    : { kind: "bootstrap", expectedConsentVersion: version })
  return nominationFixture(owner, session, when, id, data)
}
function nominationJobId(key: readonly (string | number | null)[]): string {
  return buildJobPrefix + createHash("sha256").update(JSON.stringify(key)).digest("hex")
}
function nominationV2Source(sourceSessionId: string) {
  const sourceTurnId = sourceSessionId + "-turn"
  const nativeStartEventId = sourceTurnId + "-native-start"
  return {
    sourceSessionId, sourceTurnId, sourceRootTaskId: sourceTurnId + "-root", nativeStartEventId,
    nativeStartEventIdempotencyKey: "turn:" + sourceTurnId + ":event:turn-started",
    nativeStartOutboxId: outboxPrefix + nativeStartEventId,
    nativeStartOutboxTopic: "agent.events",
    nativeStartOutboxIdempotencyKey: "agent-event:" + nativeStartEventId,
    startWitnessEventId: sourceTurnId + "-chronology", startWitnessXid8: "9007199254740993",
  }
}
function nominatedV2Fixture(
  owner: string, session: string, version: number, when: Date, sourceGeneration?: string,
  overrides?: Partial<ReturnType<typeof nominationV2Source>>,
  semanticsVersion: number = OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION,
) {
  // Synthetic primitive envelope. No durable Turn, native start, or consent is seeded for nomination.
  const source = { ...nominationV2Source(session), ...overrides }
  const schemaVersion = "agent-harness.v2.root-task-history-eligible-owner-build-job.v2"
  const kind = sourceGeneration === undefined ? "bootstrap" : "advance"
  const jobId = nominationJobId([
    schemaVersion, semanticsVersion, owner, version, kind, sourceGeneration ?? null,
    source.sourceSessionId, source.sourceTurnId, source.sourceRootTaskId, source.nativeStartEventId,
    source.nativeStartEventIdempotencyKey, source.nativeStartOutboxId, source.nativeStartOutboxTopic,
    source.nativeStartOutboxIdempotencyKey, source.startWitnessEventId, source.startWitnessXid8,
  ])
  return nominationFixture(owner, session, when, jobId, {
    schemaVersion, semanticsVersion, userId: owner, kind, expectedConsentVersion: version, ...source,
    ...(sourceGeneration === undefined ? {} : { expectedSourceGeneration: sourceGeneration }),
  })
}

async function underSqlRole<T>(client: PoolClient, role: string, work: () => Promise<T>): Promise<T> {
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(role)) throw new Error("Nomination role fixture identifier is invalid")
  await client.query("SAVEPOINT owner_history_nomination_role")
  try {
    await client.query('SET LOCAL ROLE "' + role + '"')
    const result = await work()
    await client.query("SET LOCAL ROLE NONE")
    await client.query("RELEASE SAVEPOINT owner_history_nomination_role")
    return result
  } catch (error: unknown) {
    await client.query("ROLLBACK TO SAVEPOINT owner_history_nomination_role")
    await client.query("RELEASE SAVEPOINT owner_history_nomination_role")
    throw error
  }
}

async function seedNominationFixtures(client: PoolClient) {
  const escapedOwner = 'nomination-' + suffix + '-"\\é'
  const escapedAnchor = 'nomination-' + suffix + '-"\\é-session'
  const retiredAnchor = "nomination-" + suffix + "-retired"
  await client.query('INSERT INTO public."User" ("id","email","updatedAt") VALUES ($1,$2,CURRENT_TIMESTAMP)',
    [escapedOwner, "nomination-" + suffix + "@example.invalid"])
  await client.query('INSERT INTO public.agent_sessions ("id","userId","goal","source","status","updatedAt")'
    + ' VALUES ($1,$2,$3,\'user\',\'running\',CURRENT_TIMESTAMP),($4,$5,$3,\'user\',\'archived\',CURRENT_TIMESTAMP)',
  [escapedAnchor, escapedOwner, "Nomination fixture", retiredAnchor, userId])
  const first = new Date("2001-02-03T04:05:06.123Z"), second = new Date("2001-02-03T04:05:06.124Z")
  const valid = Array.from({ length: 62 }, (_, offset) => nominatedFixture(
    offset % 2 === 0 ? userId : foreignUserId, offset % 2 === 0 ? sessionIds.left : sessionIds.foreign,
    offset, offset < 50 ? first : second, offset % 2 === 0 ? undefined : "9007199254740993",
  ))
  valid.push(
    nominatedFixture(escapedOwner, escapedAnchor, 2_147_483_647, second, "9223372036854775807"),
    nominatedV2Fixture(userId, sessionIds.left, 62, first),
    nominatedV2Fixture(escapedOwner, escapedAnchor, 63, second, "9223372036854775807", {
      startWitnessXid8: "18446744073709551615",
    }),
  )
  const base = (version: number, generation?: string) => nominatedFixture(userId, sessionIds.left, version, first, generation)
  const v2 = (version: number, overrides?: Partial<ReturnType<typeof nominationV2Source>>, semanticsVersion?: number) =>
    nominatedV2Fixture(userId, sessionIds.left, version, first, undefined, overrides, semanticsVersion)
  const nested = v2(208)
  const {
    sourceSessionId: sessionId, sourceTurnId: turnId, sourceRootTaskId: rootTaskId, nativeStartEventId,
    nativeStartEventIdempotencyKey, nativeStartOutboxId, nativeStartOutboxTopic, nativeStartOutboxIdempotencyKey,
    startWitnessEventId, startWitnessXid8, ...baseEnvelope
  } = nested.payload
  const unsupportedV1 = {
    schemaVersion: ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA, semanticsVersion: 3,
    userId, kind: "bootstrap", expectedConsentVersion: 112,
  }
  const decoys: NominationFixture[] = [
    { ...base(100), topic: "agent.turn.dispatch" },
    { ...base(101), publishedAt: first },
    nominatedFixture(userId, sessionIds.foreign, 102, first),
    nominatedFixture(userId, retiredAnchor, 103, first),
    nominatedFixture(userId, "nomination-missing-" + suffix, 104, first),
    { ...base(105), payload: ["not an object"] },
    { ...base(106), payload: "not an object" },
    { ...base(107), payload: { ...(base(107).payload as object), extra: true } },
    { ...base(108), payload: { ...(base(108).payload as object), expectedConsentVersion: 2_147_483_648 } },
    { ...base(109), payload: { ...(base(109).payload as object), expectedConsentVersion: 1.5 } },
    { ...base(110, "1"), payload: { ...(base(110, "1").payload as object), expectedSourceGeneration: "9223372036854775808" } },
    { ...base(111, "1"), payload: { ...(base(111, "1").payload as object), expectedSourceGeneration: 1 } },
    nominationFixture(userId, sessionIds.left, first, nominationJobId([
      unsupportedV1.schemaVersion, unsupportedV1.semanticsVersion, userId, unsupportedV1.expectedConsentVersion,
      unsupportedV1.kind, null,
    ]), unsupportedV1),
    { ...base(113), id: outboxPrefix + buildJobPrefix + "0".repeat(64) },
    { ...base(114), idempotencyKey: outboxTopic + ":" + "f".repeat(64) },
    { ...base(115), sessionId: sessionIds.right }, // Same owner, different original Session.
    { ...v2(200), topic: "agent.turn.dispatch" },
    { ...v2(201), publishedAt: first },
    v2(202, { sourceSessionId: sessionIds.right }), // Same owner with a rehashed reference to the wrong Session.
    v2(203, { nativeStartEventIdempotencyKey: "different-start-key" }),
    v2(204, { nativeStartOutboxTopic: outboxTopic }),
    v2(205, { startWitnessXid8: "18446744073709551616" }),
    v2(206, { startWitnessXid8: "01" }),
    v2(207, { startWitnessEventId: "x".repeat(257) }),
    { ...nested, payload: { ...baseEnvelope, sourceAnchor: {
      sessionId, turnId, rootTaskId, nativeStartEventId, nativeStartEventIdempotencyKey, nativeStartOutboxId,
      nativeStartOutboxTopic, nativeStartOutboxIdempotencyKey, startWitnessEventId, startWitnessXid8,
    } } }, // Same digest as the draft nested envelope.
    { ...v2(209), id: outboxPrefix + buildJobPrefix + "f".repeat(64) },
    { ...base(210), payload: { ...(base(210).payload as object), ...nominationV2Source(sessionIds.left) } },
    nominatedV2Fixture(userId, sessionIds.foreign, 211, first),
    v2(212, { nativeStartOutboxId: "different-outbox-row" }),
    v2(213, { nativeStartOutboxIdempotencyKey: "different-outbox-key" }),
    v2(214, undefined, 3),
    { ...v2(215), payload: { ...v2(215).payload, extraEvidence: true } },
  ]
  const all = [...valid, ...decoys]
  await insertNominationFixtures(client, all)
  const expected = valid.sort((left, right) => left.createdAt.getTime() - right.createdAt.getTime() || compareBytes(left.id, right.id))
    .map(row => ({ user_id: row.userId, job_id: row.jobId, created_at: row.createdAt, row_id: row.id }))
  return { expected, storedIds: all.map(row => row.id) }
}

async function insertNominationFixtures(client: PoolClient, fixtures: readonly NominationFixture[]) {
  for (const row of fixtures) {
    await client.query('INSERT INTO public.agent_outbox ("id","topic","aggregateId","idempotencyKey","payload","createdAt","publishedAt")'
      + ' VALUES ($1,$2,$3,$4,$5::jsonb,$6::timestamptz AT TIME ZONE \'UTC\',$7::timestamptz AT TIME ZONE \'UTC\')',
    [row.id, row.topic, row.sessionId, row.idempotencyKey, JSON.stringify(row.payload), row.createdAt, row.publishedAt])
  }
}

async function proveOwnerHistoryNomination() {
  const client = await pool!.connect()
  let rolledBack = false
  try {
    await client.query("BEGIN")
    await client.query("SET LOCAL statement_timeout = '10s'")
    const unrelated = "nomination_other_" + suffix.replaceAll("-", "")
    const privateProbe = "public.owner_history_nomination_unrelated_fixture()"
    await client.query('CREATE ROLE "' + unrelated + '" NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS')
    await client.query('GRANT USAGE ON SCHEMA public TO "' + unrelated + '"')
    await client.query("CREATE FUNCTION " + privateProbe + " RETURNS boolean LANGUAGE sql AS 'SELECT true'")
    await client.query("REVOKE ALL ON FUNCTION " + privateProbe + " FROM PUBLIC")
    await client.query("GRANT EXECUTE ON FUNCTION " + privateProbe + ' TO "' + unrelated + '"')

    // A broad default routine ACL must roll back the entire explicit installation.
    await client.query("SAVEPOINT insecure_nomination_install")
    await client.query('ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO "' + unrelated + '"')
    await expect(client.query(nominationSql)).rejects.toMatchObject({ code: "42501" })
    await client.query("ROLLBACK TO SAVEPOINT insecure_nomination_install")
    await client.query("RELEASE SAVEPOINT insecure_nomination_install")
    const rejectedInstallation = await client.query<{ cleared: boolean }>(
      'SELECT pg_catalog.to_regrole($1) IS NULL AND pg_catalog.to_regprocedure($2) IS NULL AS cleared',
      [nominationRole, nominationRoutine],
    )
    expect(rejectedInstallation.rows).toEqual([{ cleared: true }])
    await client.query(nominationSql)

    await client.query("ALTER TABLE public.agent_outbox ENABLE ROW LEVEL SECURITY")
    await client.query("ALTER TABLE public.agent_sessions ENABLE ROW LEVEL SECURITY")
    const { expected, storedIds } = await seedNominationFixtures(client)
    const rawRows = () => client.query('SELECT * FROM public.agent_outbox WHERE "id"=ANY($1::text[]) ORDER BY "id" COLLATE "C"', [storedIds])
    const before = await rawRows()

    const acl = await client.query<{ closed: boolean }>(
      'SELECT NOT (role.rolcanlogin OR role.rolinherit OR role.rolsuper OR role.rolcreatedb OR role.rolcreaterole'
      + ' OR role.rolreplication OR role.rolbypassrls) AND routine.prosecdef AND routine.provolatile=\'s\''
      + ' AND routine.proowner=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname=CURRENT_USER)'
      + ' AND routine.proconfig @> ARRAY[\'search_path=pg_catalog, pg_temp\',\'row_security=off\']'
      + ' AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members membership WHERE role.oid IN (membership.roleid, membership.member))'
      + ' AND NOT pg_catalog.has_schema_privilege(role.oid,\'public\',\'CREATE\')'
      + ' AND NOT pg_catalog.has_table_privilege(role.oid,\'public.agent_outbox\',\'SELECT,INSERT,UPDATE,DELETE\')'
      + ' AND NOT pg_catalog.has_table_privilege(role.oid,\'public.agent_sessions\',\'SELECT,INSERT,UPDATE,DELETE\')'
      + ' AS closed FROM pg_catalog.pg_roles role, pg_catalog.pg_proc routine'
      + ' WHERE role.rolname=$1 AND routine.oid=$2::regprocedure', [nominationRole, nominationRoutine],
    )
    expect(acl.rows).toEqual([{ closed: true }])

    for (const role of ["applymate_candidate", unrelated]) {
      await expect(underSqlRole(client, role, () => client.query(nominate, [null, null, 1])))
        .rejects.toMatchObject({ code: "42501" })
    }
    await expect(underSqlRole(client, nominationRole, () => client.query('SELECT "id" FROM public.agent_outbox LIMIT 1')))
      .rejects.toMatchObject({ code: "42501" })
    await expect(underSqlRole(client, nominationRole, () => client.query("SELECT " + privateProbe)))
      .rejects.toMatchObject({ code: "42501" })
    await expect(underSqlRole(client, unrelated, () => client.query("SELECT " + privateProbe + " AS allowed")))
      .resolves.toMatchObject({ rows: [{ allowed: true }] })

    // Result timestamps retain the UTC instant and the C-collation cursor across caller settings.
    await client.query("CREATE TEMP TABLE agent_outbox (untrusted integer)")
    await client.query("CREATE TEMP TABLE agent_sessions (untrusted integer)")
    await client.query("SET LOCAL search_path = pg_temp, public")
    await client.query("SET LOCAL TIME ZONE 'Pacific/Auckland'")
    const page = (date: Date | string | null, id: string | null, size: number | null) =>
      underSqlRole(client, nominationRole, () => client.query<Nomination>(nominate, [date, id, size]))
    const full = await page(null, null, 64)
    expect(full.fields.map(field => field.name)).toEqual(["user_id", "job_id", "created_at", "row_id"])
    expect(full.rows).toEqual(expected.slice(0, 64))
    const tied = await page(null, null, 2)
    expect(tied.rows).toEqual(expected.slice(0, 2))
    await client.query("SET LOCAL TIME ZONE 'America/St_Johns'")
    const continued = await page(tied.rows[1]!.created_at, tied.rows[1]!.row_id, 64)
    expect(continued.rows).toEqual(expected.slice(2))
    const last = continued.rows.at(-1)!
    expect((await page(last.created_at, last.row_id, 64)).rows).toEqual([])

    const wrongInputs: ReadonlyArray<readonly [Date | string | null, string | null, number | null]> = [
      [null, null, null], [null, null, 0], [null, null, 65], [null, null, 2_147_483_647],
      [last.created_at, null, 1], [null, last.row_id, 1], [last.created_at, "wrong-row", 1],
      ["infinity", last.row_id, 1], ["2001-02-03T04:05:06.123001Z", last.row_id, 1],
    ]
    for (const [date, id, size] of wrongInputs) {
      await expect(page(date, id, size)).rejects.toMatchObject({ code: "22023" })
    }
    expect((await rawRows()).rows).toEqual(before.rows)

    expect((await client.query("ROLLBACK")).command).toBe("ROLLBACK")
    rolledBack = true
    const leftovers = await client.query<{ cleared: boolean }>(
      'SELECT pg_catalog.to_regrole($1) IS NULL AND pg_catalog.to_regprocedure($2) IS NULL'
      + ' AND pg_catalog.to_regrole($3) IS NULL AS cleared', [nominationRole, nominationRoutine, unrelated],
    )
    expect(leftovers.rows).toEqual([{ cleared: true }])
  } finally {
    if (!rolledBack) await client.query("ROLLBACK").catch(() => undefined)
    client.release(!rolledBack)
  }
}

const explicitNominationSql = readFileSync(new URL("../../../../web/prisma/rls/owner-history-relay-v3.sql", import.meta.url), "utf8")
const explicitNominationRole = "applymate_owner_history_build_v3_nominator"
const explicitNominationRoutine = "public.nominate_agent_owner_history_builds_v3(timestamptz,text,integer)"
const nominateExplicit = 'SELECT * FROM public.nominate_agent_owner_history_builds_v3($1::timestamptz, $2::text, $3::integer)'

function nominatedV3Fixture(owner: string, session: string, epoch: number, when: Date, generation?: string) {
  const base = nominatedV2Fixture(owner, session, epoch, when, generation)
  const data = parseRootTaskHistoryEligibleOwnerBuildJobDataV3({
    ...base.payload, schemaVersion: ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3,
    semanticsVersion: EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION,
  })
  if (!data) throw new Error("expected valid v3 nomination fixture data")
  return nominationFixture(owner, session, when, rootTaskHistoryEligibleOwnerBuildJobV3Id(data), data)
}

function asNomination(row: NominationFixture): Nomination {
  return { user_id: row.userId, job_id: row.jobId, created_at: row.createdAt, row_id: row.id }
}

async function seedExplicitNominationFixtures(client: PoolClient) {
  const first = new Date("2001-02-03T04:05:06.123Z"), second = new Date("2001-02-03T04:05:06.124Z")
  const legacy = [
    nominatedFixture(userId, sessionIds.left, 22, first),
    nominatedV2Fixture(userId, sessionIds.right, 21, first, "9007199254740993"),
  ]
  const exact = [
    nominatedV3Fixture(userId, sessionIds.left, 24, first),
    nominatedV3Fixture(userId, sessionIds.right, 25, first, "9007199254740993"),
    nominatedV3Fixture(foreignUserId, sessionIds.foreign, 2_147_483_647, second, "9223372036854775807"),
  ]
  const make = (version: number) => nominatedV3Fixture(userId, sessionIds.left, version, first)
  const withWireBytes = (version: number, transform: (data: RootTaskHistoryEligibleOwnerBuildJobDataV3) => object) => {
    const original = make(version), data = transform(original.payload)
    // The deliberately incompatible wire still has its own correctly computed digest.
    return nominationFixture(original.userId, original.sessionId, first,
      rootTaskHistoryEligibleOwnerBuildJobV3Id(data as RootTaskHistoryEligibleOwnerBuildJobDataV3), data)
  }
  const decoys = [
    { ...make(101), publishedAt: first },
    { ...make(102), sessionId: sessionIds.foreign },
    { ...make(103), id: outboxPrefix + buildJobPrefix + "f".repeat(64) },
    { ...make(104), idempotencyKey: outboxTopic + ":" + "f".repeat(64) },
    withWireBytes(105, data => ({ ...data, semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION })),
    withWireBytes(106, data => ({ ...data, sourceAnchor: { sourceSessionId: data.sourceSessionId } })),
    withWireBytes(107, data => ({ ...data, nativeStartOutboxTopic: "agent.turn.dispatch" })),
    withWireBytes(108, data => ({ ...data, startWitnessXid8: "018446744073709551615" })),
    withWireBytes(109, data => ({ ...data, expectedSourceGeneration: "1" })),
  ]
  await insertNominationFixtures(client, [...legacy, ...exact, ...decoys])
  const order = (left: NominationFixture, right: NominationFixture) =>
    left.createdAt.getTime() - right.createdAt.getTime() || compareBytes(left.id, right.id)
  return { legacy: legacy.sort(order).map(asNomination), exact: exact.sort(order).map(asNomination) }
}

async function proveExplicitOwnerHistoryNomination() {
  const client = await pool!.connect()
  let rolledBack = false
  try {
    await client.query("BEGIN")
    await client.query("SET LOCAL statement_timeout = '10s'")
    await client.query(nominationSql)
    await client.query("SAVEPOINT open_legacy_selector")
    await client.query("GRANT EXECUTE ON FUNCTION " + nominationRoutine + " TO PUBLIC")
    await expect(client.query(explicitNominationSql)).rejects.toMatchObject({ code: "42501" })
    await client.query("ROLLBACK TO SAVEPOINT open_legacy_selector")
    await client.query("RELEASE SAVEPOINT open_legacy_selector")
    await client.query(explicitNominationSql)

    await client.query("ALTER TABLE public.agent_outbox ENABLE ROW LEVEL SECURITY")
    await client.query("ALTER TABLE public.agent_sessions ENABLE ROW LEVEL SECURITY")
    const expected = await seedExplicitNominationFixtures(client)
    const page = (date: Date | null, id: string | null, size: number) =>
      underSqlRole(client, explicitNominationRole, () => client.query<Nomination>(nominateExplicit, [date, id, size]))

    await expect(underSqlRole(client, explicitNominationRole, () => hasExplicitOwnerBuildNominationCapability(client))).resolves.toBe(true)
    await expect(underSqlRole(client, nominationRole, () => hasExplicitOwnerBuildNominationCapability(client))).resolves.toBe(false)
    for (const role of [nominationRole, "applymate_candidate"]) {
      await expect(underSqlRole(client, role, () => client.query(nominateExplicit, [null, null, 1])))
        .rejects.toMatchObject({ code: "42501" })
    }
    await expect(underSqlRole(client, explicitNominationRole, () => client.query(nominate, [null, null, 1])))
      .rejects.toMatchObject({ code: "42501" })
    for (const sql of ['SELECT "id" FROM public.agent_outbox LIMIT 1', 'SELECT "id" FROM public.agent_sessions LIMIT 1',
      'UPDATE public.agent_outbox SET "publishedAt"=NULL WHERE false']) {
      await expect(underSqlRole(client, explicitNominationRole, () => client.query(sql))).rejects.toMatchObject({ code: "42501" })
    }
    await client.query("SAVEPOINT widened_v3_role")
    await client.query('GRANT SELECT ("payload") ON public.agent_outbox TO ' + explicitNominationRole)
    await expect(underSqlRole(client, explicitNominationRole, () => hasExplicitOwnerBuildNominationCapability(client))).resolves.toBe(false)
    await client.query("ROLLBACK TO SAVEPOINT widened_v3_role")
    await client.query("RELEASE SAVEPOINT widened_v3_role")

    await client.query("SET LOCAL TIME ZONE 'Pacific/Auckland'")
    const first = await page(null, null, 1)
    expect(first.fields.map(field => field.name)).toEqual(["user_id", "job_id", "created_at", "row_id"])
    expect(first.rows).toEqual(expected.exact.slice(0, 1))
    await client.query("SET LOCAL TIME ZONE 'America/St_Johns'")
    const cursor = first.rows[0]!
    expect((await page(cursor.created_at, cursor.row_id, 64)).rows).toEqual(expected.exact.slice(1))
    const last = expected.exact.at(-1)!
    expect((await page(last.created_at, last.row_id, 64)).rows).toEqual([])
    await expect(page(null, null, 65)).rejects.toMatchObject({ code: "22023" })
    const older = await underSqlRole(client, nominationRole, () => client.query<Nomination>(nominate, [null, null, 64]))
    expect(older.rows).toEqual(expected.legacy)

    expect((await client.query("ROLLBACK")).command).toBe("ROLLBACK")
    rolledBack = true
    const leftovers = await client.query<{ cleared: boolean }>(
      'SELECT pg_catalog.to_regrole($1) IS NULL AND pg_catalog.to_regprocedure($2) IS NULL AS cleared',
      [explicitNominationRole, explicitNominationRoutine],
    )
    expect(leftovers.rows).toEqual([{ cleared: true }])
  } finally {
    if (!rolledBack) await client.query("ROLLBACK").catch(() => undefined)
    client.release(!rolledBack)
  }
}
