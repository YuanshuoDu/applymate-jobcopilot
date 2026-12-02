const JOB_READ_CALL_ID = "owner-build-probe-job"
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/

function record(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : undefined
}

function toolOutput(request, callId) {
  const part = request.messages.flatMap(message => message.content).findLast(value =>
    value.type === "tool_result" && value.toolUseId === callId)
  if (!part) return undefined
  if (part.isError || typeof part.content !== "string") throw new Error("owner_build_fresh_child_tool_result_invalid")
  return JSON.parse(part.content)
}

export function createOwnerBuildChildAdapter(input, task, profile, usage) {
  const source = input?.mode === "native-v3-a"
  const sessionId = source ? input.sourceSessionId : input?.probeSessionId
  const jobId = source ? input.historyJobId : input?.probeJobId
  if ((!source && input?.mode !== "native-v3-b") || !UUID.test(jobId ?? "")
    || task?.userId !== input.ownerId || task?.sessionId !== sessionId
    || task?.role !== "analyst" || task?.taskType !== "job_analysis") {
    throw new Error(source ? "owner_build_unexpected_child_model" : "owner_build_fresh_child_scope_invalid")
  }
  return { id: source ? "owner-build-source-analyst" : "owner-build-fresh-analyst", profile, async *stream(request) {
    const callId = source ? "owner-build-source-job" : JOB_READ_CALL_ID
    const observed = toolOutput(request, callId)
    yield usage
    if (observed === undefined) {
      yield { type: "tool_call_completed", callId, name: "jobs.get", arguments: { jobId } }
      yield { type: "completed", finishReason: "tool_calls" }
      return
    }
    const job = record(observed?.job)
    if (job?.id !== jobId || job.source !== "greenhouse" || (!source && (job.status !== "saved"
      || typeof job.company !== "string" || !job.company.trim() || typeof job.role !== "string" || !job.role.trim()))) {
      throw new Error(source ? "owner_build_source_job_unbound" : "owner_build_fresh_child_job_unbound")
    }
    const evidence = { id: "read:job:" + job.id, kind: "job", ref: job.id, source: job.source }
    const result = { schemaVersion: "agent-harness.v2.subagent.result", role: "analyst", status: "completed",
      findings: [{ jobId, score: 8, evidenceIds: [evidence.id] }], evidence: [evidence],
      summary: source ? "Assessed one saved role." : "Current " + job.role + " role at " + job.company + " was assessed." }
    yield { type: "text_delta", text: JSON.stringify(result) }
    yield { type: "completed", finishReason: "stop" }
  } }
}

export async function* ownerBuildV3PlanChildWait(input, taskId, request, usage, marker = () => undefined) {
  const initialWait = toolOutput(request, "owner-build-child-wait")
  yield usage
  if (initialWait === undefined) {
    marker("OWNER_BUILD_CHILD_WAIT_ISSUED")
    yield { type: "tool_call_completed", callId: "owner-build-child-wait", name: "agent.wait", arguments: {
      idempotencyKey: "owner-build-child-wait:" + request.metadata.turnId, taskIds: [taskId], mode: "all", timeoutMs: 30_000,
    } }
    yield { type: "completed", finishReason: "tool_calls" }
    return
  }
  marker("OWNER_BUILD_CHILD_WAIT_REPLY_SEEN")
  const resumedWait = initialWait?.status === "waiting" ? toolOutput(request, "wait:" + initialWait.waitId) : undefined
  if (resumedWait !== undefined) marker("OWNER_BUILD_CHILD_WAIT_RESUMED_RESULT_SEEN")
  const final = ownerBuildV3FreshChildFinal(input, taskId, initialWait, resumedWait)
  marker("OWNER_BUILD_CHILD_RESULT_VERIFIED")
  yield { type: "text_delta", text: JSON.stringify(final) }
  yield { type: "completed", finishReason: "stop" }
}

export function ownerBuildV3FreshChildFinal(input, taskId, initialWait, resumedWait) {
  const waiting = record(initialWait), resumed = record(resumedWait)
  const initialId = waiting?.waitId
  if (input?.mode !== "native-v3-b" || typeof taskId !== "string" || !taskId
    || waiting?.status !== "waiting" || typeof initialId !== "string" || !initialId
    || !Array.isArray(waiting.taskIds) || waiting.taskIds.length !== 1 || waiting.taskIds[0] !== taskId
    || resumed?.status !== "ready" || resumed.waitId !== initialId) {
    throw new Error("owner_build_fresh_child_wait_invalid")
  }
  const taskIds = resumed.targetTaskIds, matched = resumed.matchedTaskIds, tasks = resumed.tasks
  const task = Array.isArray(tasks) && tasks.length === 1 ? record(tasks[0]) : undefined
  const envelope = record(task?.result), result = record(envelope?.structuredResult)
  const findings = result?.findings, evidenceRows = result?.evidence
  const finding = Array.isArray(findings) && findings.length === 1 ? record(findings[0]) : undefined
  const evidence = Array.isArray(evidenceRows) && evidenceRows.length === 1 ? record(evidenceRows[0]) : undefined
  const expectedEvidenceId = "read:job:" + input.probeJobId
  if (!Array.isArray(taskIds) || taskIds.length !== 1 || taskIds[0] !== taskId
    || !Array.isArray(matched) || matched.length !== 1 || matched[0] !== taskId
    || task?.taskId !== taskId || task.role !== "analyst" || task.status !== "completed"
    || result?.schemaVersion !== "agent-harness.v2.subagent.result" || result.role !== "analyst" || result.status !== "completed"
    || typeof result.summary !== "string" || !result.summary.trim()
    || finding?.jobId !== input.probeJobId || typeof finding.score !== "number"
    || !Array.isArray(finding.evidenceIds) || finding.evidenceIds.length !== 1 || finding.evidenceIds[0] !== expectedEvidenceId
    || evidence?.id !== expectedEvidenceId || evidence.kind !== "job" || evidence.ref !== input.probeJobId
    || evidence.source !== "greenhouse") {
    throw new Error("owner_build_fresh_child_result_unproved")
  }
  return { schemaVersion: "agent-harness.v2.final", response: result.summary }
}
