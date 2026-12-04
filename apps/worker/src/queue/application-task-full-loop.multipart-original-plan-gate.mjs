import { parseReviewedApplicationFillSource } from "@jobcopilot/shared"

function isRecord(value) { return Boolean(value && typeof value === "object" && !Array.isArray(value)) }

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
