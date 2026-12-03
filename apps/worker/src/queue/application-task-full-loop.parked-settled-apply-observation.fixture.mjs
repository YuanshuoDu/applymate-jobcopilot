const phases = new Set([
  "worker_start_command", "worker_exact_intent", "worker_queue_preflight", "worker_guarded_setup",
  "worker_registration", "worker_last_readiness", "worker_armed_marker",
])

export function parkedSettledApplyPhaseMarker(value) {
  const phase = typeof value === "string" && phases.has(value) ? value : "unclassified"
  return `PARKED_SETTLED_APPLY_PHASE ${phase}`
}

export async function waitForParkedSettledWorker(queue) {
  const deadline = Date.now() + 9_000
  while (Date.now() < deadline) {
    if (await queue.applyQueue.getWorkersCount() === 1) return
    await new Promise(resolveWait => setTimeout(resolveWait, 50))
  }
  throw new Error("parked_settled_apply_worker_registration_timeout")
}

export function readParkedSettledCommand(input) {
  input.setEncoding("utf8")
  return new Promise((resolveCommand, rejectCommand) => {
    let buffer = ""
    const cleanup = () => { input.off("data", onData); input.off("end", onEnd); input.off("error", onError) }
    const onEnd = () => { cleanup(); rejectCommand(new Error("parked_settled_worker_input_closed")) }
    const onError = () => { cleanup(); rejectCommand(new Error("parked_settled_worker_input_failed")) }
    const onData = chunk => {
      buffer += String(chunk)
      if (buffer.length > 512) return onError()
      const lines = buffer.split("\n")
      buffer = lines.pop() ?? ""
      if (!lines.length) return
      cleanup()
      resolveCommand(lines[0].trim())
    }
    input.on("data", onData); input.once("end", onEnd); input.once("error", onError)
  })
}
