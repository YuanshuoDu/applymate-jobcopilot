import { beforeEach, describe, expect, it, vi } from "vitest"
import { POST } from "./route"
import { UsageBrokerError } from "@/lib/agent/control-plane/usage-broker"

const mocks = vi.hoisted(() => ({
  admitWorkerAiUsage: vi.fn(), startAiUsage: vi.fn(), settleAiUsage: vi.fn(), resolveAiAccess: vi.fn(),
}))

vi.mock("@/lib/db", () => ({ db: {} }))
vi.mock("@/lib/entitlements", () => ({ resolveAiAccess: mocks.resolveAiAccess }))
vi.mock("@/lib/agent/control-plane/usage-broker", () => ({
  admitWorkerAiUsage: mocks.admitWorkerAiUsage, startAiUsage: mocks.startAiUsage, settleAiUsage: mocks.settleAiUsage,
  OUTPUT_BUDGET_CLASSIFICATION_VERSION: 1,
  UsageBrokerError: class UsageBrokerError extends Error {
    constructor(readonly code: string, readonly status: number, message = code,
      readonly outputBudgetDisposition?: "configured_zero_limit" | "settled_exhausted" | "active_reservation_hold") { super(message) }
  },
}))

const admission = {
  userId: "user-1", sessionId: "session-1", turnId: "turn-1", stepId: "step-1", leaseOwnerId: "worker-1", leaseVersion: 3,
  featureKey: "agent", provider: "minimax", model: "MiniMax-M3", attemptId: "attempt-1", startProtocolVersion: 1,
}

describe("internal agent runtime usage route", () => {
  beforeEach(() => {
    Object.values(mocks).forEach(mock => mock.mockReset())
    vi.stubEnv("AGENT_WORKER_SECRET", "secret")
    mocks.resolveAiAccess.mockResolvedValue("allowed")
    mocks.admitWorkerAiUsage.mockResolvedValue({ operationId: "agent-usage-1", startProtocolVersion: 1, outputReservationRequired: true, maxOutputTokens: 128 })
    mocks.startAiUsage.mockResolvedValue({ startProtocolVersion: 1, outputReservationRequired: true, maxOutputTokens: 128 })
  })

  it("normalizes fitted authorize and start to the canonical ledger protocol with the original ceiling", async () => {
    const request = (operation: string, input: unknown) => new Request("http://localhost", { method: "POST",
      headers: { "x-agent-worker-secret": "secret", "content-type": "application/json" }, body: JSON.stringify({ operation, input }) }) as never
    const fitted = { ...admission, featureKey: "autoApply", attemptId: "route-1", requestedOutputTokens: 1407, startProtocolVersion: 2 }
    const grant = { startProtocolVersion: 2, outputReservationRequired: true, maxOutputTokens: 704 }
    mocks.admitWorkerAiUsage.mockResolvedValue({ ...grant, operationId: "agent-usage-fitted", modelSettingsVersion: "739" })
    mocks.startAiUsage.mockResolvedValue(grant)

    const authorized = await POST(request("authorize", { ...fitted, modelSettingsVersion: "739" }))
    await expect(authorized.json()).resolves.toMatchObject({ status: "authorized", ...grant, modelSettingsVersion: "739" })
    expect(mocks.admitWorkerAiUsage).toHaveBeenCalledWith(expect.anything(), { ...fitted, modelSettingsVersion: "739", startProtocolVersion: 1, fittedOutput: true })
    const started = await POST(request("start", { ...fitted, operationId: "agent-usage-fitted" }))
    await expect(started.json()).resolves.toEqual({ status: "started", ...grant })
    expect(mocks.startAiUsage).toHaveBeenCalledWith(expect.anything(), { ...fitted, operationId: "agent-usage-fitted", startProtocolVersion: 1, fittedOutput: true })
  })

  it("admits fitted wire only for the exact root authorize or start request", async () => {
    const fitted = { ...admission, featureKey: "autoApply", attemptId: "route-1", requestedOutputTokens: 1407, startProtocolVersion: 2 }
    const request = (operation: string, input: unknown) => new Request("http://localhost", { method: "POST",
      headers: { "x-agent-worker-secret": "secret", "content-type": "application/json" }, body: JSON.stringify({ operation, input }) }) as never
    expect((await POST(request("authorize", fitted))).status).toBe(400)
    expect((await POST(request("authorize", { ...fitted, modelSettingsVersion: "739", requestedOutputTokens: 0 }))).status).toBe(400)
    expect((await POST(request("start", { ...fitted, requestedOutputTokens: undefined, operationId: "agent-usage-fitted" }))).status).toBe(400)
    expect((await POST(request("release", fitted))).status).toBe(400)
    expect((await POST(request("settle", fitted))).status).toBe(400)
    expect(mocks.resolveAiAccess).not.toHaveBeenCalled()
    expect(mocks.admitWorkerAiUsage).not.toHaveBeenCalled()
    expect(mocks.startAiUsage).not.toHaveBeenCalled()
    expect(mocks.settleAiUsage).not.toHaveBeenCalled()
  })

  it("authenticates the Worker and sends only the usage identity to locked admission", async () => {
    const response = await POST(new Request("http://localhost/api/internal/agent-runtime/usage", {
      method: "POST", headers: { "x-agent-worker-secret": "secret", "content-type": "application/json" },
      body: JSON.stringify({ operation: "authorize", input: { ...admission, fittedOutput: true, credentialSource: "user", route: "agent",
        taskType: "scheduled_application_prepare", role: "prepare", modelProfileSnapshot: { model: "other-model" } } }),
    }) as never)
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ status: "authorized", operationId: "agent-usage-1", startProtocolVersion: 1, outputReservationRequired: true, maxOutputTokens: 128 })
    expect(mocks.admitWorkerAiUsage).toHaveBeenCalledWith(expect.anything(), admission)
  })

  it("passes the settings version on authorize and echoes only the broker's verified result", async () => {
    const input = { ...admission, modelSettingsVersion: "739" }
    const result = { operationId: "agent-usage-1", startProtocolVersion: 1, outputReservationRequired: true, maxOutputTokens: 128 }
    mocks.admitWorkerAiUsage.mockResolvedValueOnce({ ...result, modelSettingsVersion: "739" }).mockResolvedValueOnce(result)
    const request = () => new Request("http://localhost", { method: "POST",
      headers: { "x-agent-worker-secret": "secret", "content-type": "application/json" },
      body: JSON.stringify({ operation: "authorize", input }) }) as never
    await expect((await POST(request())).json()).resolves.toEqual({ status: "authorized", ...result, modelSettingsVersion: "739" })
    expect(mocks.admitWorkerAiUsage).toHaveBeenCalledWith(expect.anything(), input)
    await expect((await POST(request())).json()).resolves.toEqual({ status: "authorized", ...result })
  })

  it.each([
    { operation: "authorize", modelSettingsVersion: 739 },
    { operation: "authorize", modelSettingsVersion: "00739" },
    { operation: "start", modelSettingsVersion: "739" },
    { operation: "release", modelSettingsVersion: "739" },
    { operation: "settle", modelSettingsVersion: "739" },
  ])("rejects malformed or out-of-operation settings proofs on $operation", async ({ operation, modelSettingsVersion }) => {
    const response = await POST(new Request("http://localhost", { method: "POST",
      headers: { "x-agent-worker-secret": "secret", "content-type": "application/json" },
      body: JSON.stringify({ operation, input: { ...admission, modelSettingsVersion } }) }) as never)
    expect(response.status).toBe(400)
    expect(mocks.admitWorkerAiUsage).not.toHaveBeenCalled()
    expect(mocks.startAiUsage).not.toHaveBeenCalled()
    expect(mocks.settleAiUsage).not.toHaveBeenCalled()
  })

  it("echoes an explicitly negotiated output-budget classification version on success", async () => {
    const input = { ...admission, outputBudgetClassificationVersion: 1 }
    const response = await POST(new Request("http://localhost/api/internal/agent-runtime/usage", {
      method: "POST", headers: { "x-agent-worker-secret": "secret", "content-type": "application/json" },
      body: JSON.stringify({ operation: "authorize", input }),
    }) as never)
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ status: "authorized", operationId: "agent-usage-1", startProtocolVersion: 1,
      outputReservationRequired: true, maxOutputTokens: 128, outputBudgetClassificationVersion: 1 })
    expect(mocks.admitWorkerAiUsage).toHaveBeenCalledWith(expect.anything(), input)
  })

  it("keeps legacy 429 bodies unchanged and adds classification only for a negotiated request", async () => {
    mocks.admitWorkerAiUsage.mockRejectedValue(new UsageBrokerError(
      "output_budget_exhausted", 429, "output_budget_exhausted", "active_reservation_hold",
    ))
    const request = (input: unknown) => new Request("http://localhost/api/internal/agent-runtime/usage", {
      method: "POST", headers: { "x-agent-worker-secret": "secret", "content-type": "application/json" },
      body: JSON.stringify({ operation: "authorize", input }),
    }) as never

    const legacy = await POST(request(admission))
    expect(legacy.status).toBe(429)
    await expect(legacy.json()).resolves.toEqual({ error: "output_budget_exhausted", code: "output_budget_exhausted" })

    const negotiated = await POST(request({ ...admission, outputBudgetClassificationVersion: 1 }))
    expect(negotiated.status).toBe(429)
    await expect(negotiated.json()).resolves.toEqual({ error: "output_budget_exhausted", code: "output_budget_exhausted",
      outputBudgetClassificationVersion: 1, outputBudgetDisposition: "active_reservation_hold" })
  })

  it("returns the configured-zero classification only on negotiated exhaustion", async () => {
    mocks.admitWorkerAiUsage.mockRejectedValue(new UsageBrokerError(
      "output_budget_exhausted", 429, "output_budget_exhausted", "configured_zero_limit",
    ))
    const response = await POST(new Request("http://localhost/api/internal/agent-runtime/usage", {
      method: "POST", headers: { "x-agent-worker-secret": "secret", "content-type": "application/json" },
      body: JSON.stringify({ operation: "authorize", input: { ...admission, outputBudgetClassificationVersion: 1 } }),
    }) as never)
    expect(response.status).toBe(429)
    await expect(response.json()).resolves.toEqual({ error: "output_budget_exhausted", code: "output_budget_exhausted",
      outputBudgetClassificationVersion: 1, outputBudgetDisposition: "configured_zero_limit" })
  })

  it("rejects unsupported classification versions and their use outside authorization", async () => {
    const request = (body: unknown) => new Request("http://localhost", {
      method: "POST", headers: { "x-agent-worker-secret": "secret", "content-type": "application/json" },
      body: JSON.stringify(body),
    }) as never
    expect((await POST(request({ operation: "authorize", input: { ...admission, outputBudgetClassificationVersion: 2 } }))).status).toBe(400)
    expect((await POST(request({ operation: "release", input: { ...admission, outputBudgetClassificationVersion: 1 } }))).status).toBe(400)
    expect((await POST(request({ operation: "start", input: { ...admission, operationId: "agent-usage-1", outputBudgetClassificationVersion: 1 } }))).status).toBe(400)
    expect(mocks.admitWorkerAiUsage).not.toHaveBeenCalled()
    expect(mocks.startAiUsage).not.toHaveBeenCalled()
    expect(mocks.settleAiUsage).not.toHaveBeenCalled()
  })

  it("fails closed for missing secret, exhausted credits, or an untrusted model", async () => {
    const request = (headers: Record<string, string>, body = { operation: "authorize", input: admission }) => new Request("http://localhost", { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) }) as never
    expect((await POST(request({}))).status).toBe(401)
    mocks.resolveAiAccess.mockResolvedValue("exhausted")
    expect((await POST(request({ "x-agent-worker-secret": "secret" }))).status).toBe(429)
    expect(mocks.admitWorkerAiUsage).not.toHaveBeenCalled()
    mocks.resolveAiAccess.mockResolvedValue("allowed")
    mocks.admitWorkerAiUsage.mockRejectedValue(new UsageBrokerError("model_not_authorized", 403))
    const response = await POST(request({ "x-agent-worker-secret": "secret" }))
    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual({ error: "model_not_authorized", code: "model_not_authorized" })
  })

  it("accepts a child Task owner envelope and rejects mixed owner identity", async () => {
    const { leaseOwnerId: _leaseOwnerId, leaseVersion: _leaseVersion, ...common } = admission
    const child = {
      ...common,
      executionOwner: { kind: "task", taskId: "child-1", rootTaskId: "root-1", ownerId: "child-worker", attemptCount: 2 },
    }
    const request = (input: unknown) => new Request("http://localhost", { method: "POST", headers: { "x-agent-worker-secret": "secret", "content-type": "application/json" }, body: JSON.stringify({ operation: "authorize", input }) }) as never
    expect((await POST(request(child))).status).toBe(200)
    expect(mocks.admitWorkerAiUsage).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ executionOwner: child.executionOwner }))
    expect((await POST(request({ ...admission, executionOwner: child.executionOwner }))).status).toBe(400)
  })

  it("settles through the same authenticated endpoint without rechecking model configuration", async () => {
    const response = await POST(new Request("http://localhost", {
      method: "POST", headers: { "x-agent-worker-secret": "secret", "content-type": "application/json" },
      body: JSON.stringify({ operation: "settle", input: { operationId: "agent-usage-1", userId: "user-1", provider: "minimax", model: "MiniMax-M3", status: "error", inputTokens: 2, outputTokens: 0, estimatedCostUsd: 0, errorCode: "provider_error" } }),
    }) as never)
    expect(response.status).toBe(200)
    expect(mocks.settleAiUsage).toHaveBeenCalledOnce()
    expect(mocks.admitWorkerAiUsage).not.toHaveBeenCalled()
  })

  it("preserves unknown usage dimensions as null instead of coercing them to zero", async () => {
    const input = { operationId: "agent-usage-1", userId: "user-1", provider: "minimax", model: "MiniMax-M3", status: "error", inputTokens: null, outputTokens: null, estimatedCostUsd: null }
    const response = await POST(new Request("http://localhost", {
      method: "POST", headers: { "x-agent-worker-secret": "secret", "content-type": "application/json" },
      body: JSON.stringify({ operation: "settle", input }),
    }) as never)
    expect(response.status).toBe(200)
    expect(mocks.settleAiUsage).toHaveBeenCalledWith(expect.anything(), input)
  })

  it("claims provider start with the same worker secret and returns the admitted cap", async () => {
    const startInput = { ...admission, operationId: "agent-usage-1" }
    const response = await POST(new Request("http://localhost", {
      method: "POST", headers: { "x-agent-worker-secret": "secret", "content-type": "application/json" },
      body: JSON.stringify({ operation: "start", input: startInput }),
    }) as never)
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ status: "started", startProtocolVersion: 1, outputReservationRequired: true, maxOutputTokens: 128 })
    expect(mocks.startAiUsage).toHaveBeenCalledWith(expect.anything(), startInput)
    expect(mocks.admitWorkerAiUsage).not.toHaveBeenCalled()
  })

  it("rejects a start request without the original owner fence", async () => {
    const response = await POST(new Request("http://localhost", {
      method: "POST", headers: { "x-agent-worker-secret": "secret", "content-type": "application/json" },
      body: JSON.stringify({ operation: "start", input: { operationId: "agent-usage-1", userId: admission.userId, provider: admission.provider, model: admission.model, startProtocolVersion: 1 } }),
    }) as never)
    expect(response.status).toBe(400)
    expect(mocks.startAiUsage).not.toHaveBeenCalled()
  })

  it("releases a deterministic pre-provider route reservation through the authenticated endpoint", async () => {
    const response = await POST(new Request("http://localhost", {
      method: "POST", headers: { "x-agent-worker-secret": "secret", "content-type": "application/json" },
      body: JSON.stringify({ operation: "release", input: admission }),
    }) as never)
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ status: "released" })
    expect(mocks.settleAiUsage).toHaveBeenCalledWith(expect.anything(), { ...admission, status: "released" })
    expect(mocks.admitWorkerAiUsage).not.toHaveBeenCalled()
  })
})
