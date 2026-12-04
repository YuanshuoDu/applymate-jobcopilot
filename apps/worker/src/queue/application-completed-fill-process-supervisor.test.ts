import { beforeEach, describe, expect, it, vi } from "vitest"

const host = vi.hoisted(() => ({
  platform: vi.fn(),
  statfs: vi.fn(),
  readFile: vi.fn(),
}))
vi.mock("node:os", () => ({ platform: host.platform }))
vi.mock("node:fs/promises", () => ({ statfs: host.statfs, readFile: host.readFile }))

import { inspectCompletedFillIsolationPreflight } from "./application-completed-fill-process-supervisor.js"

describe("completed Fill process isolation preflight", () => {
  beforeEach(() => {
    vi.resetAllMocks()
    host.platform.mockReturnValue("linux")
    host.statfs.mockResolvedValue({ type: 0x63677270 })
    host.readFile.mockImplementation(async (path: string) =>
      path.endsWith("/cgroup.events") ? "populated 1\nfrozen 0\n" : "cpu memory pids\n")
  })

  it("rejects platforms without the verified Linux boundary", async () => {
    host.platform.mockReturnValue("win32")
    expect(await inspectCompletedFillIsolationPreflight()).toEqual({ state: "unavailable", reason: "unsupported_platform" })
    expect(host.statfs).not.toHaveBeenCalled()
  })

  it("does not grant authority merely because cgroup v2 is mounted", async () => {
    expect(await inspectCompletedFillIsolationPreflight()).toEqual({ state: "unavailable", reason: "host_isolation_unverified" })
  })

  it("fails closed for missing, invalid, or non-cgroup filesystem evidence", async () => {
    host.statfs.mockRejectedValueOnce(new Error("unavailable"))
    expect((await inspectCompletedFillIsolationPreflight()).reason).toBe("cgroup_v2_unavailable")
    host.statfs.mockResolvedValueOnce({ type: 0 })
    expect((await inspectCompletedFillIsolationPreflight()).reason).toBe("cgroup_v2_unavailable")
    host.readFile.mockResolvedValue("not an events file")
    expect((await inspectCompletedFillIsolationPreflight()).reason).toBe("cgroup_v2_unavailable")
  })
})
