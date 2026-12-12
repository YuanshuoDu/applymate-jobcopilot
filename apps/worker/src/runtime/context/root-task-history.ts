import { Buffer } from "node:buffer"
import type { TaskGraphCurrentState } from "../subagents/task-graph-command-port.js"
import { isTerminalSubagentStatus } from "../subagents/types.js"
import type { ContextSeedBlock } from "./step-context-builder.js"
import { filterRootTaskHistoryLessonsForEmittedNodes, sanitizeRootTaskHistoryNodeLessonForCrossSession, type RootTaskHistoryNodeLesson } from "./root-task-history-lesson-projection.js"
import { parseRootTaskHistoryReportedOutputsFromGraph, type RootTaskHistoryReportedOutput } from "./root-task-history-result-counts.js"
import * as rootTaskHistoryPlanShape from "./root-task-history-plan-shape.js"
import type { RootTaskHistoryBranchReplacementEpisode } from "./root-task-history-branch-replacement-history.js"
import { isDenseRootTaskHistoryArray, parseRootTaskHistoryCandidate, type RootTaskHistoryCandidate, type RootTaskHistoryCandidateNode, type RootTaskHistorySafeNode } from "./root-task-history-candidate-codec.js"
export type ValidatedRootTaskHistoryOutcome = Readonly<{
  sourceTurnId: string
  sourceRootTaskId: string
  terminalSequence: bigint; terminalXid8?: string; terminalWitnessEventId?: string; sourceSessionDiffers?: boolean
  taskGraph: TaskGraphCurrentState
  sourceNodeOrdinals?: readonly number[]
  nodeLessons?: readonly (RootTaskHistoryNodeLesson | undefined)[]
  reportedOutputs?: readonly (RootTaskHistoryReportedOutput | undefined)[]
  branchReplacementEpisode?: RootTaskHistoryBranchReplacementEpisode
}>
type SelectedTurn = { label: string; candidate: RootTaskHistoryCandidate; nodes: RootTaskHistoryCandidateNode[]; lessonOrdinals: Set<number>; reportedOutputOrdinals: Set<number>; footprintOrdinals: Set<number>; planShape?: rootTaskHistoryPlanShape.RootTaskHistoryPlanShape; branchReplacementEpisode?: RootTaskHistoryBranchReplacementEpisode }
const MAX_CANDIDATES = 64
const MAX_TURNS = 2
const MAX_NODES = 8
const MAX_CONTENT_BYTES = 8 * 1024
function compare(left: string, right: string): number { return left < right ? -1 : left > right ? 1 : 0 }
function copyOutcome(value: object, outputs?: readonly (RootTaskHistoryReportedOutput | undefined)[]): unknown {
  try {
    const prototype = Object.getPrototypeOf(value), keys = Reflect.ownKeys(value)
    if ((prototype !== Object.prototype && prototype !== null) || keys.some(key => typeof key !== "string")) return null
    const descriptors = Object.getOwnPropertyDescriptors(value), copy: Record<string, unknown> = Object.create(null) as Record<string, unknown>
    for (const key of keys as string[]) {
      if (key === "reportedOutputs") continue
      const descriptor = descriptors[key]
      if (key === "branchReplacementEpisode" && (!descriptor || !("value" in descriptor) || !descriptor.enumerable)) continue
      if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) return null
      copy[key] = descriptor.value
    }
    if (outputs) copy.reportedOutputs = outputs
    return copy
  } catch { return null }
}
function prepareCrossSessionOutcome(value: unknown, crossSession: boolean): unknown {
  if (!crossSession || !value || typeof value !== "object" || Array.isArray(value)) return value
  try {
    const locality = Object.getOwnPropertyDescriptor(value, "sourceSessionDiffers")
    const supplied = Object.getOwnPropertyDescriptor(value, "reportedOutputs")
    if (supplied && (!supplied.enumerable || !("value" in supplied))) return copyOutcome(value)
    if (!locality) return supplied ? copyOutcome(value) : value
    if (!("value" in locality)) return null
    if (!locality.enumerable) return supplied ? copyOutcome(value) : value
    if (locality.value === false || locality.value !== true || supplied) return value
    const graph = Object.getOwnPropertyDescriptor(value, "taskGraph")
    if (!graph || !graph.enumerable || !("value" in graph)) return null
    const outputs = parseRootTaskHistoryReportedOutputsFromGraph(graph.value)
    return outputs?.some(Boolean) ? copyOutcome(value, outputs) : value
  } catch { return null }
}
function content(turns: readonly Readonly<{ label: string; nodes: readonly RootTaskHistorySafeNode[]; planShape?: rootTaskHistoryPlanShape.RootTaskHistoryPlanShape; branchReplacementEpisode?: RootTaskHistoryBranchReplacementEpisode }>[], crossSession = false) {
  return {
    kind: "root_task_history",
    informationalOnly: true,
    advisoryOnly: true, notCurrentEvidence: true,
    ...(crossSession ? { historical: true } : {}),
    label: "Earlier outcomes for the same verifier objective; advisory context only.",
    turns,
  }
}
function emittedNodes(turn: SelectedTurn, withLessons: boolean, withReportedOutputs: boolean): RootTaskHistorySafeNode[] {
  const facts = withLessons && turn.candidate.lessonsBySourceOrdinal
    ? filterRootTaskHistoryLessonsForEmittedNodes(turn.candidate.lessonsBySourceOrdinal, [...turn.lessonOrdinals], turn.nodes.map(node => node.nodeOrdinal)) : []
  const byOrdinal = new Map<number, RootTaskHistoryNodeLesson>()
  for (const fact of facts) if (fact) byOrdinal.set(fact.nodeOrdinal, fact)
  return turn.nodes.map(node => {
    const lesson = byOrdinal.get(node.nodeOrdinal), publicLesson = lesson && turn.candidate.sourceSessionDiffers ? sanitizeRootTaskHistoryNodeLessonForCrossSession(lesson) : lesson,
      priorScoutQueryFootprint = !turn.candidate.sourceSessionDiffers && turn.footprintOrdinals.has(node.nodeOrdinal) ? node.priorScoutQueryFootprint : undefined
    const reportedOutput = withReportedOutputs && turn.reportedOutputOrdinals.has(node.nodeOrdinal) ? node.reportedOutput : undefined
    return { ...node.projection, ...(reportedOutput ? { reportedOutput } : {}), ...(priorScoutQueryFootprint ? { priorScoutQueryFootprint } : {}), ...(publicLesson ? { lesson: publicLesson } : {}) }
  })
}
function emittedTurns(turns: readonly SelectedTurn[], withLessons: boolean, withReportedOutputs: boolean) {
  return turns.map(turn => ({ label: turn.label, nodes: emittedNodes(turn, withLessons, withReportedOutputs),
    ...(turn.planShape ? { planShape: turn.planShape } : {}),
    ...(turn.branchReplacementEpisode ? { branchReplacementEpisode: turn.branchReplacementEpisode } : {}) }))
}
function withinContentLimit(turns: readonly SelectedTurn[], withLessons = false, withReportedOutputs = false, crossSession = false): boolean {
  const serialized = JSON.stringify({ id: "root-task-history", content: content(emittedTurns(turns, withLessons, withReportedOutputs), crossSession) })
  return typeof serialized === "string" && Buffer.byteLength(serialized, "utf8") <= MAX_CONTENT_BYTES
}
function orderCandidates(values: readonly RootTaskHistoryCandidate[], crossSession: boolean): RootTaskHistoryCandidate[] {
  const byIdentity = new Map<string, RootTaskHistoryCandidate>(), conflicts = new Set<string>()
  for (const value of values) {
    if (conflicts.has(value.identity)) continue
    const previous = byIdentity.get(value.identity)
    if (!previous) byIdentity.set(value.identity, value)
    else if (previous.terminalSequence !== value.terminalSequence || previous.sourceSessionDiffers !== value.sourceSessionDiffers
      || previous.terminalXid8 !== value.terminalXid8 || previous.terminalWitnessEventId !== value.terminalWitnessEventId
      || JSON.stringify(previous.safeNodes) !== JSON.stringify(value.safeNodes) || JSON.stringify(previous.planShape) !== JSON.stringify(value.planShape)) {
      byIdentity.delete(value.identity); conflicts.add(value.identity)
    } else if (JSON.stringify(previous.branchReplacementEpisode) !== JSON.stringify(value.branchReplacementEpisode)) {
      const { branchReplacementEpisode: _episode, ...withoutEpisode } = previous
      byIdentity.set(value.identity, withoutEpisode)
    }
  }
  return [...byIdentity.values()].sort((left, right) => crossSession
    ? left.terminalXid8! > right.terminalXid8! ? -1 : left.terminalXid8! < right.terminalXid8! ? 1 : compare(right.sourceTurnId, left.sourceTurnId)
    : left.terminalSequence > right.terminalSequence ? -1
      : left.terminalSequence < right.terminalSequence ? 1 : compare(left.identity, right.identity))
}

function selectWithinBudget(ordered: readonly RootTaskHistoryCandidate[], crossSession: boolean): SelectedTurn[] {
  const turns: SelectedTurn[] = []
  let nodeCount = 0
  for (const value of ordered) {
    if (turns.length >= MAX_TURNS || nodeCount >= MAX_NODES) break
    const entry: SelectedTurn = { label: "earlier terminal attempt", candidate: value, nodes: [], lessonOrdinals: new Set(), reportedOutputOrdinals: new Set(), footprintOrdinals: new Set() }
    if (!value.sourceSessionDiffers && value.branchReplacementEpisode) entry.branchReplacementEpisode = value.branchReplacementEpisode
    for (const node of value.safeNodes) {
      if (nodeCount >= MAX_NODES) break
      entry.nodes.push(node)
      if (node.lesson) entry.lessonOrdinals.add(node.nodeOrdinal)
      if (node.reportedOutput) entry.reportedOutputOrdinals.add(node.nodeOrdinal); if (node.priorScoutQueryFootprint) entry.footprintOrdinals.add(node.nodeOrdinal)
      nodeCount += 1
    }
    rootTaskHistoryPlanShape.attachCompleteRootTaskHistoryPlanShape(entry, value.planShape, entry.nodes.map(node => node.nodeOrdinal))
    if (entry.nodes.length) turns.push(entry)
  }
  if (!turns.length) return turns
  while (!withinContentLimit(turns, true, true, crossSession)) {
    const turn = [...turns].reverse().find(value => value.branchReplacementEpisode)
    if (!turn) break
    delete turn.branchReplacementEpisode
  }
  if (!withinContentLimit(turns, true, true, crossSession) && withinContentLimit(turns, true, false, crossSession)) {
    for (const turn of turns) turn.reportedOutputOrdinals.clear()
  }
  for (const turn of [...turns].reverse()) for (const node of [...turn.nodes].reverse()) if (!withinContentLimit(turns, true, true, crossSession)) turn.footprintOrdinals.delete(node.nodeOrdinal)
  rootTaskHistoryPlanShape.dropRootTaskHistoryPlanShapesUntilFits(turns, selectedTurns => withinContentLimit(selectedTurns, true, true, crossSession))
  if (!withinContentLimit(turns, true, true, crossSession)) {
    for (const turn of [...turns].reverse()) for (const node of [...turn.nodes].reverse()) turn.reportedOutputOrdinals.delete(node.nodeOrdinal)
  }
  while (!withinContentLimit(turns, true, false, crossSession)) {
    const turn = [...turns].reverse().find(value => value.lessonOrdinals.size > 0)
    const node = turn && [...turn.nodes].reverse().find(value => turn.lessonOrdinals.has(value.nodeOrdinal))
    if (!turn || !node) break
    turn.lessonOrdinals.delete(node.nodeOrdinal)
  }
  while (!withinContentLimit(turns, false, false, crossSession)) {
    const turn = turns.at(-1), node = turn?.nodes.pop()
    if (!turn || !node) return []
    turn.lessonOrdinals.delete(node.nodeOrdinal); turn.reportedOutputOrdinals.delete(node.nodeOrdinal)
    if (!turn.nodes.length) turns.pop()
  }
  return turns
}

function isTerminalOnly(candidate: RootTaskHistoryCandidate): boolean {
  return !candidate.planShape && !candidate.branchReplacementEpisode && candidate.safeNodes.every(node =>
    isTerminalSubagentStatus(node.projection.status) && !node.lesson && !node.projection.negativeReasonHints
      && !node.reportedOutput && !node.priorScoutQueryFootprint)
}

function hasEmittedPassedCheck(turn: SelectedTurn, visibleNodes: readonly RootTaskHistorySafeNode[]): boolean {
  return visibleNodes.some(node => node.lesson?.passedCriteria?.some(({ check }) => {
    if (check.kind !== "findings_from_scout_dependency" && check.kind !== "findings_cover_scout_candidates_gte") return true
    const scout = turn.nodes.find(node => node.nodeOrdinal === check.dependencyNodeOrdinal)?.projection
    return scout?.taskKind === "scout" && scout.status === "completed"
  }))
}

/** Confirms a source outcome's passed lesson survives the projector's node and content limits. */
export function rootTaskHistoryEmitsPassedCheck(
  outcomes: readonly ValidatedRootTaskHistoryOutcome[], source: Pick<ValidatedRootTaskHistoryOutcome, "sourceTurnId" | "sourceRootTaskId">,
): boolean {
  if (!Array.isArray(outcomes) || outcomes.length === 0 || outcomes.length > MAX_CANDIDATES || !isDenseRootTaskHistoryArray(outcomes)) return false
  const parsed = outcomes.map(value => parseRootTaskHistoryCandidate(prepareCrossSessionOutcome(value, true), true))
  if (parsed.some(value => value === null)) return false
  const turns = selectWithinBudget(orderCandidates(parsed as RootTaskHistoryCandidate[], true), true)
  const matches = turns.flatMap((turn, index) => turn.candidate.sourceTurnId === source.sourceTurnId
    && turn.candidate.sourceRootTaskId === source.sourceRootTaskId ? [index] : [])
  if (matches.length !== 1) return false
  const index = matches[0]!, visible = emittedTurns(turns, true, true)[index]
  return Boolean(visible && hasEmittedPassedCheck(turns[index]!, visible.nodes))
}

function retainCertifiedPassedLesson(
  ordered: readonly RootTaskHistoryCandidate[], turns: readonly SelectedTurn[], baseline: ReturnType<typeof emittedTurns>,
): ReturnType<typeof emittedTurns> {
  const [newest, older] = turns
  if (!newest || !older || !isTerminalOnly(older.candidate)
    || baseline[0]!.nodes.some(node => node.lesson || node.negativeReasonHints)) return baseline

  const newestProjection = JSON.stringify(baseline[0])
  for (const candidate of ordered.slice(MAX_TURNS)) {
    if (!candidate.sourceSessionDiffers || !candidate.safeNodes.some(node => node.lesson?.passedCriteria?.length)) continue
    const selected = selectWithinBudget([newest.candidate, candidate], true)
    const emitted = emittedTurns(selected, true, true)
    if (emitted.length === MAX_TURNS && JSON.stringify(emitted[0]) === newestProjection
      && hasEmittedPassedCheck(selected[1]!, emitted[1]!.nodes)) return emitted
  }
  return baseline
}
/** Projects bounded typed historical outcomes; private source identity is used only for ordering and deduplication. */
export function projectRootTaskHistory(
  outcomes: readonly ValidatedRootTaskHistoryOutcome[],
  crossSession = false,
  options?: Readonly<{ retainCertifiedPassedLesson?: boolean }>,
): ContextSeedBlock | undefined {
  if (!Array.isArray(outcomes) || outcomes.length === 0 || outcomes.length > MAX_CANDIDATES || !isDenseRootTaskHistoryArray(outcomes)) return undefined
  const candidates = outcomes.map(value => parseRootTaskHistoryCandidate(prepareCrossSessionOutcome(value, crossSession), crossSession))
  if (candidates.some(value => value === null)) return undefined
  const ordered = orderCandidates(candidates as RootTaskHistoryCandidate[], crossSession)
  const turns = selectWithinBudget(ordered, crossSession)
  if (!turns.length) return undefined
  const baseline = emittedTurns(turns, true, true)
  const emitted = crossSession && options?.retainCertifiedPassedLesson && ordered.length > MAX_TURNS
    ? retainCertifiedPassedLesson(ordered, turns, baseline) : baseline
  return { id: "root-task-history", content: content(emitted, crossSession) }
}
