export const OUTPUT_BUDGET_CLASSIFICATION_VERSION = 1 as const
export type WorkerOutputBudgetDisposition = "configured_zero_limit" | "settled_exhausted" | "active_reservation_hold"
type UsageBridgeFetch = typeof fetch
export type WorkerUsageBridgeOptions = {
  endpointUrl?: string
  secret?: string
  fetch?: UsageBridgeFetch
  timeoutMs?: number
  /** Opt in to the authorize-only, versioned output-budget denial metadata. */
  outputBudgetClassificationVersion?: typeof OUTPUT_BUDGET_CLASSIFICATION_VERSION
}

const trustedWorkerBudgetDenials = new WeakSet<object>()

export function isTrustedWorkerBudgetDenial(value: unknown): boolean {
  return value !== null && typeof value === "object" && trustedWorkerBudgetDenials.has(value)
}

export function carryTrustedWorkerBudgetDenial<T extends object>(source: unknown, target: T): T {
  if (isTrustedWorkerBudgetDenial(source)) trustedWorkerBudgetDenials.add(target)
  return target
}

export class UsageBridgeError extends Error {
  constructor(
    readonly code: string,
    message = code,
    readonly retryable = false,
    readonly outputBudgetDisposition?: WorkerOutputBudgetDisposition,
  ) {
    super(message)
    this.name = "UsageBridgeError"
  }
}

const rootSettingsConflictFields = [
  "userId", "sessionId", "turnId", "stepId", "leaseOwnerId", "leaseVersion", "provider", "model", "modelSettingsVersion",
] as const
type RootSettingsConflictIdentity = Record<Exclude<typeof rootSettingsConflictFields[number], "leaseVersion">, string>
  & { readonly leaseVersion: number }
const rejectedRootSettingsAuthorizations = new WeakMap<UsageBridgeError, readonly unknown[]>()

export function matchesRejectedRootSettingsAuthorize(value: unknown, identity: RootSettingsConflictIdentity): boolean {
  if (!(value instanceof UsageBridgeError)) return false
  const rejected = rejectedRootSettingsAuthorizations.get(value)
  return rejected !== undefined && rootSettingsConflictFields.every((field, index) => rejected[index] === identity[field])
}

function recordRejectedRootSettingsAuthorize(error: UsageBridgeError, input: unknown): void {
  if (!input || typeof input !== "object" || Array.isArray(input)) return
  const row = input as Record<string, unknown>
  if (row.startProtocolVersion !== 1 || row.featureKey !== "autoApply" || row.attemptId !== "route-1"
    || Object.hasOwn(row, "executionOwner") || typeof row.modelSettingsVersion !== "string") return
  rejectedRootSettingsAuthorizations.set(error, rootSettingsConflictFields.map(field => row[field]))
}

function safeCode(value: unknown, fallback: string): string {
  return typeof value === "string" && /^[a-z0-9_.-]{1,64}$/i.test(value) ? value : fallback
}

export async function postWorkerUsageRequest(
  endpoint: string,
  secret: string,
  body: unknown,
  fetcher: UsageBridgeFetch,
  timeoutMs: number,
  outputBudgetClassificationVersion?: typeof OUTPUT_BUDGET_CLASSIFICATION_VERSION,
): Promise<Record<string, unknown>> {
  let response: Response
  try {
    response = await fetcher(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", "x-agent-worker-secret": secret },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch {
    throw new UsageBridgeError("usage_broker_unavailable", undefined, true)
  }
  const payload = await response.json().catch(() => null) as unknown
  if (!response.ok) {
    const row = payload && typeof payload === "object" && !Array.isArray(payload) ? payload as Record<string, unknown> : {}
    const transient = response.status >= 500
    const code = transient ? "usage_broker_unavailable" : safeCode(row.code, "usage_denied")
    const disposition = !transient && response.status === 429 &&
      outputBudgetClassificationVersion === OUTPUT_BUDGET_CLASSIFICATION_VERSION &&
      code === "output_budget_exhausted" &&
      row.outputBudgetClassificationVersion === OUTPUT_BUDGET_CLASSIFICATION_VERSION &&
      (row.outputBudgetDisposition === "configured_zero_limit" ||
        row.outputBudgetDisposition === "settled_exhausted" ||
        row.outputBudgetDisposition === "active_reservation_hold")
      ? row.outputBudgetDisposition
      : undefined
    const error = new UsageBridgeError(code, undefined, transient, disposition)
    const request = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {}
    if (request.operation === "authorize" && response.status === 429 && row.code === "output_budget_exhausted") {
      trustedWorkerBudgetDenials.add(error)
    }
    if (request.operation === "authorize" && response.status === 409 && code === "model_settings_version_conflict"
      && row.error === code && Object.keys(row).length === 2) {
      recordRejectedRootSettingsAuthorize(error, request.input)
    }
    throw error
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new UsageBridgeError("usage_broker_unavailable")
  return payload as Record<string, unknown>
}