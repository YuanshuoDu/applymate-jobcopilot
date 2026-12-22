import type pg from "pg"
import { validate, type TurnSource } from "@jobcopilot/agent-protocol"
import { TextPartSchema } from "@jobcopilot/agent-protocol/input"
import { prepareApprovedApplicationFillTerminal } from "./canonical-approved-application-submit-resume.js"
import { prepareCanonicalApprovedApplicationSubmitSettledResume } from "./canonical-approved-application-submit-settled-resume.js"
import type { CanonicalTurnState } from "./canonical-turn-state.js"
import type { CanonicalTurnSetupResult, prepareCanonicalTurnSetup } from "./canonical-turn-runtime-turn-setup.js"
import { createCanonicalTurnContextBuilder } from "./canonical-turn-context-builder.js"
import { runCanonicalReviewedApplicationReviewTurn } from "./canonical-reviewed-application-review-turn.js"
import { createPgInputClaimStore } from "./context/input-claim-store.js"
import {
  parseReviewedApplicationReviewIntent, reviewedApplicationApprovalId, type ReviewedApplicationReviewIntent,
} from "./reviewed-application-review-issuance.js"
import { createPgDurableWaitPort } from "./subagents/durable-wait-store.js"
import { getApprovedFillTerminalClaim } from "./turns/approved-fill-terminal-claim.js"
import type { TurnLease } from "./turns/lease.js"
import type { TurnExecutionResult } from "./turns/turn-queue.js"
import { toRepositoryJson, type TurnEngineResult } from "./turns/turn-engine-types.js"

type Row = Record<string, unknown>
type SetupInput = Parameters<typeof prepareCanonicalTurnSetup>[0]
type StateLoader = NonNullable<SetupInput["options"]["stateLoader"]>

function reviewCommand(value: unknown, intent: ReviewedApplicationReviewIntent): { clientMessageId: string; content: readonly unknown[] } | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const row = value as Row, saved = parseReviewedApplicationReviewIntent(row.intent)
  if (Object.keys(row).sort().join(",") !== "clientMessageId,content,goal,intent"
    || saved?.sourceTurnId !== intent.sourceTurnId || saved.jobId !== intent.jobId
    || typeof row.clientMessageId !== "string" || !row.clientMessageId.trim() || row.clientMessageId.length > 256
    || !Array.isArray(row.content) || row.content.length !== 1 || !validate(TextPartSchema, row.content[0])) return null
  return { clientMessageId: row.clientMessageId, content: row.content }
}

/** Resolve the original accepted command under the state loader's exact Turn lease lock. */
export async function loadReviewedApplicationReviewState(input: {
  client: Pick<pg.PoolClient, "query">; lease: TurnLease; turn: Row; intent: ReviewedApplicationReviewIntent
  goal: string; source?: TurnSource
}): Promise<CanonicalTurnState> {
  const { client, lease, turn, intent, goal, source } = input
  const executionMode = turn.executionMode === "canonical_task_graph" ? "canonical_task_graph" : undefined
  const rootTaskId = typeof turn.rootTaskId === "string" ? turn.rootTaskId : undefined
  const command = executionMode && source === "user" && intent.sourceTurnId !== lease.turnId ? reviewCommand(turn.input, intent) : null
  // Only a previously decided receipt and this runner's stable terminal Step can resume an already claimed command.
  const inputs = command ? (await client.query<{ id: string }>(`SELECT accepted."id" FROM "agent_inputs" AS accepted
    WHERE accepted."targetTurnId"=$1 AND accepted."sessionId"=$2 AND accepted."userId"=$3 AND accepted."clientMessageId"=$4
      AND accepted."content"=$5::jsonb AND accepted."delivery"='follow_up' AND accepted."cancelledAt" IS NULL
      AND ((accepted."status" IN ('accepted','queued') AND accepted."consumedByStepId" IS NULL AND accepted."consumedAt" IS NULL)
        OR (accepted."status"='consumed' AND accepted."consumedByStepId"=$6 AND accepted."consumedAt" IS NOT NULL
          AND EXISTS (SELECT 1 FROM "agent_approvals" AS receipt
            WHERE receipt."id"=$7 AND receipt."userId"=$3 AND receipt."sessionId"=$2 AND receipt."turnId"=$1
              AND receipt."jobId"=$8 AND receipt."type"='review_application'
              AND receipt."status" IN ('approved','rejected') AND receipt."consumedAt" IS NULL)))
    LIMIT 2 FOR SHARE OF accepted`, [lease.turnId, lease.sessionId, lease.userId, command.clientMessageId,
    JSON.stringify(command.content), `reviewed-application-review:terminal:${lease.turnId}`, reviewedApplicationApprovalId(lease.turnId), intent.jobId])).rows : []
  const rootInputId = inputs.length === 1 ? inputs[0]?.id : undefined
  return {
    scope: { userId: lease.userId }, source, executionMode, goal, turnInput: turn.input, intent, rootTaskId,
    ...(typeof rootInputId === "string" && rootInputId.trim() ? { rootInputId } : {}),
    modelProfileSnapshot: toRepositoryJson(turn.modelProfileSnapshot),
    toolPolicySnapshot: turn.toolPolicySnapshot ?? {}, budgetSnapshot: turn.budgetSnapshot ?? {},
    contextSnapshotPinned: turn.contextSnapshotId !== null && turn.contextSnapshotId !== undefined,
    snapshot: { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [] },
  }
}

/** Dispatch the typed Review before the general model/tool setup. Ordinary setup receives the same leased read. */
export async function prepareCanonicalTurnWithReview(
  input: SetupInput, defaultStateLoader: StateLoader, prepareSetup: typeof prepareCanonicalTurnSetup,
): Promise<CanonicalTurnSetupResult & { stateWaitControlReader: ReturnType<typeof createPgDurableWaitPort> }> {
  const stateWaitControlReader = createPgDurableWaitPort(input.pool)
  const approvedClaim = getApprovedFillTerminalClaim(input.lease)
  if (approvedClaim) {
    input.signal.throwIfAborted()
    // The completed approval and Fill proof is re-read by the writer; loading state here is read-only.
    const state = await defaultStateLoader(input.pool, input.lease, input.now(), {
      consumeWaitOutcomes: false, durableWaitControlReader: stateWaitControlReader,
    })
    const terminal = "schemaVersion" in approvedClaim
      ? await prepareCanonicalApprovedApplicationSubmitSettledResume({ pool: input.pool, lease: input.lease, proof: approvedClaim,
        state, rootTasks: input.rootTasks, signal: input.signal, now: input.now })
      : await prepareApprovedApplicationFillTerminal({ pool: input.pool, lease: input.lease, proof: approvedClaim,
        state, rootTasks: input.rootTasks, signal: input.signal, now: input.now })
    const { status } = await terminal.commit()
    return { earlyResult: { status }, stateWaitControlReader }
  }
  const loadState = input.options.stateLoader ?? defaultStateLoader
  const state = await loadState(input.pool, input.lease, input.now(), {
    consumeWaitOutcomes: input.consumeWaitOutcomes, durableWaitControlReader: stateWaitControlReader,
  })
  const result = await dispatchCanonicalReviewedApplicationReview(input, state)
  if (result) return { earlyResult: result, stateWaitControlReader }
  const setup = await prepareSetup({ ...input, options: { ...input.options, stateLoader: async () => state } })
  return { ...setup, stateWaitControlReader }
}

async function dispatchCanonicalReviewedApplicationReview(input: SetupInput, state: CanonicalTurnState): Promise<TurnExecutionResult | undefined> {
  if (state.intent?.kind !== "reviewed_application_review") return undefined
  const { pool, lease, signal, options, rootTasks, executionProjection, sessionProjection, now } = input
  const intent = parseReviewedApplicationReviewIntent(state.intent)
  if (!intent || intent.sourceTurnId === lease.turnId || state.scope.userId !== lease.userId || state.source !== "user"
    || state.executionMode !== "canonical_task_graph" || state.automationRunMode !== undefined || !reviewCommand(state.turnInput, intent)) {
    return { status: "failed", summary: "reviewed_application_review_scope_invalid" }
  }
  const graphReady = options.productionFlags?.taskGraphPlanningEnabled === true && input.coordinationEnabled
    && input.childExecutionEnabled && input.consumeWaitOutcomes && !!options.taskGraphCommandPort && !!rootTasks.checkCompletion
  const projectionScope = { userId: lease.userId, sessionId: lease.sessionId, turnId: lease.turnId }
  const root = await rootTasks.ensure({ lease, goal: state.goal, modelProfileSnapshot: state.modelProfileSnapshot,
    toolPolicySnapshot: state.toolPolicySnapshot, budgetSnapshot: state.budgetSnapshot, allowedActions: [], now: now() })
  if ((state.rootTaskId && root.id !== state.rootTaskId) || root.attemptCount !== 1) throw new Error("reviewed_application_root_scope_invalid")
  await executionProjection.start(projectionScope)
  await sessionProjection.start(projectionScope)
  let result: TurnEngineResult
  if (signal.aborted) {
    result = { status: "interrupted", errorCode: "turn_cancelled", stepCount: 0, toolCallCount: 0 }
  } else if (!graphReady || !state.rootInputId) {
    result = { status: "failed", stepCount: 0, toolCallCount: 0,
      errorCode: graphReady ? "reviewed_application_root_input_missing" : "reviewed_application_review_runtime_unavailable" }
  } else {
    const contextBuilder = createCanonicalTurnContextBuilder({
      pool, store: createPgInputClaimStore(pool, state.scope), scope: state.scope, lease,
      baseBuilder: options.contextBuilderFactory?.({ pool, scope: state.scope }),
      rootTaskId: root.id, rootAttemptCount: root.attemptCount, rootInputId: state.rootInputId,
      turnInput: state.turnInput, planningEnabled: false, selectedJobMode: false,
    })
    result = await runCanonicalReviewedApplicationReviewTurn({ pool, lease, rootTaskId: root.id, scope: state.scope,
      intent, goal: state.goal, snapshot: state.snapshot, contextBuilder,
      modelProfileSnapshot: state.modelProfileSnapshot, rootInputId: state.rootInputId, rootContextInputId: state.rootInputId,
      signal, now, storeFactory: options.turnEngineStoreFactory,
    })
  }
  await rootTasks.finish({ lease, rootTaskId: root.id, result, now: now() })
  await executionProjection.finish({ ...projectionScope, result })
  await sessionProjection.finish({ ...projectionScope, result })
  return { status: result.status, summary: result.errorCode, ...(result.waitId ? { waitId: result.waitId } : {}) }
}
