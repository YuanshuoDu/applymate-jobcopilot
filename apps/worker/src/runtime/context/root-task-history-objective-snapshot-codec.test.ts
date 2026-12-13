import { Buffer } from "node:buffer"
import { describe, expect, it } from "vitest"
import type { HarnessModelRequest, ModelAdapter } from "@jobcopilot/agent-model"
import { appendCanonicalRootTaskHistoryOutcomes } from "../canonical-turn-root-task-history.js"
import { evaluateTaskGraphObjectiveCoverage } from "../planning/task-graph-objective-coverage.js"
import { appendTaskGraphProposal, createInitialTaskGraphState } from "../planning/task-graph.js"
import {
  evaluateTaskGraphVerification, TASK_GRAPH_VERIFICATION_EVIDENCE_SCHEMA_VERSION, TASK_GRAPH_VERIFICATION_SCHEMA_VERSION,
  validateTaskGraphVerificationContract, type TaskGraphVerificationContract,
} from "../planning/task-graph-verification.js"
import type { TaskGraphCommandPort } from "../subagents/task-graph-command-port.js"
import { ROLE_RESULT_SCHEMA, validateRoleResult } from "../subagents/role-results.js"
import { taskGraphResultDigest } from "../subagents/task-graph-pg-verification.js"
import { TASK_GRAPH_VERIFIER_VERSION } from "../subagents/task-graph-verification-report.js"
import { createTaskGraphPlanningTool } from "../tools/planning-executors.js"
import { buildModelRequest } from "../turns/turn-engine-messages.js"
import { resolveRootTaskVerificationRequirements } from "./root-task-objective.js"
import { deriveRootTaskHistoryPassedCriteria } from "./root-task-history-passed-criteria.js"
import { StepContextBuilder } from "./step-context-builder.js"
import { projectRootTaskHistory, type ValidatedRootTaskHistoryOutcome } from "./root-task-history.js"
import { rootTaskHistoryObjectiveDigest, rootTaskHistoryOrigin } from "./root-task-history-fence.js"
import {
  createRootTaskHistoryObjectiveSnapshotIdentity, createRootTaskHistoryObjectiveSnapshotPayload,
  readRootTaskHistoryObjectiveSnapshotPayload, rootTaskHistoryObjectiveSnapshotKey,
} from "./root-task-history-objective-snapshot-codec.js"
import type { RootTaskHistoryFence } from "./root-task-history-fence.js"
import type { RootTaskHistoryNodeLesson } from "./root-task-history-lesson-schema.js"
import type { RootTaskHistorySessionAuthorization } from "./root-task-history-session-memory.js"

const auth: RootTaskHistorySessionAuthorization = { eventId: "agent-root-task-history-auth", sessionId: "session-current", userId: "user-1",
  consentVersion: 7, consentEnabled: true, gateEnabledAtCapture: false }
const fence: RootTaskHistoryFence = { currentStartSequence: 3n, currentStartWitness: { eventId: "start-witness", xid8: "100" },
  objectiveDigest: "a".repeat(64), currentOrigin: JSON.stringify(["user", "none"]) }
const identityInput = { lease: { userId: "user-1", sessionId: "session-current" }, authorization: auth, fence,
  acceptedInputRevision: 0n, steerEvidence: { kind: "no_accepted_steer" as const } }
const explicitObjectiveInput = { ...identityInput, fence: { ...fence,
  currentOrigin: '["user","objective_task_graph_execution",1]' } }
const passedAnalystLesson = {
  ordinalScope: "source_graph_local", advisoryOnly: true, notCurrentEvidence: true, nodeOrdinal: 1, criterionFailures: [],
  passedCriteria: [
    { criterionOrdinal: 1, status: "passed", check: { role: "analyst", kind: "finding_count_gte", minimum: 1 } },
    { criterionOrdinal: 2, status: "passed", check: { role: "analyst", kind: "evidence_count_gte", minimum: 1 } },
  ],
} as const satisfies RootTaskHistoryNodeLesson

function outcome(turn: string, root: string, xid8: string, nodes = 1): ValidatedRootTaskHistoryOutcome {
  const taskGraph = { revision: 4, nodes: Array.from({ length: nodes }, (_, index) => ({
    templateId: index % 2 ? "analyst" : "scout", status: "completed", goal: "PRIVATE RAW GOAL", resultProjection: { query: "PRIVATE QUERY" },
    discoveryQueryFootprint: { location: "PRIVATE LOCATION", cursor: "PRIVATE CURSOR", jobId: "PRIVATE JOB" },
  })) }
  return { sourceTurnId: turn, sourceRootTaskId: root, terminalSequence: 20n, terminalXid8: xid8,
    terminalWitnessEventId: `witness-${turn}`, sourceSessionDiffers: true,
    taskGraph: taskGraph as unknown as ValidatedRootTaskHistoryOutcome["taskGraph"] }
}

function analystSnapshot(lesson: RootTaskHistoryNodeLesson = passedAnalystLesson, status: "completed" | "failed" = "completed") {
  const identity = createRootTaskHistoryObjectiveSnapshotIdentity(explicitObjectiveInput)!
  const source = outcome("prior-turn", "prior-root", "19")
  const taskGraph = { ...source.taskGraph, nodes: source.taskGraph.nodes.map(node => ({ ...node, templateId: "analyst", status })) }
  const payload = createRootTaskHistoryObjectiveSnapshotPayload(identity, [{ ...source, taskGraph, nodeLessons: [lesson] }])
  expect(payload).not.toBeNull()
  return { identity, payload }
}

describe("root task history objective snapshot codec", () => {
  it("binds the identity to fence objective, canonical origin, authorization, revision and no-steer evidence", () => {
    const identity = createRootTaskHistoryObjectiveSnapshotIdentity(identityInput)
    expect(identity).toMatchObject({ sessionId: "session-current", userId: "user-1", authorizationEventId: auth.eventId,
      consentVersion: 7, gateEnabledAtCapture: false, objectiveDigest: "a".repeat(64), canonicalOrigin: '["user","none"]',
      intentKind: null, intentVersion: null, acceptedInputRevision: "0", steerEvidence: "no_accepted_steer",
      startWitnessEventId: "start-witness", startWitnessXid8: "100" })
    expect(rootTaskHistoryObjectiveSnapshotKey(identity!)).not.toBe(rootTaskHistoryObjectiveSnapshotKey({ ...identity!, acceptedInputRevision: "1" }))
    expect(createRootTaskHistoryObjectiveSnapshotIdentity({ ...identityInput, authorization: { ...auth, userId: "other" } })).toBeNull()
    expect(createRootTaskHistoryObjectiveSnapshotIdentity({ ...identityInput, steerEvidence: { kind: "accepted_steer" } })).toBeNull()
    expect(createRootTaskHistoryObjectiveSnapshotIdentity({ ...identityInput, fence: { ...fence, objectiveDigest: "bad" } })).toBeNull()
    expect(createRootTaskHistoryObjectiveSnapshotIdentity({ ...identityInput, fence: { ...fence, currentStartWitness: undefined } })).toBeNull()
    expect(rootTaskHistoryObjectiveSnapshotKey(identity!)).not.toBe(rootTaskHistoryObjectiveSnapshotKey({ ...identity!, startWitnessXid8: "101" }))
  })

  it("keys and replays persisted snapshots only for the exact canonical origin and typed intent", () => {
    const noIntent = createRootTaskHistoryObjectiveSnapshotIdentity(identityInput)!
    const intent = { kind: "interactive_discovery_shortlist", version: 1 }
    const userOrigin = rootTaskHistoryOrigin("user", { intent })!
    const automationOrigin = rootTaskHistoryOrigin("automation", { intent })!
    const typedIntent = createRootTaskHistoryObjectiveSnapshotIdentity({ ...identityInput, fence: {
      ...fence, currentOrigin: userOrigin,
    } })!
    const sameIntentDifferentOrigin = createRootTaskHistoryObjectiveSnapshotIdentity({ ...identityInput, fence: {
      ...fence, currentOrigin: automationOrigin,
    } })!

    expect(typedIntent).toMatchObject({ canonicalOrigin: '["user","interactive_discovery_shortlist",1]',
      intentKind: "interactive_discovery_shortlist", intentVersion: 1 })
    expect(sameIntentDifferentOrigin).toMatchObject({ canonicalOrigin: '["automation","interactive_discovery_shortlist",1]',
      intentKind: "interactive_discovery_shortlist", intentVersion: 1 })
    expect(rootTaskHistoryObjectiveSnapshotKey(noIntent)).not.toBe(rootTaskHistoryObjectiveSnapshotKey(typedIntent))
    expect(rootTaskHistoryObjectiveSnapshotKey(typedIntent)).not.toBe(rootTaskHistoryObjectiveSnapshotKey(sameIntentDifferentOrigin))

    const typedPayload = createRootTaskHistoryObjectiveSnapshotPayload(typedIntent, [])!
    const otherOriginPayload = createRootTaskHistoryObjectiveSnapshotPayload(sameIntentDifferentOrigin, [])!
    expect(typedPayload).toMatchObject({ canonicalOrigin: typedIntent.canonicalOrigin,
      intentKind: typedIntent.intentKind, intentVersion: typedIntent.intentVersion, outcomes: [] })
    expect(readRootTaskHistoryObjectiveSnapshotPayload(typedPayload, typedIntent)).toEqual([])
    expect(readRootTaskHistoryObjectiveSnapshotPayload(typedPayload, noIntent)).toBeNull()
    expect(readRootTaskHistoryObjectiveSnapshotPayload(typedPayload, sameIntentDifferentOrigin)).toBeNull()
    expect(readRootTaskHistoryObjectiveSnapshotPayload(otherOriginPayload, typedIntent)).toBeNull()
    expect(createRootTaskHistoryObjectiveSnapshotIdentity({ ...identityInput, fence: {
      ...fence, currentOrigin: JSON.stringify(["user", "interactive_discovery_shortlist", 2]),
    } })).toBeNull()
    expect(createRootTaskHistoryObjectiveSnapshotIdentity({ ...identityInput, fence: {
      ...fence, currentOrigin: JSON.stringify(["user", "other_intent", 1]),
    } })).toBeNull()
  })

  it("round-trips an explicit Objective v2 snapshot under only its original identity", () => {
    const explicit = createRootTaskHistoryObjectiveSnapshotIdentity(explicitObjectiveInput)!
    expect(explicit).toMatchObject({ schemaVersion: "agent-harness.v2.root-task-history-objective-snapshot.v2",
      intentKind: "objective_task_graph_execution", intentVersion: 1 })
    const legacy = createRootTaskHistoryObjectiveSnapshotIdentity(identityInput)!
    expect(rootTaskHistoryObjectiveSnapshotKey(explicit)).not.toBe(rootTaskHistoryObjectiveSnapshotKey(legacy))
    const payload = createRootTaskHistoryObjectiveSnapshotPayload(explicit, [outcome("prior-turn", "prior-root", "19")])
    expect(readRootTaskHistoryObjectiveSnapshotPayload(payload, explicit)).toMatchObject([{ sourceTurnId: "prior-turn", terminalXid8: "19" }])
    expect(readRootTaskHistoryObjectiveSnapshotPayload(payload, legacy)).toBeNull()
    expect(readRootTaskHistoryObjectiveSnapshotPayload(payload, { ...explicit, userId: "foreign" })).toBeNull()
    expect(createRootTaskHistoryObjectiveSnapshotIdentity({ ...identityInput, fence: { ...fence,
      currentOrigin: '["automation","objective_task_graph_execution",1]' } })).toBeNull()
  })

  it("reads a valid Analyst lesson straight from the encoder", () => {
    const { identity, payload } = analystSnapshot()
    expect(readRootTaskHistoryObjectiveSnapshotPayload(payload, identity)).toMatchObject([
      { sourceTurnId: "prior-turn", terminalXid8: "19", nodeLessons: [passedAnalystLesson] },
    ])
  })

  it("reads the same Analyst lesson after JSONB-style ordering of nested object keys", () => {
    const { identity, payload } = analystSnapshot()
    const encoded = JSON.stringify(payload)
    const reordered: unknown = JSON.parse(encoded, (_key, value: unknown) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return value
      return Object.fromEntries(Object.entries(value).sort(([left], [right]) =>
        Buffer.byteLength(left) - Buffer.byteLength(right) || Buffer.compare(Buffer.from(left), Buffer.from(right))))
    })
    expect(JSON.stringify(reordered)).not.toBe(encoded)
    expect(readRootTaskHistoryObjectiveSnapshotPayload(reordered, identity)).toMatchObject([{ nodeLessons: [passedAnalystLesson] }])
    expect(readRootTaskHistoryObjectiveSnapshotPayload(reordered, { ...identity, acceptedInputRevision: "1" })).toBeNull()
  })

  it("rejects changed safety flags, missing or extra keys, out-of-order criteria, and mismatched roles", () => {
    const { identity, payload } = analystSnapshot()
    const [finding, evidence] = passedAnalystLesson.passedCriteria
    const { notCurrentEvidence: _notCurrentEvidence, ...missingFlag } = passedAnalystLesson
    const invalidLessons = [
      { ...passedAnalystLesson, advisoryOnly: false },
      missingFlag,
      { ...passedAnalystLesson, passedCriteria: [{ ...finding, proofRef: "private" }, evidence] },
      { ...passedAnalystLesson, passedCriteria: [evidence, finding] },
      { ...passedAnalystLesson, passedCriteria: [{ ...finding, check: { ...finding.check, role: "scout" } }, evidence] },
    ]
    for (const lesson of invalidLessons) {
      const saved = JSON.parse(JSON.stringify(payload)) as { outcomes: { nodeLessons: unknown[] }[] }
      saved.outcomes[0]!.nodeLessons[0] = lesson
      expect(readRootTaskHistoryObjectiveSnapshotPayload(saved, identity)).toBeNull()
    }
  })

  it("still rejects a failure descriptor that only the same-session lesson may retain", () => {
    const failedLesson: RootTaskHistoryNodeLesson = {
      ordinalScope: "source_graph_local", advisoryOnly: true, notCurrentEvidence: true, nodeOrdinal: 1,
      criterionFailures: [{ criterionOrdinal: 1, status: "failed", reasonCode: "criterion_not_met" }],
    }
    const { identity, payload } = analystSnapshot(failedLesson, "failed")
    expect(readRootTaskHistoryObjectiveSnapshotPayload(payload, identity)).toMatchObject([{ nodeLessons: [failedLesson] }])
    const saved = JSON.parse(JSON.stringify(payload)) as { outcomes: { nodeLessons: unknown[] }[] }
    saved.outcomes[0]!.nodeLessons[0] = { ...failedLesson, criterionFailures: [{
      ...failedLesson.criterionFailures[0], check: passedAnalystLesson.passedCriteria[0].check,
    }] }
    expect(readRootTaskHistoryObjectiveSnapshotPayload(saved, identity)).toBeNull()
  })

  it("stores only ordered minimal prior-session projections and strips raw graph and Scout query data", () => {
    const identity = createRootTaskHistoryObjectiveSnapshotIdentity(identityInput)!
    const payload = createRootTaskHistoryObjectiveSnapshotPayload(identity, [
      outcome("older", "root-old", "9", 4),
      outcome("latest", "root-latest", "10", 4),
      outcome("oldest", "root-oldest", "2", 4),
    ])
    expect(payload).not.toBeNull()
    expect(Buffer.byteLength(JSON.stringify(payload), "utf8")).toBeLessThanOrEqual(8192)
    const serialized = JSON.stringify(payload)
    for (const privateValue of ["PRIVATE RAW GOAL", "PRIVATE QUERY", "PRIVATE LOCATION", "PRIVATE CURSOR", "PRIVATE JOB", "discoveryQueryFootprint", "resultProjection"]) {
      expect(serialized).not.toContain(privateValue)
    }
    const replay = readRootTaskHistoryObjectiveSnapshotPayload(payload, identity)
    expect(replay).toHaveLength(2)
    expect(replay?.map(value => value.sourceTurnId)).toEqual(["latest", "older"])
    expect(replay?.reduce((sum, value) => sum + value.taskGraph.nodes.length, 0)).toBe(8)
    expect(replay?.map(value => value.terminalXid8)).toEqual(["10", "9"])
    const block = projectRootTaskHistory(replay!, true)
    expect(JSON.stringify(block)).not.toContain("discoveryQueryFootprint")
    expect(JSON.stringify(block)).not.toContain("PRIVATE")
  })

  it("persists an empty array as a valid immutable value and rejects unsafe source outcomes", () => {
    const identity = createRootTaskHistoryObjectiveSnapshotIdentity(identityInput)!
    const empty = createRootTaskHistoryObjectiveSnapshotPayload(identity, [])
    expect(readRootTaskHistoryObjectiveSnapshotPayload(empty, identity)).toEqual([])
    expect(createRootTaskHistoryObjectiveSnapshotPayload(identity, [
      { ...outcome("same-session", "root", "50"), sourceSessionDiffers: false },
    ])).toBeNull()
    expect(createRootTaskHistoryObjectiveSnapshotPayload(identity, [outcome("future", "root", "100")])).toBeNull()
    expect(createRootTaskHistoryObjectiveSnapshotPayload(identity, [outcome("malformed-xid", "root", "010")])).toBeNull()
  })

  it("fails replay closed on signature, schema, chronology, node-bound, or footprint tampering", () => {
    const identity = createRootTaskHistoryObjectiveSnapshotIdentity(identityInput)!
    const payload = createRootTaskHistoryObjectiveSnapshotPayload(identity, [outcome("source", "root", "90")])!
    expect(readRootTaskHistoryObjectiveSnapshotPayload(payload, { ...identity, objectiveDigest: "b".repeat(64) })).toBeNull()
    const extra = JSON.parse(JSON.stringify(payload)) as Record<string, unknown>
    const outcomes = extra.outcomes as Array<Record<string, unknown>>
    const graph = outcomes[0]!.taskGraph as { nodes: Array<Record<string, unknown>> }
    graph.nodes[0]!.discoveryQueryFootprint = { location: "hidden" }
    expect(readRootTaskHistoryObjectiveSnapshotPayload(extra, identity)).toBeNull()
    const future = JSON.parse(JSON.stringify(payload)) as Record<string, unknown>
    const futureOutcomes = future.outcomes as Array<Record<string, unknown>>
    futureOutcomes[0]!.terminalXid8 = "100"
    expect(readRootTaskHistoryObjectiveSnapshotPayload(future, identity)).toBeNull()
    const legacy = { ...JSON.parse(JSON.stringify(payload)), schemaVersion: "agent-harness.v2.root-task-history-objective-snapshot.v1" }
    expect(readRootTaskHistoryObjectiveSnapshotPayload(legacy, identity)).toBeNull()
  })
})

function historyOutcome(
  id: string, xid: string, nodes: ReadonlyArray<readonly [templateId: string, status: string]>,
  lessons?: readonly (RootTaskHistoryNodeLesson | undefined)[], ordinals?: readonly number[],
): ValidatedRootTaskHistoryOutcome {
  const prior = outcome(id, `root-${id}`, xid)
  return {
    ...prior, taskGraph: { revision: 1, nodes: nodes.map(([templateId, status]) => ({ templateId, status })) } as unknown as typeof prior.taskGraph,
    ...(lessons ? { nodeLessons: lessons } : {}), ...(ordinals ? { sourceNodeOrdinals: ordinals } : {}),
  }
}

const latest = historyOutcome("latest", "90", [["analyst", "failed"]])
const second = historyOutcome("second", "80", [["scout", "interrupted"]])
const passed = historyOutcome("learned", "70", [["analyst", "completed"]], [passedAnalystLesson])
const failedLesson: RootTaskHistoryNodeLesson = {
  ordinalScope: "source_graph_local", advisoryOnly: true, notCurrentEvidence: true, nodeOrdinal: 1,
  criterionFailures: [{ criterionOrdinal: 1, status: "failed", reasonCode: "criterion_not_met" }],
}
const repairLesson: RootTaskHistoryNodeLesson = {
  ordinalScope: "source_graph_local", advisoryOnly: true, notCurrentEvidence: true, nodeOrdinal: 2, criterionFailures: [],
  successfulRepairs: [{ targetNodeOrdinal: 1, targetCriterionOrdinals: [1], status: "passed" }],
}
const dependencyLesson: RootTaskHistoryNodeLesson = {
  ...passedAnalystLesson, passedCriteria: [{
    criterionOrdinal: 1, status: "passed", check: { role: "analyst", kind: "findings_from_scout_dependency", dependencyNodeOrdinal: 2 },
  }],
}

describe("verified lesson retention in explicit Objective snapshots", () => {
  const identity = createRootTaskHistoryObjectiveSnapshotIdentity(explicitObjectiveInput)!
  const capture = (inputs: readonly ValidatedRootTaskHistoryOutcome[]) => createRootTaskHistoryObjectiveSnapshotPayload(identity, inputs)
  const replay = (payload: unknown) => readRootTaskHistoryObjectiveSnapshotPayload(payload, identity)

  it("retains the newest turn and one verified lesson, with the original v2 replay shape", () => {
    const existing = JSON.stringify(capture([latest, second]))
    const payload = capture([second, passed, latest])
    const reopened = replay(JSON.parse(JSON.stringify(payload)))
    expect(reopened).toMatchObject([
      { sourceTurnId: "latest", terminalXid8: "90" },
      { sourceTurnId: "learned", terminalXid8: "70", sourceNodeOrdinals: [1], nodeLessons: [passedAnalystLesson] },
    ])
    const observation = JSON.stringify(projectRootTaskHistory(reopened!, true))
    expect(observation).toContain('"passedCriteria"')
    expect(observation).toContain('"notCurrentEvidence":true')
    expect(observation).not.toContain("witness-learned")
    expect(replay(JSON.parse(existing))?.map(value => value.sourceTurnId)).toEqual(["latest", "second"])
  })

  it("leaves ordinary and interactive-discovery snapshots on recency selection", () => {
    for (const origin of ['["user","none"]', '["user","interactive_discovery_shortlist",1]']) {
      const legacy = createRootTaskHistoryObjectiveSnapshotIdentity({ ...identityInput, fence: { ...fence, currentOrigin: origin } })!
      expect(createRootTaskHistoryObjectiveSnapshotPayload(legacy, [latest, second, passed]))
        .toEqual(createRootTaskHistoryObjectiveSnapshotPayload(legacy, [latest, second]))
    }
  })

  it("keeps a usable passed lesson in either recent slot", () => {
    const recentPass = { ...passed, terminalXid8: "85" }
    for (const retained of [[latest, recentPass], [recentPass, second]]) {
      expect(capture([...retained, { ...passed, sourceTurnId: "extra-older", terminalWitnessEventId: "witness-extra" }]))
        .toEqual(capture(retained))
    }
  })

  it("preserves a failure or a verified repair in the second slot", () => {
    const failure = historyOutcome("recent-failure", "80", [["analyst", "failed"]], [failedLesson])
    const repair = historyOutcome("recent-repair", "80", [["analyst", "failed"], ["analyst", "completed"]], [failedLesson, repairLesson])
    for (const prior of [failure, repair]) {
      const retained = capture([latest, prior, passed])
      expect(retained).toEqual(capture([latest, prior]))
      expect(replay(retained)?.[1]?.nodeLessons).toContainEqual(failedLesson)
    }
    expect(JSON.stringify(projectRootTaskHistory(replay(capture([latest, repair, passed]))!, true))).toContain('"successfulRepairs"')
  })

  it("preserves the latest verified repair while replacing a terminal-only second slot", () => {
    const newestRepair = historyOutcome("latest-repair", "90", [["analyst", "failed"], ["analyst", "completed"]], [failedLesson, repairLesson])
    const prior = replay(capture([newestRepair, second]))
    const withPassed = replay(capture([newestRepair, second, passed]))
    expect(withPassed?.[0]).toEqual(prior?.[0])
    expect(withPassed?.[1]?.sourceTurnId).toBe("learned")
  })

  it("chooses deterministically by existing transaction and Turn order", () => {
    const newerTie = historyOutcome("z-latest", "90", [["scout", "failed"]])
    const olderTie = historyOutcome("z-learned", "70", [["analyst", "completed"]], [passedAnalystLesson])
    const values = [latest, newerTie, passed, olderTie]
    const first = capture(values)
    expect(first).toEqual(capture([...values].reverse()))
    expect(replay(first)?.map(value => value.sourceTurnId)).toEqual(["z-latest", "z-learned"])
  })

  it("requires the original dependent Scout node to survive and ignores an unusable newer lesson", () => {
    const bound = historyOutcome("bound", "71", [["analyst", "completed"], ["scout", "completed"]], [dependencyLesson, undefined])
    const missing = historyOutcome("missing", "75", [["analyst", "completed"]], [dependencyLesson])
    const uncompleted = historyOutcome("uncompleted", "76", [["analyst", "completed"], ["scout", "failed"]], [dependencyLesson, undefined])
    const wrongRole = historyOutcome("wrong-role", "77", [["analyst", "completed"], ["analyst", "completed"]], [dependencyLesson, undefined])
    const kept = replay(capture([latest, second, passed, bound, missing, uncompleted, wrongRole]))
    expect(kept?.[1]).toMatchObject({ sourceTurnId: "bound", sourceNodeOrdinals: [1, 2], nodeLessons: [dependencyLesson, undefined] })
    expect(JSON.stringify(projectRootTaskHistory(kept!, true))).toContain('"dependencyNodeOrdinal":2')
    expect(capture([latest, second, missing, uncompleted, wrongRole])).toEqual(capture([latest, second]))
  })

  it("keeps the existing selection when the node cap consumes the lesson or its dependency", () => {
    const broadLatest = historyOutcome("broad", "90", Array.from({ length: 7 }, () => ["analyst", "completed"] as const))
    const clippedPass = historyOutcome("clipped-passed", "71", [["scout", "completed"], ["analyst", "completed"]],
      [undefined, { ...passedAnalystLesson, nodeOrdinal: 2 }])
    const clippedDependency = historyOutcome("clipped-scout", "72", [["analyst", "completed"], ["scout", "completed"]], [dependencyLesson, undefined])
    const original = capture([broadLatest, second])
    expect(capture([broadLatest, second, clippedPass, clippedDependency])).toEqual(original)
    expect(replay(original)?.reduce((count, item) => count + item.taskGraph.nodes.length, 0)).toBe(8)
    const full = { ...broadLatest, taskGraph: { ...broadLatest.taskGraph, nodes: [...broadLatest.taskGraph.nodes, broadLatest.taskGraph.nodes[0]!] } }
    expect(capture([full, second, passed])).toEqual(capture([full, second]))
  })

  it("encodes a lesson-free surviving prefix when the baseline clips the only pass or failure", () => {
    const broadLatest = historyOutcome("broad", "90", Array.from({ length: 7 }, () => ["analyst", "completed"] as const))
    const lateOutcomes = [
      { status: "completed", lesson: passedAnalystLesson },
      { status: "failed", lesson: failedLesson },
    ] as const
    for (const { status, lesson } of lateOutcomes) {
      const clipped = historyOutcome("clipped-baseline", "80", [["scout", "completed"], ["analyst", status]],
        [undefined, { ...lesson, nodeOrdinal: 2 }])
      const payload = capture([broadLatest, clipped])
      expect(JSON.stringify(payload)).not.toContain('"nodeLessons"')
      const retained = replay(payload)
      expect(retained?.[1]).toMatchObject({ sourceTurnId: "clipped-baseline", sourceNodeOrdinals: [1] })
      expect(retained?.[1]?.taskGraph.nodes).toEqual([{ templateId: "scout", status: "completed" }])
      expect(retained?.[1]).not.toHaveProperty("nodeLessons")
    }
  })

  it("uses a partial older graph when the verified node and its source ordinals survive", () => {
    const broadLatest = historyOutcome("broad", "90", Array.from({ length: 7 }, () => ["analyst", "completed"] as const))
    const boundedPass = historyOutcome("bounded-pass", "71", [["analyst", "completed"], ["scout", "completed"]], [passedAnalystLesson, undefined])
    const retained = replay(capture([broadLatest, second, boundedPass]))
    expect(retained?.[1]).toMatchObject({ sourceTurnId: "bounded-pass", sourceNodeOrdinals: [1], nodeLessons: [passedAnalystLesson] })
    expect(retained?.[1]?.taskGraph.nodes).toHaveLength(1)
    expect(retained?.reduce((count, item) => count + item.taskGraph.nodes.length, 0)).toBe(8)
  })

  it("leaves a duplicate terminal witness out of the selected snapshot", () => {
    const duplicate = { ...passed, terminalWitnessEventId: latest.terminalWitnessEventId }
    expect(capture([latest, second, duplicate])).toEqual(capture([latest, second]))
  })

  it("uses the existing closed capture and replay guards", () => {
    expect(createRootTaskHistoryObjectiveSnapshotIdentity({ ...explicitObjectiveInput, authorization: { ...auth, consentEnabled: false } })).toBeNull()
    const result = capture([latest, second, passed])
    expect(readRootTaskHistoryObjectiveSnapshotPayload(result, { ...identity, consentVersion: auth.consentVersion + 1 })).toBeNull()
    expect(readRootTaskHistoryObjectiveSnapshotPayload(result, { ...identity, userId: "foreign" })).toBeNull()
    expect(capture([latest, second, { ...passed, sourceSessionDiffers: false }])).toBeNull()
    expect(capture([latest, second, { ...passed, terminalXid8: "100" }])).toBeNull()
    expect(capture([latest, second, { ...passed, nodeLessons: [{ ...passedAnalystLesson, nodeOrdinal: 9 }] }])).toBeNull()
    const { nodeLessons: _nodeLessons, ...statusOnly } = passed
    expect(capture([latest, second, statusOnly])).toEqual(capture([latest, second]))
  })
})

const currentFinding = { id: "current-finding", check: { kind: "finding_count_gte", minimum: 1 } } as const
const historicalEvidenceCount = { id: "independent-reads", check: { kind: "evidence_count_gte", minimum: 2 } } as const
const currentRoot = {
  goal: "Produce a grounded assessment of a current engineering role.",
  successCriteria: ["Return an independently grounded current finding."],
}
function objectiveInput(minimum = 1) {
  return {
    ...currentRoot, intent: { kind: "objective_task_graph_execution", version: 1 },
    verificationRequirements: {
      schemaVersion: "agent-harness.v2.objective-requirements.v1",
      requirements: [{ ...currentFinding, check: { ...currentFinding.check, minimum } }],
    },
  }
}
function analystContract(criteria: TaskGraphVerificationContract["criteria"]): TaskGraphVerificationContract {
  const parsed = validateTaskGraphVerificationContract({ schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role: "analyst", criteria }, "analyst")
  if (!parsed.ok) throw new Error("invalid test contract")
  return parsed.contract
}
function analystEvidence(tag: string, independentRead: boolean) {
  const jobId = `job-${tag}`
  const evidenceIds = [`read:job:${jobId}`, ...(independentRead ? [`read:persona:evidence-${tag}`] : [])]
  return {
    schemaVersion: TASK_GRAPH_VERIFICATION_EVIDENCE_SCHEMA_VERSION, role: "analyst" as const,
    findings: [{ jobId, score: 7, evidenceIds }], evidenceIds,
  }
}
function deriveHistoricalEvidenceLesson(): RootTaskHistoryNodeLesson {
  const evidence = analystEvidence("old-private-source", true)
  const evaluation = evaluateTaskGraphVerification(analystContract([historicalEvidenceCount]), evidence)
  expect(evaluation.status).toBe("passed")
  const structuredResult = {
    schemaVersion: ROLE_RESULT_SCHEMA, role: "analyst", status: "completed", findings: evidence.findings,
    evidence: [
      { id: evidence.evidenceIds[0], kind: "job", ref: "job-old-private-source", source: "fixture" },
      { id: evidence.evidenceIds[1], kind: "persona", ref: "evidence-old-private-source", source: "fixture" },
    ],
    summary: "Private historical result",
  }
  const report = { verifierVersion: TASK_GRAPH_VERIFIER_VERSION, ...evaluation, evidenceDigest: "a".repeat(64),
    resultDigest: taskGraphResultDigest(validateRoleResult(structuredResult, "analyst")) }
  const proofInput = {
    role: "analyst", templateId: "analyst", taskRole: "analyst", verificationRole: "analyst", verificationDisposition: "typed",
    status: "completed", failureReason: null, attemptCount: 1, isRepair: false, isNative: false, criterionIds: [historicalEvidenceCount.id],
    currentReport: report, persistedReport: report, structuredResult,
    checkDescriptors: [{ role: "analyst", ...historicalEvidenceCount.check } as const],
  }
  const proof = deriveRootTaskHistoryPassedCriteria(proofInput)
  expect(proof).toHaveLength(1)
  expect(deriveRootTaskHistoryPassedCriteria({ ...proofInput, persistedReport: { ...report, resultDigest: "f".repeat(64) } })).toBeUndefined()
  return { ...passedAnalystLesson, passedCriteria: proof }
}

function evidenceCheckFromRequest(request: HarnessModelRequest) {
  for (const part of request.messages.flatMap(message => message.content)) {
    if (part.type !== "text" || !part.text.startsWith("[harness context layer=tool_observation ")) continue
    const value = JSON.parse(part.text.slice(part.text.indexOf("\n") + 1)) as {
      kind: string; historical: boolean; advisoryOnly: boolean; notCurrentEvidence: boolean
    turns: { nodes: { lesson?: RootTaskHistoryNodeLesson }[] }[]
    }
    if (value.kind !== "root_task_history" || !value.historical || !value.advisoryOnly || value.notCurrentEvidence !== true) continue
    const criteria = value.turns.flatMap(turn => turn.nodes.flatMap(node => node.lesson?.passedCriteria ?? []))
    const verified = criteria.find(({ check }) => check.role === "analyst" && check.kind === "evidence_count_gte")
    if (verified?.check.kind === "evidence_count_gte") return { kind: verified.check.kind, minimum: verified.check.minimum } as const
  }
  return undefined
}

async function planFromReplayedHistory(outcomes: readonly ValidatedRootTaskHistoryOutcome[]) {
  const { userId, sessionId } = identityInput.lease
  const scope = { userId }, turnId = "current-turn", stepId = "current-step", rootTaskId = "current-root"
  const snapshot = appendCanonicalRootTaskHistoryOutcomes({
    snapshot: { system: [], profile: [], goal: { id: "current-goal", content: currentRoot.goal },
      rootTaskGoalCriteria: currentRoot.successCriteria, steerHistory: [], businessRefs: [], toolObservations: [] },
    sameSessionOutcomes: [], crossSessionOutcomes: outcomes, crossSessionRootTaskHistoryEnabled: true,
  })
  const builder = new StepContextBuilder({ scope, async withTransaction(work) {
    return work({
      async getCheckpoint() { return { inputThroughSequence: 0n, consumedInputIds: [] } },
      async claimInputs() { return { inputs: [], newlyClaimedInputIds: [] } },
      async persistCheckpoint() {},
    })
  } })
  const context = await builder.build({ scope, sessionId, turnId, stepId, taskId: rootTaskId, snapshot })
  const templates = { analyst: { role: "analyst", taskType: "job_analysis", allowedActions: ["jobs.read"] } } as const
  const requirements = resolveRootTaskVerificationRequirements(objectiveInput())
  expect(requirements.status).toBe("valid")
  let plannedContract: TaskGraphVerificationContract | undefined
  const port: TaskGraphCommandPort = {
    async readCurrent() { throw new Error("unexpected plan read") },
    async appendAndSchedule() { throw new Error("unexpected legacy append") },
    async appendAndScheduleWithReconciliation(input) {
      expect(input.scope).toMatchObject({ userId, sessionId, turnId, rootTaskId })
      const planned = appendTaskGraphProposal(createInitialTaskGraphState(), input.proposal, {
        registeredTemplateIds: new Set(Object.keys(templates)), maxNodes: 8, maxDepth: 3,
      })
      if (!planned.ok) throw new Error(planned.error.message)
      expect(evaluateTaskGraphObjectiveCoverage(requirements, planned.addedNodes, templates, rootTaskId).status).toBe("covered")
      const node = planned.addedNodes[0]!
      plannedContract = node.verification
      const taskId = "fresh-current-analyst"
      return { status: "accepted", revision: planned.state.revision, nodes: [{ key: node.key, taskId, status: "queued" }], readyTaskIds: [taskId] }
    },
  }
  const tool = createTaskGraphPlanningTool({
    commandPort: port, templates, verificationRequirements: requirements, turnLeaseOwner: "fixture-worker", turnLeaseVersion: 1,
    parentLeaseOwner: "fixture-worker", parentAttemptCount: () => 1,
  })
  const model: ModelAdapter = {
    id: "objective-history-fixture",
    profile: {
      provider: "fixture", model: "fixture-model", nativeTools: true, structuredOutput: false, streaming: true, continuationCursor: false,
      supportsParallelTools: false, supportsStreamingToolArgs: false, supportsReasoningSummary: false,
      supportsResponseContinuation: false, supportsProviderConversation: false, supportsBackgroundResponse: false,
      maxContextTokens: null, maxOutputTokens: null, costClass: "low",
    },
    async *stream(request) {
      const historicalCheck = evidenceCheckFromRequest(request)
      const criteria = historicalCheck ? [currentFinding, { id: historicalEvidenceCount.id, check: historicalCheck }] : [currentFinding]
      yield { type: "tool_call_completed", name: tool.name, callId: "fixture-plan-call", arguments: { expectedRevision: 0, nodes: [{
        key: "fresh-analyst", templateId: "analyst", goal: currentRoot.goal, successCriteria: currentRoot.successCriteria,
        dependsOn: [], verification: analystContract(criteria),
      }] } }
    },
  }
  const signal = new AbortController().signal
  const request = buildModelRequest({ context, model, tools: [{ name: tool.name, inputSchema: tool.inputSchema }],
    sessionId, turnId, stepId, userId, taskId: rootTaskId, rootTaskId, signal })
  expect(JSON.stringify(request.messages)).not.toContain("old-private-source")
  for await (const event of model.stream(request)) {
    if (event.type !== "tool_call_completed" || event.name !== "agent.plan") throw new Error("expected an Analyst proposal")
    const scheduled = await tool.execute({ scope, sessionId, turnId, stepId, toolCallId: event.callId, taskId: rootTaskId, rootTaskId,
      signal, remainingTurnSteps: 3, capabilities: ["canManageChildren"], reportProgress: async () => {} }, event.arguments)
    expect(scheduled).toMatchObject({ status: "accepted", readyTaskIds: ["fresh-current-analyst"] })
  }
  if (!plannedContract) throw new Error("no verified plan")
  return plannedContract
}

it("lets one retained historical pass guide a fresh Root plan whose present evidence is checked separately", async () => {
  const currentInput = objectiveInput()
  const objectiveDigest = rootTaskHistoryObjectiveDigest(currentInput, currentRoot)!
  const realOrigin = rootTaskHistoryOrigin("user", currentInput, "canonical_task_graph")
  const actualInput = { ...explicitObjectiveInput, fence: { ...fence, currentOrigin: realOrigin, objectiveDigest } }
  const identity = createRootTaskHistoryObjectiveSnapshotIdentity(actualInput)!
  const verified = historyOutcome("verified-older", "70", [["analyst", "completed"]], [deriveHistoricalEvidenceLesson()])
  const captured = createRootTaskHistoryObjectiveSnapshotPayload(identity, [latest, second, verified])
  const reopened = readRootTaskHistoryObjectiveSnapshotPayload(JSON.parse(JSON.stringify(captured)), identity)!
  expect(reopened.map(value => value.sourceTurnId)).toEqual(["latest", "verified-older"])
  const stricterDigest = rootTaskHistoryObjectiveDigest(objectiveInput(2), currentRoot)!
  expect(stricterDigest).not.toBe(objectiveDigest)
  expect(readRootTaskHistoryObjectiveSnapshotPayload(captured, { ...identity, objectiveDigest: stricterDigest })).toBeNull()

  const currentWithoutHistory = await planFromReplayedHistory(readRootTaskHistoryObjectiveSnapshotPayload(
    createRootTaskHistoryObjectiveSnapshotPayload(identity, [latest, second]), identity,
  )!)
  const withOlderLesson = await planFromReplayedHistory(reopened)
  expect(currentWithoutHistory.criteria).toEqual([currentFinding])
  expect(withOlderLesson.criteria).toEqual([currentFinding, historicalEvidenceCount])
  expect(evaluateTaskGraphVerification(currentWithoutHistory, analystEvidence("current", false)).status).toBe("passed")
  expect(evaluateTaskGraphVerification(withOlderLesson, analystEvidence("current", false)).status).toBe("failed")
  expect(evaluateTaskGraphVerification(withOlderLesson, analystEvidence("current", true)).status).toBe("passed")
})
