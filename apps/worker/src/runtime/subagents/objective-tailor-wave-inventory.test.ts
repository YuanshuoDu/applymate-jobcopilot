import { beforeEach, describe, expect, it, vi } from "vitest"
import { createHash } from "node:crypto"
import { OBJECTIVE_TAILOR_GRAPH_SCHEMA_VERSION } from "@jobcopilot/agent-protocol"
import { TASK_GRAPH_VERIFICATION_SCHEMA_VERSION } from "../planning/task-graph-verification.js"
import { canonicalTaskGraphJson, parseTaskGraphSnapshot, taskGraphItemId, taskGraphState } from "./task-graph-snapshot.js"
import { readObjectiveTailorWaveInventory } from "./objective-tailor-wave-inventory.js"
import { buildObjectiveTailorWaveCandidateCatalog, resolveObjectiveTailorWaveCandidates } from "./objective-tailor-candidate-v2.js"
import { bindObjectiveTailorWaveCandidateWitness, makeObjectiveTailorWaveCandidateSelection,
  objectiveTailorWavePairPlan } from "./objective-tailor-wave-witness.js"
import type { GraphIdentityScope, LoadedGraph } from "./task-graph-pg-state.js"
import { TASK_GRAPH_REPAIR_RECEIPT_SCHEMA_VERSION, TASK_GRAPH_VERIFIER_VERSION } from "./task-graph-command-port.js"
import type { ScheduledDraftAnalystProof, ScheduledDraftAnalystRepairProof } from "./scheduled-draft-candidate-analyst-proof.js"
import { scheduledDraftJobMaterialDigest } from "./scheduled-draft-job-material.js"

const mocks = vi.hoisted(() => ({ proof: vi.fn(), receipt: vi.fn(), correction: vi.fn(), getJob: vi.fn(), analystMaterial: vi.fn() }))
vi.mock("./scheduled-draft-candidate-analyst-proof.js", async importOriginal => ({
  ...await importOriginal<typeof import("./scheduled-draft-candidate-analyst-proof.js")>(), readScheduledDraftAnalystProof: mocks.proof,
}))
vi.mock("../tools/read-data-source.js", async importOriginal => ({
  ...await importOriginal<typeof import("../tools/read-data-source.js")>(),
  createPostgresReadToolDataSource: () => ({ getJob: mocks.getJob }),
}))
vi.mock("../../db/agent-artifact-repo.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../db/agent-artifact-repo.js")>(), findReviewReceiptWithClient: mocks.receipt,
}))
vi.mock("./objective-tailor-correction-inventory.js", async importOriginal => ({
  ...await importOriginal<typeof import("./objective-tailor-correction-inventory.js")>(), readObjectiveTailorCorrectionInventory: mocks.correction,
}))
vi.mock("./objective-tailor-analyst-material.js", () => ({ readObjectiveTailorAnalystMaterialProof: mocks.analystMaterial }))
import { bindObjectiveTailorCorrectionProof, objectiveTailorCorrectionNodeKeys } from "./objective-tailor-correction-proof.js"

const scope: GraphIdentityScope = { userId: "user-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1" }
const jobs = [
  "f47ac10b-58cc-4372-a567-0e02b2c3d471", "f47ac10b-58cc-4372-a567-0e02b2c3d472",
  "f47ac10b-58cc-4372-a567-0e02b2c3d473", "f47ac10b-58cc-4372-a567-0e02b2c3d474",
]
const nextJob = { id: "f47ac10b-58cc-4372-a567-0e02b2c3d477", role: "Engineer", company: "Example", status: "saved",
  description: "Synthetic role", keywords: null, source: null, url: null, salary: null, score: null, location: null }
const material = `sha256:${"d".repeat(64)}`
const binding = { nodeKey: "analyst-node", taskId: "analyst-task", attemptCount: 1, resultDigest: "a".repeat(64),
  evidenceDigest: "b".repeat(64), reportDigest: "c".repeat(64), scouts: [] }
const verification = (role: "scout" | "analyst") => ({ schemaVersion: TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, role,
  criteria: [{ id: "proof", check: role === "scout" ? { kind: "candidate_count_gte", minimum: 1 }
    : { kind: "findings_from_scout_dependency", dependencyNodeKey: "scout-node" } }] })

function sourceSnapshot() {
  return parseTaskGraphSnapshot({ schemaVersion: "agent-harness.v2.task-graph", nodes: [
    { key: "scout-node", taskId: "scout-task", templateId: "scout", goal: "Find candidates", successCriteria: ["Find jobs"],
      dependsOn: [], depth: 1, verificationDisposition: "typed", verification: verification("scout") },
    { key: "analyst-node", taskId: "analyst-task", templateId: "analyst", goal: "Verify candidates", successCriteria: ["Verify jobs"],
      dependsOn: ["scout-node"], depth: 2, verificationDisposition: "typed", verification: verification("analyst") },
  ] })
}
function hash(value: unknown): string { return createHash("sha256").update(canonicalTaskGraphJson(value)).digest("hex") }

type RepairScenario = "valid" | "missing" | "foreign" | "changed"
function repairedSource(scenario: RepairScenario) {
  const source = sourceSnapshot(), [scout, analyst] = source.nodes
  const original = { ...analyst!, key: "original-analyst", taskId: "original-analyst-task" }
  const relation = { graphRootTaskId: scope.rootTaskId, nodeKey: original.key, taskId: original.taskId, criterionIds: ["proof"] }
  const snapshot = parseTaskGraphSnapshot({ ...source, nodes: [scout, original, { ...analyst!, repairOf: relation }] })
  const admittedReceipt = { schemaVersion: TASK_GRAPH_REPAIR_RECEIPT_SCHEMA_VERSION, graphRootTaskId: scope.rootTaskId,
    targetNodeKey: original.key, targetTaskId: original.taskId, criterionIds: relation.criterionIds, repairNodeKey: analyst!.key,
    repairTaskId: analyst!.taskId, verifierVersion: TASK_GRAPH_VERIFIER_VERSION, evidenceDigest: binding.evidenceDigest }
  const evidenceDigest = scenario === "changed" ? "f".repeat(64) : admittedReceipt.evidenceDigest
  const receipt = scenario === "missing" ? undefined : { ...admittedReceipt, evidenceDigest,
    targetTaskId: scenario === "foreign" ? "foreign-original-task" : original.taskId }
  const report = (passed: boolean) => {
    const status = passed ? "passed" : "failed", reasonCode = passed ? "criteria_met" : "criterion_not_met"
    return { verifierVersion: TASK_GRAPH_VERIFIER_VERSION, status, reasonCode,
      criteria: [{ criterionId: "proof", status, reasonCode }], evidenceDigest: passed ? evidenceDigest : "e".repeat(64),
      resultDigest: binding.resultDigest }
  }
  return { snapshot, original, relation, receipt, admittedBinding: { ...binding, repairReceiptDigest: hash(admittedReceipt) },
    originalResult: { taskGraphVerificationReport: report(false) },
    repairedResult: { taskGraphVerificationReport: report(true), ...(receipt ? { taskGraphRepairReceipt: receipt } : {}) },
    currentBinding: { ...binding, evidenceDigest, ...(receipt ? { repairReceiptDigest: hash(receipt) } : {}) } }
}

function fixture(options: { revision?: number; corrections?: boolean | number; repair?: RepairScenario;
  mismatch?: "row" | "witness" | "owner" | "job" | "material" | "correction-proof" | "prior" } = {}) {
  const repair = options.repair && repairedSource(options.repair)
  const base = repair ? repair.snapshot : sourceSnapshot(), sourceGraphDigest = hash(base)
  const sourceStatusDigest = hash(base.nodes.map(node => ({ key: node.key, status: node.key === repair?.original.key ? "failed" : "completed" })))
  const witnesses = jobs.map((jobId, index) => {
    const candidateJobId = options.mismatch === "job" && index === 0 ? "f47ac10b-58cc-4372-a567-0e02b2c3d475" : jobId
    const candidateMaterial = options.mismatch === "material" && index === 0 ? `sha256:${"f".repeat(64)}` : material
    const selection = makeObjectiveTailorWaveCandidateSelection({ scope, sourceGraphRevision: 4, sourceGraphDigest, sourceStatusDigest,
      analystProofDigest: hash(repair?.admittedBinding ?? binding),
      candidate: { jobId: candidateJobId, score: 9 - index, materialDigest: candidateMaterial }, sourceAnalystKey: "analyst-node" })!
    return bindObjectiveTailorWaveCandidateWitness(selection, { slotId: `tailor-${index + 1}`, admittedRevision: index + 5 })!
  })
  const pairs = witnesses.map(witness => objectiveTailorWavePairPlan(witness)!)
  const nodes = [...base.nodes]
  const statuses = new Map<string, { status: "completed" | "queued" | "waiting" | "failed"; failureReason: string | null }>([
    ["scout-task", { status: "completed", failureReason: null }], ["analyst-task", { status: "completed", failureReason: null }],
  ])
  const tasks = new Map<string, Record<string, unknown>>([
    ["scout-task", { id: "scout-task", status: "completed", role: "scout", taskType: "job_discovery", failureReason: null, result: null }],
    ["analyst-task", { id: "analyst-task", status: "completed", role: "analyst", taskType: "job_analysis", failureReason: null, result: null }],
  ])
  if (repair) {
    const failureReason = "task_graph_verification_failed"
    statuses.set(repair.original.taskId, { status: "failed", failureReason })
    tasks.set(repair.original.taskId, { id: repair.original.taskId, status: "failed", role: "analyst", taskType: "job_analysis",
      failureReason, result: repair.originalResult })
    tasks.set("analyst-task", { ...tasks.get("analyst-task"), result: repair.repairedResult })
  }
  const rows: Record<string, unknown>[] = [], corrections = new Map<number, { writerNodeKey: string; reviewerNodeKey: string }>()
  for (const [index, pair] of pairs.entries()) {
    const writerKey = pair.witness.writerNodeKey, reviewerKey = pair.witness.reviewerNodeKey
    nodes.push({ ...pair.proposal.nodes[0], taskId: `writer-task-${index + 1}`, depth: 3 })
    nodes.push({ ...pair.proposal.nodes[1], taskId: `reviewer-task-${index + 1}`, depth: 4 })
    statuses.set(`writer-task-${index + 1}`, { status: "queued", failureReason: null })
    statuses.set(`reviewer-task-${index + 1}`, { status: "waiting", failureReason: null })
    tasks.set(`writer-task-${index + 1}`, { id: `writer-task-${index + 1}`, status: "queued", role: "writer", taskType: "cover_letter_draft", failureReason: null, result: null })
    tasks.set(`reviewer-task-${index + 1}`, { id: `reviewer-task-${index + 1}`, status: "waiting", role: "reviewer", taskType: "cover_letter_review", failureReason: null, result: null })
    const writerContext = pair.templatesByNodeKey.get(writerKey)!.context
    const reviewerContext = pair.templatesByNodeKey.get(reviewerKey)!.context
    rows.push({ id: `writer-task-${index + 1}`, sessionId: scope.sessionId, turnId: scope.turnId, rootTaskId: scope.rootTaskId,
      parentTaskId: scope.parentTaskId, userId: options.mismatch === "owner" && index === 0 ? "foreign-user" : scope.userId,
      turnRootTaskId: scope.rootTaskId, turnUserId: scope.userId, role: "writer", taskType: "cover_letter_draft", status: "queued", context: writerContext })
    rows.push({ id: `reviewer-task-${index + 1}`, sessionId: scope.sessionId, turnId: scope.turnId, rootTaskId: scope.rootTaskId,
      parentTaskId: scope.parentTaskId, userId: scope.userId, turnRootTaskId: scope.rootTaskId, turnUserId: scope.userId,
      role: "reviewer", taskType: "cover_letter_review", status: "waiting",
      context: options.mismatch === "witness" && index === 0 ? { ...reviewerContext as object, objectiveTailorCandidateWitness: { ...pair.witness, candidate: { ...pair.witness.candidate, score: 1 } } } : reviewerContext })
  }
  const correctionCount = typeof options.corrections === "number" ? options.corrections : options.corrections ? 1 : 0
  for (let index = 0; index < correctionCount; index += 1) {
    const witness = witnesses[index]!, keys = objectiveTailorCorrectionNodeKeys(witness.slotId)!
    const writerId = `correction-writer-${index + 1}`, reviewerId = `correction-reviewer-${index + 1}`
    corrections.set(index, keys)
    nodes.push({ key: keys.writerNodeKey, taskId: writerId, templateId: "cover_letter_writer", goal: "Correct",
      successCriteria: ["Correct"], dependsOn: [witness.reviewerNodeKey], depth: 5 })
    nodes.push({ key: keys.reviewerNodeKey, taskId: reviewerId, templateId: "cover_letter_reviewer", goal: "Review",
      successCriteria: ["Review"], dependsOn: [keys.writerNodeKey], depth: 6 })
    statuses.set(writerId, { status: "queued", failureReason: null }); statuses.set(reviewerId, { status: "waiting", failureReason: null })
    tasks.set(writerId, { id: writerId, status: "queued", role: "writer", taskType: "cover_letter_draft", failureReason: null, result: null })
    tasks.set(reviewerId, { id: reviewerId, status: "waiting", role: "reviewer", taskType: "cover_letter_review", failureReason: null, result: null })
    const context = { objectiveTailorCandidateMode: true, objectiveTailorCandidateWitness: witness }
    for (const [id, role, taskType, status] of [[writerId, "writer", "cover_letter_draft", "queued"],
      [reviewerId, "reviewer", "cover_letter_review", "waiting"]] as const) {
      rows.push({ id, sessionId: scope.sessionId, turnId: scope.turnId, rootTaskId: scope.rootTaskId, parentTaskId: scope.parentTaskId,
        userId: scope.userId, turnRootTaskId: scope.rootTaskId, turnUserId: scope.userId, role, taskType, status, context })
    }
  }
  const marker = { schemaVersion: OBJECTIVE_TAILOR_GRAPH_SCHEMA_VERSION, sourceNodeCount: base.nodes.length,
    slots: witnesses.map(witness => ({ slotId: witness.slotId, sourceAnalystNodeKey: "analyst-node",
      writerNodeKey: witness.writerNodeKey, reviewerNodeKey: witness.reviewerNodeKey,
      ...(corrections.has(Number(witness.slotId.slice(-1)) - 1) ? { correction: corrections.get(Number(witness.slotId.slice(-1)) - 1) } : {}) })) }
  const snapshot = parseTaskGraphSnapshot({ ...base, nodes, objectiveTailor: marker })
  const revision = options.revision ?? 12
  const loaded: LoadedGraph = { rootTaskId: scope.rootTaskId, item: { id: taskGraphItemId(scope.rootTaskId), revision, content: snapshot, createdAt: new Date(0) },
    snapshot, state: taskGraphState(snapshot, revision, statuses, []), tasks: tasks as never, discoveryTurnEligibility: "ordinary" }
  const client = { query: vi.fn(async () => ({ rows: options.mismatch === "row" ? rows.slice(0, -1) : rows, rowCount: rows.length })) }
  const findings = jobs.map((jobId, index) => ({ jobId, score: 9 - index }))
  const materialDigests = new Map(jobs.map(jobId => [jobId, material]))
  if (repair) {
    findings.push({ jobId: nextJob.id, score: 5 })
    materialDigests.set(nextJob.id, scheduledDraftJobMaterialDigest(nextJob)!)
    mocks.proof.mockImplementation(async (_client: unknown, _scope: unknown, _snapshot: unknown, node: { key: string },
      proof?: ScheduledDraftAnalystRepairProof) => node.key === binding.nodeKey && proof && repair.receipt
      && canonicalTaskGraphJson(proof) === canonicalTaskGraphJson({ repairOf: repair.relation, receipt: repair.receipt })
      ? { result: { findings }, materialDigests, binding: repair.currentBinding } : null)
  } else mocks.proof.mockResolvedValue({ result: { findings }, materialDigests, binding })
  return { client, loaded, rows, witnesses, repair }
}

beforeEach(() => {
  vi.clearAllMocks(); mocks.correction.mockReset()
  mocks.analystMaterial.mockImplementation(async (_client: unknown, _scope: unknown, _node: unknown,
    proof: ScheduledDraftAnalystProof, jobId: string) => ({
      materialDigest: proof.materialDigests.get(jobId), analystProofDigest: hash(proof.binding),
    }))
})

describe("Objective Tailor wave inventory", () => {
  it("uses the same exact repaired Analyst proof for existing slots and later-wave candidates", async () => {
    const { client, loaded, witnesses, repair } = fixture({ repair: "valid" })
    mocks.getJob.mockResolvedValue(nextJob)

    const catalog = await buildObjectiveTailorWaveCandidateCatalog(client as never, scope, loaded)
    expect(catalog?.candidates).toEqual([{ candidateRef: expect.stringMatching(/^otc2_/), title: "Engineer", company: "Example", score: 5 }])
    expect(mocks.proof).toHaveBeenCalledTimes(2)
    for (const [, owner, , node, proof] of mocks.proof.mock.calls) {
      expect(owner).toEqual(scope)
      expect(node).toMatchObject({ key: "analyst-node", taskId: "analyst-task" })
      expect(proof).toEqual({ repairOf: repair!.relation, receipt: repair!.receipt })
    }
    const selection = await resolveObjectiveTailorWaveCandidates(client as never, scope, loaded, 12, [catalog!.candidates[0]!.candidateRef])
    expect(selection?.inventory.occupiedSlots.map(slot => slot.witness)).toEqual(witnesses)
    expect(selection?.selections).toEqual([expect.objectContaining({ sourceAnalystKeys: ["analyst-node"],
      analystProofDigest: witnesses[0]!.analystProofDigest, candidate: { jobId: nextJob.id, score: 5,
        materialDigest: scheduledDraftJobMaterialDigest(nextJob) } })])
    expect(mocks.getJob.mock.calls).toEqual([[scope.userId, nextJob.id], [scope.userId, nextJob.id]])
  })

  it.each(["missing", "foreign"] as const)("fails closed before reading Analyst evidence when the repair receipt is %s", async repair => {
    const { client, loaded } = fixture({ repair })
    expect(await readObjectiveTailorWaveInventory(client as never, scope, loaded)).toBeUndefined()
    expect(mocks.proof).not.toHaveBeenCalled()
  })

  it("rejects a newly valid repair proof when its digest differs from the occupied slot's original proof", async () => {
    const { client, loaded, repair } = fixture({ repair: "changed" })
    expect(await readObjectiveTailorWaveInventory(client as never, scope, loaded)).toBeUndefined()
    expect(mocks.proof).toHaveBeenCalledWith(client, scope, expect.anything(), expect.objectContaining({ key: "analyst-node" }),
      { repairOf: repair!.relation, receipt: repair!.receipt })
  })

  it("opens V2 on an exact terminal typed source graph", async () => {
    const snapshot = sourceSnapshot(), statuses = new Map(snapshot.nodes.map(node => [node.taskId, { status: "completed" as const, failureReason: null }]))
    const loaded: LoadedGraph = { rootTaskId: scope.rootTaskId, item: { id: taskGraphItemId(scope.rootTaskId), revision: 4, content: snapshot, createdAt: new Date(0) },
      snapshot, state: taskGraphState(snapshot, 4, statuses, []), tasks: new Map([
        ["scout-task", { id: "scout-task", status: "completed", role: "scout", taskType: "job_discovery", failureReason: null, result: null }],
        ["analyst-task", { id: "analyst-task", status: "completed", role: "analyst", taskType: "job_analysis", failureReason: null, result: null }],
      ]) as never, discoveryTurnEligibility: "ordinary" }
    const client = { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) }
    const inventory = await readObjectiveTailorWaveInventory(client as never, scope, loaded)
    expect(inventory).toMatchObject({ graphRevision: 4, sourceGraphRevision: 4, sourceNodeCount: 2, occupiedJobIds: [], marker: null })
    expect(inventory?.sourceSnapshot.nodes.map(node => node.key)).toEqual(["scout-node", "analyst-node"])
    expect(client.query).toHaveBeenCalledWith(expect.stringContaining('task."context" ? \'objectiveTailorCandidateMode\''), expect.any(Array))
  })

  it("reconstructs four exact slots across later graph revisions and preserves stale Jobs as occupied", async () => {
    const { client, loaded, rows } = fixture({ revision: 12 })
    const inventory = await readObjectiveTailorWaveInventory(client as never, scope, loaded)
    expect(inventory).toMatchObject({ graphRevision: 12, sourceGraphRevision: 4, sourceNodeCount: 2,
      occupiedJobIds: jobs, marker: { slots: expect.arrayContaining([expect.objectContaining({ slotId: "tailor-4" })]) } })
    expect(inventory?.occupiedSlots.map(slot => [slot.slotId, slot.jobId, slot.writerTaskId, slot.reviewerTaskId])).toEqual(
      jobs.map((jobId, index) => [`tailor-${index + 1}`, jobId, `writer-task-${index + 1}`, `reviewer-task-${index + 1}`]))
    expect(rows).toHaveLength(8)
    expect(mocks.proof).toHaveBeenCalledTimes(1)
  })

  it.each(["row", "witness", "owner"] as const)("rejects unaccounted marked slot when %s is mismatched", async mismatch => {
    const { client, loaded } = fixture({ mismatch })
    expect(await readObjectiveTailorWaveInventory(client as never, scope, loaded)).toBeUndefined()
  })

  it.each(["job", "material"] as const)("rejects a recalculated witness with an unproved %s", async mismatch => {
    const { client, loaded } = fixture({ mismatch })
    expect(await readObjectiveTailorWaveInventory(client as never, scope, loaded)).toBeUndefined()
  })

  it("rejects an occupied wave when its private Analyst source proof is missing", async () => {
    const { client, loaded } = fixture()
    mocks.analystMaterial.mockResolvedValue(undefined)
    expect(await readObjectiveTailorWaveInventory(client as never, scope, loaded)).toBeUndefined()
  })

  it("retains two independent correction witnesses beside their initial slot pairs", async () => {
    const { client, loaded } = fixture({ corrections: 2 })
    mocks.correction.mockImplementation(async (input: { slot: { slotId: string } }) => ({
      proof: { slotId: input.slot.slotId }, writerTaskId: `correction-writer-${input.slot.slotId.slice(-1)}`,
      reviewerTaskId: `correction-reviewer-${input.slot.slotId.slice(-1)}`,
    }))
    const inventory = await readObjectiveTailorWaveInventory(client as never, scope, loaded)
    expect(inventory?.occupiedSlots.map(slot => [slot.slotId, slot.writerTaskId, slot.reviewerTaskId,
      slot.correction?.writerTaskId, slot.correction?.reviewerTaskId])).toEqual([
      ["tailor-1", "writer-task-1", "reviewer-task-1", "correction-writer-1", "correction-reviewer-1"],
      ["tailor-2", "writer-task-2", "reviewer-task-2", "correction-writer-2", "correction-reviewer-2"],
      ["tailor-3", "writer-task-3", "reviewer-task-3", undefined, undefined],
      ["tailor-4", "writer-task-4", "reviewer-task-4", undefined, undefined],
    ])
    expect(mocks.correction).toHaveBeenCalledTimes(2)
  })

  it("rejects a marked correction with unbound proof and an unmarked legacy pair", async () => {
    const corrected = fixture({ corrections: true })
    expect(await readObjectiveTailorWaveInventory(corrected.client as never, scope, corrected.loaded)).toBeUndefined()
    const legacy = fixture()
    const snapshot = parseTaskGraphSnapshot({ schemaVersion: "agent-harness.v2.task-graph", nodes: legacy.loaded.snapshot!.nodes.filter(node =>
      node.templateId !== "cover_letter_writer" && node.templateId !== "cover_letter_reviewer") })
    const statuses = new Map(snapshot.nodes.map(node => [node.taskId, { status: "completed" as const, failureReason: null }]))
    const loaded = { ...legacy.loaded, snapshot, item: { ...legacy.loaded.item!, content: snapshot }, state: taskGraphState(snapshot, 12, statuses, []) }
    expect(await readObjectiveTailorWaveInventory(legacy.client as never, scope, loaded)).toBeUndefined()
  })
})
