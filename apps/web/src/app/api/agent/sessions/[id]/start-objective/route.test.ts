import { beforeEach, describe, expect, it, vi } from "vitest"
import { schemaVersion } from "@jobcopilot/agent-protocol"
import { taskRecoveryAccountScope } from "@/lib/agent/control-plane/commands/objective-start-attempt-read-model"

const mocks = vi.hoisted(() => {
  class MockAgentCommandError extends Error {
    constructor(readonly code: string, message: string, readonly status: number, readonly details: Record<string, unknown> = {}) {
      super(message)
    }
  }
  return { requireAuth: vi.fn(), start: vi.fn(), resumeFindMany: vi.fn(), MockAgentCommandError }
})

vi.mock("@/lib/api-helpers", () => ({
  err: (message: string, status = 400) => Response.json({ error: message }, { status }),
  requireAuth: mocks.requireAuth,
  isErrorResponse: (value: unknown) => value instanceof Response,
  ok: (data: unknown, status = 200) => Response.json(data, { status }),
}))

vi.mock("@/lib/db", () => ({ db: { resume: { findMany: mocks.resumeFindMany } } }))

vi.mock("@/lib/agent/control-plane/commands", () => ({
  AgentCommandError: mocks.MockAgentCommandError,
  ObjectiveStartCommandService: class { start = mocks.start },
}))

const params = { params: Promise.resolve({ id: "session_1" }) }
const context = [{ type: "text", text: "\nReference context stays exact.\n" }]
const validRequirements = {
  schemaVersion: "agent-harness.v2.objective-requirements.v1",
  requirements: [{ id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 3 } }],
}

function body(overrides: Record<string, unknown> = {}) {
  return { schemaVersion, clientMessageId: "start_1", objective: "  Find Dublin roles  ", content: context, ...overrides }
}

function request(value: unknown, key = "start_1", expectedScope?: string) {
  const headers: Record<string, string> = { "content-type": "application/json", "idempotency-key": key }
  if (expectedScope !== undefined) headers["X-Expected-Account-Scope"] = expectedScope
  return new Request("http://localhost/api/agent/sessions/session_1/start-objective", {
    method: "POST", headers, body: JSON.stringify(value),
  })
}

function rawRequest(raw: string) {
  return new Request("http://localhost/api/agent/sessions/session_1/start-objective", {
    method: "POST", headers: { "content-type": "application/json", "idempotency-key": "start_1" }, body: raw,
  })
}

describe("start-objective command API", () => {
  beforeEach(() => {
    vi.resetModules()
    mocks.requireAuth.mockReset()
    mocks.start.mockReset()
    mocks.resumeFindMany.mockReset()
    mocks.requireAuth.mockResolvedValue({ userId: "user_1" })
    mocks.resumeFindMany.mockResolvedValue([])
    mocks.start.mockResolvedValue({ inputId: "input_1", turnId: "turn_1", disposition: "started", sequence: "7" })
  })

  it("dispatches an authenticated user-only command with a distinct normalized objective and unchanged context", async () => {
    const { POST } = await import("./route")
    const response = await POST(request(body()) as never, params)

    expect(response.status).toBe(202)
    expect(response.headers.get("X-Account-Scope")).toBeNull()
    const responseWithoutAuthority = response.clone()
    await expect(response.json()).resolves.toMatchObject({ turnId: "turn_1", disposition: "started" })
    const responseBody = await responseWithoutAuthority.json()
    expect(responseBody).not.toHaveProperty("webOwnerAuthority")
    expect(responseBody).not.toHaveProperty("signature")
    expect(mocks.start).toHaveBeenCalledWith({
      sessionId: "session_1", userId: "user_1", clientMessageId: "start_1", source: "user",
      objective: "Find Dublin roles", content: context,
    })
  })

  it("accepts the authenticated scope on a recoverable start and rejects a mismatched account before admission", async () => {
    const { POST } = await import("./route")
    const scope = taskRecoveryAccountScope("user_1")
    const accepted = await POST(request(body(), "start_1", scope) as never, params)

    expect(accepted.status).toBe(202)
    expect(accepted.headers.get("X-Account-Scope")).toBe(scope)
    expect(accepted.headers.get("Cache-Control")).toBe("private, no-store")
    expect(mocks.start).toHaveBeenCalledOnce()

    mocks.start.mockClear()
    mocks.resumeFindMany.mockClear()
    const mismatch = await POST(request(body(), "start_2", "b".repeat(64)) as never, params)
    expect(mismatch.status).toBe(409)
    expect(mismatch.headers.get("X-Account-Scope")).toBe(scope)
    await expect(mismatch.json()).resolves.toEqual({ error: "Task recovery account scope changed" })
    expect(mocks.start).not.toHaveBeenCalled()
    expect(mocks.resumeFindMany).not.toHaveBeenCalled()
  })

  it("forwards valid v1 requirements and rejects malformed requirement blocks before service dispatch", async () => {
    const { POST } = await import("./route")
    const valid = await POST(request(body({ verificationRequirements: validRequirements })) as never, params)
    expect(valid.status).toBe(202)
    expect(mocks.start).toHaveBeenCalledWith(expect.objectContaining({
      source: "user", verificationRequirements: validRequirements,
    }))

    mocks.start.mockClear()
    const malformed = {
      ...validRequirements,
      requirements: [{ id: "candidate-count", check: { kind: "evidence_count_gte", minimum: 3 } }],
    }
    const invalid = await POST(request(body({ verificationRequirements: malformed })) as never, params)
    expect(invalid.status).toBe(422)
    expect(mocks.start).not.toHaveBeenCalled()

    const unknownV2 = await POST(request(body({ verificationRequirements: {
      schemaVersion: "agent-harness.v2.objective-requirements.v2",
      requirements: [{ id: "candidate-location", check: { kind: "candidate_location_aliases", locations: ["Dublin"] } }],
    } })) as never, params)
    expect(unknownV2.status).toBe(422)
    expect(mocks.start).not.toHaveBeenCalled()
  })

  it("preserves an explicitly present null requirements sentinel", async () => {
    const { POST } = await import("./route")
    const response = await POST(request(body({ verificationRequirements: null })) as never, params)
    expect(response.status).toBe(202)
    expect(mocks.start).toHaveBeenCalledWith(expect.objectContaining({ source: "user", verificationRequirements: null }))
    expect(mocks.start.mock.calls[0]?.[0]).not.toHaveProperty("verificationRequirements.requirements")
  })

  it("rejects location requirements while gated off and forwards canonical v2 after enablement", async () => {
    const locationRequirements = {
      schemaVersion: "agent-harness.v2.objective-requirements.v2",
      requirements: [{ id: "candidate-location", check: { kind: "candidate_location_in", locations: ["Dublin", " Berlin ", "dublin"] } }],
    }
    vi.stubEnv("AGENT_OBJECTIVE_LOCATION_VERIFICATION_ENABLED", "0")
    try {
      const { POST } = await import("./route")
      const disabled = await POST(request(body({ verificationRequirements: locationRequirements })) as never, params)
      expect(disabled.status).toBe(422)
      await expect(disabled.json()).resolves.toMatchObject({
        error: { code: "objective_location_verification_unavailable" },
      })
      expect(mocks.start).not.toHaveBeenCalled()

      vi.stubEnv("AGENT_OBJECTIVE_LOCATION_VERIFICATION_ENABLED", "1")
      const enabled = await POST(request(body({ verificationRequirements: locationRequirements })) as never, params)
      expect(enabled.status).toBe(202)
      expect(mocks.start).toHaveBeenCalledWith(expect.objectContaining({
        verificationRequirements: {
          schemaVersion: "agent-harness.v2.objective-requirements.v2",
          requirements: [{ id: "candidate-location", check: { kind: "candidate_location_in", locations: ["berlin", "dublin"] } }],
        },
      }))
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it("does not admit malformed request bytes to the command or model context", async () => {
    const { POST } = await import("./route")
    const response = await POST(rawRequest('{"clientMessageId":"start_1","verificationRequirements":"raw malformed bytes"') as never, params)

    expect(response.status).toBe(422)
    expect(mocks.start).not.toHaveBeenCalled()
  })

  it("rejects mismatched idempotency and all client authority fields before service dispatch", async () => {
    for (const [value, key] of [
      [body({ source: "automation" }), "start_1"],
      [body({ userId: "other" }), "start_1"],
      [body({ delivery: "steer" }), "start_1"],
      [body({ criteria: ["must pass"] }), "start_1"],
      [body({ expectedTurnId: "turn_1" }), "start_1"],
      [body({ webOwnerAuthority: "caller-token" }), "start_1"],
      [body({ signature: "caller-signature" }), "start_1"],
      [body(), "different"],
    ] as const) {
      const { POST } = await import("./route")
      expect((await POST(request(value, key) as never, params)).status).toBe(422)
    }
    expect(mocks.start).not.toHaveBeenCalled()
  })

  it("checks attachment ownership and maps typed Session state conflicts", async () => {
    const attachmentContent = [...context, { type: "attachment_ref", attachmentId: "resume_1", mediaType: "application/pdf" }]
    mocks.resumeFindMany.mockResolvedValueOnce([{ id: "resume_1" }])
    const { POST } = await import("./route")
    const accepted = await POST(request(body({ content: attachmentContent })) as never, params)
    expect(accepted.status).toBe(202)
    expect(mocks.start).toHaveBeenCalledWith(expect.objectContaining({ content: attachmentContent }))

    mocks.start.mockRejectedValueOnce(new mocks.MockAgentCommandError(
      "objective_start_state_conflict", "The Session must be running to start a new objective", 409, { status: "paused" },
    ))
    const conflict = await POST(request(body()) as never, params)
    expect(conflict.status).toBe(409)
    await expect(conflict.json()).resolves.toMatchObject({ error: { code: "objective_start_state_conflict", details: { status: "paused" } } })
  })

  it("maps missing Web signing configuration to a closed 503 without returning authority material", async () => {
    const { POST } = await import("./route")
    const { TurnDispatchAuthorityUnavailableError } = await import("@/lib/agent/control-plane/commands/turn-dispatch-authority")
    mocks.start.mockRejectedValueOnce(new TurnDispatchAuthorityUnavailableError())
    const response = await POST(request(body()) as never, params)
    expect(response.status).toBe(503)
    await expect(response.json()).resolves.toEqual({ error: "Objective dispatch authority is unavailable" })
  })

  it("rejects foreign attachments and unauthenticated calls without admission", async () => {
    const { POST } = await import("./route")
    const foreign = await POST(request(body({ content: [...context, { type: "attachment_ref", attachmentId: "foreign", mediaType: "application/pdf" }] })) as never, params)
    expect(foreign.status).toBe(422)
    await expect(foreign.json()).resolves.toMatchObject({ error: { code: "attachment_not_owned" } })

    mocks.requireAuth.mockResolvedValueOnce(Response.json({ error: "Unauthorized" }, { status: 401 }))
    const unauthorized = await POST(request(body()) as never, params)
    expect(unauthorized.status).toBe(401)
    expect(mocks.start).not.toHaveBeenCalled()
  })

  it("keeps the existing 256 KiB raw body bound", async () => {
    const oversized = body({ content: Array.from({ length: 14 }, () => ({ type: "text", text: "x".repeat(20_000) })) })
    const { POST } = await import("./route")
    const response = await POST(request(oversized) as never, params)
    expect(response.status).toBe(422)
    expect(mocks.start).not.toHaveBeenCalled()
  })
})
