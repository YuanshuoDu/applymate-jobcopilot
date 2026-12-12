import { parseTaskGraphVerificationReport } from "../subagents/task-graph-command-port.ts"
import { parseTaskGraphResultPage, parseTaskGraphResultPageRequest } from "../subagents/task-graph-result-page-contract.ts"

const JOB_READ_CALL_ID = "owner-build-probe-job"
const PAGE_CALL_ID = "owner-build-child-page"
const FRESH_CRITERION_ID = "history-guided-fresh-finding-count"
const GRAPH_OBSERVATION_PREFIX = "[harness context layer=tool_observation trust=UNTRUSTED_DATA source=tool_or_subagent]\n"
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/

function record(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : undefined
}

function toolOutput(request, callId) {
  const parts = request.messages.flatMap(message => message.content).filter(value =>
    value.type === "tool_result" && value.toolUseId === callId)
  if (!parts.length) return undefined
  if (parts.length !== 1 || parts[0].isError || typeof parts[0].content !== "string") {
    throw new Error("owner_build_fresh_child_tool_result_invalid")
  }
  try { return JSON.parse(parts[0].content) } catch { throw new Error("owner_build_fresh_child_tool_result_invalid") }
}

function toolInput(request, callId, toolName) {
  const uses = request.messages.flatMap(message => message.content).filter(value => value.type === "tool_use" && value.id === callId)
  if (!uses.length) return undefined
  if (uses.length !== 1 || uses[0].name !== toolName) throw new Error("owner_build_fresh_child_page_unproved")
  return uses[0].input
}

function currentGraphRevision(request, nodeKey, taskId) {
  const graphs = []
  for (const message of request.messages) for (const part of message.content) {
    if (part.type !== "text" || typeof part.text !== "string" || !part.text.startsWith(GRAPH_OBSERVATION_PREFIX)) continue
    let graph
    try { graph = JSON.parse(part.text.slice(GRAPH_OBSERVATION_PREFIX.length)) } catch { continue }
    if (graph?.kind === "task_graph_current") graphs.push(graph)
  }
  const graph = graphs.length === 1 ? record(graphs[0]) : undefined
  const nodes = graph?.nodes
  const node = Array.isArray(nodes) && nodes.length === 1 ? record(nodes[0]) : undefined
  if (!Number.isSafeInteger(graph?.revision) || graph.revision < 1
    || node?.key !== nodeKey || node.taskId !== taskId || node.templateId !== "analyst"
    || node.status !== "completed" || node.readiness !== "terminal") {
    throw new Error("owner_build_fresh_child_graph_unavailable")
  }
  return graph.revision
}

function verifyFreshChildWait(input, taskId, initialWait, resumedWait) {
  const waiting = record(initialWait), resumed = record(resumedWait), initialId = waiting?.waitId
  if (input?.mode !== "native-v3-b" || typeof taskId !== "string" || !taskId
    || waiting?.status !== "waiting" || typeof initialId !== "string" || !initialId
    || !Array.isArray(waiting.taskIds) || waiting.taskIds.length !== 1 || waiting.taskIds[0] !== taskId
    || resumed?.status !== "ready" || resumed.waitId !== initialId
    || !Array.isArray(resumed.targetTaskIds) || resumed.targetTaskIds.length !== 1 || resumed.targetTaskIds[0] !== taskId
    || !Array.isArray(resumed.matchedTaskIds) || resumed.matchedTaskIds.length !== 1 || resumed.matchedTaskIds[0] !== taskId
    || !Array.isArray(resumed.tasks) || resumed.tasks.length !== 1) {
    throw new Error("owner_build_fresh_child_wait_invalid")
  }
  const task = record(resumed.tasks[0]), envelope = record(task?.result)
  const report = parseTaskGraphVerificationReport(task?.verificationReport, [FRESH_CRITERION_ID])
  if (task?.taskId !== taskId || task.role !== "analyst" || task.status !== "completed" || task.failureReason !== null
    || !envelope || Object.keys(envelope).join(",") !== "truncated" || envelope.truncated !== true
    || report?.status !== "passed" || report.reasonCode !== "criteria_met" || report.criteria.length !== 1
    || report.criteria[0]?.criterionId !== FRESH_CRITERION_ID || report.criteria[0]?.status !== "passed"
    || report.criteria[0]?.reasonCode !== "criteria_met") {
    throw new Error("owner_build_fresh_child_wait_unproved")
  }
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

export async function* ownerBuildV3PlanChildWait(input, taskId, nodeKey, request, usage, marker = () => undefined) {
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
  verifyFreshChildWait(input, taskId, initialWait, resumedWait)
  const pageOutput = toolOutput(request, PAGE_CALL_ID)
  if (pageOutput === undefined) {
    if (toolInput(request, PAGE_CALL_ID, "agent.list") !== undefined) throw new Error("owner_build_fresh_child_page_unproved")
    const revision = currentGraphRevision(request, nodeKey, taskId)
    marker("OWNER_BUILD_CHILD_RESULT_PAGE_REQUESTED")
    yield { type: "tool_call_completed", callId: PAGE_CALL_ID, name: "agent.list", arguments: {
      nodeKey, expectedRevision: revision, offset: 0,
    } }
    yield { type: "completed", finishReason: "tool_calls" }
    return
  }
  const final = ownerBuildV3FreshChildFinal(input, taskId, nodeKey, initialWait, resumedWait, request)
  marker("OWNER_BUILD_CHILD_RESULT_PAGE_VERIFIED")
  marker("OWNER_BUILD_CHILD_RESULT_VERIFIED")
  yield { type: "text_delta", text: JSON.stringify(final) }
  yield { type: "completed", finishReason: "stop" }
}

export function ownerBuildV3FreshChildFinal(input, taskId, nodeKey, initialWait, resumedWait, request) {
  verifyFreshChildWait(input, taskId, initialWait, resumedWait)
  const revision = currentGraphRevision(request, nodeKey, taskId)
  const requestInput = parseTaskGraphResultPageRequest(toolInput(request, PAGE_CALL_ID, "agent.list"))
  const page = parseTaskGraphResultPage(toolOutput(request, PAGE_CALL_ID))
  const item = page?.availability === "available" && page.role === "analyst" && page.items.length === 1 ? page.items[0] : undefined
  if (!requestInput || requestInput.nodeKey !== nodeKey || requestInput.expectedRevision !== revision || requestInput.offset !== 0
    || !page || page.availability !== "available" || page.graphRevision !== revision || page.role !== "analyst"
    || page.taskStatus !== "completed" || page.resultStatus !== "completed" || page.totalCount !== 1
    || page.evidenceCount !== 1 || page.offset !== 0 || page.nextOffset !== null
    || page.analysisSummaryTruncated !== false || typeof page.analysisSummary !== "string" || !page.analysisSummary.trim()
    || item?.jobId !== input.probeJobId || item.score !== 8 || item.evidenceKinds.length !== 1 || item.evidenceKinds[0] !== "job") {
    throw new Error("owner_build_fresh_child_page_unproved")
  }
  return { schemaVersion: "agent-harness.v2.final", response: page.analysisSummary }
}
