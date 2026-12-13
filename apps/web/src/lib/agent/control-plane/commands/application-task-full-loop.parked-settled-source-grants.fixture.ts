export type ParkedSettledSourceGrant = Readonly<{
  table: "Resume" | "persona_facts" | "agent_artifact_review" | "agent_artifact_version"
  scope: "owner"
  select: readonly string[]
  insert?: readonly string[]
  update?: readonly string[]
  lockOnly?: boolean
}>

export const PARKED_SETTLED_SOURCE_GRANTS: readonly ParkedSettledSourceGrant[] = [
  { table: "Resume", scope: "owner", select: ["id", "userId", "name", "kind", "origin", "isDefault", "content", "createdAt", "updatedAt"], update: ["id"], lockOnly: true },
  { table: "persona_facts", scope: "owner", select: ["id", "userId", "key", "category", "value", "source", "source_ref", "confidence", "allowedUses", "status", "expires_at", "updated_at"], update: ["id"], lockOnly: true },
  { table: "agent_artifact_review", scope: "owner", select: ["userId", "sessionId", "jobId", "artifactId", "version", "contentHash", "sourceDigest", "currentSourceDigest", "status", "taskId", "toolCallId", "reviewHash"] },
  { table: "agent_artifact_version", scope: "owner", select: ["userId", "sessionId", "jobId", "artifactId", "version", "artifactType", "content", "contentHash", "sourceDigest", "taskId", "toolCallId"] },
]
