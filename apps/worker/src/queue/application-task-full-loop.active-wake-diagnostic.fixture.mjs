import { isDeepStrictEqual } from "node:util"
import { postgresErrorClass, queryClassification, reviewedWakeCandidate } from "./application-task-full-loop.parked-settled-wake-approval-proof.fixture.mjs"

const PREFIX = "PARKED_SETTLED_WAKE_DIAGNOSTIC "
const CANDIDATE_LIMIT = 64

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
  let overflow = false, emitted = false, closed = false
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
        const observe = result => {
          if (command === "BEGIN") { state.inTransaction = true; state.failure = null; state.failurePhase = null; state.carriedFailure = null; state.carriedPhase = null; state.phase = null; return }
          if (command === "ROLLBACK") {
            state.carriedFailure = state.failure ?? state.carriedFailure
            state.carriedPhase = state.failurePhase ?? state.carriedPhase
            state.inTransaction = false; state.failure = null; state.failurePhase = null; state.phase = null; return
          }
          if (command === "COMMIT") { state.inTransaction = false; state.failure = null; state.failurePhase = null; state.phase = null; return }
          if (state.inTransaction) state.phase = queryClassification(sql, state.phase).phase ?? state.phase
          if (genericHintQuery(sql, values) && Array.isArray(result?.rows)) for (const row of result.rows) {
            const candidate = reviewedWakeCandidate({ ...row, nominatedOwnerUserId: ownerId }, ownerId)
            if (candidate?.envelope.turnId !== targetTurnId) continue
            const prior = candidates.get(candidate.id)
            if (prior && !isDeepStrictEqual(prior, candidate) || !prior && candidates.size >= CANDIDATE_LIMIT) overflow = true
            else candidates.set(candidate.id, candidate)
          }
          const outboxId = genericFailureWrite(sql, values)
          if (!state.inTransaction && outboxId && result?.rowCount === 1 && candidates.size === 1 && candidates.has(outboxId)) emit(state)
        }
        const failed = error => {
          const classification = queryClassification(sql, state.phase)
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
  return Object.freeze({ close() {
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
