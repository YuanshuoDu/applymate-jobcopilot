import { fixtureModel, modelProfile, assertToolMessagePairs, toolUses, correlatedToolOutput, isRecord, failModel } from "./application-task-full-loop.fixture-support.mjs"

const REVIEWED_SOURCE_GOAL = "FULL_LOOP_REVIEWED_SOURCE: produce and review a selected-job cover letter"
const REVIEWED_COVER_LETTER = "SYNTHETIC REVIEWED COVER LETTER — isolated fill only."
const REVIEWED_SOURCE_SCHEMA = "agent-harness.v2.subagent.result"

function reviewedToolOutput(request, call) {
  return correlatedToolOutput(request, call, "reviewed_source_tool_receipt_invalid", "reviewed_source_tool_receipt_invalid")
}

function reviewedPlanModel() {
  return { ...fixtureModel(), adapter: {
    id: "application-task-full-loop-reviewed-root-model", profile: modelProfile(),
    async *stream(request) {
      assertToolMessagePairs(request)
      const plans = toolUses(request, "agent.plan")
      if (plans.length === 0) {
        yield { type: "tool_call_completed", callId: "reviewed-source-plan", name: "agent.plan", arguments: {
          expectedRevision: 0,
          nodes: [
            { key: "writer", templateId: "cover_letter_writer", goal: "Draft the selected-job cover letter",
              successCriteria: ["Persist the selected-job cover letter draft"], dependsOn: [] },
            { key: "reviewer", templateId: "cover_letter_reviewer", goal: "Review the exact Writer cover letter",
              successCriteria: ["Persist a passed review of the exact Writer artifact"], dependsOn: ["writer"] },
          ],
        } }
        yield { type: "completed", finishReason: "tool_calls" }
        return
      }
      if (plans.length !== 1 || plans[0].id !== "reviewed-source-plan") failModel("application_fill_plan_receipt_invalid")
      const receipt = reviewedToolOutput(request, plans[0])
      const taskIds = Array.isArray(receipt.nodes) ? receipt.nodes.map(node => node?.taskId) : []
      if (taskIds.length !== 2 || new Set(taskIds).size !== 2 || taskIds.some(id => typeof id !== "string" || !id.trim())) {
        failModel("application_fill_plan_receipt_invalid")
      }
      const waits = toolUses(request, "agent.wait")
      const last = waits.at(-1)
      if (last) {
        const result = reviewedToolOutput(request, last)
        const tasks = Array.isArray(result.tasks) ? result.tasks : []
        if (result.status === "ready" && tasks.length === 2 && tasks.every(task => task?.status === "completed")) {
          yield { type: "text_delta", text: "The selected-job Writer draft and Reviewer receipt completed." }
          yield { type: "completed", finishReason: "stop" }
          return
        }
      }
      const sequence = waits.length + 1
      if (sequence > 8) failModel("application_fill_wait_limit_exceeded")
      yield { type: "tool_call_completed", callId: `reviewed-source-wait-${sequence}`, name: "agent.wait", arguments: {
        idempotencyKey: `full-loop-reviewed-source:${sequence}`, taskIds, mode: "all", timeoutMs: 30_000,
      } }
      yield { type: "completed", finishReason: "tool_calls" }
    },
  } }
}

function sameArtifactRef(left, right) {
  return isRecord(left) && isRecord(right) && ["artifactId", "version", "contentHash", "sourceDigest"].every(key => left[key] === right[key])
}

function reviewedChildModel(task, pool, userId) {
  const jobId = task.context?.selectedJobPreparation?.jobId
  if ((task.role !== "writer" && task.role !== "reviewer") || !jobId) return fixtureModel().adapter
  if (task.userId !== userId || typeof jobId !== "string" || !jobId.startsWith("full-loop-reviewed-job-")) failModel("reviewed_source_artifact_invalid")
  return {
    id: `application-task-full-loop-reviewed-${task.role}-model`, profile: modelProfile(),
    async *stream(request) {
      assertToolMessagePairs(request)
      if (task.role === "writer") {
        const draftCall = toolUses(request, "cover_letter.draft").find(call => call.id === "reviewed-cover-letter-draft")
        if (!draftCall) {
          const bases = await pool.query(`SELECT "id", "hash" FROM "agent_artifact" WHERE "userId"=$1 AND "jobId"=$2
            AND "artifactType"='cover_letter' AND "lifecycle"='base' LIMIT 2`, [userId, jobId])
          const base = bases.rows[0]
          if (bases.rows.length !== 1 || typeof base?.id !== "string" || typeof base.hash !== "string") failModel("reviewed_source_artifact_invalid")
          yield { type: "tool_call_completed", callId: "reviewed-cover-letter-draft", name: "cover_letter.draft", arguments: {
            baseArtifactId: base.id, baseHash: base.hash, content: REVIEWED_COVER_LETTER, constraints: {}, expectedPreviousHash: null,
          } }
          yield { type: "completed", finishReason: "tool_calls" }
          return
        }
        const { artifactRef } = reviewedToolOutput(request, draftCall)
        if (!isRecord(artifactRef)) failModel("reviewed_source_artifact_invalid")
        yield { type: "text_delta", text: JSON.stringify({ schemaVersion: REVIEWED_SOURCE_SCHEMA, role: "writer", status: "completed", artifactRef }) }
        yield { type: "completed", finishReason: "stop" }
        return
      }
      const dependencies = task.context?.taskGraphDependencyResults?.items
      const artifactRef = Array.isArray(dependencies) && dependencies.length === 1 ? dependencies[0]?.result?.artifactRef : undefined
      if (!isRecord(artifactRef)) failModel("reviewed_source_artifact_invalid")
      const readCall = toolUses(request, "artifact.version.read").find(call => call.id === "reviewed-cover-letter-read")
      const reviewCall = toolUses(request, "artifact.review").find(call => call.id === "reviewed-cover-letter-review")
      if (!readCall && !reviewCall) {
        yield { type: "tool_call_completed", callId: "reviewed-cover-letter-read", name: "artifact.version.read", arguments: { artifactRef } }
        yield { type: "completed", finishReason: "tool_calls" }
        return
      }
      if (!readCall) failModel("reviewed_source_tool_receipt_invalid")
      const read = reviewedToolOutput(request, readCall)
      if (!sameArtifactRef(read.artifactRef, artifactRef) || read.content !== REVIEWED_COVER_LETTER) failModel("reviewed_source_artifact_invalid")
      if (!reviewCall) {
        yield { type: "tool_call_completed", callId: "reviewed-cover-letter-review", name: "artifact.review", arguments: { artifactRef, decision: "passed", findings: [] } }
        yield { type: "completed", finishReason: "tool_calls" }
        return
      }
      const review = reviewedToolOutput(request, reviewCall)
      if (!sameArtifactRef(review.artifactRef, artifactRef) || review.status !== "passed" || typeof review.reviewHash !== "string") failModel("reviewed_source_artifact_invalid")
      yield { type: "text_delta", text: JSON.stringify({ schemaVersion: REVIEWED_SOURCE_SCHEMA, role: "reviewer", status: "completed",
        artifactRef, reviewStatus: review.status, reviewHash: review.reviewHash }) }
      yield { type: "completed", finishReason: "stop" }
    },
  }
}

export { REVIEWED_COVER_LETTER, REVIEWED_SOURCE_GOAL, reviewedChildModel, reviewedPlanModel }
