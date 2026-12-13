const MAX_CAPTURE_BYTES = 32_768
const MAX_CANDIDATE_BYTES = 4_096
const PROOF_QUERIES = Object.freeze({ session: 1, turn: 1, root: 1, filler: 1, application: 1, job: 1,
  item: 1, approval: 1, events: 5, attempts: 2 })
const HEADER_FAMILIES = ["session", "turn", "root", "filler", "application", "job"]
const ENVELOPE_KEYS = "actor,causationId,correlationId,eventId,idempotencyKey,itemId,payload,sequence,sessionId,taskId,turnId,type"
const WAKE_KEYS = "answerAvailable,itemId,nextTurnRevision,status,toolCallId,turnId,waitId,waitKind"

function record(value) {
  if (typeof value === "string") { try { value = JSON.parse(value) } catch { return null } }
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null
}
function exactKeys(value, keys) { return value && Object.keys(value).sort().join(",") === keys }
export function reviewedWakeCandidate(row, ownerId) {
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
  return { id: row.id, sessionId: row.aggregateId, envelope: event }
}

export function queryClassification(sql, previous) {
  const query = sql.replace(/\s+/g, " ").toLowerCase()
  if (query.includes("pg_advisory_xact_lock")) return { family: "source_fence", phase: "source_fence" }
  if (query.includes("set_config(")) return { family: "tenant_context", phase: null }
  if (query.includes('from "agent_sessions"')) return { family: "session", phase: "current_scope" }
  if (query.includes('from "agent_turns"')) return { family: "turn", phase: query.startsWith('select "input"') ? "source_selector"
    : query.startsWith('select turn."id"') ? "current_scope" : query.startsWith('select "id" from') ? "competing_waits" : null }
  if (query.includes('from "sub_agent_tasks"')) return { family: "task_graph",
    phase: query.startsWith('select filler."id", filler."attemptcount"') ? "reviewed_material" : "task_graph" }
  if (query.includes('from "application_tasks"')) return { family: "application_task", phase: query.includes("for update") ? "current_scope" : "reviewed_material" }
  if (query.includes('from "job"')) return { family: "job", phase: "current_scope" }
  if (query.includes('from "agent_items"')) return { family: "wait_item", phase: query.startsWith('select "id" from') ? "competing_waits" : "approval_lineage" }
  if (query.includes('from "agent_approvals"')) return { family: "approval", phase: query.startsWith('select "id" from') ? "competing_waits" : "approval_lineage" }
  if (query.includes('from "agent_events"')) return { family: "event_lineage", phase: "approval_lineage" }
  if (query.includes('from "submission_attempt"')) return { family: "submission_attempt", phase: "reservation_waits" }
  if (query.includes('from "application_task_events"')) return { family: "application_event",
    phase: query.startsWith('select "actor", "data", "createdat"') ? "reviewed_material" : "submit_queue" }
  if (query.includes('from "agent_artifact')) return { family: "artifact", phase: "reviewed_material" }
  if (query.includes('from "agent_outbox"')) return { family: "outbox", phase: query.startsWith('select wake."id",wake."aggregateid",wake."payload",wake."publishedat"')
    ? query.includes('wake."createdat"') ? null : previous === "submit_queue" ? "wake_ack" : "generic_fallback"
    : query.startsWith('select "id","topic","aggregateid","idempotencykey","payload"') ? "submit_queue" : null }
  if (query.includes('from "agent_wait_conditions"')) return { family: "wait_condition", phase: "competing_waits" }
  return { family: "other", phase: null }
}

export function postgresErrorClass(error) {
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

function normalized(sql) { return sql.replace(/\s+/g, " ").replace(/,\s*/g, ",").toLowerCase() }
function includesAll(query, parts) { return parts.every(part => query.includes(part)) }
function proofQuery(sql) {
  const query = normalized(sql)
  if (query.startsWith('select "id","userid","status" from "agent_sessions" where "id"=$1 and "userid"=$2 for update')) return "session"
  if (query.startsWith('select turn."id",turn."source",turn."executionmode",turn."input",turn."status",turn."revision",turn."roottaskid",turn."leaseownerid",turn."leaseexpiresat",turn."leasestartedat",turn."completedat",not exists')
    && query.includes('as "notstopped"') && query.includes('as "notpaused"')
    && query.includes('from "agent_turns" as turn where turn."id"=$1 and turn."sessionid"=$2 and turn."userid"=$3 for update')) return "turn"
  if (query.startsWith('select root."id",root."status",root."leaseowner",root."leaseexpiresat",root."interruptrequestedat",root."completedat",root."closedat",root."nextattemptat",root."failurereason" from "sub_agent_tasks" as root')
    && includesAll(query, ['where root."id"=$1 and root."sessionid"=$2 and root."turnid"=$3 and turn."userid"=$4',
      'and root."roottaskid"=$1 and root."parenttaskid" is null and root."role"=\'orchestrator\' and root."tasktype"=\'root\'',
      'and root."depth"=0 and root."attemptcount"=1'])
    && query.endsWith("for update of root")) return "root"
  if (query.startsWith('select filler."id",filler."attemptcount",filler."status",filler."leaseowner",filler."leaseexpiresat",filler."interruptrequestedat",filler."completedat",filler."closedat",filler."nextattemptat",filler."failurereason" from "sub_agent_tasks" as filler')
    && includesAll(query, ['where filler."sessionid"=$1 and filler."turnid"=$2 and turn."userid"=$4',
      'and filler."roottaskid"=$3 and filler."parenttaskid"=$3 and filler."role"=\'application_filler\'',
      'and filler."tasktype"=\'application_fill_for_review\' order by filler."id" limit 2 for update of filler'])) return "filler"
  if (query.startsWith('select "id","userid","jobid","sessionid","fillturnid","fillturnsessionid","fillturnuserid","status","checkpoint","workertaskid","resumeid","question" from "application_tasks"')
    && query.includes('where "id"=$1 and "userid"=$2 and "sessionid"=$3 and "fillturnid"=$4')
    && query.endsWith("for update")) return "application"
  if (query.startsWith('select "id","userid","url","status","workflowstate","appliedat" from "job"')
    && query.includes('where "id"=$1 and "userid"=$2 for update')) return "job"
  if (query.startsWith('select "id","sessionid","turnid","taskid","stepid","type","status","revision","content" from "agent_items"')
    && query.includes('where "id"=$1 and "sessionid"=$2 and "turnid"=$3 for update')) return "item"
  if (query.startsWith('select "id","userid","sessionid","turnid","taskid","jobid","type","status","title","body","impact","payload","resourcehash"')
    && query.includes('from "agent_approvals" where "id"=$1 for update')) return "approval"
  if (query.startsWith('select "id","sessionid","turnid","itemid","taskid","sequence"::text as "sequence","type","actor"')
    && query.includes('from "agent_events" where "sessionid"=$1 and "turnid"=$2') && query.endsWith("limit 5 for share")) return "events"
  if (query.startsWith('select "id","userid","jobid","receiptid","constrainthash","artifacthash","state" from "submission_attempt"')
    && query.includes('where "receiptid"=$1 limit 2 for share')) return "attempts"
  return null
}

function parseCandidate(candidate, validators) {
  const payload = candidate?.envelope ? validators?.parseWakeup?.(candidate.envelope) : null
  const match = payload && /^application-fill:([^:]+):(.+)$/.exec(payload.waitId)
  const valid = payload && match && payload.sessionId === candidate.sessionId && payload.waitKind === "approval"
    && payload.status === "approved" && match[2] === payload.turnId
    && payload.toolCallId === `application-submit:${match[1]}`
    && payload.itemId === `agent-wait:approval:${payload.waitId}`
  return { payload: valid ? payload : null, taskId: valid ? match[1] : null }
}
function captureSize(value) {
  try { return Buffer.byteLength(JSON.stringify(value), "utf8") } catch { return Infinity }
}

function boundMatches(kind, values, candidate, rows) {
  const payload = candidate.payload
  if (!payload || !Array.isArray(values)) return false
  const taskId = candidate.taskId, turn = rows.turn?.[0], app = rows.application?.[0]
  switch (kind) {
    case "session": return values[0] === payload.sessionId && values[1] === candidate.ownerId
    case "turn": return values[0] === payload.turnId && values[1] === payload.sessionId && values[2] === candidate.ownerId
    case "root": return !!turn?.rootTaskId && values[0] === turn.rootTaskId && values[1] === payload.sessionId
      && values[2] === payload.turnId && values[3] === candidate.ownerId
    case "filler": return !!turn?.rootTaskId && values[0] === payload.sessionId && values[1] === payload.turnId
      && values[2] === turn.rootTaskId && values[3] === candidate.ownerId
    case "application": return values[0] === taskId && values[1] === candidate.ownerId
      && values[2] === payload.sessionId && values[3] === payload.turnId
    case "job": return !!app?.jobId && values[0] === app.jobId && values[1] === candidate.ownerId
    case "item": return values[0] === payload.itemId && values[1] === payload.sessionId && values[2] === payload.turnId
    case "approval": return values[0] === payload.waitId
    case "events": return values[0] === payload.sessionId && values[1] === payload.turnId && values[2] === payload.waitId
    case "attempts": return values[0] === payload.waitId
    default: return false
  }
}

function headerStatus(states, rows, ownerId, candidate) {
  const required = ["session", "turn", "root", "filler", "application", "job"]
  if (required.some(key => states[key] === "ambiguous")) return "ambiguous"
  if (required.some(key => states[key] !== "captured")) return "incomplete"
  if (required.some(key => rows[key]?.length !== 1)) return required.some(key => rows[key]?.length > 1) ? "ambiguous" : "mismatch"
  const p = candidate.payload, taskId = candidate.taskId
  const [session, turn, root, filler, app, job] = required.map(key => rows[key][0])
  return session.id === p.sessionId && session.userId === ownerId
    && turn.id === p.turnId && typeof turn.rootTaskId === "string" && root.id === turn.rootTaskId
    && typeof filler.id === "string"
    && app.id === taskId && app.userId === ownerId && app.sessionId === p.sessionId && app.fillTurnId === p.turnId
    && app.fillTurnSessionId === p.sessionId && app.fillTurnUserId === ownerId
    && typeof app.jobId === "string" && job.id === app.jobId && job.userId === ownerId ? "match" : "mismatch"
}

function rowState(states, rows, kind, classify) {
  if (states[kind] === "ambiguous") return "ambiguous"
  if (states[kind] !== "captured") return "incomplete"
  const found = rows[kind] ?? []
  if (!found.length) return "missing"
  if (found.length > 1) return "ambiguous"
  return classify(found[0])
}

function eventState(states, rows) {
  if (states.events === "ambiguous") return { category: "ambiguous", count: 0 }
  if (states.events !== "captured") return { category: "incomplete", count: 0 }
  const events = rows.events ?? []
  if (events.length > PROOF_QUERIES.events || new Set(events.map(event => event?.id)).size !== events.length)
    return { category: "ambiguous", count: Math.min(events.length, PROOF_QUERIES.events) }
  const ordinary = new Set(["approval.requested", "approval.resolved", "turn.wakeup"])
  const rotations = events.filter(event => event?.type === "approval.receipt_rotated").length
  const extras = events.filter(event => !ordinary.has(event?.type) && event?.type !== "approval.receipt_rotated")
  const duplicateExpected = [...ordinary].some(type => events.filter(event => event?.type === type).length > 1) || rotations > 1
  if (duplicateExpected) return { category: "ambiguous", count: Math.min(extras.length + 1, PROOF_QUERIES.events) }
  if (extras.some(event => event?.type === "turn.resumed")) return { category: "turn_resumed", count: Math.min(extras.length, PROOF_QUERIES.events) }
  if (extras.length) return { category: "other", count: Math.min(extras.length, PROOF_QUERIES.events) }
  return { category: "none", count: 0 }
}

/** Captures only already-returned rows from the exact nominated Worker invocation. */
export function createWakeApprovalProofCapture(ownerId, hint, validators) {
  const nominee = hint && typeof hint.id === "string" && hint.id ? hint : null
  const parsed = parseCandidate({ sessionId: nominee?.sessionId, envelope: nominee?.envelope }, validators)
  const candidateBytes = captureSize(nominee?.envelope)
  const candidate = { ownerId, sessionId: nominee?.sessionId, envelope: candidateBytes <= MAX_CANDIDATE_BYTES ? nominee?.envelope : null,
    payload: parsed.payload && candidateBytes <= MAX_CANDIDATE_BYTES ? parsed.payload : null, taskId: parsed.taskId }
  const states = Object.create(null), rows = Object.create(null), headerReasons = Object.create(null)
  let bytes = candidateBytes <= MAX_CANDIDATE_BYTES ? candidateBytes : 0
  const capture = (sql, values, result) => {
    const kind = proofQuery(sql)
    if (!kind) return
    if (states[kind]) { states[kind] = "ambiguous"; headerReasons[kind] = "ambiguous"; delete rows[kind]; return }
    states[kind] = "incomplete"
    const found = Array.isArray(result?.rows) ? result.rows : null
    if (!found || !boundMatches(kind, values, candidate, rows)) { headerReasons[kind] = "binding_mismatch"; return }
    if (found.length > PROOF_QUERIES[kind]) { states[kind] = "ambiguous"; headerReasons[kind] = "ambiguous"; return }
    const size = captureSize(found)
    if (!Number.isFinite(size) || bytes + size > MAX_CAPTURE_BYTES) { headerReasons[kind] = "size_limit"; return }
    bytes += size
    rows[kind] = found
    states[kind] = "captured"
  }
  const failed = sql => {
    const kind = proofQuery(sql)
    if (!kind) return
    if (states[kind] === "captured") { states[kind] = "ambiguous"; headerReasons[kind] = "ambiguous"; delete rows[kind] }
    else { states[kind] = "incomplete"; headerReasons[kind] = "not_observed" }
  }
  const summarize = async now => {
    const headers = candidate.payload ? headerStatus(states, rows, ownerId, candidate) : "incomplete"
    const approval = rowState(states, rows, "approval", row => row.status === "approved" || row.status === "consumed" ? row.status : "other")
    const item = rowState(states, rows, "item", row => row.id === candidate.payload?.itemId
      && row.sessionId === candidate.payload?.sessionId && row.turnId === candidate.payload?.turnId
      && row.type === "approval_request" && row.status === "completed" && row.taskId === null && row.stepId === null
      && row.revision === 1 ? "exact" : "mismatch")
    const eventSummary = eventState(states, rows)
    const attemptClassify = row => {
      const approvalRow = rows.approval?.[0]
      return approvalRow && row.userId === ownerId && row.jobId === rows.application?.[0]?.jobId
        && row.receiptId === candidate.payload?.waitId && row.constraintHash === approvalRow.scopeHash
        && row.artifactHash === approvalRow.resourceHash && /^[a-f0-9]{64}$/.test(String(row.artifactHash))
        && ["reserved", "submitted", "failed"].includes(String(row.state)) ? "exact" : "mismatched"
    }
    const attemptRows = rows.attempts ?? []
    const attempt = states.attempts === "ambiguous" ? "ambiguous" : states.attempts !== "captured" ? "incomplete"
      : attemptRows.length === 0 ? "none" : attemptRows.length > 1 ? "ambiguous" : attemptClassify(attemptRows[0])
    let wait = "incomplete", scope = "incomplete"
    const approvalRow = rows.approval?.[0], itemRow = rows.item?.[0], eventRows = rows.events
    const payload = candidate.payload, app = rows.application?.[0]
    if (headers === "match" && payload && states.approval === "captured" && approvalRow
      && states.item === "captured" && itemRow && states.events === "captured" && eventRows
      && states.attempts === "captured" && attemptRows && app?.jobId) {
      const hash = String(approvalRow.scopeHash)
      const identity = { userId: ownerId, sessionId: payload.sessionId, turnId: payload.turnId,
        turnRevision: payload.nextTurnRevision, applicationTaskId: candidate.taskId, jobId: app.jobId,
        approvalId: payload.waitId, approvalScopeHash: hash, itemId: payload.itemId, toolCallId: payload.toolCallId }
      const consumedReservation = approvalRow.status === "consumed" && attempt === "exact"
      wait = validators.exactApprovedFillWait({ payload, identity, approval: approvalRow, item: itemRow,
        events: eventRows, consumedReservation, allowExpired: true, now }) ? "match" : "mismatch"
      scope = await validators.scopeMatches(approvalRow, { userId: ownerId, sessionId: payload.sessionId,
        fillTurnId: payload.turnId, applicationTaskId: candidate.taskId, jobId: app.jobId,
        approvalId: payload.waitId, constraintHash: hash }) ? "match" : "mismatch"
    }
    const capturedAll = Object.keys(PROOF_QUERIES).every(kind => states[kind] === "captured")
    const gapFamily = HEADER_FAMILIES.find(kind => states[kind] !== "captured")
    const headerGap = gapFamily ? { family: gapFamily, reason: headerReasons[gapFamily] ?? "not_observed" }
      : { family: "none", reason: "none" }
    return Object.freeze({ capture: candidate.payload && capturedAll ? "complete" : "incomplete", headers, approval, item,
      events: eventSummary.category, eventCount: eventSummary.count, attempt, wait, scope, headerGap })
  }
  return Object.freeze({ capture, failed, summarize })
}
