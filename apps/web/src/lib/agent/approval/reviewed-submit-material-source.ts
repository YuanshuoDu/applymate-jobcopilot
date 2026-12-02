import { createHash } from "node:crypto"
import type { Prisma } from "@prisma/client"
import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import { canonicalJson, readAgentSelectedJobMaterial, type AgentSelectedJobQueryParameter, type ReviewedApplicationMaterialProof } from "@jobcopilot/shared"

import { hashArtifactContent } from "../artifacts/hash"

export const reviewedSubmitBaseArtifactSelect = {
  id: true,
  userId: true,
  jobId: true,
  artifactType: true,
  lifecycle: true,
  baseId: true,
  baseHash: true,
  hash: true,
  version: true,
  previousHash: true,
  constraintHash: true,
  provenanceRefs: true,
  evidenceRefs: true,
  content: true,
} satisfies Prisma.AgentArtifactSelect

export type ReviewedSubmitBaseArtifact = Prisma.AgentArtifactGetPayload<{ select: typeof reviewedSubmitBaseArtifactSelect }>

/** Revalidates the immutable reviewed draft and its current owner-scoped selected-job source. */
export async function currentReviewedSource(
  tx: Prisma.TransactionClient, userId: string, sessionId: string, proof: ReviewedApplicationMaterialProof,
): Promise<boolean> {
  const { sourceTurnId, rootTaskId, jobId, version, artifactId, contentHash, sourceDigest } = proof
  const source = await tx.agentTurn.findFirst({
    where: { id: sourceTurnId, rootTaskId, userId, sessionId, source: "user", executionMode: "canonical_task_graph", status: "completed" },
    select: { id: true, input: true },
  })
  const envelope = record(source?.input)
  if (source?.id !== sourceTurnId || !envelope || !id(envelope.clientMessageId) || typeof envelope.goal !== "string"
    || !Array.isArray(envelope.content) || !sameJson(envelope.selectedJobPreparation, { jobId })) return false
  const expected = { clientMessageId: envelope.clientMessageId, goal: envelope.goal, content: envelope.content, selectedJobPreparation: { jobId } }
  if (!sameJson(envelope, expected) && !sameJson(envelope, { ...expected, intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT })) return false
  const graphId = "task-graph-" + createHash("sha256").update(rootTaskId).digest("hex")
  const [root, graph, head, material] = await Promise.all([
    tx.subAgentTask.findFirst({ where: { id: rootTaskId, sessionId, turnId: sourceTurnId,
      rootTaskId, parentTaskId: null, role: "orchestrator", taskType: "root", depth: 0, status: "completed" }, select: { id: true } }),
    tx.agentItem.findFirst({ where: { id: graphId, sessionId, turnId: sourceTurnId, taskId: rootTaskId,
      type: "task_graph", revision: proof.graphRevision }, select: { id: true } }),
    tx.agentArtifact.findFirst({ where: { id: artifactId, userId, jobId, artifactType: "cover_letter", lifecycle: "draft",
      version, hash: contentHash }, select: { id: true, content: true } }),
    tx.agentArtifactVersion.findFirst({ where: { artifactId, version, userId, sessionId, jobId, artifactType: "cover_letter",
      contentHash, sourceDigest, taskId: proof.writerTaskId }, select: { content: true, reviews: {
        where: { userId, sessionId, jobId, artifactId, version, contentHash, sourceDigest, currentSourceDigest: sourceDigest, status: "passed",
          taskId: proof.reviewerTaskId, toolCallId: proof.reviewerToolCallId, reviewHash: proof.reviewHash },
        take: 2, select: { id: true },
      } } }),
  ])
  if (root?.id !== rootTaskId || graph?.id !== graphId || head?.id !== artifactId
    || !sameJson(head.content, { kind: "agent_artifact_version", artifactId, version, contentHash })
    || typeof material?.content !== "string" || material.content.length > 20_000 || !material.content.trim()
    || hashArtifactContent(material.content) !== contentHash || material.reviews.length !== 1) return false
  try {
    const current = await readAgentSelectedJobMaterial({ query: async <T>(sql: string, params: readonly AgentSelectedJobQueryParameter[]) => ({
      rows: await tx.$queryRawUnsafe<T[]>(sql, ...params),
    }) }, { userId, jobId })
    return current.preparation.jobId === jobId && current.preparation.sourceDigest === sourceDigest
  } catch (error) {
    if (error instanceof Error && ["selected_job_not_found", "selected_job_base_resume_missing", "selected_job_material_invalid"].includes(error.message)) return false
    throw error
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype ? value as Record<string, unknown> : null
}
function sameJson(value: unknown, expected: unknown): boolean {
  return Boolean(record(value)) && canonicalJson(value) === canonicalJson(expected)
}
function id(value: unknown): value is string {
  return typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value)
}
