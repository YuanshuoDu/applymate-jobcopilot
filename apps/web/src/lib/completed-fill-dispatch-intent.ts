export const LEGACY_SUBMIT_DISPATCH_TOPIC = "application.submit.dispatch" as const
export const COMPLETED_FILL_DISPATCH_TOPIC = "application.completed-fill.dispatch.v1" as const

export type SubmitDispatchTopic = typeof LEGACY_SUBMIT_DISPATCH_TOPIC | typeof COMPLETED_FILL_DISPATCH_TOPIC

/** Server-side opt-in only; proof mode is returned by the fenced material reader. */
export function selectSubmitDispatchTopic(proofMode: unknown): SubmitDispatchTopic {
  return process.env.APPLYMATE_COMPLETED_FILL_PRIVATE_DISPATCH === "true" && proofMode === "reviewed"
    ? COMPLETED_FILL_DISPATCH_TOPIC
    : LEGACY_SUBMIT_DISPATCH_TOPIC
}

export function isSubmitDispatchTopic(value: unknown): value is SubmitDispatchTopic {
  return value === LEGACY_SUBMIT_DISPATCH_TOPIC || value === COMPLETED_FILL_DISPATCH_TOPIC
}
