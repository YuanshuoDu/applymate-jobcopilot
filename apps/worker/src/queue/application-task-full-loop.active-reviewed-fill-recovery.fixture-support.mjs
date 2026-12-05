import { generateKeyPairSync } from "node:crypto"

const FINAL_FILL_RESPONSE = "The synthetic application fill reached its durable review boundary."

export function holdFinalFillResponse(model, say, hold = () => new Promise(() => {})) {
  const stream = model.adapter.stream
  return { ...model, adapter: { ...model.adapter, async *stream(request) {
    let finalTextSeen = false
    for await (const event of stream(request)) {
      if (event.type === "text_delta" && event.text === FINAL_FILL_RESPONSE) finalTextSeen = true
      if (finalTextSeen && event.type === "completed" && event.finishReason === "stop") {
        say("ACTIVE_REVIEWED_FILL_FINAL_HELD")
        await hold()
      }
      yield event
    }
  } } }
}

export function rejectModelExecution(model, say) {
  return { ...model, adapter: { ...model.adapter, async *stream() {
    say("ACTIVE_REVIEWED_FILL_RECOVERY_MODEL_CALLED")
    throw new Error("active_reviewed_fill_recovery_model_invoked")
  } } }
}

export function createRecoverySigner(say) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519")
  const keyId = "full-loop-active-reviewed-fill"
  const publicKeyPem = publicKey.export({ format: "pem", type: "spki" }).toString()
  say(`ACTIVE_REVIEWED_FILL_ACCOUNTING_PUBLIC_KEY ${keyId} ${Buffer.from(publicKeyPem).toString("base64url")}`)
  return { keyId, privateKey }
}

export function createRecoveryFactories({ pool, signer, createTurnQueue, startTurnRecoveryScanner }) {
  return {
    turnQueueFactory: options => createTurnQueue({ ...options, leaseMs: 15_000, heartbeatMs: 2_000,
      activeReviewedFillRecovery: { accountingSigner: signer } }),
    turnRecoveryFactory: (recoveryPool, queue, ownerId, intervalMs) =>
      startTurnRecoveryScanner(recoveryPool, queue, ownerId, intervalMs, { activeReviewedFillDispatchRecovery: true }),
  }
}

export async function createRecoveryBootstrapOptions({ pool, say }) {
  const [{ createTurnQueue }, { startTurnRecoveryScanner }] = await Promise.all([
    import("../runtime/turns/turn-queue.ts"), import("../runtime/turns/recovery-scanner.ts"),
  ])
  return createRecoveryFactories({ pool, signer: createRecoverySigner(say), createTurnQueue, startTurnRecoveryScanner })
}

export async function createHeldWorkerBootstrapOptions() {
  const { createTurnQueue } = await import("../runtime/turns/turn-queue.ts")
  return { turnQueueFactory: createHeldWorkerTurnQueueFactory(createTurnQueue) }
}

export function createHeldWorkerTurnQueueFactory(createTurnQueue) {
  return options => createTurnQueue({ ...options, leaseMs: 15_000, heartbeatMs: 2_000 })
}

export function reviewedFixtureBootstrapOptions(options, runtime, { reviewedSource, recoveryOptions }) {
  const existing = (typeof options.bootstrapOptions === "function" ? options.bootstrapOptions(runtime) : options.bootstrapOptions) ?? {}
  const subagents = existing.subagents
  return { ...existing,
    ...(reviewedSource ? { turnRecoveryIntervalMs: 250 } : {}),
    ...(recoveryOptions ?? {}),
    ...(subagents ? { subagents: { ...subagents, intervalMs: 250 } } : {}),
  }
}
