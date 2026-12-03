/** Remaps only the five typed Scout dependency checks, preserving authored order and external keys. */
export function remapTaskGraphVerificationCheckSelectors(value: unknown, mapping: ReadonlyMap<string, string>): unknown {
  try {
    const check = record(value)
    if (!check || typeof mapping?.get !== "function") return value
    if (check.kind === "findings_from_scout_dependency" || check.kind === "findings_cover_scout_candidates_gte") {
      return typeof check.dependencyNodeKey === "string"
        ? { ...check, dependencyNodeKey: mapping.get(check.dependencyNodeKey) ?? check.dependencyNodeKey } : value
    }
    if (check.kind === "findings_from_scout_union" || check.kind === "findings_cover_scout_candidate_union_gte"
      || check.kind === "findings_cover_each_scout_candidates_gte") {
      if (!Array.isArray(check.dependencyNodeKeys) || !check.dependencyNodeKeys.every(key => typeof key === "string")) return value
      return { ...check, dependencyNodeKeys: check.dependencyNodeKeys.map(key => mapping.get(key) ?? key) }
    }
    return value
  } catch { return value }
}

function record(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null ? value as Record<string, unknown> : null
}
