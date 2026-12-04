const AGENDA_FAILURES = new Set(["cognitive_agenda_scope_invalid", "cognitive_agenda_sequence_invalid",
  "cognitive_agenda_receipt_invalid", "cognitive_agenda_resume_fence_invalid", "committed_agenda_resume_fence_invalid",
  "committed_agenda_supersession_invalid"])
const STEP_FAILURES = new Set(["pre_agenda_wait_recovery_conflict", "TurnEngine persistence conflict: pre-agenda Step proof",
  "TurnEngine persistence conflict: pre-agenda Step missing", "Pre-agenda Step recovery is inconsistent", "Pre-agenda Step was replaced"])
const OWNER_FAILURES = new Set(["turn_not_owned", "task_graph_turn_fenced", "root_turn_not_owned", "root_task_fenced",
  "root_turn_fenced", "root_session_fenced"])
const AGENDA_PREDICATES = new Set(["model_conflict", "step_shape", "step_ambiguity", "predecessor", "prior_receipt",
  "committed_agenda", "step_start", "consumed_inputs", "active_work", "steer_conflict", "fence_mismatch",
  "read_scope", "read_sequence", "read_receipt", "supersession"])
const AGENDA_READ_FAILURES = new Map([["cognitive_agenda_scope_invalid", "read_scope"],
  ["cognitive_agenda_sequence_invalid", "read_sequence"], ["cognitive_agenda_receipt_invalid", "read_receipt"],
  ["committed_agenda_supersession_invalid", "supersession"]])
const PRE_AGENDA_QUERY_MARKER = 'FROM "agent_steps" AS step JOIN "agent_events" AS started'
const PRE_AGENDA_QUERY_TAIL = 'later."id" IS DISTINCT FROM $15::text'
const PRE_AGENDA_DIAGNOSTIC_SQL = `
WITH step_rows AS (
  SELECT s."id", s."modelProfileSnapshot" FROM "agent_steps" AS s
  WHERE s."sessionId" = $1 AND s."turnId" = $2 AND s."taskId" = $3 AND s."id" = $4
    AND s."ordinal" = $5 AND s."attempt" = 1
    AND (($11::text IS NULL AND s."status" = 'streaming' AND s."completedAt" IS NULL AND s."errorCode" IS NULL)
      OR ($11::text IS NOT NULL AND s."status" = 'interrupted' AND s."completedAt" IS NOT NULL
        AND s."errorCode" = 'agenda_superseded_by_steer'))
    AND s."inputThroughSequence" = $6 AND s."consumedInputIds" = $7::jsonb
    AND s."startedAt" IS NOT NULL AND s."finishReason" IS NULL
    AND s."providerResponseId" IS NULL AND s."providerConversationId" IS NULL
    AND s."inputTokens" = 0 AND s."outputTokens" = 0 AND s."estimatedCostUsd" = 0
), agenda_row AS (
  SELECT a."sequence", a."causationId" FROM "agent_events" AS a
  WHERE a."id" = $10::text AND a."sessionId" = $1 AND a."turnId" = $2 AND a."type" = 'cognitive.agenda'
), start_rows AS (
  SELECT e."id", e."actor", e."sessionId", e."turnId", e."taskId", e."itemId", e."sequence", e."causationId",
         e."correlationId", e."idempotencyKey", e."payload", s."modelProfileSnapshot",
         (SELECT "sequence" FROM agenda_row) AS "agendaSequence",
         (SELECT "causationId" FROM agenda_row) AS "agendaStartId"
  FROM step_rows AS s JOIN "agent_events" AS e
    ON e."sessionId" = $1 AND e."turnId" = $2 AND e."type" = 'step.started'
    AND (e."correlationId" = s."id" OR e."idempotencyKey" = $9)
), flags AS (
  SELECT start_rows.*,
    (length("id") BETWEEN 1 AND 256 AND btrim("id") = "id" AND "sessionId" = $1 AND "turnId" = $2
      AND "taskId" = $3 AND "itemId" IS NULL AND "actor" = 'orchestrator'
      AND "correlationId" = $4 AND "idempotencyKey" = $9) AS "identityOk",
    (jsonb_typeof("payload") = 'object' AND "payload" - ARRAY['ordinal', 'stepId', 'taskId'] = '{}'::jsonb
      AND "payload"->>'stepId' = $4 AND "payload"->>'taskId' = $3 AND "payload"->>'ordinal' = $5::text) AS "payloadOk",
    (jsonb_typeof("modelProfileSnapshot") = 'object'
      AND jsonb_typeof("modelProfileSnapshot"->'provider') = 'string'
      AND jsonb_typeof("modelProfileSnapshot"->'model') = 'string'
      AND length("modelProfileSnapshot"->>'provider') BETWEEN 1 AND 256
      AND length("modelProfileSnapshot"->>'model') BETWEEN 1 AND 256
      AND btrim("modelProfileSnapshot"->>'provider') = "modelProfileSnapshot"->>'provider'
      AND btrim("modelProfileSnapshot"->>'model') = "modelProfileSnapshot"->>'model') AS "profileOk",
    ("sequence" > $8::bigint) AS "closedOk",
    ("agendaSequence" IS NOT NULL AND "sequence" < "agendaSequence") AS "agendaOrderOk",
    ("agendaStartId" IS NOT NULL AND "id" = "agendaStartId") AS "agendaBindingOk",
    ($12::text IS NULL OR "causationId" = $12::text) AS "causeOk"
  FROM start_rows
)
SELECT EXISTS (SELECT 1 FROM step_rows) AS "stepFieldsOk",
  LEAST((SELECT COUNT(*) FROM start_rows), 2)::int AS "startCount",
  COALESCE(BOOL_AND("identityOk"), false) AS "identityOk",
  COALESCE(BOOL_AND("payloadOk"), false) AS "payloadOk",
  COALESCE(BOOL_AND("profileOk"), false) AS "profileOk",
  COALESCE(BOOL_AND("closedOk"), false) AS "closedOk",
  COALESCE(BOOL_AND("agendaOrderOk"), false) AS "agendaOrderOk",
  COALESCE(BOOL_AND("agendaBindingOk"), false) AS "agendaBindingOk",
  COALESCE(BOOL_AND("causeOk"), false) AS "causeOk"
FROM flags`

function category(error) {
  try {
    const message = error?.message, name = error?.name, code = error?.code
    if (AGENDA_FAILURES.has(message)) return "agenda_fence"
    if (STEP_FAILURES.has(message)) return "pre_agenda"
    if (OWNER_FAILURES.has(message) || name === "ExecutionOwnerError") return "owner"
    if (code === "lease_lost" || code === "lease_not_available" || name === "LeaseUnavailable") return "lease"
  } catch { /* Treat uninspectable errors as opaque. */ }
  return "other"
}

function resultCategory(value) {
  try {
    if (value?.status === "failed") return "result_failed"
    if (value?.status === "completed") return "result_completed"
    if (["waiting", "waiting_for_user", "waiting_for_approval", "waiting_for_tool", "waiting_for_dependency"].includes(value?.status)) return "result_waiting"
    if (value?.status === "interrupted") return "result_interrupted"
  } catch { /* Treat uninspectable results as opaque. */ }
  return "result_other"
}

function preAgendaDiagnosticArgs(values) {
  if (!Array.isArray(values) || values.length < 18 || values[14] === null || values[14] === undefined) return null
  return [values[0], values[1], values[2], values[3], values[4], values[5], values[6], values[7], values[8],
    values[14], values[15], values[17]]
}

function preAgendaDiagnosticLabel(originalStartCount, flags) {
  if (flags?.stepFieldsOk !== true) return "step_fields"
  const startCount = Number(flags.startCount)
  if (startCount !== 1 || flags.identityOk !== true || flags.payloadOk !== true || flags.profileOk !== true
    || flags.agendaBindingOk !== true) return "start_identity"
  if (flags.closedOk !== true || flags.agendaOrderOk !== true) return "sequence"
  if (flags.causeOk !== true || originalStartCount !== 1) return "window_events"
  return null
}

async function classifyPreAgendaQuery(client, args, originalStartCount, emit) {
  const result = await client.query(PRE_AGENDA_DIAGNOSTIC_SQL, args)
  const label = preAgendaDiagnosticLabel(originalStartCount, result?.rows?.[0])
  if (label) emit("agenda_predicate", "classified", label)
}

function isPreAgendaQuery(sql) {
  return typeof sql === "string" && sql.includes(PRE_AGENDA_QUERY_MARKER) && sql.includes(PRE_AGENDA_QUERY_TAIL)
}

function wrapDiagnosticClient(client, schedule) {
  return new Proxy(client, { get(target, property, receiver) {
    const value = Reflect.get(target, property, receiver)
    if (property === "query" && typeof value === "function") return async function (...args) {
      const sql = args[0], values = Array.isArray(args[1]) ? args[1] : undefined
      const result = await Reflect.apply(value, target, args)
      const diagnosticArgs = isPreAgendaQuery(sql) ? preAgendaDiagnosticArgs(values) : null
      if (diagnosticArgs) {
        schedule({ args: diagnosticArgs, originalStartCount: Array.isArray(result?.rows) ? result.rows.length : -1 })
      }
      return result
    }
    return typeof value === "function" ? value.bind(target) : value
  } })
}

function wrapDiagnosticPool(pool, schedule) {
  if (!pool || typeof pool.connect !== "function") return pool
  return new Proxy(pool, { get(target, property, receiver) {
    const value = Reflect.get(target, property, receiver)
    if (property === "connect" && typeof value === "function") return async function (...args) {
      return wrapDiagnosticClient(await Reflect.apply(value, target, args), schedule)
    }
    return typeof value === "function" ? value.bind(target) : value
  } })
}

/** Run only after the observed loader has settled, on a read-only transaction. */
async function drainPreAgendaDiagnostics(pool, jobs, emit) {
  if (!jobs.length || !pool || typeof pool.connect !== "function") return
  const pending = jobs.splice(0), client = await pool.connect()
  try {
    await client.query("BEGIN READ ONLY")
    for (const job of pending) await classifyPreAgendaQuery(client, job.args, job.originalStartCount, emit)
    await client.query("COMMIT")
  } catch {
    try { await client.query("ROLLBACK") } catch { /* Diagnostic connection only. */ }
  } finally {
    try { client.release?.() } catch { /* Diagnostic connection only. */ }
  }
}

/** Observes the same private executor and client methods; it never changes their outcomes. */
export function createBoundedAgendaRestartObserver({ userId, sessionId, turnId, rootTaskId, stepId, ownerId, report }) {
  const seen = new Set()
  const emit = (stage, disposition, label) => {
    const line = `P3_BOUNDED_V1_TRACE ${stage} ${disposition} ${label}`
    if (seen.has(line)) return
    seen.add(line)
    try { report(line) } catch { /* The fixture observation is never authoritative. */ }
  }
  const leaseMatches = lease => !!lease && lease.userId === userId && lease.sessionId === sessionId
    && lease.turnId === turnId && lease.ownerId === ownerId
  const stepMatches = input => input?.stepId === stepId && input?.owner?.kind === "turn"
    && input.owner.userId === userId && input.owner.sessionId === sessionId && input.owner.turnId === turnId
    && input.owner.ownerId === ownerId && input.owner.taskId === rootTaskId && input.owner.rootTaskId === rootTaskId
  const safelyMatches = check => { try { return check() } catch { return false } }
  const invoke = (stage, fn, receiver, args, afterSettled) => {
    emit(stage, "entered", "none")
    const settle = () => {
      if (!afterSettled) return
      try { Promise.resolve(afterSettled()).catch(() => undefined) } catch { /* Observation is never authoritative. */ }
    }
    const onError = error => {
      try { const phase = stage === "loader" && AGENDA_READ_FAILURES.get(error?.message); if (phase) emit("agenda_predicate", "threw", phase) } catch {}
      emit(stage, "threw", category(error))
      settle()
    }
    let returned
    try { returned = Reflect.apply(fn, receiver, args) }
    catch (error) { onError(error); throw error }
    const onReturn = result => { emit(stage, "returned", stage === "runtime" ? resultCategory(result) : "none"); settle() }
    try {
      if (returned instanceof Promise) returned.then(onReturn, onError)
      else onReturn(returned)
    } catch { /* Optional observation cannot alter the returned value. */ }
    return returned
  }
  return Object.freeze({
    wrapLoader(loader) {
      return function (...args) {
        if (!safelyMatches(() => leaseMatches(args[1]))) return Reflect.apply(loader, this, args)
        const options = args[3] && typeof args[3] === "object" ? args[3] : {}
        const jobs = [], schedule = job => { jobs.push(job) }
        const onAgendaDiagnostic = phase => {
          if (AGENDA_PREDICATES.has(phase)) emit("agenda_predicate", "threw", phase)
          try { if (typeof options.onAgendaDiagnostic === "function") options.onAgendaDiagnostic(phase) } catch {}
        }
        return invoke("loader", loader, this, [wrapDiagnosticPool(args[0], schedule), args[1], args[2], { ...options, onAgendaDiagnostic }],
          () => drainPreAgendaDiagnostics(args[0], jobs, emit))
      }
    },
    wrapRuntime(runtime) {
      return new Proxy(runtime, { get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver)
        if (property !== "execute" || typeof value !== "function") return value
        return function (...args) {
          const actualReceiver = this === receiver ? target : this
          return safelyMatches(() => leaseMatches(args[0]?.lease)) ? invoke("runtime", value, actualReceiver, args) : Reflect.apply(value, actualReceiver, args)
        }
      } })
    },
    wrapStore(store) {
      const proxy = new Proxy(store, { get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver)
        if (property !== "startStep" || typeof value !== "function") return value
        return function (...args) {
          const actualReceiver = this === receiver || this === proxy ? target : this
          return safelyMatches(() => stepMatches(args[0])) ? invoke("step_start", value, actualReceiver, args) : Reflect.apply(value, actualReceiver, args)
        }
      } })
      return proxy
    },
  })
}
