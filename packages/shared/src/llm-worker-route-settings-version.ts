/** A PostgreSQL tuple version is an opaque equality token, with the xid wire range. */
export function parseWorkerRouteSettingsVersion(value: unknown): string | undefined {
  return typeof value === "string" && /^[1-9][0-9]{0,9}$/.test(value) && Number(value) <= 0xffff_ffff
    ? value
    : undefined
}

export class WorkerRouteSettingsVersionConflict extends Error {
  constructor() { super("model_settings_version_conflict") }
}

/** Check the nominated version against the owner row, without using it to select a route. */
export function requireMatchingWorkerRouteSettingsVersion(
  current: unknown, expected: string | undefined,
): string {
  const version = parseWorkerRouteSettingsVersion(current)
  if (version === undefined || expected !== version) throw new WorkerRouteSettingsVersionConflict()
  return version
}
