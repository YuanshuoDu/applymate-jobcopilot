import { beforeEach, describe, expect, it, vi } from "vitest"
import type { RootUsageQuery, RootUsageScope } from "./agent-root-usage-reservations"
import { resolveWorkerUsageCredentialSource } from "./usage-model-admission"

const mocks = vi.hoisted(() => ({ loadAgent: vi.fn(), loadAutoApply: vi.fn() }))
vi.mock("@jobcopilot/shared/llm", async importOriginal => ({
  ...await importOriginal<typeof import("@jobcopilot/shared/llm")>(),
  loadWorkerAgentAiRoute: mocks.loadAgent,
  loadWorkerAiConfig: mocks.loadAutoApply,
}))

const agent = { provider: "anthropic", model: "agent-configured", credentialSource: "user" }
const autoApply = { provider: "minimax", model: "autoapply-configured", credentialSource: "platform" }

type ModelRow =
  | { kind: "turn"; snapshot: unknown }
  | { kind: "task"; role: unknown; taskType: unknown; snapshot: unknown }

function verify(row: ModelRow, provider: string, model: string) {
  const scope: RootUsageScope = {
    userId: "owner", sessionId: "session", turnId: "turn", rootTaskId: "root", stepId: "step",
    taskId: row.kind === "task" ? "child" : "root", attempt: 2, budgetSnapshot: {}, outputTokenReservationVersion: null,
    executionOwnerKind: row.kind, executionOwnerId: "worker", executionOwnerVersion: 2,
  }
  const tx: RootUsageQuery = {
    $queryRaw: async <T>(query: Parameters<RootUsageQuery["$queryRaw"]>[0]): Promise<T> => {
      if (row.kind === "turn") {
        expect(query.text).toContain('SELECT "modelProfileSnapshot" FROM "agent_turns"')
        expect(query.values).toEqual(["turn", "session", "owner", "root", "worker", 2])
        return [{ modelProfileSnapshot: row.snapshot }] as T
      }
      expect(query.text).toContain('SELECT "role", "taskType", "modelProfileSnapshot" FROM "sub_agent_tasks"')
      expect(query.values).toEqual(["child", "session", "turn", "root", "worker", 2])
      return [{ role: row.role, taskType: row.taskType, modelProfileSnapshot: row.snapshot }] as T
    },
  }
  return resolveWorkerUsageCredentialSource(tx, scope, { provider, model })
}

describe("Worker usage model admission", () => {
  beforeEach(() => {
    mocks.loadAgent.mockReset().mockResolvedValue({ source: "agent", config: agent })
    mocks.loadAutoApply.mockReset().mockResolvedValue(autoApply)
  })

  it("uses the owner Agent source even when AutoApply has the same provider and model", async () => {
    mocks.loadAutoApply.mockResolvedValue({ ...agent, credentialSource: "platform" })
    await expect(verify({ kind: "turn", snapshot: {} }, agent.provider, agent.model)).resolves.toBe("user")
    expect(mocks.loadAgent).toHaveBeenCalledExactlyOnceWith("owner")
    expect(mocks.loadAutoApply).not.toHaveBeenCalled()
  })

  it("keeps legacy Root selection and binds a legacy Child hint to the same provider", async () => {
    mocks.loadAgent.mockResolvedValue({ source: "legacy", config: autoApply })
    await expect(verify({ kind: "turn", snapshot: { provider: "anthropic", model: "ignored" } },
      autoApply.provider, autoApply.model)).resolves.toBe("platform")
    await expect(verify({ kind: "task", role: "analyst", taskType: "objective_analyst",
      snapshot: { model: "legacy-child-model" } }, autoApply.provider, "legacy-child-model")).resolves.toBe("platform")
    await expect(verify({ kind: "task", role: "analyst", taskType: "objective_analyst",
      snapshot: { provider: "anthropic", model: "legacy-child-model" } }, "anthropic", "legacy-child-model")).resolves.toBeNull()
    expect(mocks.loadAutoApply).not.toHaveBeenCalled()
  })

  it("keeps AutoApply for the exact persisted scheduled Prepare child and binds its task snapshot", async () => {
    const snapshot = { provider: "minimax", model: "scheduled-model" }
    await expect(verify({ kind: "task", role: "prepare", taskType: "scheduled_application_prepare", snapshot },
      autoApply.provider, snapshot.model)).resolves.toBe("platform")
    expect(mocks.loadAutoApply).toHaveBeenCalledExactlyOnceWith("owner")
    expect(mocks.loadAgent).not.toHaveBeenCalled()
  })

  it.each([
    { role: "prepare", taskType: "selected_job_prepare" },
    { role: "analyst", taskType: "scheduled_application_prepare" },
  ])("keeps the Agent route for a child with role $role and type $taskType", async identity => {
    await expect(verify({ kind: "task", ...identity, snapshot: {} }, agent.provider, agent.model)).resolves.toBe("user")
    expect(mocks.loadAutoApply).not.toHaveBeenCalled()
  })

  it("rejects malformed locked Child metadata and checks the requested model only after choosing the route", async () => {
    await expect(verify({ kind: "task", role: "prepare", taskType: null, snapshot: {} },
      autoApply.provider, autoApply.model)).resolves.toBeNull()
    expect(mocks.loadAgent).not.toHaveBeenCalled()
    await expect(verify({ kind: "turn", snapshot: { model: "pinned" } }, agent.provider, agent.model)).resolves.toBeNull()
    expect(mocks.loadAutoApply).not.toHaveBeenCalled()
  })

  it("propagates unavailable Agent configuration without trying AutoApply", async () => {
    mocks.loadAgent.mockRejectedValue(new Error("synthetic unavailable configuration"))
    await expect(verify({ kind: "turn", snapshot: {} }, autoApply.provider, autoApply.model))
      .rejects.toThrow("synthetic unavailable configuration")
    expect(mocks.loadAutoApply).not.toHaveBeenCalled()
  })
})
