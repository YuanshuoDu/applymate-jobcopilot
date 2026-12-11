export type ReviewedSubmissionStartAck = Readonly<{ status: "started" | "not_started" | "uncertain"; attemptToken: string }>;
export type ApplicationSubmissionRouteStage =
  | "start_fence_ready" | "start_fence_stopped" | "start_fence_inactive" | "start_fence_uncertain" | "start_fence_threw"
  | "continuation_started" | "continuation_acknowledged" | "continuation_uncertain" | "fence_released";

const ROUTE_CONTINUATION_ACK_TIMEOUT_MS = 8_000;
const MAX_STAGE_OBSERVATIONS = 8;
let stageObservationCount = 0;

/** Fixed test-only stages; logging failure must never affect the submit fence. */
export function observeApplicationSubmissionRouteStage(stage: ApplicationSubmissionRouteStage): void {
  if (process.env.APPLICATION_TASK_FULL_LOOP_STAGE_OBSERVER_TEST !== "true" || stageObservationCount >= MAX_STAGE_OBSERVATIONS) return;
  stageObservationCount += 1;
  try { process.stdout.write(`APPLICATION_SUBMISSION_ROUTE_STAGE ${stage}\n`); } catch { /* Diagnostics cannot change the route. */ }
}

export async function waitForSubmissionAcknowledgement<T>(start: (signal: AbortSignal) => Promise<T>, stop: AbortSignal): Promise<T> {
  const deadline = new AbortController();
  const signal = AbortSignal.any([stop, deadline.signal]);
  const timeout = setTimeout(() => deadline.abort(new Error("Submission route acknowledgement timed out.")), ROUTE_CONTINUATION_ACK_TIMEOUT_MS);
  timeout.unref?.();
  let onAbort: (() => void) | null = null;
  try {
    signal.throwIfAborted();
    const interrupted = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error("Submission continuation was interrupted."));
      signal.addEventListener("abort", onAbort, { once: true });
    });
    const acknowledged = await Promise.race([interrupted, Promise.resolve().then(() => {
      signal.throwIfAborted();
      return start(signal);
    })]);
    signal.throwIfAborted();
    return acknowledged;
  } finally {
    clearTimeout(timeout);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

export function isReviewedSubmissionStartAck(value: unknown, attemptToken: string): value is ReviewedSubmissionStartAck {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return Object.keys(record).length === 2 && Object.hasOwn(record, "status") && Object.hasOwn(record, "attemptToken")
    && typeof record.status === "string" && ["started", "not_started", "uncertain"].includes(record.status)
    && attemptToken.length > 0 && attemptToken.length <= 64 && typeof record.attemptToken === "string" && record.attemptToken.length <= 64 && record.attemptToken === attemptToken;
}
