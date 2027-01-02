const PROFILE = {
  provider: "fixture", model: "fixture-model", nativeTools: true, structuredOutput: true, streaming: true,
  continuationCursor: false, supportsParallelTools: false, supportsStreamingToolArgs: true,
  supportsReasoningSummary: true, supportsResponseContinuation: false, supportsProviderConversation: false,
  supportsBackgroundResponse: false, maxContextTokens: null, maxOutputTokens: null, costClass: "low",
}

export function fixtureModelAdapter(id, stream) {
  return { id, profile: PROFILE, stream }
}

const ROOT_WAIT_RESUME_ERROR_NAMES = new Map([
  ["Error", "error"], ["TypeError", "type_error"], ["RangeError", "range_error"], ["ReferenceError", "reference_error"],
  ["SyntaxError", "syntax_error"], ["AggregateError", "aggregate_error"], ["CanonicalSteeringMarkerError", "steering_marker_error"],
  ["TurnEngineError", "turn_engine_error"], ["TurnStateRefreshRetryError", "state_refresh_retry"],
  ["PreparedQuestionRetryError", "prepared_question_retry"], ["OrphanPauseUsageRecoveredError", "orphan_pause_usage_recovered"],
])
const ROOT_WAIT_RESUME_ERROR_CODES = new Map([
  ["MODULE_NOT_FOUND", "module_not_found"],
  ["ERR_MODULE_NOT_FOUND", "module_not_found"], ["ERR_PACKAGE_PATH_NOT_EXPORTED", "package_export"],
  ["ERR_PACKAGE_IMPORT_NOT_DEFINED", "package_import"], ["ERR_UNKNOWN_FILE_EXTENSION", "file_extension"],
  ["ERR_UNSUPPORTED_DIR_IMPORT", "directory_import"], ["ERR_INVALID_PACKAGE_CONFIG", "package_config"],
  ["ERR_REQUIRE_ESM", "require_esm"], ["ERR_INVALID_MODULE_SPECIFIER", "module_specifier"],
])

export function rootBudgetWaitResumeErrorNameCategory(error) {
  try {
    if (!error || typeof error !== "object") return "non_error"
    const ownName = Object.getOwnPropertyDescriptor(error, "name")
    const ownValue = ownName && "value" in ownName ? ownName.value : undefined
    const prototype = Object.getPrototypeOf(error)
    const inheritedName = prototype && Object.getOwnPropertyDescriptor(prototype, "name")
    const value = typeof ownValue === "string" ? ownValue : inheritedName && "value" in inheritedName ? inheritedName.value : undefined
    return typeof value === "string" ? ROOT_WAIT_RESUME_ERROR_NAMES.get(value) ?? "other" : "other"
  } catch { return "other" }
}

export function rootBudgetWaitResumeErrorCodeCategory(error) {
  try {
    if (!error || typeof error !== "object") return "non_error"
    const descriptor = Object.getOwnPropertyDescriptor(error, "code")
    const value = descriptor && "value" in descriptor ? descriptor.value : undefined
    return typeof value === "string" ? ROOT_WAIT_RESUME_ERROR_CODES.get(value) ?? "other" : "no_code"
  } catch { return "other" }
}

export function createProcessFixtureIO() {
  let buffer = ""
  const queued = []
  const waiters = new Map()
  const say = value => process.stdout.write(`${value}\n`)
  const onData = chunk => {
    buffer += chunk
    const lines = buffer.split("\n")
    buffer = lines.pop() ?? ""
    for (const line of lines) {
      const command = line.trim()
      if (!command) continue
      const resolve = waiters.get(command)?.shift()
      if (resolve) {
        if (waiters.get(command).length === 0) waiters.delete(command)
        resolve()
      } else queued.push(command)
    }
  }
  process.stdin.setEncoding("utf8")
  process.stdin.on("data", onData)
  function waitForCommand(command, timeoutMs = 120_000) {
    const index = queued.indexOf(command)
    if (index >= 0) { queued.splice(index, 1); return Promise.resolve() }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const values = waiters.get(command) ?? []
        const at = values.indexOf(onResolve)
        if (at >= 0) values.splice(at, 1)
        if (values.length === 0) waiters.delete(command)
        reject(new Error("fixture_command_timeout"))
      }, timeoutMs)
      const onResolve = () => { clearTimeout(timer); resolve() }
      const values = waiters.get(command) ?? []
      values.push(onResolve)
      waiters.set(command, values)
    })
  }
  function close() {
    process.stdin.off("data", onData)
    process.stdin.pause()
    process.stdin.destroy()
  }
  return { say, waitForCommand, close }
}

export function assertRootWaitContext(request, waitId) {
  const prefix = "[harness context layer=tool_observation trust=UNTRUSTED_DATA source=root_budget_wait]\n"
  const texts = request.messages.flatMap(message => typeof message.content === "string" ? [message.content]
    : Array.isArray(message.content) ? message.content.flatMap(part => part?.type === "text" && typeof part.text === "string" ? [part.text] : []) : [])
  const matches = texts.filter(text => text.startsWith(prefix))
  if (matches.length !== 1) throw new Error("root_budget_wait_context_message_missing_or_ambiguous")
  let block
  try { block = JSON.parse(matches[0].slice(prefix.length)) } catch { throw new Error("root_budget_wait_context_message_invalid") }
  if (block?.schemaVersion !== "agent.root-budget-wait.context.v1" || block.waitId !== waitId
    || block.projection?.outcome?.status !== "ready" || block.projection?.outcome?.waitId !== waitId) {
    throw new Error("root_budget_wait_context_identity_or_status_invalid")
  }
}

export function createRootBudgetWaitChildFixture(ids, say) {
  const jobId = `c${"a".repeat(24)}`
  const url = "https://jobs.example.invalid/root-budget-wait"
  const evidenceId = `root-budget-evidence-${jobId}`
  let modelRequests = 0
  const jobDiscoveryClient = {
    async discover(request) {
      if (request.userId !== ids.userId || request.sessionId !== ids.sessionId
        || request.turnId !== ids.turnId || request.rootTaskId !== ids.rootTaskId || request.role !== "scout") {
        throw new Error("root_budget_child_fixture_discovery_scope_mismatch")
      }
      return {
        jobs: [{ id: jobId, title: "Software Engineer", company: "Fixture Company", location: "Dublin", url,
          description: "Synthetic role", fullDescription: "Synthetic role description", salary: null, logo: null,
          source: "fixture", evidenceRefs: [evidenceId] }],
        evidence: [{ evidenceId, jobId, kind: "source", source: "fixture", url, summary: "Synthetic discovery evidence" }],
        nextCursor: null,
        usage: { ledgerKey: `fixture-${request.toolCallId}`, toolName: "jobs.discover", toolVersion: "1",
          toolCallId: request.toolCallId, sessionId: request.sessionId, turnId: request.turnId, stepId: request.stepId,
          requests: 1, jobsProcessed: 1, jobsSucceeded: 1, jobsFailed: 0, providerFailures: 0,
          aiCalls: 0, providers: ["fixture"], estimatedCostUsd: 0, durationMs: 1 },
      }
    },
  }
  function hasDiscoveryReceipt(request) {
    const toolNames = new Map()
    for (const message of request.messages ?? []) {
      for (const part of Array.isArray(message.content) ? message.content : []) {
        if (part?.type === "tool_use" && typeof part.id === "string" && typeof part.name === "string") {
          toolNames.set(part.id, part.name)
        }
      }
    }
    for (const message of request.messages ?? []) {
      if (message.role !== "tool") continue
      for (const part of Array.isArray(message.content) ? message.content : []) {
        if (part?.type !== "tool_result" || part.isError || toolNames.get(part.toolUseId) !== "jobs.discover") continue
        try {
          const output = JSON.parse(part.content)
          if (Array.isArray(output?.jobs) && output.jobs.some(job => job?.id === jobId && job?.source === "fixture" && job?.url === url)) return true
        } catch { continue }
      }
    }
    return false
  }
  const modelRuntimeFactory = () => fixtureModelAdapter("root-budget-child-fixture-model", async function* (request) {
    modelRequests += 1
    say(`CHILD_MODEL_REQUEST ${modelRequests}`)
    if (modelRequests === 1) {
      if (!request.tools.some(tool => tool?.name === "jobs.discover")) throw new Error("root_budget_child_fixture_discovery_tool_missing")
      yield { type: "tool_call_completed", callId: `root-budget-discover:${ids.turnId}`, name: "jobs.discover",
        arguments: { targetRoles: ["Software Engineer"], targetLocations: ["Dublin"], source: "fixture", pageSize: 1 } }
      yield { type: "completed", finishReason: "tool_calls" }
      return
    }
    if (modelRequests !== 2 || !hasDiscoveryReceipt(request)) throw new Error("root_budget_child_fixture_result_unverified")
    const evidence = `read:job:${jobId}`
    yield { type: "text_delta", text: JSON.stringify({ schemaVersion: "agent-harness.v2.subagent.result", role: "scout",
      status: "completed", candidates: [{ jobId, source: "fixture", url, evidenceIds: [evidence] }],
      evidence: [{ id: evidence, kind: "job", ref: jobId, source: "fixture" }],
      summary: "A synthetic candidate is grounded in the canonical discovery result." }) }
    yield { type: "completed", finishReason: "stop" }
  })
  return { jobDiscoveryClient, modelRuntimeFactory }
}
