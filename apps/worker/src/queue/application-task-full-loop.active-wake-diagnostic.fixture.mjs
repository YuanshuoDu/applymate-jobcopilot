import { isDeepStrictEqual } from "node:util"
import { postgresErrorClass, queryClassification, reviewedWakeCandidate } from "./application-task-full-loop.parked-settled-wake-approval-proof.fixture.mjs"

const PREFIX = "PARKED_SETTLED_WAKE_DIAGNOSTIC "
const OBSERVATION_PREFIX = "ACTIVE_REVIEWED_WAKE_OBSERVATION "
const CANDIDATE_LIMIT = 64
const OBSERVATION_STAGES = new Set(["scan_not_observed", "bounds_started", "bounds_empty", "bounds_ready", "scan_empty", "target_shape_rejected", "target_returned",
  "claim_started", "claim_skipped", "claim_acquired", "session_lock_started", "session_locked", "session_missing",
  "turn_lock_started", "turn_locked", "turn_missing", "wait_proof_started", "lease_check_started", "resume_started",
  "dispatch_started", "ack_started", "acknowledged", "committed_without_ack", "rolled_back", "query_failed"])

function queryParts(args) {
  const config = args[0] && typeof args[0] === "object" ? args[0] : null
  return { sql: typeof args[0] === "string" ? args[0] : typeof config?.text === "string" ? config.text : "",
    values: Array.isArray(args[1]) ? args[1] : Array.isArray(config?.values) ? config.values : [] }
}

function genericHintQuery(sql, values) {
  const query = sql.replace(/\s+/g, " ").toLowerCase()
  return values[0] === "agent.turn.wakeup" && query.startsWith('select "id","aggregateid","payload","createdat"::text as "createdat"')
    && query.includes('from "agent_outbox"') && query.includes('where "topic"=$1 and "publishedat" is null')
    && query.includes('order by "createdat","id" limit $6 for update skip locked')
}

function genericBoundsQuery(sql, values) {
  const query = sql.replace(/\s+/g, " ").toLowerCase()
  return values[0] === "agent.turn.wakeup" && query.startsWith('select "id","createdat"::text as "createdat"')
    && query.includes('from "agent_outbox"') && query.includes('where "topic"=$1 and "publishedat" is null')
    && query.includes('order by "createdat" desc,"id" desc limit 1')
}

function genericFailureWrite(sql, values) {
  const query = sql.replace(/\s+/g, " ").toLowerCase()
  return query.startsWith('update "agent_outbox" set "attemptcount"="attemptcount"+1')
    && query.includes('"lasterror"=$3') && query.includes('where "id"=$1 and "topic"=$2 and "publishedat" is null')
    && values[1] === "agent.turn.wakeup" && values[2] === "processing_error" && typeof values[0] === "string" ? values[0] : null
}

/** Observes only one supplied synthetic Turn on the ordinary generic wake path. */
export function observeActiveReviewedWakeFailures(pool, ownerId, targetTurnId, report) {
  if (typeof ownerId !== "string" || !ownerId || typeof targetTurnId !== "string" || !/^[A-Za-z0-9_-]{1,160}$/.test(targetTurnId))
    throw new Error("active_wake_diagnostic_scope_invalid")
  const originalConnect = pool.connect, candidates = new Map(), states = new WeakMap(), clients = new Set()
  let overflow = false, emitted = false, closed = false, targetOutboxId = null, stage = "scan_not_observed", preCommitStage = "none", scanCount = 0
  const observation = value => {
    if (!OBSERVATION_STAGES.has(value)) return
    stage = value
  }
  const snapshot = () => Object.freeze({ stage: OBSERVATION_STAGES.has(stage) ? stage : "scan_not_observed",
    preCommitStage: OBSERVATION_STAGES.has(preCommitStage) || preCommitStage === "none" ? preCommitStage : "none",
    scans: Math.min(scanCount, 16), scansCapped: scanCount > 16 })
  const emit = state => {
    if (emitted || overflow || candidates.size !== 1) return
    emitted = true
    const failure = state.carriedFailure ?? state.failure
    const value = { category: failure?.category ?? "non_query", family: failure?.family ?? "none",
      handling: "processing_error_committed", phase: state.carriedPhase ?? state.failurePhase ?? "unclassified" }
    try { report(`${PREFIX}${JSON.stringify(value)}`) } catch { /* Diagnostics cannot affect runtime. */ }
  }
  const wrapClient = client => {
    if (closed || !client) return
    let state = states.get(client)
    if (!state) {
      state = { client, inTransaction: false, failure: null, failurePhase: null, carriedFailure: null, carriedPhase: null, phase: null }
      states.set(client, state)
    }
    if (client.query !== state.observedQuery) {
      state.originalQuery = client.query
      state.observedQuery = function (...args) {
        const { sql, values } = queryParts(args), command = sql.trim().split(/\s+/, 1)[0]?.toUpperCase()
        const query = sql.replace(/\s+/g, " ").replace(/,\s*/g, ",").replace(/\s*=\s*/g, "=").toLowerCase()
        const boundsQuery = genericBoundsQuery(sql, values)
        if (genericHintQuery(sql, values)) {
          scanCount += 1
          if (scanCount <= 16 && targetOutboxId === null) observation("scan_empty")
        }
        if (boundsQuery && targetOutboxId === null) observation("bounds_started")
        const targetClaim = targetOutboxId !== null && query.startsWith('select "id","aggregateid","payload","publishedat" from "agent_outbox"')
          && query.includes('where "id"=$1 and "topic"=$2 for update') && values[0] === targetOutboxId
        const targetSession = targetClaim || state.targetProcessing === true
          ? query.startsWith('select "userid","status" from "agent_sessions" where "id"=$1 for update') : false
        const targetTurn = state.targetProcessing === true && query.startsWith('select turn."userid",turn."status",turn."revision"')
          && values[0] === state.targetTurnId
        const targetWaitProof = state.targetProcessing === true
          && (query.includes('from "agent_events"') || query.includes('from "agent_items"') || query.includes('from "agent_approvals"'))
        const targetLease = state.targetProcessing === true && query.includes('from "sub_agent_tasks"')
          && (state.targetRootTaskId === undefined || values.includes(state.targetRootTaskId))
        const targetResume = state.targetProcessing === true && query.startsWith('update "agent_turns"') && values[0] === state.targetTurnId
        const targetDispatch = state.targetProcessing === true && query.startsWith('insert into "agent_outbox"')
        const targetAck = state.targetProcessing === true && query.startsWith('update "agent_outbox"')
          && values[0] === targetOutboxId && query.includes('"publishedat"')
        if (targetClaim) observation("claim_started")
        else if (targetSession) observation("session_lock_started")
        else if (targetTurn) observation("turn_lock_started")
        else if (targetWaitProof) observation("wait_proof_started")
        else if (targetLease) observation("lease_check_started")
        else if (targetResume) observation("resume_started")
        else if (targetDispatch) observation("dispatch_started")
        else if (targetAck) observation("ack_started")
        const observe = result => {
          if (command === "BEGIN") { state.inTransaction = true; state.targetProcessing = false; state.failure = null; state.failurePhase = null; state.carriedFailure = null; state.carriedPhase = null; state.phase = null; return }
          if (command === "ROLLBACK") {
            state.carriedFailure = state.failure ?? state.carriedFailure
            state.carriedPhase = state.failurePhase ?? state.carriedPhase
            if (state.targetProcessing && stage !== "query_failed") observation("rolled_back")
            state.inTransaction = false; state.failure = null; state.failurePhase = null; state.phase = null; return
          }
          if (command === "COMMIT") {
            if (state.targetProcessing && stage !== "acknowledged" && stage !== "query_failed") {
              preCommitStage = stage
              observation("committed_without_ack")
            }
            state.inTransaction = false; state.failure = null; state.failurePhase = null; state.phase = null; state.targetProcessing = false; return
          }
          if (state.inTransaction) state.phase = queryClassification(sql, state.phase).phase ?? state.phase
          if (boundsQuery && targetOutboxId === null) observation(result?.rows?.length === 1 ? "bounds_ready" : "bounds_empty")
          if (genericHintQuery(sql, values) && Array.isArray(result?.rows)) for (const row of result.rows) {
            const candidate = reviewedWakeCandidate({ ...row, nominatedOwnerUserId: ownerId }, ownerId)
            if (candidate?.envelope.turnId !== targetTurnId) {
              if (rawWakeTurnId(row) === targetTurnId) observation("target_shape_rejected")
              continue
            }
            targetOutboxId = candidate.id
            state.targetSessionId = candidate.sessionId
            state.targetTurnId = targetTurnId
            observation("target_returned")
            const prior = candidates.get(candidate.id)
            if (prior && !isDeepStrictEqual(prior, candidate) || !prior && candidates.size >= CANDIDATE_LIMIT) overflow = true
            else candidates.set(candidate.id, candidate)
          }
          if (targetClaim) {
            if (result?.rows?.length === 1 && result.rows[0]?.id === targetOutboxId && result.rows[0]?.publishedAt == null) {
              state.targetProcessing = true
              state.targetTurnId = targetTurnId
              observation("claim_acquired")
            } else observation("claim_skipped")
          } else if (targetSession && state.targetProcessing) observation(result?.rows?.length === 1 ? "session_locked" : "session_missing")
          else if (targetTurn && state.targetProcessing) {
            if (result?.rows?.length === 1 && typeof result.rows[0]?.rootTaskId === "string") state.targetRootTaskId = result.rows[0].rootTaskId
            observation(result?.rows?.length === 1 ? "turn_locked" : "turn_missing")
          } else if (targetAck && state.targetProcessing && result?.rowCount === 1) observation("acknowledged")
          const outboxId = genericFailureWrite(sql, values)
          if (!state.inTransaction && outboxId && result?.rowCount === 1 && candidates.size === 1 && candidates.has(outboxId)) emit(state)
        }
        const failed = error => {
          const classification = queryClassification(sql, state.phase)
          if (targetClaim || targetSession || targetTurn || targetWaitProof || targetLease || targetResume || targetDispatch || targetAck) observation("query_failed")
          if (!state.failure) {
            state.failure = { category: error?.code === "55P03" ? "lock_unavailable" : postgresErrorClass(error), family: classification.family }
            state.failurePhase = classification.phase ?? state.phase ?? "unclassified"
          }
        }
        let result
        try { result = state.originalQuery.apply(this, args) } catch (error) { failed(error); throw error }
        if (result && typeof result.then === "function") void result.then(observe, failed)
        else observe(result)
        return result
      }
      client.query = state.observedQuery
    }
    if (typeof client.release === "function" && client.release !== state.observedRelease) {
      state.originalRelease = client.release
      state.observedRelease = function (...args) {
        state.inTransaction = false; state.failure = null; state.carriedFailure = null; state.failurePhase = null; state.carriedPhase = null; state.phase = null
        return state.originalRelease.apply(this, args)
      }
      client.release = state.observedRelease
    }
    clients.add(state)
  }
  const observedConnect = function (...args) {
    const result = originalConnect.apply(this, args)
    if (result && typeof result.then === "function") void result.then(wrapClient, () => undefined)
    return result
  }
  pool.connect = observedConnect
  return Object.freeze({ snapshot, reportSnapshot() {
    try { report(`${OBSERVATION_PREFIX}${JSON.stringify(snapshot())}`) } catch { /* Diagnostics cannot affect runtime. */ }
  }, close() {
    if (closed) return
    closed = true
    if (pool.connect === observedConnect) pool.connect = originalConnect
    for (const state of clients) {
      if (state.client?.query === state.observedQuery) state.client.query = state.originalQuery
      if (state.client?.release === state.observedRelease) state.client.release = state.originalRelease
    }
    candidates.clear(); clients.clear()
  } })
}

function rawWakeTurnId(row) {
  let event = row?.payload
  if (typeof event === "string") { try { event = JSON.parse(event) } catch { return null } }
  if (!event || typeof event !== "object" || Array.isArray(event)) return null
  const body = event.payload
  return body && typeof body === "object" && !Array.isArray(body) ? body.turnId : null
}
