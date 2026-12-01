import type pg from "pg"
import type { TurnEngineToolResult } from "../turns/turn-engine-tool-types.js"
import type { ChildToolReplayReceipt } from "../turns/turn-execution-options.js"
import { parseDurableDiscoveryReference } from "./child-durable-discovery.js"
import { recordReadToolOutput, type ObservedEvidenceIndex } from "./child-evidence.js"
import { lockAndLoadCurrentChildResume } from "./child-resume-locks.js"
import { hasScoutArchivePrivateSelectionContext, isScoutJobGetArchiveTask, isTypedScoutJobGetArchiveNode } from "./task-graph-pg-job-get-archive.js"
import { loadTaskGraph } from "./task-graph-pg-state.js"
import { loadTaskGraphCurrentScoutReceipts, type TaskGraphVerificationReceipts } from "./task-graph-pg-verification-receipts.js"
import type { SubagentLease } from "./types.js"

export type ChildArchivedJobEvidenceReader = () => Promise<NonNullable<TaskGraphVerificationReceipts["archivedJobObservations"]>>

export function createChildArchivedJobEvidenceReader(
  pool: Pick<pg.Pool, "connect">, lease: SubagentLease,
): ChildArchivedJobEvidenceReader | undefined {
  if (!lease.turnId || lease.parentTaskId !== lease.rootTaskId
    || !isScoutJobGetArchiveTask(lease, hasScoutArchivePrivateSelectionContext(lease.context))) return undefined
  const scope = {
    userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId, rootTaskId: lease.rootTaskId,
    parentTaskId: lease.parentTaskId, taskId: lease.id, attemptCount: lease.attemptCount,
  }
  return async () => {
    if (lease.signal.aborted) return []
    const client = await pool.connect()
    try {
      await client.query("BEGIN")
      await client.query("SELECT set_config($1, $2, true)", ["app.user_id", scope.userId])
      await lockAndLoadCurrentChildResume(client, lease, new Date())
      const graph = await loadTaskGraph(client, scope, false)
      const node = graph.snapshot?.nodes.find(item => item.taskId === scope.taskId)
      const task = graph.tasks.get(scope.taskId)
      const ordinary = graph.state && isTypedScoutJobGetArchiveNode(node)
        && task?.status === "running" && task.attemptCount === scope.attemptCount
        && isScoutJobGetArchiveTask(task, task.hasPrivateSelectionContext)
      const receipts = ordinary ? await loadTaskGraphCurrentScoutReceipts(client, scope) : undefined
      await client.query("COMMIT")
      return receipts?.archivedJobObservations ?? []
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined)
      throw error
    } finally { client.release() }
  }
}

function isArchivedJobGet(name: string, result: Pick<TurnEngineToolResult, "status" | "errorCode" | "output">): boolean {
  if (name !== "jobs.get" || result.status !== "completed" || result.errorCode !== null) return false
  try { return parseDurableDiscoveryReference(result.output) !== undefined }
  catch { return false }
}

/** A live or same-attempt archived observation only requests a persisted read; it never becomes evidence itself. */
export function trackChildArchivedJobEvidence(read: ChildArchivedJobEvidenceReader | undefined,
  lease: Pick<SubagentLease, "id" | "userId" | "sessionId" | "turnId" | "rootTaskId" | "attemptCount" | "signal">) {
  if (!read) return undefined
  let observed = false
  return {
    observe(result: TurnEngineToolResult) {
      if (result.toolVersion === "1" && isArchivedJobGet(result.toolName, result)) observed = true
    },
    async bind(index: ObservedEvidenceIndex, restored: readonly ChildToolReplayReceipt[] = []) {
      if (lease.signal.aborted || (!observed && !restored.some(receipt => receipt.attempt === lease.attemptCount
        && receipt.taskId === lease.id && receipt.rootTaskId === lease.rootTaskId && receipt.userId === lease.userId
        && receipt.sessionId === lease.sessionId && receipt.turnId === lease.turnId && isArchivedJobGet(receipt.toolName, receipt.result)))) return
      const observations = await read().catch(() => [])
      if (lease.signal.aborted) return
      for (const { content } of observations) {
        recordReadToolOutput(index, "jobs.get", content.output)
      }
    },
  }
}
