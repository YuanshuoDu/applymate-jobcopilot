import { describe, expect, it } from "vitest"
import type { ModelAdapter } from "@jobcopilot/agent-model"
import type { WorkerAgentAiRoute } from "@jobcopilot/shared/llm"
import { bindModelUsageSettingsVersion, inheritModelUsageSettingsVersion, modelUsageSettingsVersionInput } from "./model-usage-settings-version.js"

const route = { source: "agent", config: { provider: "openai", model: "fixture" }, settingsVersion: "123" } satisfies WorkerAgentAiRoute

describe("private model usage settings version", () => {
  it("binds an adapter and its explicit wrapper without changing their serialized profiles", () => {
    const adapter = { profile: { provider: "openai", model: "fixture" } } as ModelAdapter
    const saved = JSON.stringify(adapter)
    bindModelUsageSettingsVersion(adapter, route)
    expect(JSON.stringify(adapter)).toBe(saved)
    expect(modelUsageSettingsVersionInput(adapter)).toEqual({ modelSettingsVersion: "123" })
    expect(modelUsageSettingsVersionInput({ ...adapter })).toEqual({})
    const wrapped = inheritModelUsageSettingsVersion(adapter, { ...adapter })
    expect(JSON.stringify(wrapped)).toBe(saved)
    expect(modelUsageSettingsVersionInput(wrapped)).toEqual({ modelSettingsVersion: "123" })
  })

  it("rejects absent explicit versions and adapter rebinding", () => {
    const adapter = {} as ModelAdapter
    expect(() => bindModelUsageSettingsVersion(adapter, { ...route, settingsVersion: undefined })).toThrow("model_settings_version_unavailable")
    bindModelUsageSettingsVersion(adapter, route)
    expect(() => bindModelUsageSettingsVersion(adapter, { ...route, settingsVersion: "124" })).toThrow("model_settings_version_rebind")
    expect(modelUsageSettingsVersionInput(adapter)).toEqual({ modelSettingsVersion: "123" })
    expect(() => bindModelUsageSettingsVersion({} as ModelAdapter, {})).toThrow("model_settings_version_unavailable")
  })
})
