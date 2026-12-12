export type WorkbenchTaskGraphReadOptions = Readonly<{
  normalizeWorkbenchScoutLocations: (value: unknown) => readonly string[] | null
}>

export const WORKBENCH_LOCATION_VERIFICATION_VERSION = "agent-harness.v2.task-graph-verification.v2"

export function record(value: unknown): value is Record<string, unknown> {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false
    const prototype = Object.getPrototypeOf(value)
    return (prototype === Object.prototype || prototype === null) && Reflect.ownKeys(value).every(key => typeof key === "string")
  } catch { return false }
}
export function exact(value: Record<string, unknown>, keys: string): boolean {
  return Reflect.ownKeys(value).sort().join(",") === keys
}

export function strictObject(value: unknown, keys: string): Record<string, unknown> | null {
  try {
    if (!record(value) || !exact(value, keys)) return null
    const descriptors = Object.getOwnPropertyDescriptors(value)
    return keys.split(",").every(key => {
      const descriptor = descriptors[key]
      return Boolean(descriptor && "value" in descriptor && descriptor.enumerable === true)
    }) ? value : null
  } catch { return null }
}

/** Accepts an already canonical persisted allowlist. Workbench callers supply the shared normalizer. */
export function isCanonicalWorkbenchScoutLocationCheck(value: unknown, workbench: WorkbenchTaskGraphReadOptions): boolean {
  const check = strictObject(value, "kind,locations")
  if (!check || check.kind !== "candidate_location_in" || !Array.isArray(check.locations)) return false
  const locations: unknown[] = check.locations
  const canonical = workbench.normalizeWorkbenchScoutLocations(locations)
  return canonical !== null && canonical.length === locations.length
    && canonical.every((location, index) => location === locations[index])
}
