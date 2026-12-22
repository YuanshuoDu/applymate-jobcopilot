import type { PoolClient } from "pg"
import { TaskGraphCommandError, type ObjectiveTailorWaveCommandPort, type TaskGraphScheduleInput, type TaskGraphScheduledPrepareInput, type TaskGraphScheduledPrepareReceipt, type TaskGraphScheduleReceipt, type TaskGraphReadScope, type TaskGraphExecutionScope, type TaskGraphCurrentState, type TaskGraphPlanningCurrentState, type TaskGraphNativeCommandInput, type TaskGraphNativeCommandReceipt } from "./task-graph-command-port.js"
import type { PgSubagentPool } from "./types.js"
import { transaction, type Queryable } from "./pg-store-persistence.js"
import { lockTaskGraphScope, loadTaskGraph, currentTaskGraph, type LoadedGraph, type TaskGraphSourceOptions } from "./task-graph-pg-state.js"
import { buildTaskGraphPlanningFacts } from "./task-graph-planning-facts.js"
import { canonicalTaskGraphJson, taskGraphItemId } from "./task-graph-snapshot.js"
import { attachAnalystCoverageCandidate, projectAnalystCoverageShortfalls, readAnalystCoverageBasis, readOptionalAnalystCoverage, type AnalystCoverageCandidate } from "../context/task-graph-analyst-coverage-context.js"
import { taskGraphVerificationDependencyNodeKeys } from "../planning/task-graph-verification.js"
import { parseStoredTaskGraphVerificationReport, publicTaskGraphVerificationReport, TASK_GRAPH_VERIFIER_VERSION } from "./task-graph-verification-report.js"
import { verifyCompletedScoutDependencies } from "./task-graph-pg-completed-dependency-verification.js"
import { reverifyFailedTaskGraphNodeEvidence } from "./task-graph-pg-verification.js"
import { normalizeNativeCommand } from "./task-graph-native-request.js"
import { appendNativeGraphCommand, findNativeCommandReplay } from "./task-graph-native-pg.js"
import { replaceUnstartedNativeFollowup } from "./task-graph-native-pending-replacement.js"
import { prepareSteeringReconciliation, writeSteeringReconciliationReceipt } from "./steering-reconciliation-ledger.js"
import type { TaskGraphResultPageRequest } from "./task-graph-result-page-contract.js"
import type { TaskGraphHistoricalDiscoveryPageRequest } from "./task-graph-historical-discovery-page-contract.js"
import type { TaskGraphDiscoveryRecoveryPageRequest } from "./task-graph-discovery-recovery-page-contract.js"
import { appendObjectiveTailor as appendTailor, readObjectiveTailorCatalog as readTailor } from "./pg-task-graph-objective-tailor.js"
import { appendObjectiveTailorWave as appendTailorWave, readObjectiveTailorWaveCatalog as readTailorWave } from "./pg-task-graph-objective-tailor-wave.js"
import { appendObjectiveTailorCorrection as appendTailorCorrection } from "./pg-task-graph-objective-tailor-correction.js"
import { projectTaskGraphDiscoveryRecoveryPage } from "./task-graph-discovery-recovery-page.js"
import { projectTaskGraphResultPage } from "./task-graph-result-page.js"
import { createPgRootTaskHistoryResultPageStore } from "../context/root-task-history-result-page-store.js"
import { requireRootPlanCriteriaReadback } from "./root-plan-criteria.js"
import { appendScheduledPrepare as appendScheduledPrepareCommand } from "./pg-scheduled-task-graph-prepare-command.js"
import { appendScheduledGate as appendScheduledGateCommand } from "./pg-scheduled-task-graph-gate-command.js"
import { resumeScheduledGateChoice as resumeScheduledGateChoiceCommand } from "./pg-scheduled-task-graph-gate-resume.js"
import { appendScheduledAudit as appendScheduledAuditCommand,
  verifyScheduledAuditCompletion as verifyScheduledAuditCompletionCommand,
  readScheduledAuditInvocationProof as readScheduledAuditInvocationProofCommand,
  verifyScheduledGateCompletionWithAuditReplay as verifyScheduledGateCompletionCommand } from "./pg-scheduled-task-graph-audit-command.js"
import { readScheduledAuditResumeContext as readScheduledAuditResumeContextCommand } from "./scheduled-audit-resume.js"
import { appendScheduledPostGatePlan as appendScheduledPostGatePlanCommand,
  readScheduledPostGatePlanningContext as readScheduledPostGatePlanningContextCommand,
  verifyScheduledPostGateCompletion as verifyScheduledPostGateCompletionCommand } from "./pg-scheduled-post-gate-plan.js"
import { hasPersistedPlanReceipt, scheduleTaskGraph } from "./pg-task-graph-command-port-schedule.js"
import { requestSupersededScoutRetirement as requestSupersededScoutRetirementCommand } from "./task-graph-pg-scout-retirement.js"
type Row = Record<string, unknown>
type LoadedCurrentGraph = Awaited<ReturnType<typeof loadTaskGraph>> & Readonly<{ rootSuccessCriteria?: readonly string[] }>
export function createPgTaskGraphCommandPort(pool: PgSubagentPool): ObjectiveTailorWaveCommandPort {
  const historicalDiscoveryPageStore = createPgRootTaskHistoryResultPageStore(pool)
  return {
    async appendAndSchedule(input: TaskGraphScheduleInput): Promise<TaskGraphScheduleReceipt> {
      return transaction(pool, client => scheduleTaskGraph(client, input))
    },
    readObjectiveTailorCatalog(scope) { return readTailor(pool, scope) },
    appendObjectiveTailor(input) { return appendTailor(pool, input) },
    readObjectiveTailorWaveCatalog(scope) { return readTailorWave(pool, scope) },
    appendObjectiveTailorWave(input) { return appendTailorWave(pool, input) },
    appendObjectiveTailorCorrection(input) { return appendTailorCorrection(pool, input) },
    async appendScheduledPrepare(input: TaskGraphScheduledPrepareInput): Promise<TaskGraphScheduledPrepareReceipt> {
      return transaction(pool, client => appendScheduledPrepareCommand(client, input))
    },
    async appendScheduledGate(input) {
      return transaction(pool, client => appendScheduledGateCommand(client, input))
    },
    async resumeScheduledGateChoice(input) {
      return transaction(pool, client => resumeScheduledGateChoiceCommand(client, input))
    },
    async verifyScheduledGateCompletion(input) {
      return transaction(pool, client => verifyScheduledGateCompletionCommand(client, input))
    },
    async appendScheduledAudit(input) {
      return transaction(pool, client => appendScheduledAuditCommand(client, input))
    },
    async verifyScheduledAuditCompletion(input) {
      return transaction(pool, client => verifyScheduledAuditCompletionCommand(client, input))
    },
    async readScheduledAuditInvocationProof(input) {
      return transaction(pool, client => readScheduledAuditInvocationProofCommand(client, input))
    },
    async readScheduledAuditResumeContext(input) {
      return transaction(pool, client => readScheduledAuditResumeContextCommand(client, input))
    },
    async appendScheduledPostGatePlan(input) {
      return transaction(pool, client => appendScheduledPostGatePlanCommand(client, input))
    },
    async readScheduledPostGatePlanningContext(input) {
      return transaction(pool, client => readScheduledPostGatePlanningContextCommand(client, input))
    },
    async verifyScheduledPostGateCompletion(input) {
      return transaction(pool, client => verifyScheduledPostGateCompletionCommand(client, input))
    },
    async appendAndScheduleWithReconciliation(input, operation) {
      return transaction(pool, client => scheduleTaskGraph(client, input, operation))
    },
    async requestSupersededScoutRetirement(input) { return requestSupersededScoutRetirementCommand(pool, input) },
    async reconcileSteering(operation) {
      if (operation.decision !== "keep") throw new TaskGraphCommandError("steering_reconciliation_operation_invalid", "Keep reconciliation scope is invalid")
      return transaction(pool, async client => {
        await client.query(`SELECT set_config('app.user_id', $1, true)`, [operation.scope.userId])
        await lockTaskGraphScope(client, operation.scope, true)
        const prepared = await prepareSteeringReconciliation(client, operation)
        if (prepared) await writeSteeringReconciliationReceipt(client, prepared, operation.expectedRevision)
        return { decision: "keep", revision: operation.expectedRevision, reconciledInputCount: prepared?.steerInputIds.length ?? 0 }
      })
    },
    async appendNativeCoordination(input: TaskGraphNativeCommandInput): Promise<TaskGraphNativeCommandReceipt> {
      const command = normalizeNativeCommand(input)
      return transaction(pool, async client => {
        await client.query(`SELECT set_config('app.user_id', $1, true)`, [input.scope.userId])
        const parent = await lockTaskGraphScope(client, input.scope, true)
        if (await hasPersistedPlanReceipt(client, input.scope) && !await hasCurrentGraphItem(client, input.scope)) {
          throw new TaskGraphCommandError("task_graph_state_missing", "Persisted TaskGraph state is unavailable")
        }
        const replay = await findNativeCommandReplay(client, input, command)
        if (replay) return replay
        const loaded = await loadTaskGraph(client, input.scope)
        if (!loaded.item && await hasPersistedPlanReceipt(client, input.scope)) {
          throw new TaskGraphCommandError("task_graph_state_missing", "Persisted TaskGraph state is unavailable")
        }
        currentTaskGraph(loaded)
        const preservingLoadedPin = loaded.snapshot?.rootSuccessCriteria && loaded.state ? { ...loaded, state: { ...loaded.state, rootSuccessCriteria: loaded.snapshot.rootSuccessCriteria } } : loaded
        if (command.request.kind === "followup" && "mode" in command.request && command.request.mode === "replace_unstarted") {
          return replaceUnstartedNativeFollowup(client, input, command, parent, preservingLoadedPin)
        }
        return appendNativeGraphCommand(client, input, command, parent, preservingLoadedPin)
      })
    },
    async readCurrent(scope: TaskGraphReadScope): Promise<TaskGraphCurrentState> {
      return transaction(pool, client => readCurrentWithClient(client, scope))
    },
    async readCurrentForPlanning(scope: TaskGraphReadScope): Promise<TaskGraphPlanningCurrentState> {
      return transaction(pool, client => readCurrentForPlanningWithClient(client, scope))
    },
    async readCurrentResultPage(scope, request) {
      return transaction(pool, client => readCurrentResultPageWithClient(client, scope, request))
    },
    async readHistoricalDiscoveryPage(scope: TaskGraphExecutionScope, request: TaskGraphHistoricalDiscoveryPageRequest) {
      return historicalDiscoveryPageStore.read(scope, request)
    },
    async readCurrentDiscoveryRecoveryPage(scope, request) {
      return transaction(pool, client => readCurrentDiscoveryRecoveryPageWithClient(client, scope, request))
    },
    readCurrentWithClient(client, scope) { return readCurrentWithClient(client, scope) },
    readCurrentForPlanningWithClient(client, scope) { return readCurrentForPlanningWithClient(client, scope) },
  }
}
async function readCurrentWithClient(client: Pick<PoolClient, "query">, scope: TaskGraphReadScope): Promise<TaskGraphCurrentState> {
  const loaded = await loadCurrentWithClient(client, scope)
  const current = currentTaskGraph(loaded, scope)
  const planningFacts = buildTaskGraphPlanningFacts(loaded)
  return { ...current, ...(loaded.rootSuccessCriteria ? { rootSuccessCriteria: loaded.rootSuccessCriteria } : {}), ...(planningFacts ? { planningFacts } : {}) }
}
async function readCurrentForPlanningWithClient(
  client: Pick<PoolClient, "query">, scope: TaskGraphReadScope,
): Promise<TaskGraphPlanningCurrentState> {
  const loaded = await loadCurrentWithClient(client, scope, { includeSourceProvenance: true, discoverCurrentStep: true, includeActiveChildDeadlines: true })
  const current = currentTaskGraph(loaded, scope), planningFacts = buildTaskGraphPlanningFacts(loaded)
  const sourceIntent = current.nodes.map(node => ({ nodeKey: node.key, goal: node.goal, successCriteria: node.successCriteria,
    inputRelation: loaded.sourceInputRelationByNodeKey?.get(node.key) ?? "unknown" as const }))
  const planning = { ...current, ...(loaded.rootSuccessCriteria ? { rootSuccessCriteria: loaded.rootSuccessCriteria } : {}), ...(planningFacts ? { planningFacts } : {}), sourceIntent }
  const coverage = await readAnalystCoverageCandidate(client, scope, loaded)
  if (coverage) attachAnalystCoverageCandidate(planning, coverage)
  return { current: planning, currentInputCheckpoint: loaded.currentInputCheckpoint ?? null }
}
async function readAnalystCoverageCandidate(
  client: Queryable, scope: TaskGraphReadScope, loaded: LoadedGraph,
): Promise<AnalystCoverageCandidate | undefined> {
  const { snapshot, item, tasks, sourceInputRelationByNodeKey, currentInputCheckpoint } = loaded
  if (loaded.discoveryTurnEligibility !== "ordinary" || !snapshot || !item || !currentInputCheckpoint) return undefined
  const candidates = snapshot.nodes.flatMap(node => {
    const task = tasks.get(node.taskId), contract = node.verification
    if (node.templateId !== "analyst" || node.repairOf || node.nativeDelegation || contract?.role !== "analyst"
      || node.verificationDisposition !== "typed" || task?.role !== "analyst" || task.taskType !== "job_analysis"
      || task.status !== "failed" || task.failureReason !== "task_graph_verification_failed"
      || !task.attemptCount || !Number.isSafeInteger(task.attemptCount) || task.attemptCount < 1) return []
    const result = task.result as Row | null
    if (!result || result.status !== "completed" || !Object.hasOwn(result, "structuredResult")) return []
    const keys = taskGraphVerificationDependencyNodeKeys(contract)
    const report = parseStoredTaskGraphVerificationReport(result.taskGraphVerificationReport, contract.criteria.map(criterion => criterion.id), keys)
    const failed = report?.criteria.filter(criterion => criterion.status !== "passed")
    if (report?.verifierVersion !== TASK_GRAPH_VERIFIER_VERSION || report.status !== "failed" || report.dependencyBindings
      || failed?.length !== 1 || failed[0]?.reasonCode !== "criterion_not_met") return []
    const criterion = contract.criteria.find(item => item.id === failed[0]?.criterionId)
    if (criterion?.check.kind !== "findings_cover_each_scout_candidates_gte") return []
    return [{ node, criterion, check: criterion.check, keys, report, result, attemptCount: task.attemptCount }]
  })
  if (candidates.length !== 1) return undefined
  const { node, criterion, check, keys, report, result, attemptCount } = candidates[0]!
  if ([node.key, ...keys].some(key => sourceInputRelationByNodeKey?.get(key) !== "covers_current_inputs")
    || snapshot.nodes.some(({ repairOf }) => repairOf?.graphRootTaskId === scope.rootTaskId && repairOf.nodeKey === node.key
      && repairOf.taskId === node.taskId && repairOf.criterionIds.includes(criterion.id))) return undefined
  const taskIds = [node.taskId, ...snapshot.nodes.filter(source => keys.includes(source.key)).map(source => source.taskId)]
  if (taskIds.length !== keys.length + 1) return undefined
  const binding = { scope, graphItemId: item.id, revision: item.revision, taskIds }
  return readOptionalAnalystCoverage(client, async advisoryClient => {
    const observed = await readAnalystCoverageBasis(advisoryClient, binding)
    if (!observed || observed.checkpoint.inputThroughSequence !== currentInputCheckpoint.inputThroughSequence
      || observed.taskEvidence.some(([id, attempt, role, status, failure]) => {
        const task = tasks.get(id)
        return task?.attemptCount !== attempt || task.role !== role || task.status !== status || task.failureReason !== failure
      })) return undefined
    return {
      binding, observed,
      async verifyWithClient(claimClient) {
        const sources = await verifyCompletedScoutDependencies(claimClient, scope, snapshot, node)
        if (!sources) return undefined
        const verified = await reverifyFailedTaskGraphNodeEvidence(claimClient, {
          scope: { ...scope, taskId: node.taskId, attemptCount }, snapshot, node, structuredResult: result.structuredResult,
          dependencies: sources.projections, scoutJobDescriptionWitnesses: sources.jobDescriptionWitnesses,
        })
        if (!verified.projection || canonicalTaskGraphJson(verified.report) !== canonicalTaskGraphJson(publicTaskGraphVerificationReport(report))) return undefined
        return projectAnalystCoverageShortfalls(snapshot, check.dependencyNodeKeys, check.minimumPercent, verified.projection, sources.projections)
      },
    }
  })
}

async function readCurrentResultPageWithClient(client: Pick<PoolClient, "query">, scope: TaskGraphReadScope, request: TaskGraphResultPageRequest) {
  const loaded = await loadCurrentWithClient(client, scope)
  currentTaskGraph(loaded)
  return projectTaskGraphResultPage(loaded, request)
}

async function readCurrentDiscoveryRecoveryPageWithClient(
  client: Pick<PoolClient, "query">,
  scope: TaskGraphReadScope,
  request: TaskGraphDiscoveryRecoveryPageRequest,
) {
  const loaded = await loadCurrentWithClient(client, scope)
  currentTaskGraph(loaded)
  return projectTaskGraphDiscoveryRecoveryPage(loaded, request)
}

async function loadCurrentWithClient(
  client: Pick<PoolClient, "query">, scope: TaskGraphReadScope, options: TaskGraphSourceOptions = {},
): Promise<LoadedCurrentGraph> {
  await client.query(`SELECT set_config('app.user_id', $1, true)`, [scope.userId])
  const parent = await lockTaskGraphScope(client, scope)
  const loaded = await loadTaskGraph(client, scope, false, options)
  if (!loaded.item && await hasPersistedPlanReceipt(client, scope)) {
    throw new TaskGraphCommandError("task_graph_state_missing", "Persisted TaskGraph state is unavailable")
  }
  currentTaskGraph(loaded)
  const criteria = requireRootPlanCriteriaReadback(parent.goal, parent.successCriteria, loaded.snapshot?.rootSuccessCriteria)
  return criteria ? { ...loaded, rootSuccessCriteria: criteria } : loaded
}
async function hasCurrentGraphItem(client: Queryable, scope: TaskGraphReadScope): Promise<boolean> {
  const result = await client.query(`SELECT EXISTS (
    SELECT 1 FROM "agent_items" AS item
    JOIN "agent_turns" AS turn ON turn."id" = item."turnId" AND turn."sessionId" = item."sessionId"
    JOIN "agent_sessions" AS session ON session."id" = item."sessionId"
    WHERE item."id" = $1 AND item."sessionId" = $2 AND item."turnId" = $3 AND item."taskId" = $4
      AND item."type" = 'task_graph' AND turn."userId" = $5 AND session."userId" = $5
  ) AS "exists"`, [taskGraphItemId(scope.parentTaskId), scope.sessionId, scope.turnId, scope.parentTaskId, scope.userId])
  return (result.rows[0] as Row | undefined)?.exists === true
}
