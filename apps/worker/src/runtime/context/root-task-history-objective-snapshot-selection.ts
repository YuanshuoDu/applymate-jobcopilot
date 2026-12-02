import { Buffer } from "node:buffer"
import type { RepositoryJsonValue } from "@jobcopilot/agent-protocol"
import type { TaskGraphCurrentState } from "../subagents/task-graph-command-port.js"
import type { RootTaskHistorySafeNode } from "./root-task-history-candidate-codec.js"
import type { RootTaskHistoryNodeLesson } from "./root-task-history-lesson-schema.js"
import { projectRootTaskHistory, type ValidatedRootTaskHistoryOutcome } from "./root-task-history.js"

export const ROOT_TASK_HISTORY_OBJECTIVE_SNAPSHOT_LIMITS = { bytes: 8 * 1024, turns: 2, nodes: 8 } as const
const { bytes: MAX_BYTES, turns: MAX_TURNS, nodes: MAX_NODES } = ROOT_TASK_HISTORY_OBJECTIVE_SNAPSHOT_LIMITS

type SafeNode = Readonly<{ templateId: string; status: string }>
export type RootTaskHistoryStoredOutcome = Readonly<{
  sourceTurnId: string
  sourceRootTaskId: string
  sourceSessionDiffers: true
  terminalSequence: string
  terminalXid8: string
  terminalWitnessEventId: string
  taskGraph: Readonly<{ revision: number; nodes: readonly SafeNode[] }>
  sourceNodeOrdinals: readonly number[]
  nodeLessons?: readonly (RootTaskHistoryNodeLesson | null)[]
}>
type MutableOutcome = Omit<RootTaskHistoryStoredOutcome, "taskGraph" | "sourceNodeOrdinals" | "nodeLessons"> & {
  taskGraph: { revision: number; nodes: SafeNode[] }
  sourceNodeOrdinals: number[]
  nodeLessons?: (RootTaskHistoryNodeLesson | null)[]
}
type Encode = (outcomes: readonly RootTaskHistoryStoredOutcome[]) => RepositoryJsonValue
type Replay = (payload: RepositoryJsonValue) => readonly RootTaskHistoryStoredOutcome[] | null
type ProjectedTurn = Readonly<{ nodes: readonly RootTaskHistorySafeNode[] }>

function withinNodeBudget(ordered: readonly RootTaskHistoryStoredOutcome[]): RootTaskHistoryStoredOutcome[] {
  const selected: RootTaskHistoryStoredOutcome[] = []
  let remaining = MAX_NODES
  for (const value of ordered) {
    if (selected.length >= MAX_TURNS || remaining <= 0) break
    const nodes = value.taskGraph.nodes.slice(0, remaining)
    const ordinals = value.sourceNodeOrdinals.slice(0, remaining)
    const { nodeLessons, ...outcome } = value
    const lessons = nodeLessons?.slice(0, remaining)
    selected.push({ ...outcome, taskGraph: { ...outcome.taskGraph, nodes }, sourceNodeOrdinals: ordinals,
      ...(lessons?.some(Boolean) ? { nodeLessons: lessons } : {}) })
    remaining -= nodes.length
  }
  return selected
}

function encodeWithinBudget(ordered: readonly RootTaskHistoryStoredOutcome[], encode: Encode): RepositoryJsonValue | null {
  const mutable: MutableOutcome[] = withinNodeBudget(ordered).map(({ nodeLessons, ...item }) => ({
    ...item, taskGraph: { revision: item.taskGraph.revision, nodes: [...item.taskGraph.nodes] },
    sourceNodeOrdinals: [...item.sourceNodeOrdinals], ...(nodeLessons ? { nodeLessons: [...nodeLessons] } : {}),
  }))
  const size = () => Buffer.byteLength(JSON.stringify(encode(mutable)), "utf8")
  for (let turn = mutable.length - 1; size() > MAX_BYTES && turn >= 0; turn--) {
    const lessons = mutable[turn]!.nodeLessons
    if (!lessons) continue
    for (let index = lessons.length - 1; size() > MAX_BYTES && index >= 0; index--) lessons[index] = null
    if (!lessons.some(Boolean)) delete mutable[turn]!.nodeLessons
  }
  while (size() > MAX_BYTES && mutable.length) {
    const last = mutable.at(-1)!, nodes = last.taskGraph.nodes, ordinals = last.sourceNodeOrdinals
    nodes.pop()
    ordinals.pop()
    if (!nodes.length) mutable.pop()
    else if (last.nodeLessons) last.nodeLessons = last.nodeLessons.slice(0, nodes.length)
  }
  return size() <= MAX_BYTES ? encode(mutable) : null
}

export function materializeRootTaskHistoryObjectiveSnapshot(
  values: readonly RootTaskHistoryStoredOutcome[],
): readonly ValidatedRootTaskHistoryOutcome[] {
  return values.map(value => ({ sourceTurnId: value.sourceTurnId, sourceRootTaskId: value.sourceRootTaskId,
    terminalSequence: BigInt(value.terminalSequence), terminalXid8: value.terminalXid8,
    terminalWitnessEventId: value.terminalWitnessEventId, sourceSessionDiffers: true,
    // The history projector reads only templateId/status from the deliberately minimal persisted graph.
    taskGraph: { revision: value.taskGraph.revision, nodes: value.taskGraph.nodes.map(node => ({ ...node })) } as unknown as TaskGraphCurrentState,
    sourceNodeOrdinals: [...value.sourceNodeOrdinals], ...(value.nodeLessons ? { nodeLessons: value.nodeLessons.map(item => item ?? undefined) } : {}) }))
}

function projectTurns(outcomes: readonly RootTaskHistoryStoredOutcome[]): readonly ProjectedTurn[] | undefined {
  // The trusted history projector wraps its typed turns in a generic context block.
  const projection = projectRootTaskHistory(materializeRootTaskHistoryObjectiveSnapshot(outcomes), true)
  return (projection?.content as Readonly<{ turns: readonly ProjectedTurn[] }> | undefined)?.turns
}

function hasPassedCheck(turn: ProjectedTurn, outcome: RootTaskHistoryStoredOutcome): boolean {
  return turn.nodes.some(({ lesson }) => lesson?.passedCriteria?.some(({ check }) => {
    if (check.kind !== "findings_from_scout_dependency" && check.kind !== "findings_cover_scout_candidates_gte") return true
    const dependency = outcome.taskGraph.nodes[outcome.sourceNodeOrdinals.indexOf(check.dependencyNodeOrdinal)]
    return dependency?.templateId === "scout" && dependency.status === "completed"
  }))
}

/** A certified explicit capture can replace only the second, terminal-only outcome. */
export function encodeRootTaskHistoryObjectiveSnapshotSelection(
  ordered: readonly RootTaskHistoryStoredOutcome[], encode: Encode, replayForPassedLessonRetention?: Replay,
): RepositoryJsonValue | null {
  const baseline = encodeWithinBudget(ordered, encode)
  const replay = replayForPassedLessonRetention
  if (baseline === null || !replay || ordered.length <= MAX_TURNS) return baseline

  const prior = replay(baseline)
  if (prior?.length !== MAX_TURNS || prior[1]!.nodeLessons?.some(Boolean)) return baseline
  const projected = projectTurns(prior)
  if (projected?.length !== MAX_TURNS || hasPassedCheck(projected[0]!, prior[0]!)) return baseline

  for (const older of ordered.slice(MAX_TURNS)) {
    if (!older.nodeLessons?.some(lesson => lesson?.passedCriteria?.length)) continue
    const alternative = encodeWithinBudget([ordered[0]!, older], encode)
    if (alternative === null) continue
    const retained = replay(alternative)
    if (retained?.length !== MAX_TURNS || JSON.stringify(retained[0]) !== JSON.stringify(prior[0])) continue
    const turns = projectTurns(retained)
    if (turns?.length === MAX_TURNS && hasPassedCheck(turns[1]!, retained[1]!)) return alternative
  }
  return baseline
}
