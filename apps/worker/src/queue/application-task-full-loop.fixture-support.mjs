import { parseReviewedApplicationFillSource } from "@jobcopilot/shared"
import { APPROVED_FILL_RESUME_MODEL_GUIDANCE } from "../runtime/application-fill-resume-admission.ts"

const HOST = "boards.greenhouse.io:443"
const REVIEWED_SOURCE_GOAL = "FULL_LOOP_REVIEWED_SOURCE: produce and review a selected-job cover letter"
const REVIEWED_COVER_LETTER = "SYNTHETIC REVIEWED COVER LETTER — isolated fill only."
const REVIEWED_FILL_BRIDGE_PATH = "/api/internal/agent-runtime/reviewed-fill"
const REVIEWED_SOURCE_SCHEMA = "agent-harness.v2.subagent.result"
const MODEL_FAILURE_CODES = new Set([
  "application_fill_fixture_model_validation_failed", "application_fill_tool_transcript_invalid", "application_fill_tool_use_id_invalid",
  "application_fill_plan_receipt_missing_ready_task", "application_fill_plan_receipt_invalid", "application_fill_wait_limit_exceeded",
  "application_fill_wait_output_missing", "application_fill_wait_output_invalid", "application_fill_wait_scope_or_status_invalid",
  "application_fill_wait_terminal_interrupted", "application_fill_wait_terminal_closed", "application_fill_child_terminal_status_invalid",
  "reviewed_source_artifact_invalid", "reviewed_source_tool_receipt_invalid",
])
function modelValidationFailure(code) {
  const safeCode = MODEL_FAILURE_CODES.has(code) ? code : "application_fill_fixture_model_validation_failed"
  const error = new Error("ApplicationTask full-loop fixture model validation failed")
  Object.defineProperty(error, "code", { value: safeCode, enumerable: true })
  return error
}
function failModel(code) { throw modelValidationFailure(code) }
function required(name) {
  const value = process.env[name]
  if (!value) throw new Error(`${name}_required`)
  return value
}
function safeBlockedTarget(value) {
  if (typeof value !== "string" || !value) return "invalid_target"
  try {
    let target
    if (/^https?:\/\//i.test(value)) {
      target = new URL(value)
    } else if (/^[a-z][a-z\d+.-]*:\/\//i.test(value)) {
      return "invalid_target"
    } else if (value.startsWith("//")) {
      target = new URL("https:" + value)
    } else if (value.startsWith("/")) {
      return "fixture_local"
    } else {
      target = new URL("https://" + value)
    }
    const isApprovedHost = target.protocol === "https:"
      && target.hostname.toLowerCase() === "boards.greenhouse.io"
      && (!target.port || target.port === "443")
    return isApprovedHost ? HOST : "external_target"
  } catch {
    return "invalid_target"
  }
}
function modelProfile() {
  return { provider: "fixture", model: "fixture-model", nativeTools: true, structuredOutput: true, streaming: true,
    continuationCursor: false, supportsParallelTools: false, supportsStreamingToolArgs: true,
    supportsReasoningSummary: true, supportsResponseContinuation: false, supportsProviderConversation: false,
    supportsBackgroundResponse: false, maxContextTokens: null, maxOutputTokens: null, costClass: "low" }
}

function assertToolMessagePairs(request) {
  const callCounts = new Map()
  const resultCounts = new Map()
  for (const message of request.messages ?? []) for (const part of message.content ?? []) {
    if (part?.type === "tool_use") {
      if (message.role !== "assistant" || typeof part.id !== "string" || !part.id.trim()
        || typeof part.name !== "string" || !part.name.trim()) failModel("application_fill_tool_transcript_invalid")
      callCounts.set(part.id, (callCounts.get(part.id) ?? 0) + 1)
    } else if (part?.type === "tool_result") {
      if (message.role !== "tool" || typeof part.toolUseId !== "string" || !part.toolUseId.trim()
        || typeof part.content !== "string") failModel("application_fill_tool_transcript_invalid")
      resultCounts.set(part.toolUseId, (resultCounts.get(part.toolUseId) ?? 0) + 1)
    }
  }
  for (const id of new Set([...callCounts.keys(), ...resultCounts.keys()])) {
    if (callCounts.get(id) !== 1 || resultCounts.get(id) !== 1) failModel("application_fill_tool_transcript_invalid")
  }
}
function toolUses(request, name) {
  const calls = []
  for (const message of request.messages ?? []) for (const part of message.content ?? []) {
    if (message.role !== "assistant" || part?.type !== "tool_use" || part.name !== name) continue
    if (typeof part.id !== "string" || !part.id.trim()) failModel("application_fill_tool_use_id_invalid")
    calls.push(part)
  }
  return calls
}
function correlatedToolOutput(request, call, missingCode, invalidCode) {
  const matchingCalls = []
  const matchingResults = []
  for (const message of request.messages ?? []) for (const part of message.content ?? []) {
    if (message.role === "assistant" && part?.type === "tool_use" && part.id === call.id) matchingCalls.push(part)
    if (message.role === "tool" && part?.type === "tool_result" && part.toolUseId === call.id) matchingResults.push(part)
  }
  if (matchingCalls.length !== 1 || matchingCalls[0]?.name !== call.name || matchingResults.length > 1) {
    failModel(invalidCode)
  }
  const result = matchingResults[0]
  if (!result) failModel(missingCode)
  if (result.isError === true || typeof result.content !== "string") failModel(invalidCode)
  try {
    const output = JSON.parse(result.content)
    if (!output || typeof output !== "object" || Array.isArray(output)) failModel(invalidCode)
    return output
  } catch {
    failModel(invalidCode)
  }
}
function taskIdFromPlan(request) {
  const planCalls = toolUses(request, "agent.plan")
  if (planCalls.length === 0) {
    if (toolUses(request, "agent.wait").length > 0) failModel("application_fill_plan_receipt_missing_ready_task")
    return null
  }
  if (planCalls.length !== 1) failModel("application_fill_plan_receipt_invalid")
  const result = correlatedToolOutput(request, planCalls[0],
    "application_fill_plan_receipt_missing_ready_task", "application_fill_plan_receipt_invalid")
  if (!Array.isArray(result.readyTaskIds) || result.readyTaskIds.length !== 1
    || typeof result.readyTaskIds[0] !== "string" || !result.readyTaskIds[0].trim()) {
    failModel("application_fill_plan_receipt_missing_ready_task")
  }
  return result.readyTaskIds[0]
}
const MAX_FILL_WAIT_CALLS = 4
const FILL_WAIT_TIMEOUT_MS = 30_000
const ACTIVE_FILL_TASK_STATUSES = new Set(["queued", "running", "retrying", "waiting"])
const ACCEPTED_FILL_TASK_STATUSES = new Set(["waiting_for_user", "completed"])
const VALID_WAIT_STATUSES = new Set(["waiting", "ready", "timed_out", "interrupted", "closed"])
const VALID_RESUMED_WAIT_STATUSES = new Set(["ready", "timed_out", "interrupted"])

function isRecord(value) { return Boolean(value && typeof value === "object" && !Array.isArray(value)) }
function hasExactKeys(value, expected) { return isRecord(value) && Object.keys(value).length === expected.length && expected.every(key => Object.hasOwn(value, key)) }
function hasOnlyKeys(value, required, optional = []) {
  if (!isRecord(value)) return false
  const allowed = new Set([...required, ...optional]), keys = Object.keys(value)
  return required.every(key => Object.hasOwn(value, key)) && keys.every(key => allowed.has(key))
}
function agentWaitHistory(request, targetTaskId) {
  const waitCalls = toolUses(request, "agent.wait")
  const history = []
  const liveReceiptIndexes = new Map()
  const resumedReceiptIndexes = []
  let requestedCount = 0
  for (const [callIndex, call] of waitCalls.entries()) {
    const output = correlatedToolOutput(request, call, "application_fill_wait_output_missing", "application_fill_wait_output_invalid")
    if (call.id.startsWith("wait:")) {
      const disposition = fillResumedWaitDisposition(call, output, targetTaskId)
      resumedReceiptIndexes.push({ waitId: output.waitId, callIndex })
      history.push({ callId: call.id, output, disposition, resumed: true })
      continue
    }
    requestedCount += 1
    if (requestedCount > MAX_FILL_WAIT_CALLS) failModel("application_fill_wait_limit_exceeded")
    const expectedCallId = `full-loop-wait-${requestedCount}`
    const input = call.input
    if (call.id !== expectedCallId || !hasExactKeys(input, ["idempotencyKey", "taskIds", "mode", "timeoutMs"])
      || input.idempotencyKey !== `application-task-full-loop:wait:${requestedCount}`
      || !Array.isArray(input.taskIds) || input.taskIds.length !== 1 || input.taskIds[0] !== targetTaskId
      || input.mode !== "all" || input.timeoutMs !== FILL_WAIT_TIMEOUT_MS) {
      failModel("application_fill_wait_output_invalid")
    }
    const disposition = fillWaitDisposition(output, targetTaskId)
    if (liveReceiptIndexes.has(output.waitId)) failModel("application_fill_wait_output_invalid")
    liveReceiptIndexes.set(output.waitId, callIndex)
    history.push({ callId: call.id, output, disposition, resumed: false })
  }
  for (const { waitId, callIndex } of resumedReceiptIndexes) {
    const liveCallIndex = liveReceiptIndexes.get(waitId)
    if (liveCallIndex === undefined || liveCallIndex >= callIndex) failModel("application_fill_wait_output_invalid")
  }
  return { history, requestedCount }
}
function fillWaitDisposition(output, targetTaskId) {
  const receiptKeys = ["waitId", "status", "taskIds", "deadlineAt", "matchedTaskIds", "tasks"]
  if (!hasExactKeys(output, receiptKeys)
    || !Array.isArray(output.taskIds) || output.taskIds.length !== 1 || output.taskIds[0] !== targetTaskId
    || typeof output.waitId !== "string" || !output.waitId.trim() || typeof output.deadlineAt !== "string" || !output.deadlineAt.trim()
    || !validMatchedTaskIds(output.matchedTaskIds, targetTaskId)
    || !VALID_WAIT_STATUSES.has(output.status)) failModel("application_fill_wait_scope_or_status_invalid")
  if (output.status === "interrupted") failModel("application_fill_wait_terminal_interrupted")
  if (output.status === "closed") failModel("application_fill_wait_terminal_closed")
  const status = fillWaitTaskStatus(output.tasks, targetTaskId, false)
  return fillTaskDisposition(output.status, output.matchedTaskIds, targetTaskId, status)
}
function fillResumedWaitDisposition(call, output, targetTaskId) {
  const input = call.input
  const receiptKeys = ["waitId", "status", "matchedTaskIds", "targetTaskIds", "tasks"]
  if (!hasExactKeys(input, ["taskIds", "mode"]) || !Array.isArray(input.taskIds)
    || input.taskIds.length !== 1 || input.taskIds[0] !== targetTaskId || input.mode !== "all"
    || !hasExactKeys(output, receiptKeys) || typeof output.waitId !== "string" || !output.waitId.trim()
    || call.id !== `wait:${output.waitId}` || !Array.isArray(output.targetTaskIds)
    || output.targetTaskIds.length !== 1 || output.targetTaskIds[0] !== targetTaskId
    || !validMatchedTaskIds(output.matchedTaskIds, targetTaskId)
    || !VALID_RESUMED_WAIT_STATUSES.has(output.status)) {
    failModel("application_fill_wait_scope_or_status_invalid")
  }
  if (output.status === "interrupted") failModel("application_fill_wait_terminal_interrupted")
  const status = fillWaitTaskStatus(output.tasks, targetTaskId, true)
  return fillTaskDisposition(output.status, output.matchedTaskIds, targetTaskId, status)
}
function validMatchedTaskIds(value, targetTaskId) { return Array.isArray(value) && value.length <= 1 && value.every(taskId => typeof taskId === "string") && new Set(value).size === value.length && value.every(taskId => taskId === targetTaskId) }
function fillWaitTaskStatus(tasks, targetTaskId, resumed) {
  if (!Array.isArray(tasks) || tasks.length !== 1) failModel("application_fill_wait_scope_or_status_invalid")
  const task = tasks[0]
  const baseKeys = ["taskId", "status", "role", "result", "failureReason"]
  const liveStateKeys = [...baseKeys, "attemptCount", "maxAttempts", "leaseExpiresAt", "interruptRequestedAt"]
  const consumedOptionalKeys = ["verificationReport", "repairReceipt"]
  const taskShapeValid = resumed
    ? hasOnlyKeys(task, baseKeys, consumedOptionalKeys)
    : hasExactKeys(task, baseKeys) || hasExactKeys(task, liveStateKeys)
  if (!taskShapeValid || task.taskId !== targetTaskId || typeof task.status !== "string"
    || (resumed ? task.role !== null && (typeof task.role !== "string" || !task.role.trim()) : typeof task.role !== "string" || !task.role.trim())
    || (task.failureReason !== null && typeof task.failureReason !== "string")
    || consumedOptionalKeys.some(key => Object.hasOwn(task, key) && !isRecord(task[key]))) failModel("application_fill_wait_scope_or_status_invalid")
  return task.status
}
function fillTaskDisposition(waitStatus, matchedTaskIds, targetTaskId, taskStatus) {
  if (waitStatus === "ready") {
    if (matchedTaskIds.length !== 1 || matchedTaskIds[0] !== targetTaskId) failModel("application_fill_wait_scope_or_status_invalid")
    if (ACCEPTED_FILL_TASK_STATUSES.has(taskStatus)) return "complete"
  } else if ((waitStatus === "waiting" || waitStatus === "timed_out") && matchedTaskIds.length === 0
    && (ACTIVE_FILL_TASK_STATUSES.has(taskStatus) || ACCEPTED_FILL_TASK_STATUSES.has(taskStatus))) return "pending"
  failModel("application_fill_child_terminal_status_invalid")
}

function waitForMultipartPlan(signal, plan, onAbort) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const abort = () => {
      onAbort?.()
      reject(signal.reason)
    }
    signal.addEventListener("abort", abort, { once: true })
    plan?.then(value => {
      signal.removeEventListener("abort", abort)
      resolve(value)
    })
  })
}

export function reviewedMultipartOriginalPlanGate(userId, report) {
  const sessionId = "full-loop-reviewed-session-" + userId.slice("full-loop-user-".length)
  const executions = new Map()
  let target, original
  let releaseFiller
  const completedPlan = new Promise(resolve => { releaseFiller = resolve })
  const ownsOriginal = owner => owner.kind === "turn" && original?.lease.userId === owner.userId
    && original.lease.sessionId === owner.sessionId && original.lease.turnId === owner.turnId
    && original.lease.ownerId === owner.ownerId && original.lease.leaseVersion === owner.leaseVersion
    && owner.taskId === owner.rootTaskId && (!original.rootTaskId || original.rootTaskId === owner.rootTaskId)

  const wrapStore = store => ({
    ...store,
    async startStep(input) {
      if (!ownsOriginal(input.owner)) return store.startStep(input)
      if (input.ordinal === 0 && !original.stepId) {
        const step = await store.startStep(input)
        original.stepId = step.id
        original.rootTaskId = input.owner.rootTaskId
        return step
      }
      if (input.ordinal !== 1 || !original.planStepClosed || !original.fillerTaskId || original.held) {
        throw new Error("reviewed_multipart_original_plan_not_exact")
      }
      original.signal.throwIfAborted()
      original.held = true
      const stopped = waitForMultipartPlan(original.signal, undefined, () => report("REVIEWED_MULTIPART_ORIGINAL_PLAN_STOPPED"))
      report("REVIEWED_MULTIPART_ORIGINAL_PLAN_HELD")
      releaseFiller(original.fillerTaskId)
      return stopped
    },
    async updateItem(input) {
      const result = await store.updateItem(input)
      const content = input.content
      const ready = content?.output?.readyTaskIds
      if (ownsOriginal(input.owner) && input.status === "completed" && content?.toolCallId === "full-loop-plan"
        && content.errorCode === null && Array.isArray(ready) && ready.length === 1 && typeof ready[0] === "string" && ready[0]) {
        original.fillerTaskId = ready[0]
      }
      return result
    },
    async appendEvent(input) {
      const result = await store.appendEvent(input)
      if (ownsOriginal(input.owner) && input.type === "step.completed" && input.correlationId === original.stepId
        && input.payload?.stepId === original.stepId && input.payload?.status === "completed" && input.payload?.toolCallCount === 1) {
        original.planStepClosed = true
      }
      return result
    },
  })

  return {
    armFromCommands(commands) {
      const prefix = "arm-reviewed-multipart-original-plan "
      const command = commands.find(value => value.startsWith(prefix))
      if (target || !command) return false
      let scope
      try { scope = JSON.parse(command.slice(prefix.length)) } catch { return false }
      if (!isRecord(scope) || Object.keys(scope).sort().join(",") !== "approvalId,sessionId,sourceTurnId,userId"
        || scope.userId !== userId || scope.sessionId !== sessionId
        || ![scope.approvalId, scope.sourceTurnId].every(value => typeof value === "string" && value.length > 0
          && value.length <= 256 && value.trim() === value)) return false
      target = Object.freeze(scope)
      report("REVIEWED_MULTIPART_ORIGINAL_PLAN_ARMED")
      return true
    },
    wrapRuntimeFactory(createRuntime, createStore) {
      return async (pool, options) => {
        const runtime = await createRuntime(pool, {
          ...options,
          stateLoader: async (statePool, lease, ...args) => {
            const state = await options.stateLoader(statePool, lease, ...args)
            const signal = executions.get(lease)
            if (signal && target && lease.userId === userId && lease.sessionId === sessionId
              && state.turnInput?.clientMessageId === "agent-reviewed-fill:" + target.approvalId) {
              const selection = parseReviewedApplicationFillSource(state.turnInput)
              if (original || lease.leaseVersion !== 1 || state.source !== "user" || state.resume
                || selection.kind !== "selected" || selection.sourceTurnId !== target.sourceTurnId) {
                throw new Error("reviewed_multipart_original_fill_not_exact")
              }
              original = { lease, signal }
            }
            return state
          },
          turnEngineStoreFactory: (...args) => wrapStore((options.turnEngineStoreFactory ?? createStore)(...args)),
        })
        return { ...runtime, async execute(input) {
          if (!target || input.lease.userId !== userId || input.lease.sessionId !== sessionId) return runtime.execute(input)
          executions.set(input.lease, input.signal)
          try { return await runtime.execute(input) }
          finally { executions.delete(input.lease) }
        } }
      }
    },
    wrapFiller(execute) {
      if (!execute) return execute
      return async input => {
        const { lease } = input
        if (!target || lease.userId !== userId || lease.sessionId !== sessionId || lease.role !== "application_filler"
          || lease.taskType !== "application_fill_for_review") return execute(input)
        if (!original || lease.turnId !== original.lease.turnId) throw new Error("reviewed_multipart_original_filler_not_exact")
        const fillerTaskId = await waitForMultipartPlan(lease.signal, completedPlan)
        original.signal.throwIfAborted()
        lease.signal.throwIfAborted()
        if (lease.rootTaskId !== original.rootTaskId || lease.parentTaskId !== original.rootTaskId
          || lease.id !== fillerTaskId || lease.attemptCount !== 1) throw new Error("reviewed_multipart_original_filler_not_exact")
        return execute(input)
      }
    },
  }
}

export function reviewedMultipartFinalGate(userId, report) {
  const sessionId = "full-loop-reviewed-session-" + userId.slice("full-loop-user-".length)
  let fillTurnId, pendingRelease, held = false
  const matchesScope = (candidateUserId, candidateSessionId, candidateTurnId) =>
    fillTurnId !== undefined && candidateUserId === userId && candidateSessionId === sessionId && candidateTurnId === fillTurnId
  return {
    matchesScope,
    arm(turnId) {
      if (fillTurnId || typeof turnId !== "string" || !turnId || turnId.trim() !== turnId) return
      fillTurnId = turnId
      report("REVIEWED_MULTIPART_FINAL_ARMED")
    },
    get holding() { return pendingRelease !== undefined },
    async beforeFinalResponse(request) {
      const metadata = request.metadata
      if (held || !matchesScope(metadata?.userId, metadata?.sessionId, metadata?.turnId) || request.signal?.aborted) return
      held = true
      await new Promise(resolve => {
        const release = () => {
          clearTimeout(deadline)
          request.signal?.removeEventListener("abort", release)
          pendingRelease = undefined
          resolve()
        }
        const deadline = setTimeout(release, 45_000)
        deadline.unref?.()
        request.signal?.addEventListener("abort", release, { once: true })
        pendingRelease = release
        report("REVIEWED_MULTIPART_FINAL_HELD")
      })
    },
    release() { pendingRelease?.() },
  }
}

const hasApprovedFillResumeGuidance = request => request.messages?.some(message => message.role === "system"
  && message.content?.some(part => part?.type === "text" && part.text === `[harness context layer=system trust=system source=harness]\n${JSON.stringify(APPROVED_FILL_RESUME_MODEL_GUIDANCE)}`)) === true
function fixtureModel({ beforeFinalResponse } = {}) {
  return {
    adapter: {
      id: "application-task-full-loop-model", profile: modelProfile(),
      async *stream(request) {
        assertToolMessagePairs(request)
        const targetTaskId = taskIdFromPlan(request)
        if (!targetTaskId) {
          yield { type: "tool_call_completed", callId: "full-loop-plan", name: "agent.plan", arguments: {
            expectedRevision: 0,
            nodes: [{ key: "application-fill", templateId: "application_filler", goal: "Fill the selected application for review",
              successCriteria: ["Observe the required synthetic work authorization field"], dependsOn: [] }],
          } }
          yield { type: "completed", finishReason: "tool_calls" }
          return
        }
        const { history: waitHistory, requestedCount } = agentWaitHistory(request, targetTaskId)
        if (waitHistory.at(-1)?.disposition === "complete" || hasApprovedFillResumeGuidance(request)) {
          await beforeFinalResponse?.(request)
          yield { type: "text_delta", text: "The synthetic application fill reached its durable review boundary." }
          yield { type: "completed", finishReason: "stop" }
          return
        }
        const nextWaitSequence = requestedCount + 1
        if (nextWaitSequence > MAX_FILL_WAIT_CALLS) failModel("application_fill_wait_limit_exceeded")
        yield { type: "tool_call_completed", callId: "full-loop-wait-" + nextWaitSequence, name: "agent.wait", arguments: {
          idempotencyKey: "application-task-full-loop:wait:" + nextWaitSequence,
          taskIds: [targetTaskId], mode: "all", timeoutMs: FILL_WAIT_TIMEOUT_MS,
        } }
        yield { type: "completed", finishReason: "tool_calls" }
      },
    },
    registry: {}, candidates: [],
  }
}
function reviewedToolOutput(request, call) {
  return correlatedToolOutput(request, call, "reviewed_source_tool_receipt_invalid", "reviewed_source_tool_receipt_invalid")
}
function reviewedPlanModel() {
  return { ...fixtureModel(), adapter: {
    id: "application-task-full-loop-reviewed-root-model", profile: modelProfile(),
    async *stream(request) {
      assertToolMessagePairs(request)
      const plans = toolUses(request, "agent.plan")
      if (plans.length === 0) {
        yield { type: "tool_call_completed", callId: "reviewed-source-plan", name: "agent.plan", arguments: {
          expectedRevision: 0,
          nodes: [
            { key: "writer", templateId: "cover_letter_writer", goal: "Draft the selected-job cover letter",
              successCriteria: ["Persist the selected-job cover letter draft"], dependsOn: [] },
            { key: "reviewer", templateId: "cover_letter_reviewer", goal: "Review the exact Writer cover letter",
              successCriteria: ["Persist a passed review of the exact Writer artifact"], dependsOn: ["writer"] },
          ],
        } }
        yield { type: "completed", finishReason: "tool_calls" }
        return
      }
      if (plans.length !== 1 || plans[0].id !== "reviewed-source-plan") failModel("application_fill_plan_receipt_invalid")
      const receipt = reviewedToolOutput(request, plans[0])
      const taskIds = Array.isArray(receipt.nodes) ? receipt.nodes.map(node => node?.taskId) : []
      if (taskIds.length !== 2 || new Set(taskIds).size !== 2 || taskIds.some(id => typeof id !== "string" || !id.trim())) {
        failModel("application_fill_plan_receipt_invalid")
      }
      const waits = toolUses(request, "agent.wait")
      const last = waits.at(-1)
      if (last) {
        const result = reviewedToolOutput(request, last)
        const tasks = Array.isArray(result.tasks) ? result.tasks : []
        if (result.status === "ready" && tasks.length === 2 && tasks.every(task => task?.status === "completed")) {
          yield { type: "text_delta", text: "The selected-job Writer draft and Reviewer receipt completed." }
          yield { type: "completed", finishReason: "stop" }
          return
        }
      }
      const sequence = waits.length + 1
      if (sequence > 8) failModel("application_fill_wait_limit_exceeded")
      yield { type: "tool_call_completed", callId: `reviewed-source-wait-${sequence}`, name: "agent.wait", arguments: {
        idempotencyKey: `full-loop-reviewed-source:${sequence}`, taskIds, mode: "all", timeoutMs: 30_000,
      } }
      yield { type: "completed", finishReason: "tool_calls" }
    },
  } }
}

function sameArtifactRef(left, right) {
  return isRecord(left) && isRecord(right) && ["artifactId", "version", "contentHash", "sourceDigest"].every(key => left[key] === right[key])
}

function reviewedChildModel(task, pool, userId) {
  const jobId = task.context?.selectedJobPreparation?.jobId
  if ((task.role !== "writer" && task.role !== "reviewer") || !jobId) return fixtureModel().adapter
  if (task.userId !== userId || typeof jobId !== "string" || !jobId.startsWith("full-loop-reviewed-job-")) failModel("reviewed_source_artifact_invalid")
  return {
    id: `application-task-full-loop-reviewed-${task.role}-model`, profile: modelProfile(),
    async *stream(request) {
      assertToolMessagePairs(request)
      if (task.role === "writer") {
        const draftCall = toolUses(request, "cover_letter.draft").find(call => call.id === "reviewed-cover-letter-draft")
        if (!draftCall) {
          const bases = await pool.query(`SELECT "id", "hash" FROM "agent_artifact" WHERE "userId"=$1 AND "jobId"=$2
            AND "artifactType"='cover_letter' AND "lifecycle"='base' LIMIT 2`, [userId, jobId])
          const base = bases.rows[0]
          if (bases.rows.length !== 1 || typeof base?.id !== "string" || typeof base.hash !== "string") failModel("reviewed_source_artifact_invalid")
          yield { type: "tool_call_completed", callId: "reviewed-cover-letter-draft", name: "cover_letter.draft", arguments: {
            baseArtifactId: base.id, baseHash: base.hash, content: REVIEWED_COVER_LETTER, constraints: {}, expectedPreviousHash: null,
          } }
          yield { type: "completed", finishReason: "tool_calls" }
          return
        }
        const { artifactRef } = reviewedToolOutput(request, draftCall)
        if (!isRecord(artifactRef)) failModel("reviewed_source_artifact_invalid")
        yield { type: "text_delta", text: JSON.stringify({ schemaVersion: REVIEWED_SOURCE_SCHEMA, role: "writer", status: "completed", artifactRef }) }
        yield { type: "completed", finishReason: "stop" }
        return
      }
      const dependencies = task.context?.taskGraphDependencyResults?.items
      const artifactRef = Array.isArray(dependencies) && dependencies.length === 1 ? dependencies[0]?.result?.artifactRef : undefined
      if (!isRecord(artifactRef)) failModel("reviewed_source_artifact_invalid")
      const readCall = toolUses(request, "artifact.version.read").find(call => call.id === "reviewed-cover-letter-read")
      const reviewCall = toolUses(request, "artifact.review").find(call => call.id === "reviewed-cover-letter-review")
      if (!readCall && !reviewCall) {
        yield { type: "tool_call_completed", callId: "reviewed-cover-letter-read", name: "artifact.version.read", arguments: { artifactRef } }
        yield { type: "completed", finishReason: "tool_calls" }
        return
      }
      if (!readCall) failModel("reviewed_source_tool_receipt_invalid")
      const read = reviewedToolOutput(request, readCall)
      if (!sameArtifactRef(read.artifactRef, artifactRef) || read.content !== REVIEWED_COVER_LETTER) failModel("reviewed_source_artifact_invalid")
      if (!reviewCall) {
        yield { type: "tool_call_completed", callId: "reviewed-cover-letter-review", name: "artifact.review", arguments: { artifactRef, decision: "passed", findings: [] } }
        yield { type: "completed", finishReason: "tool_calls" }
        return
      }
      const review = reviewedToolOutput(request, reviewCall)
      if (!sameArtifactRef(review.artifactRef, artifactRef) || review.status !== "passed" || typeof review.reviewHash !== "string") failModel("reviewed_source_artifact_invalid")
      yield { type: "text_delta", text: JSON.stringify({ schemaVersion: REVIEWED_SOURCE_SCHEMA, role: "reviewer", status: "completed",
        artifactRef, reviewStatus: review.status, reviewHash: review.reviewHash }) }
      yield { type: "completed", finishReason: "stop" }
    },
  }
}
export { HOST, REVIEWED_COVER_LETTER, REVIEWED_FILL_BRIDGE_PATH, REVIEWED_SOURCE_GOAL,
  fixtureModel, required, reviewedChildModel, reviewedPlanModel, safeBlockedTarget }
