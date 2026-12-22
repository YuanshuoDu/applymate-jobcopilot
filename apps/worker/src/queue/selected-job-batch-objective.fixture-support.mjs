const WAIT_LIMIT = 8
const WAIT_TIMEOUT_MS = 30_000
const VERIFICATION_VERSION = "agent-harness.v2.task-graph-verification.v1"

function isRecord(value) { return Boolean(value && typeof value === "object" && !Array.isArray(value)) }
function record(value) { return isRecord(value) ? value : null }
function calls(request, name) {
  return (request.messages ?? []).flatMap(message => (message.content ?? [])
    .filter(part => message.role === "assistant" && part?.type === "tool_use" && part.name === name))
}
function resultFor(request, call) {
  for (const message of request.messages ?? []) for (const part of message.content ?? []) {
    if (message.role !== "tool" || part?.type !== "tool_result" || part.toolUseId !== call.id) continue
    if (typeof part.content !== "string") return { error: true }
    try { return { error: part.isError === true, value: JSON.parse(part.content) } } catch { return { error: true }
    }
  }
  return undefined
}
function emitTool(callId, name, args) {
  return [{ type: "tool_call_completed", callId, name, arguments: args }, { type: "completed", finishReason: "tool_calls" }]
}
function profile() {
  return { provider: "fixture", model: "objective-shortlist-fixture", nativeTools: true, structuredOutput: true,
    streaming: true, continuationCursor: false, supportsParallelTools: false, supportsStreamingToolArgs: true,
    supportsReasoningSummary: true, supportsResponseContinuation: false, supportsProviderConversation: false,
    supportsBackgroundResponse: false, maxContextTokens: null, maxOutputTokens: null, costClass: "low" }
}
function verification(role, criteria) { return { schemaVersion: VERIFICATION_VERSION, role, criteria } }
function objectivePlan(jobRoles) {
  return jobRoles.flatMap((jobRole, index) => {
    const scout = `objective-scout-${index + 1}`, analyst = `objective-analyst-${index + 1}`
    return [
      { key: scout, templateId: "scout", goal: `Search cohort-${index + 1} for ${jobRole} in Dublin with jobs.search.`,
        successCriteria: ["Return one current owner-scoped candidate."], dependsOn: [],
        verification: verification("scout", [{ id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 1 } }]) },
      { key: analyst, templateId: "analyst", goal: `Analyze cohort-${index + 1} using the candidate returned by ${scout}.`,
        successCriteria: ["Return one evidence-backed finding."], dependsOn: [scout],
        verification: verification("analyst", [
          { id: "scout-membership", check: { kind: "findings_from_scout_dependency", dependencyNodeKey: scout } },
          { id: "finding-count", check: { kind: "finding_count_gte", minimum: 1 } },
        ]) },
    ]
  })
}
function acceptedPlan(request) {
  const plan = calls(request, "agent.plan").at(-1), receipt = plan && resultFor(request, plan), value = record(receipt?.value)
  if (!receipt || receipt.error || value?.status !== "accepted" || value.revision !== 1 || !Array.isArray(value.nodes)
    || value.nodes.length !== 4) throw new Error("objective_plan_receipt_invalid")
  const ids = value.nodes.map(node => record(node)?.taskId)
  if (ids.some(id => typeof id !== "string" || !id) || new Set(ids).size !== ids.length) throw new Error("objective_plan_receipt_invalid")
  return ids
}
function waitReady(value, taskIds) {
  return isRecord(value) && value.status === "ready" && Array.isArray(value.tasks) && value.tasks.length === taskIds.length
    && taskIds.every(id => value.tasks.some(task => task?.taskId === id && task.status === "completed"))
    && Array.isArray(value.matchedTaskIds) && taskIds.every(id => value.matchedTaskIds.includes(id))
}
function waitForAll(taskIds, waitCount) {
  return emitTool(`objective-wait-${waitCount + 1}`, "agent.wait", {
    idempotencyKey: `selected-job-batch-objective:wait:${waitCount + 1}`,
    taskIds, mode: "all", timeoutMs: WAIT_TIMEOUT_MS,
  })
}
function objectiveRootModel({ userId: requestUserId, state }, userId, jobRoles, say) {
  if (requestUserId !== userId || typeof state?.goal !== "string" || !state.goal.includes("two synthetic")) {
    throw new Error("objective_fixture_root_scope_invalid")
  }
  return { adapter: { id: "objective-shortlist-root-fixture", profile: profile(), async *stream(request) {
    const plans = calls(request, "agent.plan")
    if (!plans.length) { yield* emitTool("objective-plan-two-sources", "agent.plan", { expectedRevision: 0, nodes: objectivePlan(jobRoles) }); return }
    const taskIds = acceptedPlan(request)
    const waits = calls(request, "agent.wait"), last = waits.at(-1)
    if (!last) { yield* waitForAll(taskIds, 0); return }
    const receipt = resultFor(request, last)
    if (receipt?.error) throw new Error("objective_wait_receipt_invalid")
    if (waitReady(receipt?.value, taskIds)) {
      yield { type: "text_delta", text: "I found two synthetic roles and verified each through its own Scout and Analyst evidence." }
      yield { type: "completed", finishReason: "stop" }
      return
    }
    if (waits.length >= WAIT_LIMIT) throw new Error("objective_wait_limit_exceeded")
    yield* waitForAll(taskIds, waits.length)
  } }, registry: {}, candidates: [] }
}
function structured(role, value) {
  return [{ type: "text_delta", text: JSON.stringify({ schemaVersion: "agent-harness.v2.subagent.result", role, status: "completed", ...value }) },
    { type: "completed", finishReason: "stop" }]
}
function scoutModel(task, jobRole, deps) {
  return { id: "objective-shortlist-scout-fixture", profile: profile(), async *stream(request) {
    const search = calls(request, "jobs.search").at(-1)
    if (!search) { yield* emitTool(`objective-search-${task.id}`, "jobs.search", { target: jobRole, location: "Dublin", limit: 5 }); return }
    const receipt = resultFor(request, search), output = record(receipt?.value), jobs = output?.jobs
    if (!receipt || receipt.error || !Array.isArray(jobs) || jobs.length !== 1 || jobs[0]?.role !== jobRole
      || typeof jobs[0]?.id !== "string" || !deps.isCanonicalJobId(jobs[0].id)) throw new Error("objective_scout_read_unavailable")
    const job = jobs[0], evidenceId = `read:job:${job.id}`
    yield* structured("scout", { candidates: [{ jobId: job.id, source: job.source ?? "manual", url: job.url ?? null, evidenceIds: [evidenceId] }],
      evidence: [{ id: evidenceId, kind: "job", ref: job.id, source: "jobs.read" }], summary: "One current owned role returned by jobs.search." })
  } }
}
function dependencyJobId(task, scoutKey, allowedJobIds) {
  const context = record(task?.context), dependency = record(context?.taskGraphDependencyResults)
  if (dependency?.schemaVersion !== "agent-harness.v2.task-graph.dependency-evidence" || !Array.isArray(dependency.items)) return null
  const matches = dependency.items.filter(item => item?.dependencyKey === scoutKey && item?.role === "scout"
    && item?.taskStatus === "completed")
  if (matches.length !== 1) return null
  const projection = record(matches[0]?.result), candidates = projection?.candidates
  if (projection?.schemaVersion !== "agent-harness.v2.task-graph.result-projection" || projection.trust !== "untrusted"
    || projection.availability !== "available" || projection.role !== "scout" || projection.status !== "completed"
    || !Array.isArray(candidates)) return null
  const observed = candidates.map(candidate => candidate?.jobId).filter(id => allowedJobIds.includes(id))
  return observed.length === 1 ? observed[0] : null
}
function analystModel(task, scoutKey, allowedJobIds) {
  return { id: "objective-shortlist-analyst-fixture", profile: profile(), async *stream(request) {
    const read = calls(request, "jobs.get").at(-1)
    if (!read) {
      const observed = dependencyJobId(task, scoutKey, allowedJobIds)
      if (!observed) throw new Error("objective_analyst_dependency_unavailable")
      yield* emitTool(`objective-get-${task.id}`, "jobs.get", { jobId: observed }); return
    }
    const receipt = resultFor(request, read), output = record(receipt?.value), job = record(output?.job)
    const input = record(read.input), jobId = input?.jobId
    if (!receipt || receipt.error || !job || typeof jobId !== "string" || job.id !== jobId || !allowedJobIds.includes(jobId)) {
      throw new Error("objective_analyst_read_unavailable")
    }
    const evidenceId = `read:job:${jobId}`, score = typeof job.score === "number" ? Math.max(0, Math.min(10, job.score / 10)) : 8
    yield* structured("analyst", { findings: [{ jobId, score, evidenceIds: [evidenceId] }],
      evidence: [{ id: evidenceId, kind: "job", ref: jobId, source: "jobs.read" }], summary: "One current owned role read with jobs.get." })
  } }
}
export function createSelectedJobBatchObjectiveModels({ deps, userId, jobRoles, jobIds, say }) {
  if (typeof userId !== "string" || !userId || !Array.isArray(jobRoles) || jobRoles.length !== 2
    || !Array.isArray(jobIds) || jobIds.length !== 2 || new Set(jobIds).size !== 2) throw new Error("objective_fixture_scope_invalid")
  const rootModel = input => objectiveRootModel(input, userId, jobRoles, say)
  const childModel = ({ task }) => {
    if (task?.userId !== userId) throw new Error("objective_fixture_child_scope_invalid")
    const index = jobRoles.findIndex((role, offset) => task.goal?.includes(`cohort-${offset + 1}`))
    if (index < 0) throw new Error("objective_fixture_child_cohort_invalid")
    if (task.role === "scout") return scoutModel(task, jobRoles[index], deps)
    if (task.role === "analyst") return analystModel(task, `objective-scout-${index + 1}`, jobIds)
    throw new Error("objective_fixture_child_role_invalid")
  }
  return { rootModel, childModel }
}
