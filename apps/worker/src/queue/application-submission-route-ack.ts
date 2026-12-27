import type { Page, Request } from "playwright-core";

export type ReviewedSubmissionStartAck = Readonly<{ status: "started" | "not_started" | "uncertain"; attemptToken: string }>;
export type ApplicationSubmissionRouteStage =
  | "start_fence_ready" | "start_fence_stopped" | "start_fence_inactive" | "start_fence_uncertain" | "start_fence_threw"
  | "continuation_started" | "continuation_acknowledged" | "continuation_uncertain" | "fence_released"
  | "request_failed_aborted" | "request_failed_connection_refused" | "request_failed_connection_reset"
  | "request_failed_connection_closed" | "request_failed_connection_aborted" | "request_failed_connection_failed"
  | "request_failed_connection_timed_out" | "request_failed_timed_out" | "request_failed_network_changed"
  | "request_failed_internet_disconnected" | "request_failed_address_unreachable" | "request_failed_socket"
  | "request_failed_empty_response" | "request_failed_name_resolution" | "request_failed_proxy"
  | "request_failed_tls" | "request_failed_blocked"
  | "request_failed_generic" | "request_failed_network" | "request_failed_unknown" | "request_failed_other";

const ROUTE_CONTINUATION_ACK_TIMEOUT_MS = 8_000;
const MAX_STAGE_OBSERVATIONS = 8;
let stageObservationCount = 0;

/** Fixed test-only stages; logging failure must never affect the submit fence. */
export function observeApplicationSubmissionRouteStage(stage: ApplicationSubmissionRouteStage): void {
  if (process.env.APPLICATION_TASK_FULL_LOOP_STAGE_OBSERVER_TEST !== "true" || stageObservationCount >= MAX_STAGE_OBSERVATIONS) return;
  stageObservationCount += 1;
  try { process.stdout.write(`APPLICATION_SUBMISSION_ROUTE_STAGE ${stage}\n`); } catch { /* Diagnostics cannot change the route. */ }
}

/** Observe only the exact continued request; failures are reduced to a fixed category. */
export function observeSubmissionRequestFailure(
  page: Page,
  target: Request,
  observe: (stage: ApplicationSubmissionRouteStage) => void = observeApplicationSubmissionRouteStage,
): void {
  if (process.env.APPLICATION_TASK_FULL_LOOP_STAGE_OBSERVER_TEST !== "true") return;
  let active = true;
  const cleanup = () => {
    if (!active) return;
    active = false;
    try { page.off("requestfailed", onFailed); } catch { /* Diagnostics cannot affect the request. */ }
    try { page.off("close", cleanup); } catch { /* Diagnostics cannot affect the request. */ }
  };
  const onFailed = (request: Request) => {
    if (request !== target) return;
    try { observe(requestFailureStage(request.failure()?.errorText)); } catch { /* Diagnostics cannot affect the request. */ }
    cleanup();
  };
  try {
    page.on("requestfailed", onFailed);
    page.once("close", cleanup);
  } catch { cleanup(); }
}

function requestFailureStage(errorText: string | null | undefined): ApplicationSubmissionRouteStage {
  if (!errorText) return "request_failed_unknown";
  if (errorText === "net::ERR_ABORTED") return "request_failed_aborted";
  if (errorText === "net::ERR_FAILED") return "request_failed_generic";
  if (errorText === "net::ERR_CONNECTION_REFUSED") return "request_failed_connection_refused";
  if (errorText === "net::ERR_CONNECTION_RESET") return "request_failed_connection_reset";
  if (errorText === "net::ERR_CONNECTION_CLOSED") return "request_failed_connection_closed";
  if (errorText === "net::ERR_CONNECTION_ABORTED") return "request_failed_connection_aborted";
  if (errorText === "net::ERR_CONNECTION_FAILED") return "request_failed_connection_failed";
  if (errorText === "net::ERR_CONNECTION_TIMED_OUT") return "request_failed_connection_timed_out";
  if (errorText === "net::ERR_TIMED_OUT") return "request_failed_timed_out";
  if (errorText === "net::ERR_NETWORK_CHANGED") return "request_failed_network_changed";
  if (errorText === "net::ERR_INTERNET_DISCONNECTED") return "request_failed_internet_disconnected";
  if (errorText === "net::ERR_ADDRESS_UNREACHABLE") return "request_failed_address_unreachable";
  if (errorText === "net::ERR_SOCKET_NOT_CONNECTED" || errorText === "net::ERR_SOCKET_IS_NOT_CONNECTED") return "request_failed_socket";
  if (errorText === "net::ERR_EMPTY_RESPONSE") return "request_failed_empty_response";
  if (errorText.startsWith("net::ERR_NAME") || errorText.startsWith("net::ERR_DNS")) return "request_failed_name_resolution";
  if (errorText.startsWith("net::ERR_PROXY") || errorText.startsWith("net::ERR_TUNNEL")) return "request_failed_proxy";
  if (errorText.startsWith("net::ERR_CERT") || errorText.startsWith("net::ERR_SSL")) return "request_failed_tls";
  if (errorText.startsWith("net::ERR_BLOCKED") || errorText === "net::ERR_NETWORK_ACCESS_DENIED") return "request_failed_blocked";
  if (errorText.startsWith("net::ERR_CONNECTION")) return "request_failed_connection_reset";
  if (errorText.startsWith("net::ERR_")) return "request_failed_network";
  return "request_failed_other";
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
