/** Test-only bootstrap factories: the live consumer receives only this Worker's original Pool. */
export function createActiveReviewedFillRecoveryFactories({ pool, accountingSigner, createTurnQueue, startTurnRecoveryScanner }) {
  if (!pool || !accountingSigner || typeof createTurnQueue !== "function" || typeof startTurnRecoveryScanner !== "function") {
    throw new Error("reviewed_active_recovery_factory_unavailable")
  }
  return Object.freeze({
    turnQueueFactory(options) {
      if (options.pool !== pool) throw new Error("reviewed_active_recovery_pool_mismatch")
      return createTurnQueue({ ...options, activeReviewedFillTerminalPool: pool, activeReviewedFillAccountingSigner: accountingSigner,
        execute: async () => { throw new Error("reviewed_active_recovery_generic_execution_denied") } })
    },
    turnRecoveryFactory(scannerPool, queue, ownerId, intervalMs) {
      if (scannerPool !== pool) throw new Error("reviewed_active_recovery_pool_mismatch")
      return startTurnRecoveryScanner(pool, queue, ownerId, intervalMs, { activeReviewedFillDispatchRecovery: true })
    },
  })
}

const FINAL_FILL_RESPONSE = "The synthetic application fill reached its durable review boundary."

export function holdFinalFillResponse(model, report, hold = () => new Promise(() => {})) {
  const stream = model.adapter.stream
  return { ...model, adapter: { ...model.adapter, async *stream(request) {
    let finalTextSeen = false
    for await (const event of stream(request)) {
      if (event.type === "text_delta" && event.text === FINAL_FILL_RESPONSE) finalTextSeen = true
      if (finalTextSeen && event.type === "completed" && event.finishReason === "stop") {
        report("ACTIVE_REVIEWED_FILL_FINAL_HELD")
        await hold()
      }
      yield event
    }
  } } }
}

export function rejectModelExecution(model, report) {
  return { ...model, adapter: { ...model.adapter, async *stream() {
    report("ACTIVE_REVIEWED_FILL_RECOVERY_MODEL_CALLED")
    throw new Error("active_reviewed_fill_recovery_model_invoked")
  } } }
}

export function createHeldWorkerTurnQueueFactory(createTurnQueue) {
  return options => createTurnQueue({ ...options, leaseMs: 15_000, heartbeatMs: 2_000 })
}
