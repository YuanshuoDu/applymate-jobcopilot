import { describe, expect, it, vi } from "vitest"
import { carryTrustedWorkerBudgetDenial, createWorkerUsageAuthorizer, isTrustedWorkerBudgetDenial, UsageBridgeError } from "./ai-usage-bridge.js"

import { matchesRejectedRootSettingsAuthorize, postWorkerUsageRequest } from "./ai-usage-bridge-http.js"

const input = {
  userId: "user-1", sessionId: "session-1", turnId: "turn-1", stepId: "step-1", leaseOwnerId: "worker-1", leaseVersion: 2,
  featureKey: "agent", provider: "minimax", model: "MiniMax-M3",
}

function response(value: unknown, status: number): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } })
}

async function capture(promise: Promise<unknown>): Promise<unknown> {
  try { await promise } catch (error: unknown) { return error }
  throw new Error("Expected usage authorization to fail")
}

describe("Worker usage bridge budget-denial provenance", () => {
  it("marks an actual legacy authorize 429 with the exact broker code and carries only by reference", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(response({ code: "output_budget_exhausted" }, 429))
    const authorize = createWorkerUsageAuthorizer({ endpointUrl: "https://applymate.example/usage", secret: "secret", fetch: fetcher })
    const denial = await capture(authorize(input))

    expect(denial).toBeInstanceOf(UsageBridgeError)
    expect(denial).toMatchObject({ code: "output_budget_exhausted", outputBudgetDisposition: undefined })
    expect(isTrustedWorkerBudgetDenial(denial)).toBe(true)
    const envelope = { status: "failed" }
    expect(carryTrustedWorkerBudgetDenial(denial, envelope)).toBe(envelope)
    expect(isTrustedWorkerBudgetDenial(envelope)).toBe(true)
    expect(isTrustedWorkerBudgetDenial({ ...envelope })).toBe(false)
    expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toMatchObject({ operation: "authorize" })
  })

  it.each([
    { status: 403, code: "output_budget_exhausted" },
    { status: 429, code: "usage_denied" },
    { status: 429, code: "output_budget_exhausted_extra" },
  ])("does not mark nonmatching response status/code $status/$code", async ({ status, code }) => {
    const fetcher = vi.fn().mockResolvedValueOnce(response({ code }, status))
    const authorize = createWorkerUsageAuthorizer({ endpointUrl: "https://applymate.example/usage", secret: "secret", fetch: fetcher })
    expect(isTrustedWorkerBudgetDenial(await capture(authorize(input)))).toBe(false)
  })

  it("does not mark the same broker response when the HTTP operation is release", async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(response({ status: "authorized", operationId: "usage-1", startProtocolVersion: 1, outputReservationRequired: false, maxOutputTokens: null }, 200))
      .mockResolvedValueOnce(response({ code: "output_budget_exhausted" }, 429))
    const authorize = createWorkerUsageAuthorizer({ endpointUrl: "https://applymate.example/usage", secret: "secret", fetch: fetcher })
    const reservation = await authorize(input)
    const denial = await capture(Promise.resolve(reservation.release?.()))

    expect(isTrustedWorkerBudgetDenial(denial)).toBe(false)
    expect(fetcher.mock.calls.map(call => JSON.parse(String(call[1]?.body)).operation)).toEqual(["authorize", "release"])
  })

  it("does not trust a provider-shaped error or a copied code", () => {
    const providerError = Object.assign(new Error("provider error"), { code: "output_budget_exhausted" })
    expect(isTrustedWorkerBudgetDenial(providerError)).toBe(false)
    expect(isTrustedWorkerBudgetDenial(new UsageBridgeError("output_budget_exhausted"))).toBe(false)
    const unrelated = { code: "output_budget_exhausted" }
    expect(carryTrustedWorkerBudgetDenial(providerError, unrelated)).toBe(unrelated)
    expect(isTrustedWorkerBudgetDenial(unrelated)).toBe(false)
  })
})

describe("Root settings conflict provenance", () => {
  const request = { ...input, featureKey: "autoApply", attemptId: "route-1", modelSettingsVersion: "739" }

  it("binds a true authorize 409 to its exact Step, lease, route and settings version", async () => {
    const code = "model_settings_version_conflict"
    const fetch = vi.fn().mockResolvedValue(response({ error: code, code }, 409))
    const authorize = createWorkerUsageAuthorizer({ endpointUrl: "https://applymate.example/usage", secret: "fixture", fetch })
    const error = await capture(authorize(request))

    expect(matchesRejectedRootSettingsAuthorize(error, request)).toBe(true)
    expect(matchesRejectedRootSettingsAuthorize(error, { ...request, leaseVersion: request.leaseVersion + 1 })).toBe(false)
    expect(matchesRejectedRootSettingsAuthorize(error, { ...request, stepId: "other-step" })).toBe(false)
    expect(matchesRejectedRootSettingsAuthorize(error, { ...request, modelSettingsVersion: "740" })).toBe(false)
    expect(matchesRejectedRootSettingsAuthorize(error, { ...request, provider: "anthropic" })).toBe(false)
    expect(matchesRejectedRootSettingsAuthorize(new UsageBridgeError("model_settings_version_conflict"), request)).toBe(false)
    expect(fetch).toHaveBeenCalledOnce()
  })

  it.each([
    { operation: "start", status: 409, code: "model_settings_version_conflict" },
    { operation: "authorize", status: 403, code: "model_settings_version_conflict" },
    { operation: "authorize", status: 409, code: "usage_model_settings_unconfirmed" },
    { operation: "authorize", status: 409, code: "unknown_ignore" },
  ])("cannot establish recovery from $operation/$status/$code", async ({ operation, status, code }) => {
    const fetch = vi.fn().mockResolvedValue(response({ error: code, code }, status))
    const error = await capture(postWorkerUsageRequest("https://applymate.example/usage", "fixture", {
      operation, input: { ...request, startProtocolVersion: 1 },
    }, fetch, 1000))
    expect(matchesRejectedRootSettingsAuthorize(error, request)).toBe(false)
  })

  it("keeps an ambiguous 409 with grant data outside the recovery contract", async () => {
    const code = "model_settings_version_conflict"
    const fetch = vi.fn().mockResolvedValue(response({ error: code, code, operationId: "unexpected-grant" }, 409))
    const authorize = createWorkerUsageAuthorizer({ endpointUrl: "https://applymate.example/usage", secret: "fixture", fetch })
    const error = await capture(authorize(request))
    expect(error).toMatchObject({ code })
    expect(matchesRejectedRootSettingsAuthorize(error, request)).toBe(false)
  })
})
