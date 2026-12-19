import { describe, expect, it } from "vitest"
import { bindModelProfileSnapshot, bindRootModelProfileSnapshot, usesScheduledPrepareModel } from "./llm-worker-model-snapshot.js"
import type { AiConfig } from "./llm-worker-config.js"

const config: AiConfig = { provider: "anthropic", model: "configured", credentialSource: "user" }

describe("Worker model snapshots", () => {
  it("binds a root snapshot only when the owner has an explicit Agent route", () => {
    const snapshot = { provider: "anthropic", model: "pinned" }
    expect(bindRootModelProfileSnapshot({ source: "agent", config }, snapshot)).toEqual({ ...config, model: "pinned" })
    expect(bindRootModelProfileSnapshot({ source: "legacy", config }, snapshot)).toBe(config)
  })

  it("accepts partial hints against the current provider", () => {
    expect(bindModelProfileSnapshot(config, { model: "pinned" })).toEqual({ ...config, model: "pinned" })
    expect(bindModelProfileSnapshot(config, { provider: "anthropic" })).toBe(config)
    expect(bindModelProfileSnapshot(config, { nativeTools: true })).toBe(config)
    expect(bindModelProfileSnapshot(config, null)).toBe(config)
  })

  it("rejects invalid snapshots and a model pinned to a different provider", () => {
    for (const snapshot of [[], "invalid", { provider: 2 }, { model: " " }, { apiKey: null }, { apiBase: null }]) {
      expect(() => bindModelProfileSnapshot(config, snapshot)).toThrow("worker_model_profile_snapshot_invalid")
    }
    expect(() => bindModelProfileSnapshot(config, { provider: "openai", model: "pinned" }))
      .toThrow("worker_model_profile_provider_mismatch")
  })

  it("selects scheduled Prepare only for the exact role and task type", () => {
    expect(usesScheduledPrepareModel("prepare", "scheduled_application_prepare")).toBe(true)
    expect(usesScheduledPrepareModel("prepare", "selected_job_prepare")).toBe(false)
    expect(usesScheduledPrepareModel("analyst", "scheduled_application_prepare")).toBe(false)
  })
})
