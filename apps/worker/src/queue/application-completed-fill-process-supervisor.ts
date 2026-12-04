import { readFile, statfs } from "node:fs/promises"
import { platform } from "node:os"

const CGROUP_ROOT = "/sys/fs/cgroup"
const CGROUP2_SUPER_MAGIC = 0x63677270

/** This preliminary probe never grants permission to start a browser. */
export type CompletedFillIsolationPreflight = Readonly<{
  state: "unavailable"
  reason: "unsupported_platform" | "cgroup_v2_unavailable" | "host_isolation_unverified"
}>

export async function inspectCompletedFillIsolationPreflight(): Promise<CompletedFillIsolationPreflight> {
  if (platform() !== "linux") return { state: "unavailable", reason: "unsupported_platform" }
  try {
    const [filesystem, controllers, events] = await Promise.all([
      statfs(CGROUP_ROOT),
      readFile(`${CGROUP_ROOT}/cgroup.controllers`, "utf8"),
      readFile(`${CGROUP_ROOT}/cgroup.events`, "utf8"),
    ])
    if (Number(filesystem.type) !== CGROUP2_SUPER_MAGIC || controllers.length > 4096
      || events.length > 4096 || !/^populated [01]$/m.test(events)) {
      return { state: "unavailable", reason: "cgroup_v2_unavailable" }
    }
  } catch {
    return { state: "unavailable", reason: "cgroup_v2_unavailable" }
  }
  // A mounted filesystem does not prove delegation, containment, or independent cleanup.
  return { state: "unavailable", reason: "host_isolation_unverified" }
}
