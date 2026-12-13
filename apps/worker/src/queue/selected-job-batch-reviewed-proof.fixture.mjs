import { Pool } from "pg"

const RESULT = "BATCH_REVIEWED_PROOF_RESULT"
const DIAGNOSTIC = "BATCH_REVIEWED_PROOF_DIAGNOSTIC"
const PROOF_SCHEMA = "agent-harness.v2.selected-job-batch-reviewed-proof.v1"
const SLOT_KEYS = "artifactId,contentHash,jobId,reviewHash,reviewerTaskId,slotId,sourceDigest,version,writerTaskId"
const SLOTS = ["slot-1", "slot-2"]
const READER_STAGES = new Set(["corrected_read", "initial_read", "stale_read"])
const SHA = /^sha256:[a-f0-9]{64}$/
const ID = /^[^\s\u0000-\u001f\u007f]{1,256}$/

function value(name) {
  const found = process.env[name]
  if (!found) throw new Error("fixture_environment_incomplete")
  return found
}

function guardedServices() {
  const databaseUrl = value("AGENT_RUNTIME_PG_TEST_URL"), database = new URL(databaseUrl)
  const redisUrl = value("AGENT_TURN_REDIS_TEST_URL"), redis = new URL(redisUrl)
  if (process.env.CI !== "true" || process.env.AGENT_RUNTIME_PG_TEST_REQUIRED !== "true"
    || process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true" || databaseUrl !== process.env.DATABASE_URL
    || database.protocol !== "postgresql:" || database.hostname !== "127.0.0.1" || database.port !== "5432"
    || database.username !== "postgres" || database.password !== "postgres" || database.pathname !== "/applymate_agent_brain_ci"
    || database.search || database.hash || process.env.AGENT_TURN_REDIS_TEST_DISPOSABLE !== "true"
    || process.env.RUN_AGENT_TURN_REDIS_INTEGRATION !== "1" || redisUrl !== process.env.REDIS_URL
    || redis.protocol !== "redis:" || redis.hostname !== "127.0.0.1" || redis.port !== "6379"
    || redis.pathname !== "/15" || redis.username || redis.password || redis.search || redis.hash) throw new Error("fixture_service_guard_failed")
  const userId = value("SELECTED_JOB_BATCH_FULL_LOOP_USER_ID")
  if (!/^batch-full-loop-user-[a-f0-9]{32}$/.test(userId)) throw new Error("fixture_user_namespace_invalid")
  return { databaseUrl, userId, namespace: userId.slice("batch-full-loop-user-".length) }
}

function record(input) {
  return input !== null && typeof input === "object" && !Array.isArray(input)
}

function exactKeys(input, expected) {
  return record(input) && Object.keys(input).sort().join(",") === expected
}

function validId(input) {
  return typeof input === "string" && ID.test(input)
}

function validateInput(input, namespace) {
  if (!exactKeys(input, "expectedSlots,scope") || !exactKeys(input.scope,
    "graphItemId,graphRevision,rootTaskId,sessionId,sourceTurnId,staleGraphRevision")) return false
  const scope = input.scope
  if (![scope.graphItemId, scope.rootTaskId, scope.sessionId, scope.sourceTurnId].every(validId)
    || scope.sessionId !== `batch-full-loop-session-${namespace}`
    || !Number.isSafeInteger(scope.graphRevision) || scope.graphRevision < 2
    || scope.staleGraphRevision !== scope.graphRevision - 1
    || !Array.isArray(input.expectedSlots) || input.expectedSlots.length !== 2) return false
  const slots = input.expectedSlots
  if (!slots.every((slot, index) => exactKeys(slot, SLOT_KEYS) && slot.slotId === SLOTS[index]
    && validId(slot.jobId) && slot.jobId.startsWith(`batch-full-loop-job-${namespace}-`)
    && validId(slot.writerTaskId) && validId(slot.reviewerTaskId) && slot.writerTaskId !== slot.reviewerTaskId
    && validId(slot.artifactId) && Number.isSafeInteger(slot.version) && slot.version > 0
    && [slot.contentHash, slot.sourceDigest, slot.reviewHash].every(hash => typeof hash === "string" && SHA.test(hash)))) return false
  return slots[0].version > 1 && slots[1].version === 1 && slots[0].jobId !== slots[1].jobId
    && slots[0].writerTaskId !== slots[1].writerTaskId && slots[0].reviewerTaskId !== slots[1].reviewerTaskId
    && slots[0].artifactId !== slots[1].artifactId && slots[0].sourceDigest !== slots[1].sourceDigest
}

function matches(proof, expected, scope, userId) {
  return record(proof) && proof.schemaVersion === PROOF_SCHEMA && proof.userId === userId
    && proof.sessionId === scope.sessionId && proof.sourceTurnId === scope.sourceTurnId
    && proof.rootTaskId === scope.rootTaskId && proof.graphItemId === scope.graphItemId
    && proof.graphRevision === scope.graphRevision && proof.slotId === expected.slotId
    && proof.jobId === expected.jobId && proof.writerTaskId === expected.writerTaskId
    && proof.reviewerTaskId === expected.reviewerTaskId && proof.artifactId === expected.artifactId
    && proof.version === expected.version && proof.contentHash === expected.contentHash
    && proof.sourceDigest === expected.sourceDigest && proof.reviewHash === expected.reviewHash
    && validId(proof.reviewerToolCallId) && !Object.hasOwn(proof, "content")
}

async function readInput() {
  let text = ""
  for await (const chunk of process.stdin) {
    text += String(chunk)
    if (text.length > 16_384) throw new Error("fixture_input_too_large")
  }
  const lines = text.split("\n").filter(line => line.length > 0)
  if (lines.length !== 1) throw new Error("fixture_input_invalid")
  return JSON.parse(lines[0])
}

async function run() {
  diagnostic.stage = "service_guard"
  const { databaseUrl, userId, namespace } = guardedServices()
  diagnostic.stage = "input"
  const input = await readInput()
  if (!validateInput(input, namespace)) throw new Error("fixture_scope_invalid")
  const { staleGraphRevision, ...scope } = input.scope
  diagnostic.stage = "module_load"
  const [{ acquireSourceMaterialFence }, { readSelectedJobBatchReviewedArtifactWithClient }] = await Promise.all([
    import("../db/source-material-fence.ts"), import("../runtime/selected-job-batch-reviewed-artifact-read.ts"),
  ])
  const pool = new Pool({ connectionString: databaseUrl, max: 1 })
  let client, transactionOpen = false, queryClient
  try {
    diagnostic.stage = "connect"
    client = await pool.connect()
    queryClient = { query: async (...args) => {
      const readerStage = READER_STAGES.has(diagnostic.stage)
      const boundary = readerStage ? readerQueryBoundary(args[0]) : "none"
      if (readerStage) {
        diagnostic.lastQueryBoundary = boundary
        diagnostic.lastQueryRows = "unavailable"
      }
      try {
        const result = await client.query(...args)
        if (readerStage) diagnostic.lastQueryRows = rowBucket(result?.rows?.length)
        return result
      } catch (error) {
        diagnostic.queryFailure = true
        diagnostic.firstFailureStage ??= diagnostic.stage
        if (readerStage) {
          diagnostic.firstFailureBoundary ??= boundary
          diagnostic.firstFailureRows ??= "unavailable"
        }
        throw error
      }
    } }
    diagnostic.stage = "begin"
    await queryClient.query("BEGIN")
    transactionOpen = true
    diagnostic.stage = "source_fence"
    await queryClient.query("SELECT set_config($1, $2, true)", ["app.user_id", userId])
    await acquireSourceMaterialFence(queryClient, [userId])
    diagnostic.stage = "session_read"
    const session = await queryClient.query(`SELECT "id" FROM "agent_sessions" WHERE "id"=$1 AND "userId"=$2
      AND "status" NOT IN ('aborted','archived') FOR UPDATE`, [input.scope.sessionId, userId])
    diagnostic.stage = "turn_read"
    const turn = await queryClient.query(`SELECT "id" FROM "agent_turns" WHERE "id"=$1 AND "sessionId"=$2
      AND "userId"=$3 AND "rootTaskId"=$4 AND "source"='user'
      AND "executionMode"='canonical_task_graph' AND "status"='completed' FOR UPDATE`,
    [input.scope.sourceTurnId, input.scope.sessionId, userId, input.scope.rootTaskId])
    if (session.rows.length === 1 && turn.rows.length === 1) {
      for (let index = 0; index < SLOTS.length; index++) {
        const expected = input.expectedSlots[index]
        diagnostic.stage = index === 0 ? "corrected_read" : "initial_read"
        diagnostic.lastQueryBoundary = "none"
        diagnostic.lastQueryRows = "unavailable"
        const proof = await readSelectedJobBatchReviewedArtifactWithClient(queryClient, {
          userId, ...scope, slotId: expected.slotId,
        })
        const valid = matches(proof, expected, scope, userId)
        if (index === 0) diagnostic.corrected = valid
        else diagnostic.initial = valid
        if (!valid) {
          diagnostic.firstFailureStage ??= diagnostic.stage
          diagnostic.firstFailureBoundary ??= diagnostic.lastQueryBoundary
          diagnostic.firstFailureRows ??= diagnostic.lastQueryRows
        }
      }
      diagnostic.stage = "stale_read"
      diagnostic.lastQueryBoundary = "none"
      diagnostic.lastQueryRows = "unavailable"
      const stale = await readSelectedJobBatchReviewedArtifactWithClient(queryClient, {
        userId, ...scope, graphRevision: staleGraphRevision, slotId: SLOTS[0],
      })
      diagnostic.staleRevisionRejected = stale === null
      if (!diagnostic.staleRevisionRejected) {
        diagnostic.firstFailureStage ??= diagnostic.stage
        diagnostic.firstFailureBoundary ??= diagnostic.lastQueryBoundary
        diagnostic.firstFailureRows ??= diagnostic.lastQueryRows
      }
      diagnostic.proofReadsCompleted = true
    } else {
      diagnostic.stage = "owner_scope"
      diagnostic.firstFailureStage ??= "owner_scope"
    }
    diagnostic.stage = "rollback"
    await queryClient.query("ROLLBACK")
    transactionOpen = false
  } catch (error) {
    diagnostic.firstFailureStage ??= diagnostic.stage
    throw error
  } finally {
    if (client) {
      if (transactionOpen) {
        diagnostic.stage = "rollback"
        await queryClient.query("ROLLBACK").catch(() => undefined)
        transactionOpen = false
      }
      diagnostic.stage = "release"
      client.release()
    }
    diagnostic.stage = "pool_close"
    await pool.end()
  }
  diagnostic.stage = "complete"
  if (diagnostic.corrected && diagnostic.initial && diagnostic.staleRevisionRejected && !diagnostic.queryFailure) {
    process.stdout.write(`${RESULT} true true true\n`)
  } else process.stdout.write(diagnosticLine("proof_result"))
}

function readerQueryBoundary(query) {
  const text = typeof query === "string" ? query : record(query) && typeof query.text === "string" ? query.text : ""
  const sql = text.toLowerCase().replace(/\s+/g, " ")
  if (sql.includes('"agent_artifact_review"')) return "review_receipt"
  if (sql.includes('"agent_artifact_version"') && sql.includes('"agent_artifact"')) return "draft_head"
  if (sql.includes('"agent_artifact_version"')) return "artifact_version"
  if (sql.includes('"agent_items"')) return "tool_items"
  if (sql.includes('"agent_events"')) return sql.includes("idempotencykey") ? "tool_events" : "tool_lifecycle"
  if (sql.includes('"agent_turns"') && sql.includes('"sub_agent_tasks"')) return "graph_binding"
  if (sql.includes('"sub_agent_tasks"')) return "task_context"
  if (sql.includes('"agent_turns"')) return "turn_binding"
  if (sql.includes('"user"')) return "user_source"
  if (sql.includes('"job"')) return "job_source"
  if (sql.includes('"resume"')) return "resume_source"
  if (sql.includes("persona_facts")) return "persona_source"
  return "other_read"
}

function rowBucket(count) {
  if (!Number.isSafeInteger(count) || count < 0) return "unavailable"
  if (count === 0) return "zero"
  if (count === 1) return "one"
  if (count === 2) return "two"
  return "three_plus"
}

const diagnostic = { stage: "service_guard", proofReadsCompleted: false, corrected: false,
  initial: false, staleRevisionRejected: false, queryFailure: false, firstFailureStage: null,
  lastQueryBoundary: "none", lastQueryRows: "unavailable", firstFailureBoundary: null, firstFailureRows: null }
function diagnosticLine(outcome) {
  const stage = diagnostic.firstFailureStage ?? diagnostic.stage
  return [DIAGNOSTIC, outcome, stage, diagnostic.firstFailureBoundary ?? "none", diagnostic.firstFailureRows ?? "unavailable",
    diagnostic.proofReadsCompleted, diagnostic.corrected, diagnostic.initial, diagnostic.staleRevisionRejected, diagnostic.queryFailure].join(" ") + "\n"
}

run().catch(() => {
  process.stdout.write(diagnosticLine("child_exception"))
  process.exitCode = 1
})
