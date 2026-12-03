import { describe, expect, it } from "vitest"
import { parseWorkerRouteSettingsVersion, requireMatchingWorkerRouteSettingsVersion } from "./llm-worker-route-settings-version.js"

describe("Worker route settings version", () => {
  it.each(["1", "4294967295"])("treats a canonical xid as an opaque token", version => {
    expect(parseWorkerRouteSettingsVersion(version)).toBe(version)
    expect(requireMatchingWorkerRouteSettingsVersion(version, version)).toBe(version)
  })

  it.each([undefined, null, 123, "0", "01", " 12", "12\n", "4294967296", "42949672956"])("rejects malformed or out-of-range versions", value => {
    expect(parseWorkerRouteSettingsVersion(value)).toBeUndefined()
  })

  it("rejects missing and mismatched proof", () => {
    expect(() => requireMatchingWorkerRouteSettingsVersion("102", "101")).toThrow("model_settings_version_conflict")
    expect(() => requireMatchingWorkerRouteSettingsVersion("102", undefined)).toThrow("model_settings_version_conflict")
  })
})
