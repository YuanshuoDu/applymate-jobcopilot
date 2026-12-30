import { Type } from "@sinclair/typebox"
import { schemaVersion } from "@jobcopilot/agent-protocol"
import { redactSensitiveText } from "@jobcopilot/shared"
import { TASK_GRAPH_LIMITS, type TaskGraphProposal } from "../planning/task-graph.js"
import {
  TaskGraphProposalInputSchema, buildTaskGraphProposalInputSchema, normalizeTaskGraphPlanningNodes,
  parseTaskGraphPlanningReplacementModes, type TaskGraphProposalInput,
} from "./task-graph-planning-input.js"
import { TASK_GRAPH_VERIFICATION_SCHEMA_VERSION, TASK_GRAPH_VERIFICATION_SCHEMA_VERSION_V2 } from "../planning/task-graph-verification.js"
import type { RootTaskVerificationRequirementsResolution } from "../context/root-task-objective.js"
import type { TaskGraphCommandPort, TaskGraphScheduleReceipt, TaskGraphTaskTemplate } from "../subagents/task-graph-command-port.js"
import { TASK_GRAPH_REPAIR_RETRY_EXHAUSTED } from "../subagents/task-graph-repair-retry-feedback.js"
import { createRepairRepetitionTracker, type RepairRepetitionObserver } from "../subagents/task-graph-repair-repetition.js"
import type { RepairRepetitionPrior } from "../subagents/task-graph-repair-restart.js"
import { selectedJobBatchProposalAccepted, type SelectedJobBatchSlot } from "../subagents/selected-job-batch-plan.js"
import { normalizeRootPlanCriteria } from "../subagents/root-plan-criteria.js"
import { projectTaskGraphPlanningError, taskGraphPlanningErrorCode } from "./task-graph-planning-error.js"

import { ToolExecutionError, type RuntimeToolDefinition, type ToolExecutionContext } from "./types.js"
import { createSteeringReconciliationTool, steeringReconciliationOperation, type ReconciliationFenceOptions } from "./steering-reconciliation.js"
export { TaskGraphProposalInputSchema }

export type { TaskGraphProposalInput } from "./task-graph-planning-input.js"

export type PlanningExecutorOptions = ReconciliationFenceOptions & Readonly<{
  commandPort: TaskGraphCommandPort
  templates: Readonly<Record<string, TaskGraphTaskTemplate>>
  verificationRequirements?: RootTaskVerificationRequirementsResolution
  selectedJobBatchSlots?: readonly SelectedJobBatchSlot[]
  repairRepetitionPrior?: RepairRepetitionPrior
  allowIndependentWaves?: true
}>

export type PlanningRegistrationOptions = ReconciliationFenceOptions & Readonly<{
  commandPort?: TaskGraphCommandPort
  templates?: Readonly<Record<string, TaskGraphTaskTemplate>>
  verificationRequirements?: RootTaskVerificationRequirementsResolution
  selectedJobBatchSlots?: readonly SelectedJobBatchSlot[]
  repairRepetitionPrior?: RepairRepetitionPrior
  allowIndependentWaves?: true
}>
export type TaskGraphToolRegistry = Readonly<{ register?(definition: RuntimeToolDefinition): void }>
const MAX_PROPOSAL_BYTES = TASK_GRAPH_LIMITS.maxProposalBytes
const MIN_CONTINUATION_STEPS = 2
const SELECTED_JOB_BATCH_PLAN_ERROR = "selected_job_batch_plan_invalid"

function selectedJobBatchPlanError(): ToolExecutionError {
  return new ToolExecutionError(SELECTED_JOB_BATCH_PLAN_ERROR,
    "Use one initial independent Writer and same-slot Reviewer pair for every selected Job.",
    { code: SELECTED_JOB_BATCH_PLAN_ERROR })
}

const Id = Type.String({ minLength: 1, maxLength: 256 })
const TaskStatusSchema = Type.Union([
  Type.Literal("queued"), Type.Literal("waiting"), Type.Literal("running"), Type.Literal("retrying"),
  Type.Literal("waiting_for_user"), Type.Literal("completed"), Type.Literal("failed"),
  Type.Literal("interrupted"), Type.Literal("cancelled"), Type.Literal("closed"),
])
const ReceiptSchema = Type.Object({
  status: Type.Union([Type.Literal("accepted"), Type.Literal("duplicate")]),
  revision: Type.Integer({ minimum: 0 }),
  nodes: Type.Array(Type.Object({ key: Id, taskId: Id, status: TaskStatusSchema }, { additionalProperties: false })),
  readyTaskIds: Type.Array(Id),
}, { additionalProperties: false })

export function createTaskGraphPlanningTool(options: PlanningExecutorOptions): RuntimeToolDefinition {
  const repairRepetitionTracker = createRepairRepetitionTracker(options.repairRepetitionPrior)
  const templates = Object.entries(options.templates).sort(([left], [right]) => left.localeCompare(right))
  if (templates.length === 0) throw new Error("task_graph_templates_unavailable")
  const templateIdSchema = Type.Union(templates.map(([templateId]) => Type.Literal(templateId)))
  const templateCatalog = templates.map(([templateId, template]) => {
    const actions = template.allowedActions.map(action => JSON.stringify(action)).join(", ") || "none"
    return `- ${JSON.stringify(templateId)}: role ${JSON.stringify(template.role)}; allowed actions: ${actions}`
  }).join("\n")
  const independentWavesConfigured = options.allowIndependentWaves === true && !options.selectedJobBatchSlots
  const selectedJobWriterGuidance = templates.some(([id, template]) => id === "cover_letter_writer" && template.role === "writer")
    && templates.some(([id, template]) => id === "cover_letter_reviewer" && template.role === "reviewer")
    ? " Writer and Reviewer nodes use their specialized gates and omit verification and repairOf. For a selected-job cover letter, plan one cover_letter_writer first. If its completed Reviewer dependency reports needs_revision, you may append exactly one cover_letter_writer directly after that Reviewer in a later plan; do not loop or reuse that review for a second successful revision. A fresh review is required after the revision. Root decides whether to plan this follow-up; the Worker does not schedule it automatically."
    : ""
  const selectedJobBatchGuidance = options.selectedJobBatchSlots
    ? " For a selected-job batch, submit every server-listed slot's Writer and same-slot Reviewer together in the initial revision-zero plan. If a Reviewer reports needs_revision, refresh the owner-scoped current graph and exact review evidence, then append at most one same-slot correction Writer directly after its original Reviewer and a fresh Reviewer directly after that Writer. Wait for the new pair and reverify the latest artifact and review. Batch plans accept only those complete per-Job pairs; do not add other work or use generic replacement modes. If capacity or budget cannot fit the pair, report the review as unresolved."
    : ""
  const independentWaveGuidance = independentWavesConfigured
    ? " independentNodeWaves groups zero-based indexes into the rejected nodes by dependency level, prerequisites first. It is diagnostic only and grants no scheduling or completion authority. Recheck the latest graph, user direction, required edges, objective coverage, verification, capacity, and permissions. If appropriate, make a fresh ordinary agent.plan with unchanged original Scout/Analyst node definitions and their required edges. All admission checks still apply. Otherwise report the blocker."
    : ""
  const postGateTemplatesAvailable = templates.some(([id]) => id === "scheduled.application.execute")
    && templates.some(([id]) => id === "scheduled.post_gate_audit")
  const executePlan = async (context: ToolExecutionContext, value: unknown, repairRepetitionObserver: RepairRepetitionObserver) => {
    if (options.verificationRequirements?.status === "invalid") {
      throw new ToolExecutionError("task_graph_objective_requirements_invalid", "Canonical objective verification requirements are invalid")
    }
    const remainingSteps = context.remainingTurnSteps
    if (remainingSteps === undefined || !Number.isSafeInteger(remainingSteps) || remainingSteps < MIN_CONTINUATION_STEPS) {
      // Preserve one root step to establish the durable wait and one to evaluate results after wake.
      const code = "task_graph_continuation_budget_required"
      throw new ToolExecutionError(code, "The Turn needs two remaining steps to supervise a TaskGraph plan", { code, requiredSteps: MIN_CONTINUATION_STEPS })
    }
    const input = value as TaskGraphProposalInput
    const parsedModes = parseTaskGraphPlanningReplacementModes(input)
    if (!parsedModes.ok) {
      throw new ToolExecutionError(parsedModes.code, "Choose one valid replacement mode and provide its exact source mapping", { code: parsedModes.code })
    }
    const modes = parsedModes.value
    const rootSuccessCriteria = normalizeRootPlanCriteria(input.rootSuccessCriteria)
    if (rootSuccessCriteria === null) {
      const code = "task_graph_root_criteria_invalid"
      throw new ToolExecutionError(code, "Additional root acceptance criteria must be one to four bounded, non-empty statements", { code })
    }
    const encoded = JSON.stringify(input)
    if (!encoded || Buffer.byteLength(encoded, "utf8") > MAX_PROPOSAL_BYTES) {
      throw new ToolExecutionError("task_graph_proposal_too_large", "TaskGraph proposal exceeds the bounded request size", { code: "task_graph_proposal_too_large", maxBytes: MAX_PROPOSAL_BYTES })
    }
    if (input.nodes.some(node => redactSensitiveText(node.key) !== node.key)) {
      throw new ToolExecutionError("task_graph_sensitive_key_rejected", "TaskGraph keys cannot contain contact or credential data")
    }
    if (options.selectedJobBatchSlots) {
      const disallowedMode = modes.replaceUnstarted !== undefined || modes.replaceBranch !== undefined
        || modes.replaceOperationalFailure !== undefined || input.expectedRevision > 0 && input.rootSuccessCriteria !== undefined
      if (!selectedJobBatchProposalAccepted(input.nodes, input.expectedRevision, disallowedMode, options.selectedJobBatchSlots)) throw selectedJobBatchPlanError()
    }
    const reconciliation = steeringReconciliationOperation(context, options, "revise", input.expectedRevision)
    const operation = {
      ...reconciliation,
      ...(modes.replaceUnstarted ? { replaceUnstartedNodeKey: modes.replaceUnstarted.nodeKey } : {}),
      ...(modes.replaceBranch ? { replaceBranch: modes.replaceBranch } : {}),
      ...(modes.replaceOperationalFailure ? { replaceOperationalFailure: modes.replaceOperationalFailure } : {}),
    }
    const scope = operation.scope
    const normalizedNodes = normalizeTaskGraphPlanningNodes(input.nodes, scope.rootTaskId)
    if (!normalizedNodes.ok) throw new ToolExecutionError("task_graph_repair_root_mismatch",
      "The repair target does not belong to the active root task", { code: "task_graph_repair_root_mismatch" })
    const proposal: TaskGraphProposal = { expectedRevision: input.expectedRevision, nodes: normalizedNodes.nodes }
    const allowIndependentWaves = independentWavesConfigured && remainingSteps >= 3
      && context.actorRole === "orchestrator" && typeof context.taskId === "string" && context.taskId.length > 0
      && context.taskId === context.rootTaskId && context.capabilities.includes("coordination")
      && context.capabilities.includes("canManageChildren") && input.rootSuccessCriteria === undefined
      && modes.replaceUnstarted === undefined && modes.replaceBranch === undefined
      && modes.replaceOperationalFailure === undefined && !options.selectedJobBatchSlots
    try {
      const hasPostGateNode = proposal.nodes.some(node => node.templateId === "scheduled.application.execute" || node.templateId === "scheduled.post_gate_audit")
      if (postGateTemplatesAvailable) {
        const readPostGate = options.commandPort.readScheduledPostGatePlanningContext
        const appendPostGate = options.commandPort.appendScheduledPostGatePlan
        if (typeof readPostGate !== "function" || typeof appendPostGate !== "function") {
          throw new ToolExecutionError("scheduled_post_gate_unavailable", "Scheduled post-Gate planning is unavailable")
        }
        const postGate = await readPostGate({ scope })
        if (postGate.status === "invalid") throw new ToolExecutionError("scheduled_post_gate_proof_invalid", "Scheduled post-Gate proof is invalid")
        if (postGate.status === "awaiting_plan" || postGate.status === "planned") {
          if (!hasPostGateNode || input.rootSuccessCriteria !== undefined
            || modes.replaceUnstarted !== undefined || modes.replaceBranch !== undefined || modes.replaceOperationalFailure !== undefined) {
            throw new ToolExecutionError("scheduled_post_gate_plan_required", "Use the fixed server-owned post-Gate Execute and Audit plan")
          }
          return await appendPostGate({ scope, proposal, operation })
        }
        if (hasPostGateNode) throw new ToolExecutionError("scheduled_post_gate_not_ready", "The verified scheduled Gate result is not ready for planning")
      }
      if (typeof options.commandPort.appendAndScheduleWithReconciliation !== "function") {
        throw new ToolExecutionError("steering_reconciliation_unavailable", "TaskGraph revision requires an atomic reconciliation-capable port")
      }
      const receipt = await options.commandPort.appendAndScheduleWithReconciliation({
        scope,
        proposal,
        ...(rootSuccessCriteria === undefined ? {} : { rootSuccessCriteria }),
        templates: options.templates,
        verificationRequirements: options.verificationRequirements ?? { status: "absent" },
        ...(modes.replaceUnstarted ? {
          replaceUnstarted: { nodeKey: modes.replaceUnstarted.nodeKey },
        } : {}),
        ...(modes.replaceBranch ? { replaceBranch: modes.replaceBranch } : {}),
        ...(modes.replaceOperationalFailure ? { replaceOperationalFailure: modes.replaceOperationalFailure } : {}),
      }, operation)
      return receipt
    } catch (error: unknown) {
      if (error instanceof ToolExecutionError) {
        const code = taskGraphPlanningErrorCode(error)
        if (code !== undefined && code !== TASK_GRAPH_REPAIR_RETRY_EXHAUSTED) throw error
        const safeCode = code ?? "task_graph_schedule_failed"
        throw new ToolExecutionError(safeCode, "TaskGraph proposal could not be durably scheduled",
          projectTaskGraphPlanningError(error, safeCode, proposal, repairRepetitionObserver, allowIndependentWaves))
      }
      const code = taskGraphPlanningErrorCode(error) ?? "task_graph_schedule_failed"
      throw new ToolExecutionError(code, "TaskGraph proposal could not be durably scheduled",
        projectTaskGraphPlanningError(error, code, proposal, repairRepetitionObserver, allowIndependentWaves))
    }
  }
  const execute: RuntimeToolDefinition["execute"] = async (context, value) => {
    const observer = repairRepetitionTracker.begin()
    try { return await executePlan(context, value, observer) }
    finally { repairRepetitionTracker.finish(observer) }
  }
  return {
    schemaVersion,
    name: "agent.plan",
    version: "1",
    description: `For non-trivial goals, call agent.plan before executing child work. Optional rootSuccessCriteria adds one to four bounded, untrusted acceptance requirements; the server prepends the complete original human objective as a mandatory criterion. Omitting the field preserves current behavior; it grants no proof, permission, or completion authority.
Scout and Analyst nodes must include typed verification criteria with stable lowercase IDs. Use ${TASK_GRAPH_VERIFICATION_SCHEMA_VERSION} for existing checks; use ${TASK_GRAPH_VERIFICATION_SCHEMA_VERSION_V2} only when a canonical candidate_location_in requirement is present. That check is Scout-only and copies its exact locations from the canonical objective. Allowed checks: candidate_count_gte, candidate_location_in (v2 Scout only), finding_count_gte, evidence_count_gte, all_candidates_have_evidence, all_findings_have_evidence, reported_score_gte, findings_from_scout_dependency, findings_cover_scout_candidates_gte, findings_from_scout_union, findings_cover_scout_candidate_union_gte, findings_cover_each_scout_candidates_gte. Use only checks allowed for that role.
For one canonical finding_count_gte requirement, divide work across independent read-only Analyst nodes by repeating its exact stable criterion ID and assigning each a positive minimum; the current minima must sum to at least the unchanged persisted target. A repair replaces only its own lineage's minimum. These plan thresholds do not prove a distinct aggregate: the terminal gate checks unique Job IDs from current evidence-verified Analyst results. If bounded completion recovery reports an aggregate shortfall, append a read-only Analyst using that same criterion ID and a positive minimum at least the reported remaining count, subject to current graph and budget limits. Do not infer distinct findings or weaken the user's target from component reports or prose.
findings_from_scout_dependency is Analyst-only and names a direct Scout dependency by dependencyNodeKey. findings_cover_scout_candidates_gte is Analyst-only; use it only when the plan explicitly declares a cohort percentage, with a direct Scout dependency and minimumPercent from 1 to 100. Omitting it preserves normal top-N selection; do not infer a percentage or require processing of every candidate. findings_from_scout_union is Analyst-only and selects 2 to 8 unique direct typed Scout keys; it requires nonempty findings and a nonempty deduplicated candidate union, and every finding must belong to that selected group. findings_cover_scout_candidate_union_gte uses its own selected group and requires nonempty findings and a nonempty deduplicated candidate union; minimumPercent is 1 to 100. Each union criterion selects its own group, and coverage is aggregate across unique candidates; it does not guarantee contribution from each source. findings_cover_each_scout_candidates_gte is Analyst-only and optional; it selects 2 to 8 unique direct typed Scouts and applies the declared 1 to 100 integer minimumPercent independently to each source. Use it only when the goal explicitly requires per-source coverage; do not infer or impose source quotas for a general goal. Every selected source must have candidates; a shared candidate counts for each source that returned it, so this measures candidate-ID coverage rather than distinct source provenance; every finding must belong to the selected union. Coverage uses exact integer cross-multiplication without rounding. Neither coverage check proves score correctness. Never use an unselected Scout to satisfy a criterion. For the canonical scheduled flow, use 2 to 4 direct typed Scouts followed by one Analyst; its membership check must list every direct Scout. Reserve four graph slots for Analyst, Prepare, Gate, and Audit. With maxFanOut=4, propose four Scouts first and append the Analyst in a later plan. Keep every Scout's scheduled roles and locations unchanged; source, page-size, and cursor selectors may differ. The full deduplicated source union is proof metadata up to 200 candidates, while only the explicit Analyst-selected set of at most 50 job IDs is used for Analyze and Prepare. An all-empty multi-Scout union is unsupported.
A repair uses repairOf={nodeKey,taskId,criterionIds} for a prior typed same-template node; omit graphRootTaskId because the server binds the active Root. A matching legacy graphRootTaskId is accepted, but a mismatch is rejected. Repeat exactly the failed or unverified target criteria listed in repairOf.criterionIds, and must not add the target to dependsOn; this relation does not pass the target or alter its verdict. For a Scout target with candidate_location_in checks, also repeat every target location check with its exact criterion ID and normalized locations, even when it passed and is only an inherited guard; if a location check failed or is unverified, include its ID in repairOf.criterionIds. Add no other repair checks. successCriteria prose is explanatory and never proof. reported_score_gte checks an Analyst-reported number, not its correctness. ${selectedJobWriterGuidance}
When new information changes an unstarted Scout/Analyst approach, refresh the owner-scoped current TaskGraph and current Step agenda; use that graph revision as expectedRevision. For a branch of at least two sources, send replaceBranch: { root: { nodeKey, taskId }, sources: [{ nodeKey, taskId, replacementKey }, ...] }.
For a server-reported resume_state_unavailable failure on a fixed typed read-only Scout or Analyst, use replaceOperationalFailure: { root: { nodeKey, taskId }, sources: [{ nodeKey, taskId, replacementKey }, ...] }. Include the failed root and its complete transitive descendant closure, even for a failed leaf (one source); propose exactly one fresh same-template typed node per mapping. Only pristine unstarted read-only descendants can be replaced. Preserve each source's successCriteria and exact verification IDs/checks; keep successCriteria canonical and each check's IDs, kinds, thresholds, and aggregations unchanged; you may update its goal. In replacement nodes, remap dependsOn edges, scalar dependencyNodeKey selectors, and each mapped key in dependencyNodeKeys arrays. Preserve selector-array order and references outside the source-to-replacement mapping. The server proves the failure and cancels eligible descendants; never supply a failure reason, status, proof, or claim that the old work passed. Replacements inherit no evidence or authorization, and consumed usage is not refunded.
For a server-reported execution_deadline_exceeded cue for an eligible started typed Scout or Analyst, you may make the same explicit replaceOperationalFailure proposal. The cue is advisory only and grants no authority; the server independently verifies the current owner, attempt, lifecycle, durable receipt, persisted deadline, and budget before accepting it. The cue itself is not proof. Never supply a failure reason, status, or proof.
List the exact root and every node in its transitive dependsOn descendant closure in sources, mapping each source once to a fresh replacementKey and providing one fresh node per mapping. For replaceBranch, you may revise node goals and explanatory criteria; preserve topology, registered roles, exact typed verification IDs/checks, and retained edges; remap scalar dependencyNodeKey selectors and internal dependencyNodeKeys array entries, preserving authored order and references outside the mapping. Keep canonical Root criteria unchanged.
replaceBranch, replaceUnstarted, and replaceOperationalFailure are mutually exclusive. For ordinary unstarted replanning, every source must be queued or dependency-waiting with attemptCount=0 and no lease, execution, wait condition, result, artifact, evidence, or reservation; never include running, completed, attempted, or genuinely waiting work.
To retire a failed strategy, use one explicit complete branch request only when its root is a persisted failed ordinary typed Scout and every descendant is queued or dependency-waiting with attemptCount=0 and no lease, execution, wait condition, result, or evidence. The server preserves the failed Scout and atomically cancels eligible descendants as part of this plan before scheduling fresh mapped replacements; failure alone does not cancel them. Use repairOf for an ordinary criterion retry when the strategy remains sound; this branch operation is for changing the failed approach. Every ancestor outside the closure must be an ordinary typed node completed and verified before the Scout failure; repairOf ancestors are unsupported. Do not use this for intentional/user cancellation, Root-failure cleanup, ordinary criterion repair, or ambiguous provenance; the server derives eligibility from persisted task/event history, not a model-supplied failure label. Old task rows and results remain history, replacements inherit no evidence, and consumed execution usage is not refunded; reused slots are current-snapshot capacity only.
A distinct replan uses a fresh model Step with the current graph and agenda revision; after new information, it does not require another human message. The server still requires two Root steps for the durable wait/result cycle.
On revision_mismatch, the rejected proposal was not applied. Use the refreshed owner-scoped TaskGraph and Step agenda to choose the next action. Take expectedRevision from that refreshed graph and treat the error's currentRevision as a hint. Preserve still-valid verified work and plan only the eligible unresolved remainder. If no safe change is available, explain the blocker and what still needs to be resolved.
TaskGraph maxNodes is an eight-node limit on the current graph snapshot, including retained terminal nodes, not a lifetime task-creation cap; it is separate from active-child maxFanOut. At most seven Scout nodes plus one Analyst fit before counting any other retained nodes, so leave capacity for the rest of the graph. Read current owner-scoped task_graph_current.nodeCapacity: remaining is current-snapshot space; ordinaryRemaining is the ordinary-addition budget while reserveActive is true. Existing cumulative Root execution usage and reservations remain in force; canceled work never refunds consumed usage.
Before the first accepted typed repair, preserve one global final current-snapshot slot for a valid failed-target criterion repair. A proposal containing that exact repair may use the reserve in any node order but must fit remaining; the server validates the current failed target and unresolved criteria. An accepted repair consumes the reserve even while queued or if it later fails; it does not pass a criterion or promise another retry. Refresh current state and use remaining honestly; do not spend the reserve with agent.spawn or agent.followup.
If agent.plan returns task_graph_repair_conflict, inspect or refresh the current owner-scoped graph. If an overlapping repair is active, wait for it to become terminal and retry only if the criterion remains unresolved and capacity permits; if none is active, correct the rejected batch so each target/criterion has only one proposed attempt. An active repair is not evidence of success.
After one failed repair, allow at most one retry of the same original target and unresolved criterion, subject to current capacity, permissions, and validation. After two failed repairs, only a consumed newer user steer/follow_up or newly verified relevant dependency evidence permits another attempt. Renaming or rewording is not progress. A retry is not verification success. If agent.plan returns task_graph_repair_retry_exhausted, do not repeat that proposal.
If an eligible repeated repair denial returns nextAction:"change_strategy", do not rephrase or resubmit that blocked repair. Refresh the current graph, evidence, and prerequisites. Pursue independent unresolved work or report the blocker. This hint is nonterminal and grants no scheduling or completion authority.
In each optional repairBlocks entry, nodeIndex points into that exact rejected call's nodes and criterionIndexes point into that node's repairOf.criterionIds. Both fields are zero-based. deferredNodeIndexes is an optional sorted list of other proposed node indexes that transitively depend on a blocked repair through in-batch dependsOn edges. These indexes are zero-based and the list is omitted when no downstream nodes are affected.
The whole call was rejected and nothing was applied. As Root coordinator, refresh the current graph and evidence before replanning, especially if repairBlocks or its positions are missing or incomplete. Use both lists when present to preserve required edges and check other dependencies independently. Keep verified work, then replan independent unresolved work or report the blocker. Do not infer blocked or runnable work from omitted positions. The deferredNodeIndexes list may be omitted when no downstream node is affected. Its omission does not prove that work is runnable. These indexes are diagnostic only and grant no approval, proof, or scheduling authority. Do not automatically replay, truncate, or schedule a subgraph. No repair is successful until independently verified.${independentWaveGuidance}
Wait for children, inspect their evidence, then replan or complete the goal. After the verified scheduled Gate returns, inspect its exact approved job IDs with agent.list and call agent.plan once with one to three Execute nodes carrying exact, disjoint packageRefs that cover every approved job, followed by exactly one required post-Gate Audit depending on every Execute. If Gate approved no jobs, create one Execute with packageRefs:[] and the required Audit. Do not use agent.spawn or agent.followup for this continuation; wait for Execute and Audit, then verify their terminal results before completing.${selectedJobBatchGuidance} Registered templates:
${templateCatalog}`,
    capabilities: ["coordination"],
    inputSchema: buildTaskGraphProposalInputSchema(templateIdSchema, templates),
    outputSchema: ReceiptSchema,
    risk: "internal_write",
    domain: "coordination",
    idempotency: "idempotent",
    timeoutMs: 30_000,
    requiredCapabilities: ["coordination", "canManageChildren"],
    execute,
  }
}
export function registerTaskGraphPlanningTool(
  registry: TaskGraphToolRegistry,
  enabled: boolean,
  options: PlanningRegistrationOptions,
): void {
  if (!enabled) return
  if (!options.commandPort || !options.templates || Object.keys(options.templates).length === 0 || !registry.register) throw new Error("task_graph_runtime_dependencies_unavailable")
  registry.register(createTaskGraphPlanningTool({ ...options, commandPort: options.commandPort, templates: options.templates }))
  if (typeof options.commandPort.reconcileSteering === "function") {
    registry.register(createSteeringReconciliationTool(options.commandPort, options))
  }
}
