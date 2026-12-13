import { Buffer } from "node:buffer"

const TARGET_GOAL = "Search lever for saved roles"
const PARTIAL_CONTROL_CURSOR = "receipt-replay-incomplete-control"

export function createObjectiveTailorWaveReceiptDiscoveryClient({ pool, owner, state }) {
  return { async discover(request) {
    if (request.userId !== owner.userId || request.sessionId !== owner.sessionId || request.turnId !== owner.turnId
      || request.taskId !== state.taskId || request.rootTaskId !== state.rootTaskId
      || request.attemptCount !== state.attemptCount || request.leaseOwner !== state.leaseOwner
      || request.role !== "scout" || request.source !== "lever"
      || ![undefined, PARTIAL_CONTROL_CURSOR].includes(request.cursor)) throw new Error("fixture_receipt_discovery_scope_invalid")
    const result = await pool.query(`SELECT "id", "role", "company", "location", "url", "description", "source"
      FROM "Job" WHERE "userId" = $1 AND "source" = 'lever' ORDER BY "id" LIMIT 3`, [owner.userId])
    if (result.rows.length !== 3 || result.rows.some(row => row.source !== "lever" || typeof row.id !== "string")) {
      throw new Error("fixture_receipt_discovery_seed_invalid")
    }
    const incompleteControl = request.cursor === PARTIAL_CONTROL_CURSOR
    const padding = " Synthetic isolated discovery fixture. ".repeat(incompleteControl ? 84 : 30)
    const jobs = result.rows.map(row => ({ id: row.id, title: row.role, company: row.company, location: row.location,
      url: row.url, description: `${row.description}${padding}`, fullDescription: `${row.description}${padding}`,
      salary: null, logo: null, source: "lever", evidenceRefs: [`receipt-source-${row.id}`] }))
    const evidence = jobs.map(job => ({ evidenceId: job.evidenceRefs[0], jobId: job.id, kind: "source",
      source: "lever", url: job.url, summary: "Synthetic saved Lever source." }))
    return { jobs, evidence, nextCursor: null, usage: { ledgerKey: `receipt-fixture:${request.toolCallId}`,
      toolName: "jobs.discover", toolVersion: "1", toolCallId: request.toolCallId, sessionId: request.sessionId,
      turnId: request.turnId, stepId: request.stepId, requests: 1, jobsProcessed: jobs.length,
      jobsSucceeded: jobs.length, jobsFailed: 0, providerFailures: 0, aiCalls: 0, providers: ["synthetic"],
      estimatedCostUsd: 0, durationMs: 1 } }
  } }
}

export function wrapObjectiveTailorWaveReceiptModel(model, input, options) {
  const task = input?.task
  if (!model || task?.role !== "scout" || task?.taskType !== "job_discovery" || task?.goal !== TARGET_GOAL) return model
  if (!options || (options.phase !== "interrupt" && options.phase !== "recover") || !options.state
    || !options.roleResultSchema || typeof options.say !== "function") throw new Error("fixture_receipt_replay_options_invalid")
  options.state.taskId = task.id
  options.state.rootTaskId = task.rootTaskId
  options.state.attemptCount = task.attemptCount
  options.state.leaseOwner = task.leaseOwner
  return { ...model, async *stream(request) {
    assertRequestScope(request, options.owner, task.id)
    if (options.phase === "interrupt") {
      const discovery = calls(request, "jobs.discover").find(call => call.input?.source === "lever")
      if (!discovery) { yield* emit(callId(task, "discover", 1), "jobs.discover", query()); return }
      const output = toolResult(request, discovery.id)
      const reference = durableReference(output?.value)
      if (!output || output.error || !reference || reference.sizeBytes <= 6 * 1024 || task.attemptCount !== 1) {
        throw new Error("fixture_receipt_discovery_reference_invalid")
      }
      options.say("TAILOR_DISCOVERY_DURABLE_RESULT_READY")
      await options.waitForCommand("objective-tool-receipt-replay-hold")
      throw new Error("fixture_receipt_replay_hold_released")
    }
    if (task.attemptCount !== 2) throw new Error("fixture_receipt_recovery_attempt_invalid")
    const original = calls(request, "jobs.discover").find(call => call.input?.source === "lever" && call.input?.cursor === undefined)
    const originalResult = original && toolResult(request, original.id)
    const reference = durableReference(originalResult?.value)
    if (!original || !originalResult || originalResult.error || !reference || reference.sizeBytes <= 6 * 1024) {
      throw new Error("fixture_receipt_discovery_replay_missing")
    }
    const reads = calls(request, "tool_results.read")
    const assembled = assemble(request, reads, reference)
    if (!assembled.complete) {
      options.say("TAILOR_DISCOVERY_REPLAY_READ_STARTED")
      yield* emit(callId(task, "read", reads.length + 1), "tool_results.read", {
        referenceId: reference.ref, ...(assembled.cursor === undefined ? {} : { cursor: assembled.cursor }),
      })
      return
    }
    const discovered = parseDiscovery(assembled.text)
    const control = calls(request, "jobs.discover").find(call => call.input?.cursor === PARTIAL_CONTROL_CURSOR)
    if (!control) {
      options.say("TAILOR_DISCOVERY_REPLAY_READ_COMPLETE")
      yield* emit(callId(task, "control", 1), "jobs.discover", { ...query(), cursor: PARTIAL_CONTROL_CURSOR })
      return
    }
    const controlResult = toolResult(request, control.id), controlReference = durableReference(controlResult?.value)
    if (!controlResult || controlResult.error || !controlReference || controlReference.sizeBytes <= 4 * 1024) {
      throw new Error("fixture_receipt_incomplete_control_reference_invalid")
    }
    const controlRead = reads.find(call => call.input?.referenceId === controlReference.ref)
    if (!controlRead) {
      yield* emit(callId(task, "partial", 1), "tool_results.read", { referenceId: controlReference.ref })
      return
    }
    const partial = toolResult(request, controlRead.id)
    const value = partial?.value
    if (!partial || partial.error || value?.ref !== controlReference.ref || typeof value.nextCursor !== "string") {
      throw new Error("fixture_receipt_incomplete_control_read_invalid")
    }
    options.say("TAILOR_DISCOVERY_INCOMPLETE_CONTROL_OBSERVED")
    yield { type: "text_delta", text: JSON.stringify({ schemaVersion: options.roleResultSchema, role: "scout", status: "completed",
      candidates: discovered.jobs.map(job => ({ jobId: job.id, source: "lever", url: job.url,
        evidenceIds: [`read:job:${job.id}`] })),
      evidence: discovered.jobs.map(job => ({ id: `read:job:${job.id}`, kind: "job", ref: job.id, source: "lever" })),
      summary: "Read the complete recovered synthetic discovery result." }) }
    yield { type: "completed", finishReason: "stop" }
  } }
}

function calls(request, name) {
  return (request.messages ?? []).flatMap(message => message.role === "assistant" ? (message.content ?? [])
    .filter(part => part?.type === "tool_use" && part.name === name).map(part => ({ id: part.id, input: part.input })) : [])
}
function toolResult(request, id) {
  for (const message of request.messages ?? []) for (const part of message.content ?? []) {
    if (message.role !== "tool" || part?.type !== "tool_result" || part.toolUseId !== id || typeof part.content !== "string") continue
    try { return { error: part.isError === true, value: JSON.parse(part.content) } } catch { return { error: true } }
  }
  return undefined
}
function durableReference(value) {
  return value && typeof value === "object" && typeof value.$ref === "string" && value.$ref.startsWith("tool-result-")
    && Number.isSafeInteger(value.sizeBytes) && value.sizeBytes > 0 && /^[a-f0-9]{64}$/.test(value.sha256)
    ? { ref: value.$ref, sizeBytes: value.sizeBytes, sha256: value.sha256 } : undefined
}
function assemble(request, reads, reference) {
  const chunks = new Map()
  for (const call of reads) {
    if (call.input?.referenceId !== reference.ref) continue
    const result = toolResult(request, call.id), value = result?.value
    if (!result || result.error || value?.ref !== reference.ref || value.sha256 !== reference.sha256
      || value.byteCount !== reference.sizeBytes || typeof value.chunk !== "string") throw new Error("fixture_receipt_read_chunk_invalid")
    const offset = call.input.cursor === undefined ? 0 : Number(call.input.cursor)
    if (!Number.isSafeInteger(offset) || offset < 0 || chunks.has(offset)) throw new Error("fixture_receipt_read_cursor_invalid")
    chunks.set(offset, value)
  }
  let cursor = 0
  const parts = []
  while (chunks.has(cursor)) {
    const chunk = chunks.get(cursor)
    parts.push(chunk.chunk)
    const next = cursor + Buffer.byteLength(chunk.chunk, "utf8")
    if (chunk.nextCursor === null) {
      if (next !== reference.sizeBytes) throw new Error("fixture_receipt_read_size_invalid")
      return { complete: true, text: parts.join(""), cursor: undefined }
    }
    if (chunk.nextCursor !== String(next)) throw new Error("fixture_receipt_read_sequence_invalid")
    cursor = next
  }
  return { complete: false, text: "", cursor: cursor === 0 ? undefined : String(cursor) }
}
function parseDiscovery(value) {
  let parsed
  try { parsed = JSON.parse(value) } catch { throw new Error("fixture_receipt_discovery_json_invalid") }
  if (!parsed || !Array.isArray(parsed.jobs) || parsed.jobs.length !== 3 || parsed.jobs.some(job => job?.source !== "lever")
    || !Array.isArray(parsed.evidence) || parsed.evidence.length !== 3) throw new Error("fixture_receipt_discovery_data_invalid")
  return parsed
}
function query() { return { targetRoles: ["Software Engineer"], targetLocations: ["Dublin"], source: "lever", pageSize: 3 } }
function callId(task, action, ordinal) { return `objective-tool-receipt-${action}:${task.id}:${task.attemptCount}:${ordinal}` }
function* emit(id, name, input) {
  yield { type: "tool_call_completed", callId: id, name, arguments: input }
  yield { type: "completed", finishReason: "tool_calls" }
}
function assertRequestScope(request, owner, taskId) {
  if (request?.metadata?.userId !== owner.userId || request.metadata.sessionId !== owner.sessionId
    || request.metadata.turnId !== owner.turnId || request.metadata.taskId !== taskId) throw new Error("fixture_receipt_model_scope_invalid")
}
