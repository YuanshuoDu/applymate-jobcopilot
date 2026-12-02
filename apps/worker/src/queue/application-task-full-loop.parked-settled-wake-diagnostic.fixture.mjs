const CANDIDATE_LIMIT = 64
const DIAGNOSTIC_PREFIX = "PARKED_SETTLED_WAKE_DIAGNOSTIC "
const ENVELOPE_KEYS = "actor,causationId,correlationId,eventId,idempotencyKey,itemId,payload,sequence,sessionId,taskId,turnId,type"
const WAKE_KEYS = "answerAvailable,itemId,nextTurnRevision,status,toolCallId,turnId,waitId,waitKind"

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

function exactKeys(value, keys) {
  return value && Object.keys(value).sort().join(",") === keys
}

function queryFamily(sql) {
  const query = sql.replace(/\s+/g, " ").toLowerCase()
  if (query.includes("pg_advisory_xact_lock")) return "source_fence"
  if (query.includes("set_config(")) return "tenant_context"
  if (query.includes('from "agent_sessions"')) return "session"
  if (query.includes('from "agent_turns"')) return "turn"
  if (query.includes('from "sub_agent_tasks"')) return "task_graph"
  if (query.includes('from "application_tasks"')) return "application_task"
  if (query.includes('from "job"')) return "job"
  if (query.includes('from "agent_items"')) return "wait_item"
  if (query.includes('from "agent_approvals"')) return "approval"
  if (query.includes('from "agent_events"')) return "event_lineage"
  if (query.includes('from "submission_attempt"')) return "submission_attempt"
  if (query.includes('from "application_task_events"')) return "application_event"
  if (query.includes('from "agent_artifacts"') || query.includes('from "agent_artifact_review')
    || query.includes('from "agent_artifact_version')) return "artifact"
  if (query.includes('from "agent_outbox"')) return "outbox"
  if (query.includes('from "agent_wait_conditions"')) return "wait_condition"
  return "other"
}

function postgresErrorClass(error) {
  const code = error && typeof error === "object" ? error.code : null
  if (typeof code !== "string" || !/^[0-9A-Z]{5}$/.test(code)) return "non_postgres_query_error"
  if (code === "42501") return "permission_denied"
  if (code === "25P02") return "transaction_aborted"
  if (code === "40P01") return "deadlock"
  if (code === "40001") return "serialization"
  if (code.startsWith("23")) return "constraint"
  if (code.startsWith("08")) return "connection"
  return "postgres_other"
}

function reviewedWakeCandidate(row, ownerId) {
  const event = record(row?.payload), body = record(event?.payload)
  if (!event || !body || !exactKeys(event, ENVELOPE_KEYS) || !exactKeys(body, WAKE_KEYS)
    || row.nominatedOwnerUserId !== ownerId || row.aggregateId !== event.sessionId
    || event.type !== "turn.wakeup" || typeof event.eventId !== "string" || !event.eventId
    || event.actor !== "user" || event.taskId !== null || event.correlationId !== event.turnId
    || typeof event.sequence !== "string" || !/^\d+$/.test(event.sequence)
    || typeof event.causationId !== "string" || !event.causationId
    || typeof event.idempotencyKey !== "string" || !event.idempotencyKey.startsWith("agent-wait-command:")
    || !event.idempotencyKey.endsWith(":wakeup") || event.turnId !== body.turnId || event.itemId !== body.itemId
    || body.waitKind !== "approval" || body.status !== "approved" || !Number.isSafeInteger(body.nextTurnRevision)
    || typeof body.waitId !== "string" || typeof body.itemId !== "string" || typeof body.toolCallId !== "string") return null
  const match = /^application-fill:([^:]+):(.+)$/.exec(body.waitId)
  if (!match || match[2] !== body.turnId || body.toolCallId !== `application-submit:${match[1]}`
    || body.itemId !== `agent-wait:approval:${body.waitId}` || typeof row.id !== "string" || !row.id) return null
  if (body.answerAvailable !== false && body.answerAvailable !== "[REDACTED]") return null
  return { id: row.id }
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
export function observeParkedSettledWakeFailures(pool, ownerId, report) {
  const originalConnect = pool.connect
  const candidates = new Map()
  const clientStates = new WeakMap()
  const restoreClients = new Set()
  let candidateOverflow = false, emitted = false, closed = false

  const emit = (pending) => {
    if (emitted || candidateOverflow || candidates.size !== 1 || !candidates.has(pending.id)
      || candidates.get(pending.id) !== pending.sessionId) return
    emitted = true
    const category = pending.failure?.category ?? "non_query"
    const family = pending.failure?.family ?? "none"
    try { report(`${DIAGNOSTIC_PREFIX}${JSON.stringify({ category, family })}`) } catch { /* Diagnostics cannot affect runtime. */ }
  }

  const observeSuccess = (state, sql, values, result) => {
    const command = sql.trim().split(/\s+/, 1)[0]?.toUpperCase()
    if (command === "BEGIN") {
      state.failure = state.carriedFailure
      state.carriedFailure = null
      state.pending = null
      state.inTransaction = true
    } else if (command === "ROLLBACK") {
      state.pending = null
      state.carriedFailure = state.failure
      state.failure = null
      state.inTransaction = false
    } else if (command === "COMMIT") {
      if (state.inTransaction && result?.command === "COMMIT" && state.pending) emit(state.pending)
      state.pending = null
      state.failure = null
      state.carriedFailure = null
      state.inTransaction = false
    }
    if (wakeHintQuery(sql) && Array.isArray(result?.rows)) {
      for (const row of result.rows) {
        const candidate = reviewedWakeCandidate(row, ownerId)
        if (!candidate || candidates.has(candidate.id)) continue
        if (candidates.size >= CANDIDATE_LIMIT) { candidateOverflow = true; break }
        candidates.set(candidate.id, row.aggregateId)
      }
      if (result.rows.length >= 10) candidateOverflow = true
    }
    const update = processingErrorWrite(sql, values, ownerId)
    if (state.inTransaction && update && result?.rowCount === 1 && !candidateOverflow && candidates.size === 1
      && candidates.get(update.id) === update.sessionId) {
      state.pending = { ...update, failure: state.failure }
    }
  }

  const observeFailure = (state, sql, error) => {
    if (sql.trim().split(/\s+/, 1)[0]?.toUpperCase() === "COMMIT") {
      state.pending = null
      state.failure = null
      state.carriedFailure = null
      state.inTransaction = false
      return
    }
    if (state.failure === null) state.failure = { category: postgresErrorClass(error), family: queryFamily(sql) }
  }

  const wrapClient = client => {
    if (closed || !client) return
    let state = clientStates.get(client)
    if (!state) {
      state = { client, failure: null, carriedFailure: null, pending: null, inTransaction: false }
      clientStates.set(client, state)
    } else {
      state.client = client
      state.failure = null
      state.carriedFailure = null
      state.pending = null
      state.inTransaction = false
    }
    if (client.query !== state.observedQuery) {
      state.originalQuery = client.query
      state.observedQuery = function (...args) {
        const { sql, values } = queryParts(args)
        let result
        try { result = state.originalQuery.apply(this, args) }
        catch (error) { observeFailure(state, sql, error); throw error }
        if (result && typeof result.then === "function") {
          void result.then(value => observeSuccess(state, sql, values, value), error => observeFailure(state, sql, error))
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
    }
    restoreClients.clear()
  } })
}
