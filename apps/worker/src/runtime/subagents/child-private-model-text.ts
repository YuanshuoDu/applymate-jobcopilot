import type { RepositoryJsonValue } from "@jobcopilot/agent-protocol"

import { parseArtifactReference } from "./role-results.js"

export const PRIVATE_MODEL_TEXT_PLACEHOLDER = "[Private selected-job response withheld]"
const PRIVATE_MODEL_TEXT_KEYS = new Set([
  "text", "body", "response", "final", "finalText", "finalResponse", "finalContent", "commentary", "reasoning", "summary", "narrative", "message", "content", "blocker", "feedback",
])
const SAFE_PRIVATE_STATUS = new Set(["completed", "failed", "passed", "needs_revision", "rejected", "stale"])

export function redactPrivateModelText(value: unknown, key?: string): RepositoryJsonValue {
  return redactPrivateModelTextAt(value, key, 0, false)
}

function redactPrivateModelTextAt(value: unknown, key: string | undefined, depth: number, privateContext: boolean): RepositoryJsonValue {
  if (depth > 32) return null
  if (key === "artifactRef") {
    try { return parseArtifactReference(value) as unknown as RepositoryJsonValue } catch { return null }
  }
  const redactContext = privateContext || (key !== undefined && PRIVATE_MODEL_TEXT_KEYS.has(key))
  if (typeof value === "string") {
    if (redactContext) {
      if ((key === "status" || key === "reviewStatus") && SAFE_PRIVATE_STATUS.has(value)) return value
      if (key === "reviewHash" && /^sha256:[a-f0-9]{64}$/.test(value)) return value
      return PRIVATE_MODEL_TEXT_PLACEHOLDER
    }
    return value
  }
  if (value === null || typeof value === "boolean") return value
  if (typeof value === "number") return Number.isFinite(value) ? value : null
  if (Array.isArray(value)) return value.map(item => redactPrivateModelTextAt(item, key, depth + 1, redactContext))
  const row = value && typeof value === "object" ? value as Record<string, unknown> : null
  if (!row) return null
  const result: Record<string, RepositoryJsonValue> = {}
  for (const [childKey, child] of Object.entries(row)) {
    result[childKey] = redactPrivateModelTextAt(child, childKey, depth + 1, redactContext)
  }
  return result
}
