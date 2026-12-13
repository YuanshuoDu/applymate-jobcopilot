import { isDeepStrictEqual } from "node:util"
import { createWakeApprovalProofCapture, postgresErrorClass, queryClassification, reviewedWakeCandidate }
  from "./application-task-full-loop.parked-settled-wake-approval-proof.fixture.mjs"

const CANDIDATE_LIMIT = 64
const DIAGNOSTIC_PREFIX = "PARKED_SETTLED_WAKE_DIAGNOSTIC "

function record(value) {
  if (typeof value === "string") {
    try { value = JSON.parse(value) } catch { return null }
  }
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null
}

function queryParts(args) {
  const config = record(args[0])
  return {
    sql: typeof args[0] === "string" ? args[0] : typeof config?.text === "string" ? config.text : "",
    values: Array.isArray(args[1]) ? args[1] : Array.isArray(config?.values) ? config.values : [],
  }
}

function wakeHintQuery(sql) {
  const query = sql.replace(/\s+/g, " ").toLowerCase()
  return query.startsWith('select wake."id",wake."aggregateid",wake."payload"')
    && query.includes('from "agent_outbox" as wake') && query.includes('session."userid" as "nominatedowneruserid"')
    && query.includes('join "agent_sessions" as session on session."id"=wake."aggregateid" and session."userid"=$1')
    && query.includes('where wake."topic"=$2 and wake."publishedat" is null')
}

function processingErrorWrite(sql, values, ownerId) {
  const query = sql.replace(/\s+/g, " ").toLowerCase()
  return query.startsWith('update "agent_outbox" as wake') && query.includes('"attemptcount"=wake."attemptcount"+1')
    && query.includes('"lasterror"=$4') && query.includes('where wake."id"=$1 and wake."topic"=$2')
    && query.includes('wake."aggregateid"=$3 and wake."publishedat" is null')
    && query.includes('and exists (select 1 from "agent_sessions" as session')
    && query.includes('session."userid"=$5') && values[3] === "processing_error" && values[4] === ownerId
    && typeof values[0] === "string" && typeof values[2] === "string" ? { id: values[0], sessionId: values[2] } : null
}

/** Observes only the disposable private Worker pool and emits a closed category for one reviewed wake. */
export function observeParkedSettledWakeFailures(pool, ownerId, report, proofValidators) {
  const originalConnect = pool.connect
  const candidates = new Map()
  const clientStates = new WeakMap()
  const restoreClients = new Set()
  let candidateOverflow = false, emitted = false, closed = false

  const emit = (pending) => {
    if (emitted || candidateOverflow || candidates.size !== 1 || !candidates.has(pending.id)
      || candidates.get(pending.id)?.sessionId !== pending.sessionId) return
    emitted = true
    const category = pending.failure?.category ?? "non_query"
    const family = pending.failure?.family ?? "none"
    const base = { category, family, handling: "processing_error_committed", phase: pending.phase }
    const publish = proof => {
      if (candidateOverflow || candidates.size !== 1 || candidates.get(pending.id)?.sessionId !== pending.sessionId) {
        candidates.clear()
        return
      }
      try { report(`${DIAGNOSTIC_PREFIX}${JSON.stringify(proof ? { ...base, proof } : base)}`) }
      catch { /* Diagnostics cannot affect runtime. */ }
      candidates.clear()
    }
    if (!pending.proofCapture || !proofValidators) { publish(null); return }
    void pending.proofCapture.summarize(new Date()).then(publish, () => publish({
      capture: "incomplete", headers: "incomplete", approval: "incomplete", item: "incomplete",
      events: "incomplete", eventCount: 0, attempt: "incomplete", wait: "incomplete", scope: "incomplete",
      headerGap: { family: "none", reason: "none" },
    }))
  }

  const isProofStart = (sql, values, candidate) => sql.replace(/\s+/g, " ").toLowerCase()
    .startsWith('select "id","userid","status" from "agent_sessions"')
    && values[0] === candidate.sessionId && values[1] === ownerId

  const observeSuccess = (state, sql, values, result) => {
    const command = sql.trim().split(/\s+/, 1)[0]?.toUpperCase()
    const classification = queryClassification(sql, state.phase)
    const update = processingErrorWrite(sql, values, ownerId)
    if (command === "BEGIN") {
      state.failure = state.carriedFailure
      state.carriedFailure = null
      state.failurePhase = null
      state.phase = state.carriedPhase
      state.carriedPhase = null
      state.pending = null
      state.proofCapture = state.carriedProofCapture
      state.carriedProofCapture = null
      state.tenantOwner = null
      state.inTransaction = true
    } else if (command === "ROLLBACK") {
      state.pending = null
      state.carriedFailure = state.failure
      state.carriedPhase = state.failurePhase ?? state.phase
      state.failure = null
      state.failurePhase = null
      state.phase = null
      state.carriedProofCapture = state.proofCapture
      state.proofCapture = null
      state.tenantOwner = null
      state.inTransaction = false
    } else if (command === "COMMIT") {
      if (state.inTransaction && result?.command === "COMMIT" && state.pending) emit(state.pending)
      state.pending = null
      state.failure = null
      state.carriedFailure = null
      state.failurePhase = null
      state.carriedPhase = null
      state.phase = null
      state.proofCapture = null
      state.carriedProofCapture = null
      state.tenantOwner = null
      state.inTransaction = false
    }
    if (sql.replace(/\s+/g, " ").toLowerCase().startsWith("select set_config($1,$2,true)")
      && values[0] === "app.user_id") state.tenantOwner = values[1]
    if (!state.proofCapture && state.inTransaction && state.tenantOwner === ownerId && candidates.size === 1) {
      const candidate = candidates.values().next().value
      if (candidate && isProofStart(sql, values, candidate))
        state.proofCapture = createWakeApprovalProofCapture(ownerId, candidate, proofValidators)
    }
    state.proofCapture?.capture(sql, values, result)
    if (state.inTransaction && !update) state.phase = classification.phase ?? state.phase
    if (wakeHintQuery(sql) && Array.isArray(result?.rows)) {
      for (const row of result.rows) {
        const candidate = reviewedWakeCandidate(row, ownerId)
        if (!candidate) continue
        const prior = candidates.get(candidate.id)
        if (prior) {
          if (prior.sessionId !== candidate.sessionId || !isDeepStrictEqual(prior.envelope, candidate.envelope)) candidateOverflow = true
          continue
        }
        if (candidates.size >= CANDIDATE_LIMIT) { candidateOverflow = true; break }
        candidates.set(candidate.id, candidate)
      }
      if (result.rows.length >= 10) candidateOverflow = true
    }
    if (state.inTransaction && update && result?.rowCount === 1 && !candidateOverflow && candidates.size === 1
      && candidates.get(update.id)?.sessionId === update.sessionId) {
      state.pending = { ...update, failure: state.failure, phase: state.failurePhase ?? state.phase ?? "unclassified",
        proofCapture: state.proofCapture }
    }
  }

  const observeFailure = (state, sql, values, error) => {
    if (sql.trim().split(/\s+/, 1)[0]?.toUpperCase() === "COMMIT") {
      state.pending = null
      state.failure = null
      state.carriedFailure = null
      state.failurePhase = null
      state.carriedPhase = null
      state.phase = null
      state.inTransaction = false
      state.proofCapture = null
      state.carriedProofCapture = null
      state.tenantOwner = null
      return
    }
    if (!state.proofCapture && state.inTransaction && state.tenantOwner === ownerId && candidates.size === 1) {
      const candidate = candidates.values().next().value
      if (candidate && isProofStart(sql, values, candidate)) {
        // A failed Session read still yields an incomplete, owner-bound snapshot.
        state.proofCapture = createWakeApprovalProofCapture(ownerId, candidate, proofValidators)
      }
    }
    state.proofCapture?.failed(sql)
    if (state.failure === null) {
      const classification = queryClassification(sql, state.phase)
      state.failure = { category: postgresErrorClass(error), family: classification.family }
      state.failurePhase = classification.phase ?? state.phase ?? "unclassified"
    }
  }

  const wrapClient = client => {
    if (closed || !client) return
    let state = clientStates.get(client)
    if (!state) {
      state = { client, failure: null, carriedFailure: null, failurePhase: null, carriedPhase: null, phase: null,
        pending: null, inTransaction: false, proofCapture: null, carriedProofCapture: null, tenantOwner: null }
      clientStates.set(client, state)
    } else {
      state.client = client
      state.failure = null
      state.carriedFailure = null
      state.failurePhase = null
      state.carriedPhase = null
      state.phase = null
      state.pending = null
      state.inTransaction = false
      state.proofCapture = null
      state.carriedProofCapture = null
      state.tenantOwner = null
    }
    if (client.query !== state.observedQuery) {
      state.originalQuery = client.query
      state.observedQuery = function (...args) {
        const { sql, values } = queryParts(args)
        let result
        try { result = state.originalQuery.apply(this, args) }
        catch (error) { observeFailure(state, sql, values, error); throw error }
        if (result && typeof result.then === "function") {
          void result.then(value => observeSuccess(state, sql, values, value), error => observeFailure(state, sql, values, error))
        }
        return result
      }
      client.query = state.observedQuery
    }
    if (typeof client.release === "function" && client.release !== state.observedRelease) {
      state.originalRelease = client.release
      state.observedRelease = function (...args) {
        state.failure = null
        state.carriedFailure = null
        state.pending = null
        state.inTransaction = false
        state.proofCapture = null
        state.carriedProofCapture = null
        state.tenantOwner = null
        return state.originalRelease.apply(this, args)
      }
      client.release = state.observedRelease
    }
    restoreClients.add(state)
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
    for (const state of restoreClients) {
      if (state.client?.query === state.observedQuery) state.client.query = state.originalQuery
      if (state.client?.release === state.observedRelease) state.client.release = state.originalRelease
      state.proofCapture = null
      state.carriedProofCapture = null
      state.pending = null
    }
    candidates.clear()
    restoreClients.clear()
  } })
}
