import type { NativeVerificationControlTask } from "./native-verification-pg-request.js"
import type { LoadedGraph } from "./task-graph-pg-state.js"

export type CurrentSponsorshipControlScope = Readonly<{
  loaded: LoadedGraph
  rootAttemptCount: number
  applicableTaskIds: ReadonlySet<string>
}>

/** Removes only controls whose persisted root or exact Scout task proves them older than this final pass. */
export function filterProvenStaleSponsorshipControls(
  controls: readonly NativeVerificationControlTask[], scope: CurrentSponsorshipControlScope,
): readonly NativeVerificationControlTask[] {
  if (!Number.isSafeInteger(scope.rootAttemptCount) || scope.rootAttemptCount < 1) return controls
  return controls.filter(control => !isProvenStale(control, scope))
}

function isProvenStale(control: NativeVerificationControlTask, scope: CurrentSponsorshipControlScope): boolean {
  const target = control.control.target
  if (target.kind !== "sponsorship_source") return false
  if (target.rootAttemptCount < scope.rootAttemptCount) return true
  if (target.rootAttemptCount > scope.rootAttemptCount) return false
  const nodes = scope.loaded.snapshot?.nodes.filter(node => node.taskId === target.scoutTaskId) ?? []
  const task = scope.loaded.tasks.get(target.scoutTaskId), attempt = task?.attemptCount
  if (nodes.length !== 1 || nodes[0]?.templateId !== "scout" || !task || task.id !== target.scoutTaskId
    || task.role !== "scout" || task.taskType !== "job_discovery" || !Number.isSafeInteger(attempt) || Number(attempt) < 1
    || target.scoutAttempt > Number(attempt)) return false
  if (!scope.applicableTaskIds.has(target.scoutTaskId)) return true
  return target.scoutAttempt < Number(attempt)
}
