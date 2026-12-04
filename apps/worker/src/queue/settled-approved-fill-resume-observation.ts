export type SettledFillResumeStage = "nomination" | "receipt_read" | "scope" | "receipt_state" | "approval_wait"
  | "accounting" | "dependency" | "claim" | "terminal_proof" | "terminal_write" | "ack" | "commit"
export type SettledFillResumeDisposition = "entered" | "advanced" | "unavailable" | "replay" | "exception"
export type SettledFillResumeObserver = (stage: SettledFillResumeStage, disposition: SettledFillResumeDisposition) => void

const registrations = new WeakMap<object, { readonly observer: SettledFillResumeObserver }>()

/** Registers a process-local observer for one explicitly composed fixture pool. */
export function registerSettledFillResumeObserver(pool: object, observer: SettledFillResumeObserver): () => void {
  if (registrations.has(pool)) throw new Error("settled_fill_resume_observer_already_registered")
  const registration = { observer }
  registrations.set(pool, registration)
  return () => { if (registrations.get(pool) === registration) registrations.delete(pool) }
}

export function getSettledFillResumeObserver(pool: object): SettledFillResumeObserver | undefined {
  return registrations.get(pool)?.observer
}

/** Observability must never alter transaction or retry semantics. */
export function observeSettledFillResume(observer: SettledFillResumeObserver | undefined,
  stage: SettledFillResumeStage, disposition: SettledFillResumeDisposition): void {
  try { observer?.(stage, disposition) } catch { /* Optional observation cannot affect the operation. */ }
}
