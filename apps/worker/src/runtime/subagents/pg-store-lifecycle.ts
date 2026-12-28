import type pg from "pg"
import { isTrustedWorkerBudgetDenial } from "../../queue/ai-usage-bridge.js"
import { verifyTaskGraphNodeEvidence } from "./task-graph-pg-verification.js"
import { parseTaskGraphRepairReceipt, parseTaskGraphVerificationReport, taskGraphVerificationReportMatchesStatus } from "./task-graph-command-port.js"
import type { TaskGraphVerificationReport } from "./task-graph-verification-report.js"
import { currentTaskGraph, loadTaskGraph, type LoadedGraph } from "./task-graph-pg-state.js"
import { proveAnalystCoverageRepair } from "./task-graph-analyst-coverage-repair.js"
import { verifyScheduledPrepareTaskGraphEvidence } from "./scheduled-prepare-task-graph-verification.js"
import { taskGraphVerificationDependencyNodeKeys } from "../planning/task-graph-verification.js"
import { readTaskGraphAnalystLocationAuthority, refineTaskGraphAnalystLocationFinish, verifyTaskGraphAnalystLocationDependencies, type TaskGraphAnalystLocationAuthority } from "./task-graph-pg-analyst-location-verification.js"
import { canonicalTaskGraphJson, taskGraphLifecycleKey, type StoredTaskGraphNode } from "./task-graph-snapshot.js"
import { dateValue, transaction } from "./pg-store-persistence.js"
import type { PgSubagentPool, SubagentTaskRecord } from "./types.js"
import { recoverExpired as recoverExpiredImpl } from "./pg-store-expiry-recovery.js"
import { prepareGraphTransition, taskGraphEventType, type GraphTransitionPreparation } from "./task-graph-pg-lifecycle.js"
import { SCHEDULED_GATE_ROLE, SCHEDULED_GATE_TASK_TYPE } from "./scheduled-gate-contract.js"
import { validateScheduledGateTaskGraphFinish } from "./pg-scheduled-task-graph-gate-verification.js"
import { SCHEDULED_AUDIT_ROLE, SCHEDULED_AUDIT_TASK_TYPE, SCHEDULED_AUDIT_TEMPLATE_ID } from "./scheduled-audit-contract.js"
import { prepareScheduledPostGateFinish } from "./pg-scheduled-post-gate-lifecycle.js"
import { plainObject, stripNonterminalDiscoveryRecovery, stripTaskGraphMetadata, taskGraphVerificationResult, unverifiedFailureReport } from "./pg-store-lifecycle-result.js"
import { interruptMatchingInSession, type SubagentInterruptSelector } from "./pg-store-subtree-interrupt.js"
import { isOrdinaryBudgetScoutNode, isSharedOutputBudgetDeniedScoutResult, SCOUT_SHARED_OUTPUT_BUDGET_DENIAL } from "./durable-wait-historical-failure-proof.js"
import { createTaskGraphTerminalFailureCue, isTaskGraphTerminalFailureCueCandidate, taskGraphTerminalFailureCueReadbackMatches } from "./task-graph-terminal-failure-cue.js"
export async function prepareTaskGraphFinish(client: pg.PoolClient, input: { taskId: string; sessionId: string; attemptCount: number; status: string; retry: boolean; failureReason?: string; result: unknown; ownerId?: string; taskRole?: string; taskType?: string }): Promise<{ graph: GraphTransitionPreparation; status: string; failureReason?: string; result: unknown; reconcileDependents?: boolean }> {
  const safeInputResult = stripTaskGraphMetadata(input.result)
  const finalizedResult = (value: unknown, status: string): unknown => stripNonterminalDiscoveryRecovery(value, status, input.retry)
  const graphType = taskGraphEventType(input.status, input.retry)
  let graph = graphType ? await prepareGraphTransition(client, { taskId: input.taskId, sessionId: input.sessionId, type: graphType, attemptCount: input.attemptCount, failureReason: input.failureReason }) : null
  const node = graph && !("blocked" in graph) ? graph.snapshot.nodes.find(candidate => candidate.taskId === input.taskId) : undefined
  const gateCandidate = input.taskType === SCHEDULED_GATE_TASK_TYPE || node?.templateId === "gate"
  const rejectGate = async () => {
    const failureReason = "scheduled_gate_result_invalid", failedGraph = await prepareGraphTransition(client, { taskId: input.taskId, sessionId: input.sessionId,
      type: "task.failed", attemptCount: input.attemptCount, failureReason })
    return { graph: failedGraph, status: "failed", failureReason, result: finalizedResult(safeInputResult, "failed") }
  }
  const postGateFinish = await prepareScheduledPostGateFinish(client, graph, node, input, safeInputResult, finalizedResult)
  if (postGateFinish) return postGateFinish
  if (!graph || "blocked" in graph) {
    if (gateCandidate && (input.status === "completed" || input.status === "waiting_for_user" || input.status === "waiting")) return rejectGate()
    return { graph, status: input.status, failureReason: input.failureReason, result: finalizedResult(safeInputResult, input.status) }
  }
  if (gateCandidate && (input.status === "waiting" || input.status === "completed" || input.status === "waiting_for_user")) {
    const envelope = node?.templateId === "gate" && input.taskRole === SCHEDULED_GATE_ROLE
      && input.taskType === SCHEDULED_GATE_TASK_TYPE && input.ownerId && input.status !== "waiting"
      ? await validateScheduledGateTaskGraphFinish(client, { graph, taskId: input.taskId, ownerId: input.ownerId,
        attemptCount: input.attemptCount, status: input.status, result: input.result }) : null
    if (envelope) return { graph, status: envelope.status, result: envelope, reconcileDependents: envelope.status === "completed" }
    return rejectGate()
  }
  if (input.status === "completed" && node?.key === SCHEDULED_AUDIT_TEMPLATE_ID
    && node.templateId === SCHEDULED_AUDIT_TEMPLATE_ID && node.verificationDisposition === "specialized"
    && node.taskId === input.taskId
    && input.taskRole === SCHEDULED_AUDIT_ROLE && input.taskType === SCHEDULED_AUDIT_TASK_TYPE) {
    const source = plainObject(safeInputResult)
    const result = source ? { ...source, taskGraphVerificationReport: null } : safeInputResult
    return { graph, status: input.status, failureReason: input.failureReason, result: finalizedResult(result, input.status) }
  }
  if (!node || (node.templateId !== "scout" && node.templateId !== "analyst" && node.templateId !== "prepare")) return { graph, status: input.status, failureReason: input.failureReason, result: finalizedResult(safeInputResult, input.status) }
  if (node.templateId === "prepare") {
    if (input.status !== "completed") return { graph, status: input.status, failureReason: input.failureReason, result: finalizedResult(safeInputResult, input.status) }
    const loaded = await loadTaskGraph(client, graph.scope, true)
    const sameGraph = loaded.item && loaded.snapshot && loaded.state && loaded.state.revision === graph.expectedRevision
      && canonicalTaskGraphJson(loaded.snapshot) === canonicalTaskGraphJson(graph.snapshot)
    const prepareTask = loaded.tasks.get(input.taskId), persistedCurrent = sameGraph ? currentTaskGraph(loaded) : null
    const persistedNode = persistedCurrent?.nodes.find(candidate => candidate.key === node.key)
    const completedNode = graph.state.nodes.find(candidate => candidate.key === node.key)
    const exactCompletion = Boolean(sameGraph && prepareTask && persistedNode && completedNode && !graph.duplicate
      && graph.itemId === loaded.item?.id && graph.taskId === input.taskId
      && graph.event.type === "task.completed" && graph.event.nodeKey === node.key
      && graph.event.expectedRevision === graph.expectedRevision
      && graph.event.idempotencyKey === taskGraphLifecycleKey(graph.scope.parentTaskId, node.key, input.attemptCount, "task.completed")
      && graph.expectedRevision === loaded.state?.revision && graph.state.revision === graph.expectedRevision + 1
      && input.failureReason === undefined && prepareTask.status === "running" && prepareTask.attemptCount === input.attemptCount
      && prepareTask.failureReason === null && persistedNode.taskId === input.taskId && persistedNode.status === "running" && persistedNode.failureReason === null
      && completedNode.taskId === input.taskId && completedNode.status === "completed" && completedNode.failureReason == null)
    const completionTasks = new Map(loaded.tasks)
    if (exactCompletion && prepareTask) completionTasks.set(input.taskId, { ...prepareTask, status: "completed",
      attemptCount: input.attemptCount, failureReason: null, result: finalizedResult(safeInputResult, "completed") })
    const completionGraph = exactCompletion ? { ...loaded, state: graph.state, tasks: completionTasks } : null
    // finish() already authenticated the caller's owner and attempt while holding the session lock.
    // Lock the same live task row so reference verification uses the current lease owner; claim and recovery
    // take that session lock too, so a concurrent reclaim cannot replace it before this transaction commits.
    const lease = completionGraph ? (await client.query<{ leaseOwner: unknown; attemptCount: unknown; leaseExpiresAt: unknown; checkedAt: unknown }>(`SELECT "leaseOwner", "attemptCount", "leaseExpiresAt", clock_timestamp() AS "checkedAt"
      FROM "sub_agent_tasks" WHERE "id" = $1 AND "sessionId" = $2 AND "status" = 'running' AND "attemptCount" = $3
        AND "leaseOwner" IS NOT NULL AND btrim("leaseOwner") <> '' AND "leaseExpiresAt" > clock_timestamp() FOR UPDATE`,
    [input.taskId, input.sessionId, input.attemptCount])).rows[0] : undefined
    const leaseOwner = typeof lease?.leaseOwner === "string" ? lease.leaseOwner : null
    const leaseExpiry = dateValue(lease?.leaseExpiresAt), checkedAt = dateValue(lease?.checkedAt)
    const ownerId = leaseOwner && leaseOwner.trim().length > 0 && Number(lease?.attemptCount) === input.attemptCount
      && leaseExpiry && checkedAt && leaseExpiry > checkedAt ? leaseOwner : null
    const verification = completionGraph && ownerId ? await verifyScheduledPrepareTaskGraphEvidence(client, {
      scope: { ...graph.scope, taskId: input.taskId, attemptCount: input.attemptCount }, snapshot: graph.snapshot,
      current: currentTaskGraph(completionGraph), tasks: completionTasks, structuredResult: plainObject(safeInputResult)?.structuredResult,
      referenceVerificationMode: { phase: "finish", ownerId },
      completionGraphRevision: graph.state.revision,
    }) : { verified: false as const, reasonCode: completionGraph ? "scheduled_prepare_owner_invalid" : "scheduled_prepare_graph_invalid" }
    if (verification.verified) return { graph, status: "completed", failureReason: input.failureReason,
      result: finalizedResult({ ...(plainObject(safeInputResult) ?? {}), taskGraphScheduledPrepareProofFacts: verification.facts }, "completed"), reconcileDependents: true }
    const failureReason = verification.reasonCode
    graph = await prepareGraphTransition(client, { taskId: input.taskId, sessionId: input.sessionId, type: "task.failed", attemptCount: input.attemptCount, failureReason })
    return { graph, status: "failed", failureReason, result: finalizedResult(safeInputResult, "failed") }
  }
  if (input.status !== "completed") {
    if (input.status === "failed") {
      const report = unverifiedFailureReport(node)
      const resumeFailureReason = input.failureReason === "child_resume_unavailable" || input.failureReason === "child_resume_evidence_unavailable"
        ? input.failureReason : undefined
      const fixedTypedResumeNode = node.verificationDisposition === "typed" && node.verification?.role === node.templateId
        && (node.templateId === "scout" && input.taskRole === "scout" && input.taskType === "job_discovery"
          || node.templateId === "analyst" && input.taskRole === "analyst" && input.taskType === "job_analysis")
      const preserveResumeFailure = !input.retry && (input.result === null || input.result === undefined)
        && fixedTypedResumeNode && resumeFailureReason !== undefined
      const preserveScoutBudgetDenial = input.failureReason === SCOUT_SHARED_OUTPUT_BUDGET_DENIAL
        && !input.retry && Boolean(input.ownerId?.trim()) && !graph.duplicate
        && input.taskRole === "scout" && input.taskType === "job_discovery" && isOrdinaryBudgetScoutNode(node)
        && isSharedOutputBudgetDeniedScoutResult(input.result, input.attemptCount, false)
        && isTrustedWorkerBudgetDenial(input.result)
      const failureReason = preserveResumeFailure ? resumeFailureReason
        : preserveScoutBudgetDenial ? SCOUT_SHARED_OUTPUT_BUDGET_DENIAL : "task_graph_verification_unverified"
      graph = await prepareGraphTransition(client, { taskId: input.taskId, sessionId: input.sessionId, type: "task.failed", attemptCount: input.attemptCount, failureReason })
      let setupCue: ReturnType<typeof createTaskGraphTerminalFailureCue> = undefined
      const setupFailure = input.status === "failed" && isTaskGraphTerminalFailureCueCandidate(input.status, input.retry, input.failureReason)
      if (setupFailure && graph && !("blocked" in graph) && !graph.duplicate && graph.event.type === "task.failed"
        && graph.taskId === input.taskId && graph.scope.sessionId === input.sessionId && graph.scope.parentTaskId === graph.scope.rootTaskId
        && node?.verificationDisposition === "typed" && node.verification?.role === node.templateId
        && ((node.templateId === "scout" && input.taskRole === "scout" && input.taskType === "job_discovery")
          || (node.templateId === "analyst" && input.taskRole === "analyst" && input.taskType === "job_analysis"))
        && !node.nativeDelegation && !node.repairOf) {
        const savepoint = "task_graph_setup_cue_read"
        await client.query(`SAVEPOINT ${savepoint}`)
        let current: Awaited<ReturnType<typeof loadTaskGraph>> | undefined
        try { current = await loadTaskGraph(client, graph.scope, true) }
        catch { await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`) }
        await client.query(`RELEASE SAVEPOINT ${savepoint}`)
        if (current && taskGraphTerminalFailureCueReadbackMatches(current, graph, input.taskId, input.attemptCount)) {
          setupCue = createTaskGraphTerminalFailureCue({ userId: graph.scope.userId,
          sessionId: graph.scope.sessionId, turnId: graph.scope.turnId, rootTaskId: graph.scope.rootTaskId,
          nodeKey: node.key, taskId: input.taskId, attemptCount: input.attemptCount, status: input.status,
          retry: input.retry, failureReason: input.failureReason, hasNative: false, hasRepair: false,
          templateId: node.templateId, role: input.taskRole, taskType: input.taskType,
          turnEligibility: current.discoveryTurnEligibility ?? "unknown" })
        }
      }
      const result = taskGraphVerificationResult(safeInputResult, report, undefined, null)
      const withSetupCue = setupCue ? { ...(plainObject(result) ?? {}), taskGraphTerminalFailureCue: setupCue } : result
      return { graph, status: input.status, failureReason, result: finalizedResult(withSetupCue, input.status) }
    }
    return { graph, status: input.status, failureReason: input.failureReason, result: finalizedResult(safeInputResult, input.status) }
  }
  const envelope = plainObject(safeInputResult)
  const structuredResult = envelope?.structuredResult
  const dependencyKeys = node.verification ? taskGraphVerificationDependencyNodeKeys(node.verification) : []
  const typedAnalyst = node.templateId === "analyst" && node.verificationDisposition === "typed"
  let authority: TaskGraphAnalystLocationAuthority = { status: typedAnalyst ? "invalid_required" : "not_required" }
  let dependencyProof: Awaited<ReturnType<typeof verifyTaskGraphAnalystLocationDependencies>> = null
  let repairGraph: LoadedGraph | undefined
  if (typedAnalyst || dependencyKeys.length) {
    const loaded = await loadTaskGraph(client, graph.scope, true)
    if (loaded.item?.id === graph.itemId && loaded.item.revision === graph.expectedRevision
      && loaded.snapshot && loaded.state?.revision === graph.expectedRevision
      && canonicalTaskGraphJson(loaded.snapshot) === canonicalTaskGraphJson(graph.snapshot)) {
      if (typedAnalyst) authority = await readTaskGraphAnalystLocationAuthority(client, graph.scope, loaded, node)
      if (dependencyKeys.length) dependencyProof = await verifyTaskGraphAnalystLocationDependencies(client, graph.scope, loaded.snapshot, node, authority)
      if (typedAnalyst && node.repairOf) repairGraph = loaded
    }
  }
  const ordinary = node.verificationDisposition === "typed" && node.verification
    ? await verifyTaskGraphNodeEvidence(client, { scope: { ...graph.scope, taskId: input.taskId, attemptCount: input.attemptCount }, snapshot: graph.snapshot, node, structuredResult,
      ...(dependencyKeys.length && dependencyProof ? { dependencies: dependencyProof.projections, dependencyBindings: dependencyProof.bindings } : {}),
      ...(dependencyKeys.length && dependencyProof ? { scoutJobDescriptionWitnesses: dependencyProof.jobDescriptionWitnesses } : {}),
      graphRevision: graph.expectedRevision })
    : { verified: false, report: unverifiedFailureReport(node) }
  const baseline = "evaluation" in ordinary ? refineTaskGraphAnalystLocationFinish(ordinary, { node, authority, dependencies: dependencyProof }) : ordinary
  const combined = repairGraph && dependencyProof && authority.status === "not_required" && "evaluation" in baseline
    ? await proveAnalystCoverageRepair(client, { phase: "finish", scope: graph.scope, graph: repairGraph, node, attemptCount: input.attemptCount,
      delta: baseline, scouts: dependencyProof }) : undefined
  const evidence = combined?.current ? combined.evidence : baseline
  const typedPass = node.verificationDisposition === "typed" && evidence.verified && evidence.report.status === "passed"
  const repairReceipt = typedPass && node.repairOf ? await validateRepairTarget(client, graph, node, input.taskId, evidence.report) : null
  const repairRejected = typedPass && Boolean(node.repairOf) && !repairReceipt
  const report = repairRejected ? { ...evidence.report, status: "unverified" as const, reasonCode: "repair_target_unresolved", evidenceDigest: null } : evidence.report
  const boundResult = "structuredResult" in evidence ? evidence.structuredResult : undefined
  const persistDependencyBindings = "persistDependencyBindings" in evidence && evidence.persistDependencyBindings === true
  const reportWithDependencies = (typedPass || persistDependencyBindings) && !repairRejected && dependencyKeys.length && dependencyProof
    ? { ...report, dependencyBindings: dependencyProof.bindings } : report
  const safeResult = taskGraphVerificationResult(safeInputResult, reportWithDependencies, boundResult, repairReceipt)
  if (typedPass && !repairRejected) return { graph, status: input.status, failureReason: input.failureReason, result: finalizedResult(safeResult, input.status), reconcileDependents: true }
  const failureReason = repairRejected ? "task_graph_repair_target_unresolved" : evidence.report.status === "failed" ? "task_graph_verification_failed" : "task_graph_verification_unverified"
  graph = await prepareGraphTransition(client, { taskId: input.taskId, sessionId: input.sessionId, type: "task.failed", attemptCount: input.attemptCount, failureReason })
  return { graph, status: "failed", failureReason, result: finalizedResult(safeResult, "failed") }
}
const TASK_GRAPH_REPAIR_RECEIPT_SCHEMA = "agent-harness.v2.task-graph-repair-receipt.v1" as const
async function validateRepairTarget(client: pg.PoolClient, graph: Exclude<GraphTransitionPreparation, null | Readonly<{ blocked: true }>>, node: (typeof graph.snapshot.nodes)[number], taskId: string, report: TaskGraphVerificationReport): Promise<Record<string, unknown> | null> { const relation = node.repairOf
  if (!relation || relation.graphRootTaskId !== graph.scope.rootTaskId || !/^[a-f0-9]{64}$/.test(report.evidenceDigest ?? "")) return null
  const targetNode = graph.snapshot.nodes.find(candidate => candidate.key === relation.nodeKey)
  if (!targetNode || targetNode.taskId !== relation.taskId || targetNode.verificationDisposition !== "typed" || !targetNode.verification
    || node.taskId !== taskId || !node.verification || !relation.criterionIds.length) return null
  const targetResult = await client.query(`SELECT target."id", target."status", target."result", target."rootTaskId", target."parentTaskId", target."failureReason" FROM "sub_agent_tasks" AS target
    JOIN "agent_sessions" AS session ON session."id" = target."sessionId" JOIN "agent_turns" AS turn ON turn."id" = target."turnId" AND turn."sessionId" = target."sessionId"
    WHERE target."id" = $1 AND target."sessionId" = $2 AND target."turnId" = $3 AND target."rootTaskId" = $4 AND target."parentTaskId" = $5 AND session."userId" = $6 AND turn."userId" = $6`,
  [relation.taskId, graph.scope.sessionId, graph.scope.turnId, graph.scope.rootTaskId, graph.scope.parentTaskId, graph.scope.userId])
  const target = targetResult.rows[0] as Record<string, unknown> | undefined
  const expected = targetNode.verification.criteria.map(criterion => criterion.id)
  const targetReport = parseTaskGraphVerificationReport(plainObject(plainObject(target?.result)?.taskGraphVerificationReport), expected), statuses = new Map<string, string>()
  if (!target || target.id !== relation.taskId || target.rootTaskId !== graph.scope.rootTaskId
    || target.parentTaskId !== graph.scope.parentTaskId || target.status !== "failed"
    || !targetReport || !taskGraphVerificationReportMatchesStatus(targetReport, "failed")
    || target.failureReason !== (targetReport.reasonCode === "repair_target_unresolved" ? "task_graph_repair_target_unresolved" : targetReport.status === "failed" ? "task_graph_verification_failed" : "task_graph_verification_unverified")
    ) return null
  for (const item of targetReport.criteria) statuses.set(item.criterionId, item.status)
  if (!relation.criterionIds.every(id => statuses.get(id) === "failed" || statuses.get(id) === "unverified")) return null
  if (await priorRepairResolves(client, graph, targetNode, relation, taskId)) return null
  return { schemaVersion: TASK_GRAPH_REPAIR_RECEIPT_SCHEMA, graphRootTaskId: graph.scope.rootTaskId,
    targetNodeKey: targetNode.key, targetTaskId: targetNode.taskId, criterionIds: [...relation.criterionIds], repairNodeKey: node.key,
    repairTaskId: taskId, verifierVersion: report.verifierVersion, evidenceDigest: report.evidenceDigest }
}
async function priorRepairResolves(client: pg.PoolClient, graph: Exclude<GraphTransitionPreparation, null | Readonly<{ blocked: true }>>, target: StoredTaskGraphNode, relation: NonNullable<StoredTaskGraphNode["repairOf"]>, taskId: string): Promise<boolean> {
  const nodes = graph.snapshot.nodes.filter(node => node.taskId !== taskId && node.repairOf?.graphRootTaskId === relation.graphRootTaskId && node.repairOf.nodeKey === target.key && node.repairOf.taskId === target.taskId && node.repairOf.criterionIds.some(id => relation.criterionIds.includes(id)))
  if (!nodes.length) return false
  const previous = await client.query(`SELECT prior."id", prior."status", prior."result", prior."failureReason" FROM "sub_agent_tasks" prior JOIN "agent_sessions" session ON session."id" = prior."sessionId" JOIN "agent_turns" turn ON turn."id" = prior."turnId" AND turn."sessionId" = prior."sessionId" WHERE prior."id" = ANY($1::text[]) AND prior."sessionId" = $2 AND prior."turnId" = $3 AND prior."rootTaskId" = $4 AND prior."parentTaskId" = $5 AND session."userId" = $6 AND turn."userId" = $6`, [nodes.map(node => node.taskId), graph.scope.sessionId, graph.scope.turnId, graph.scope.rootTaskId, graph.scope.parentTaskId, graph.scope.userId])
  return previous.rows.some(raw => {
    const node = nodes.find(candidate => candidate.taskId === raw.id)
    if (raw.status !== "completed" || raw.failureReason !== null || !node?.repairOf || !node.verification) return false
    const result = plainObject(raw.result)
    const ids = node.verification.criteria.map(item => item.id), report = parseTaskGraphVerificationReport(result?.taskGraphVerificationReport, ids)
    return Boolean(parseTaskGraphRepairReceipt(result?.taskGraphRepairReceipt, { repairOf: node.repairOf, repairNodeKey: node.key, repairTaskId: node.taskId, report })?.criterionIds.some(id => relation.criterionIds.includes(id)))
  })
}
export async function interruptTree(pool: PgSubagentPool, input: { sessionId: string; rootTaskId: string; now: Date }): Promise<number> {
  return interruptMatching(pool, { sessionId: input.sessionId, rootTaskId: input.rootTaskId }, input.now)
}
export async function interruptTurn(pool: PgSubagentPool, input: { userId: string; sessionId: string; turnId: string; now: Date }): Promise<number> {
  return interruptMatching(pool, { userId: input.userId, sessionId: input.sessionId, turnId: input.turnId }, input.now)
}
export async function interruptSubtree(pool: PgSubagentPool, input: { sessionId: string; rootTaskId: string; targetPath: string; now: Date }): Promise<number> {
  return interruptMatching(pool, { sessionId: input.sessionId, rootTaskId: input.rootTaskId, targetPath: input.targetPath }, input.now)
}
async function interruptMatching(pool: PgSubagentPool, selector: SubagentInterruptSelector, now: Date): Promise<number> {
  return transaction(pool, async client => {
    const session = await client.query(`SELECT "userId", "status" FROM "agent_sessions" WHERE "id" = $1 FOR UPDATE`, [selector.sessionId])
    const sessionRow = session.rows[0] as Record<string, unknown> | undefined
    if (!sessionRow || sessionRow.status === "aborted" || sessionRow.status === "archived"
      || (selector.userId && sessionRow.userId !== selector.userId)) return 0
    const userId = String(sessionRow.userId)
    await client.query(`SELECT set_config('app.user_id', $1, true)`, [userId])
    return interruptMatchingInSession(client, selector, userId, now)
  })
}
export async function recoverExpired(pool: PgSubagentPool, input: { now: Date; limit: number }): Promise<SubagentTaskRecord[]> { return recoverExpiredImpl(pool, input) }
