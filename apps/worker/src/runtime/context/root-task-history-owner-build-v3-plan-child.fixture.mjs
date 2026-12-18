import { parseTaskGraphVerificationReport } from "../subagents/task-graph-command-port.ts"
import { parseTaskGraphResultPage, parseTaskGraphResultPageRequest } from "../subagents/task-graph-result-page-contract.ts"

const JOB_READ_CALL_ID = "owner-build-probe-job"
const PAGE_CALL_ID = "owner-build-child-page"
const FRESH_CRITERION_ID = "history-guided-fresh-finding-count"
const GRAPH_OBSERVATION_PREFIX = "[harness context layer=tool_observation trust=UNTRUSTED_DATA source=tool_or_subagent]\n"
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const COUNT_TARGET = "Synthetic retained history"
const COUNT_NODES = [
  { key: "candidate-scout", role: "scout", goal: "Read saved Backend Engineer roles", check: { kind: "candidate_count_gte", minimum: 5 } },
  { key: "analyst", role: "analyst", goal: "Assess the fixture job series", check: { kind: "finding_count_gte", minimum: 1 } },
  { key: "empty-scout", role: "scout", goal: "Check the fixture job series for Cork roles", check: { kind: "evidence_count_gte", minimum: 1 } },
]
const ORIGINAL_NODE = { key: "analyst", role: "analyst", goal: "Assess the saved synthetic role", check: { kind: "finding_count_gte", minimum: 1 } }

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

export async function* ownerBuildSourceRoot(request, counted, usage) {
  const planId = "owner-build-source-plan", waitId = "owner-build-source-wait"
  const specs = counted ? COUNT_NODES : [ORIGINAL_NODE]
  const plan = toolOutput(request, planId)
  yield usage
  if (plan === undefined) {
    const nodes = specs.map(({ key, role, goal, check }) => ({
      key, templateId: role, goal: counted ? goal : "OWNER_BUILD_SOURCE_PRIVATE", successCriteria: [goal], dependsOn: [],
      verification: { schemaVersion: "agent-harness.v2.task-graph-verification.v1", role,
        criteria: [{ id: counted ? key + "-check" : "finding-count", check }] },
    }))
    yield { type: "tool_call_completed", callId: planId, name: "agent.plan", arguments: { expectedRevision: 0, nodes } }
    yield { type: "completed", finishReason: "tool_calls" }
    return
  }
  const nodes = plan?.nodes
  if (!["accepted", "duplicate"].includes(plan?.status) || !Array.isArray(nodes) || nodes.length !== specs.length
    || !specs.every(({ key }) => nodes.some(node => node?.key === key && typeof node.taskId === "string"))
    || new Set(nodes.map(node => node.taskId)).size !== nodes.length) throw new Error("owner_build_source_plan_invalid")
  const wait = toolOutput(request, waitId)
  if (wait === undefined) {
    yield { type: "tool_call_completed", callId: waitId, name: "agent.wait", arguments: {
      idempotencyKey: waitId + ":" + request.metadata.turnId, taskIds: nodes.map(node => node.taskId), mode: "all", timeoutMs: 20_000,
    } }
    yield { type: "completed", finishReason: "tool_calls" }
    return
  }
  const outcome = wait?.status === "waiting" ? toolOutput(request, "wait:" + wait.waitId) : wait
  if (outcome?.status !== "ready" || outcome.waitId !== wait?.waitId || !Array.isArray(outcome.tasks)
    || outcome.tasks.length !== specs.length || !specs.every(({ key, role }) => outcome.tasks.some(task =>
      task?.taskId === nodes.find(node => node.key === key).taskId && task.role === role
      && task.status === "completed" && task.verificationReport?.status === "passed"))) {
    throw new Error("owner_build_source_analysis_incomplete")
  }
  const response = counted ? "The saved fixture job series was checked." : "The saved role was assessed."
  yield { type: "text_delta", text: JSON.stringify({ schemaVersion: "agent-harness.v2.final", response }) }
  yield { type: "completed", finishReason: "stop" }
}

function countSourceChild(task, profile, usage) {
  const spec = COUNT_NODES.find(({ role, goal }) => task.role === role && task.goal === goal)
  if (!spec || task.taskType !== (task.role === "scout" ? "job_discovery" : "job_analysis")) {
    throw new Error("owner_build_count_source_child_invalid")
  }
  const { key, role } = spec, callId = "owner-build-count-source-jobs"
  return { id: "owner-build-count-source-" + key, profile, async *stream(request) {
    const observed = toolOutput(request, callId)
    yield usage
    if (observed === undefined) {
      yield { type: "tool_call_completed", callId, name: "jobs.search", arguments: { target: COUNT_TARGET, source: "greenhouse", limit: 6 } }
      yield { type: "completed", finishReason: "tool_calls" }
      return
    }
    const jobs = observed?.jobs
    if (observed?.hasMore !== false || !Array.isArray(jobs) || jobs.length !== 6 || new Set(jobs.map(job => job?.id)).size !== 6
      || !jobs.every(job => UUID.test(job?.id ?? "") && job.company === COUNT_TARGET && job.source === "greenhouse"
        && job.status === "saved" && job.location === "Dublin") || jobs.filter(job => job.role === "Backend Engineer").length !== 5) {
      throw new Error("owner_build_count_source_jobs_unproved")
    }
    const evidence = jobs.map(job => ({ id: "read:job:" + job.id, kind: "job", ref: job.id, source: job.source }))
    const data = role === "analyst" ? { findings: jobs.map(job => ({ jobId: job.id, score: 8, evidenceIds: ["read:job:" + job.id] })) }
      : { candidates: jobs.filter(job => key === "empty-scout" ? job.location === "Cork" : job.role === "Backend Engineer")
        .map(job => ({ jobId: job.id, source: job.source, url: null, evidenceIds: ["read:job:" + job.id] })) }
    const result = { schemaVersion: "agent-harness.v2.subagent.result", role, status: "completed",
      ...data, evidence, summary: "Checked the saved fixture job series." }
    yield { type: "text_delta", text: JSON.stringify(result) }
    yield { type: "completed", finishReason: "stop" }
  } }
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
  if (!["native-v3-b", "native-v3-c"].includes(input?.mode) || typeof taskId !== "string" || !taskId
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
  if (source && input.retainedSessionId && task?.userId === input.ownerId && task.sessionId === input.retainedSessionId) {
    return countSourceChild(task, profile, usage)
  }
  const sessionId = source ? input.sourceSessionId : input?.probeSessionId
  const jobId = source ? input.historyJobId : input?.probeJobId
  if ((!source && !["native-v3-b", "native-v3-c"].includes(input?.mode)) || !UUID.test(jobId ?? "")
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
  if (input.mode === "native-v3-c" && initialWait?.waitId !== input.probeWaitId) throw new Error("owner_build_fresh_child_wait_missing")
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
