import { randomUUID } from "node:crypto"
import type { ExecutionOwnerFence } from "../execution-owner.js"
import { assertCurrentItemLineage, assertCurrentStepLineage, lockTurnEngineOpenSession as lockOpenSession, lockTurnEngineOwnedTurn as lockOwnedTurn, ownerFenceSql, turnEngineTenantTransaction as tenantTransaction, type TurnEnginePool, type TurnEngineQueryClient as QueryClient, type TurnEngineRow as Row } from "./turn-engine-owner-sql.js"
import { enforceRootStepAndUsageBudgets, enforceRootToolCallBudget } from "./turn-engine-root-budget.js"
import { readRootStepReservations, rootChildSharedStepBudgetEnabled } from "./turn-engine-root-step-reservations.js"
import { startRootStepOrWait } from "./root-budget-wait-step-store.js"
import { startRootBudgetWakeCandidate } from "./root-budget-wait-wake-store.js"
import { bindRootBudgetWakeCandidate } from "./root-budget-wait-binding-store.js"
import { appendRootTerminalEvaluationModelStarted, bindRootTerminalEvaluation, startRootTerminalEvaluation } from "./root-budget-terminal-result-store.js"
import { toRepositoryJson, type TurnEngineItem, type TurnEngineStore, type TurnEngineStep } from "./turn-engine-types.js"
import { commitTurnTerminal, conflict, type TurnEngineTerminalGuard } from "./turn-engine-terminal-commit.js"
import { assertSessionWorkAdmission } from "../session-gate.js"
import { attachTurnQuestionStore } from "./turn-question-store-factory.js"
import { resolveNativeSemanticProgressModeWithClient } from "./native-semantic-mode-store.js"
import { completeNativeSemanticRejectionStepWithClient } from "./native-semantic-rejection-completion.js"
import { nativeSemanticSchemaConflict, readNativeSemanticRejectionsWithClient } from "./native-semantic-rejection-ledger.js"
import { commitTurnNoProgress } from "./turn-engine-no-progress-terminalization.js"
import { appendTurnEngineEventBatch } from "./turn-engine-event-batch.js"
import { hasAgendaContextBinding, assertAgendaContextModelStart } from "./turn-agenda-context-binding.js"
import type { ObjectiveHistoryBuildIntentMode } from "./objective-history-owner-build-intent.js"
import { updateItemWithJobSourceProofWithClient } from "../tools/job-source-proof-repo.js"
import type { TerminalLocatorOptIn } from "./turn-engine-terminal-history.js"
import { admitCommittedAgendaModelStart, admitPreAgendaStep } from "./turn-committed-agenda-resume.js"
import { commitAgendaRetirement } from "./turn-committed-agenda-supersession.js"
import { admitRetiredAgendaModelStart, admitRetiredAgendaSuccessor, settleRetiredAgendaProof } from "./turn-retired-agenda-resume.js"
import { finalizeScheduledPrepareCancellationStep } from "./turn-engine-helpers.js"
import { commitProviderResultUnknown } from "./turn-provider-result-unknown-terminal.js"
function sameJson(left: unknown, right: unknown): boolean { return JSON.stringify(toRepositoryJson(left)) === JSON.stringify(toRepositoryJson(right)) }
function ownedTurn(owner: ExecutionOwnerFence, base: number, turnIdParameter: number, sessionParameter: number, allowWaiting = false): { sql: string; values: unknown[] } { const fence = ownerFenceSql(owner, base, allowWaiting); return { sql: `FROM "agent_turns" AS turn ${fence.joins}
      WHERE turn."id" = $${turnIdParameter} AND turn."sessionId" = $${sessionParameter} AND ${fence.where}`, values: [...fence.values] } }
export function createPgTurnEngineStore(pool: TurnEnginePool, terminalGuard?: TurnEngineTerminalGuard,
  options: { readonly enableJobSourceProofWrites?: boolean; readonly terminalLocatorOptions?: Extract<TerminalLocatorOptIn, { readonly maintainEligibleDirectory: true }>;
    readonly objectiveHistoryBuildIntent?: ObjectiveHistoryBuildIntentMode } = {}): TurnEngineStore {
  const enableJobSourceProofWrites = options.enableJobSourceProofWrites ?? process.env.AGENT_SCOUT_JOB_SOURCE_PROOF_WRITES_ENABLED === "true"
  const buildIntent = options.objectiveHistoryBuildIntent, locator = options.terminalLocatorOptions
  const objectiveHistoryBuildIntent = buildIntent === true && locator?.persistTerminalLocator === true
    && locator.maintainEligibleDirectory === true && locator.maintainExplicitObjectiveDirectory !== true ? buildIntent
    : buildIntent === "explicit-v3" && locator?.persistTerminalLocator === true && locator.maintainEligibleDirectory === true && locator.maintainExplicitObjectiveDirectory === true ? buildIntent : undefined
  return attachTurnQuestionStore({
    retirePreAgendaStep: ({ owner, proof }: Parameters<NonNullable<TurnEngineStore["retirePreAgendaStep"]>>[0]) => commitAgendaRetirement(pool, owner, proof,
      async (client, input) => (await appendTurnEngineEventBatch(pool, [input], client))[0]!),
    async resolveNativeSemanticProgressMode(input) {
      try { return await tenantTransaction(pool, input.owner.userId, client => resolveNativeSemanticProgressModeWithClient(client, input)) }
      catch (error: unknown) { return nativeSemanticSchemaConflict(error) }
    },
    async readNativeSemanticRejections(input) {
      try { return await tenantTransaction(pool, input.owner.userId, client => readNativeSemanticRejectionsWithClient(client, input)) }
      catch (error: unknown) { return nativeSemanticSchemaConflict(error) }
    },
    async completeNativeSemanticRejectionStep(input) {
      try { return await tenantTransaction(pool, input.owner.userId, client => completeNativeSemanticRejectionStepWithClient(client, input)) }
      catch (error: unknown) { return nativeSemanticSchemaConflict(error) }
    },
    async startStep(input): Promise<TurnEngineStep> {
      const actualAttempt = input.owner.kind === "task" ? input.owner.attemptCount : 1; if (input.attempt !== actualAttempt) throw conflict(`step ${input.stepId} attempt`)
      const client = await pool.connect(); let committed = false, commitAttempted = false, knownRollback = false, discard: Error | undefined
      let retiredAdmission: Awaited<ReturnType<typeof admitRetiredAgendaSuccessor>> | undefined
      try {
        await client.query("BEGIN")
        await client.query("SELECT set_config($1, $2, true)", ["app.user_id", input.owner.userId])
        if (!await lockOpenSession(client, input.owner)) throw conflict(`step ${input.stepId}`)
        const fence = ownerFenceSql(input.owner, 1)
        const owned = input.owner.kind === "turn"
          ? await client.query<Row>(`SELECT turn."id" FROM "agent_turns" AS turn ${fence.joins} WHERE turn."id" = $5 AND turn."sessionId" = $6 AND ${fence.where} FOR UPDATE`, [...fence.values, input.owner.turnId, input.owner.sessionId])
          : await client.query<Row>(`SELECT turn."id" FROM "agent_turns" AS turn ${fence.joins} WHERE turn."id" = $3 AND turn."sessionId" = $2 AND ${fence.where} FOR UPDATE`, fence.values as unknown[])
        if (!owned.rows[0]) throw conflict(`step ${input.stepId}`)
        await assertSessionWorkAdmission(client, input.owner)
        const reuse = input.preAgendaStep; const admission = reuse && await admitPreAgendaStep(client, reuse, input.owner, input.modelProfileSnapshot)
        if (reuse && (!admission || input.stepId !== reuse.stepId || input.ordinal !== reuse.ordinal || input.attempt !== reuse.attempt
          || input.inputThroughSequence !== reuse.inputThroughSequence || !sameJson(input.consumedInputIds, reuse.consumedInputIds))) throw conflict("pre-agenda Step proof")
        if (input.retiredAgendaStep) {
          if (reuse) throw conflict("retired agenda proof")
          retiredAdmission = await admitRetiredAgendaSuccessor(client, input.retiredAgendaStep, input.owner, input)
          if (!retiredAdmission) { settleRetiredAgendaProof(input.retiredAgendaStep, true); throw conflict("retired agenda proof") }
        }
        const existing = await client.query<Row>(`SELECT "id", "ordinal", "taskId", "attempt", "inputThroughSequence", "consumedInputIds", "modelProfileSnapshot"
          FROM "agent_steps" WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 FOR UPDATE`, [input.stepId, input.owner.sessionId, input.owner.turnId])
        if (existing.rows[0]) {
          const row = existing.rows[0]
          if (input.retiredAgendaStep && !input.retiredAgendaStep.successor) throw conflict(`step ${input.stepId} unexpected existing retired successor`)
          if (row.taskId !== input.owner.taskId || Number(row.attempt) !== input.attempt || (reuse && Number(row.ordinal) !== reuse.ordinal) || (input.retiredAgendaStep && Number(row.ordinal) !== input.retiredAgendaStep.successor?.ordinal) || String(row.inputThroughSequence) !== input.inputThroughSequence.toString()
            || !sameJson(row.consumedInputIds, input.consumedInputIds) || !sameJson(row.modelProfileSnapshot, input.modelProfileSnapshot)) throw conflict(`step ${input.stepId} identity`)
          const sharedProjection = rootChildSharedStepBudgetEnabled() ? await readRootStepReservations(client, input.owner) : undefined
          const sharedRemaining = sharedProjection
            && (input.owner.kind === "turn" || input.owner.taskId === input.owner.rootTaskId)
            ? sharedProjection.rootRemaining : undefined
          commitAttempted = true; const resultCommit = await client.query("COMMIT")
          if (retiredAdmission && resultCommit.command === "ROLLBACK") { knownRollback = true; retiredAdmission.afterRollback(); throw new Error("retired_agenda_commit_rolled_back") }
          if (retiredAdmission && resultCommit.command !== "COMMIT" || reuse && resultCommit.command !== "COMMIT") throw new Error("pre_agenda_commit_unconfirmed")
          committed = true; if (admission) admission.afterCommit(); if (retiredAdmission) retiredAdmission.afterCommit(input.retiredAgendaStep?.successor?.startEventId ?? "")
          return Object.assign({ id: String(row.id), ordinal: Number(row.ordinal) }, sharedRemaining === undefined ? {} : { remainingTurnSteps: sharedRemaining })
        }
        if (reuse) throw conflict("pre-agenda Step missing")
        const sharedRemaining = await enforceRootStepAndUsageBudgets(client, input.owner)
        const ordinalResult = await client.query<{ ordinal: number | string }>(`SELECT COALESCE(MAX("ordinal"), -1) + 1 AS "ordinal" FROM "agent_steps" WHERE "turnId" = $1 AND "sessionId" = $2`, [input.owner.turnId, input.owner.sessionId])
        const ordinal = Number(ordinalResult.rows[0]?.ordinal ?? 0)
        if (input.retiredAgendaStep && ordinal !== input.retiredAgendaStep.nextOrdinal) throw conflict("retired agenda ordinal")
        const result = await client.query<{ id: string }>(`INSERT INTO "agent_steps"
          ("id", "sessionId", "turnId", "taskId", "ordinal", "attempt", "status", "inputThroughSequence", "consumedInputIds", "modelProfileSnapshot", "startedAt")
          VALUES ($1, $2, $3, $4, $5, $6, 'streaming', $7, $8::jsonb, $9::jsonb, $10) RETURNING "id"`, [input.stepId, input.owner.sessionId, input.owner.turnId, input.owner.taskId, ordinal, input.attempt, input.inputThroughSequence.toString(), JSON.stringify([...input.consumedInputIds]), JSON.stringify(input.modelProfileSnapshot), input.now])
        if (!result.rows[0]) throw conflict(`step ${input.stepId}`)
        const started = input.retiredAgendaStep ? await appendTurnEngineEventBatch(pool, [{ owner: input.owner, id: randomUUID(), itemId: null,
          type: "step.started", correlationId: input.stepId, causationId: input.retiredAgendaStep.closeId,
          idempotencyKey: "turn:" + input.owner.turnId + ":event:step-started:" + input.stepId, payload: { stepId: input.stepId, ordinal, taskId: input.owner.taskId } }], client) : undefined
        commitAttempted = true; const resultCommit = await client.query("COMMIT")
        if (retiredAdmission && resultCommit.command === "ROLLBACK") { knownRollback = true; retiredAdmission.afterRollback(); throw new Error("retired_agenda_commit_rolled_back") }
        if (retiredAdmission && resultCommit.command !== "COMMIT" || input.retiredAgendaStep && resultCommit.command !== "COMMIT") throw new Error("pre_agenda_commit_unconfirmed")
        committed = true; if (admission) admission.afterCommit(); if (retiredAdmission) retiredAdmission.afterCommit(started?.[0]?.id ?? "")
        return Object.assign({ id: result.rows[0].id, ordinal }, sharedRemaining === undefined ? {} : { remainingTurnSteps: sharedRemaining })
      } catch (error: unknown) {
        let rolledBack = false; if (!committed) { try { rolledBack = (await client.query("ROLLBACK")).command === "ROLLBACK" } catch { rolledBack = false } }
        if (retiredAdmission && !knownRollback && !committed) { if (commitAttempted || !rolledBack) retiredAdmission.uncertain(); else retiredAdmission.afterRollback() }
        if (input.retiredAgendaStep && !retiredAdmission && !committed) { const uncertain = commitAttempted || !rolledBack; settleRetiredAgendaProof(input.retiredAgendaStep, uncertain); if (uncertain) discard = new Error("pre_agenda_commit_unconfirmed") }
        if ((input.preAgendaStep || input.retiredAgendaStep) && commitAttempted && !committed && !knownRollback) { discard = new Error("pre_agenda_commit_unconfirmed"); throw discard }
        throw error
      } finally { client.release(discard) }
    },
    startRootStepOrWait: input => startRootStepOrWait(pool, input),
    startRootBudgetWakeCandidate: input => startRootBudgetWakeCandidate(pool, input),
    bindRootBudgetWakeCandidate: input => bindRootBudgetWakeCandidate(pool, input),
    startRootTerminalEvaluation: input => startRootTerminalEvaluation(pool, input),
    bindRootTerminalEvaluation: input => bindRootTerminalEvaluation(pool, input),
    appendRootTerminalEvaluationModelStarted: input => appendRootTerminalEvaluationModelStarted(pool, input),
    async updateStep(input): Promise<void> {
      return tenantTransaction(pool, input.owner.userId, async client => {
        if (!await lockOpenSession(client, input.owner)) throw conflict(`step ${input.stepId}`)
        if (!await lockOwnedTurn(client, input.owner, true)) throw conflict(`step ${input.stepId}`)
        const attempt = input.owner.kind === "task" ? input.owner.attemptCount : 1
        const guard = ownedTurn(input.owner, 13, 10, 9, true)
        const result = await client.query(`UPDATE "agent_steps" AS step SET "status" = $1, "finishReason" = $2, "errorCode" = $3,
          "inputTokens" = $4, "outputTokens" = $5, "estimatedCostUsd" = $6,
          "completedAt" = CASE WHEN $1 IN ('completed', 'failed', 'interrupted', 'waiting_for_tool', 'waiting_for_approval', 'waiting_for_user') THEN $7::timestamp(3) ELSE NULL::timestamp(3) END
          ${guard.sql} AND step."id" = $8 AND step."sessionId" = $9 AND step."turnId" = $10 AND step."taskId" = $11 AND step."attempt" = $12
          AND turn."id" = step."turnId" AND turn."sessionId" = step."sessionId"`, [input.status, input.finishReason, input.errorCode, input.inputTokens, input.outputTokens, input.estimatedCostUsd, input.now, input.stepId, input.owner.sessionId, input.owner.turnId, input.owner.taskId, attempt, ...guard.values])
        if (result.rowCount !== 1) throw conflict(`step ${input.stepId}`)
      })
    },
    async finalizeScheduledPrepareCancellationStep(input): Promise<void> {
      return finalizeScheduledPrepareCancellationStep(pool, input)
    },
    async waitForUser(input): Promise<void> {
      if (input.owner.kind !== "turn") throw conflict(`child wait ${input.owner.taskId}`)
      return tenantTransaction(pool, input.owner.userId, async client => {
        if (!await lockOpenSession(client, input.owner)) throw conflict(`session ${input.owner.sessionId}`)
        const guard = ownerFenceSql(input.owner, 4)
        const result = await client.query(`UPDATE "agent_turns" AS turn SET "status" = 'waiting_for_user', "revision" = "revision" + 1, "completedAt" = NULL, "updatedAt" = $1 ${guard.joins} WHERE turn."id" = $2 AND turn."sessionId" = $3 AND ${guard.where}`, [input.now, input.owner.turnId, input.owner.sessionId, ...guard.values])
        if (result.rowCount !== 1) throw conflict(`turn ${input.owner.turnId} wait state`)
      })
    },
    async createItem(input): Promise<TurnEngineItem> {
      return tenantTransaction(pool, input.owner.userId, async client => {
        if (!await lockOpenSession(client, input.owner)) throw conflict(`item ${input.itemId}`)
        const guard = ownedTurn(input.owner, 11, 3, 2, true)
        const stepAttempt = input.owner.kind === "task" ? 'owner_task."attemptCount"' : "1"
        if (!await lockOwnedTurn(client, input.owner, true)) throw conflict(`item ${input.itemId}`)
        await assertCurrentStepLineage(client, input.owner, input.stepId)
        if (input.type === "tool_call") await enforceRootToolCallBudget(client, input.owner, input.itemId)
        const result = await client.query<{ id: string; revision: number }>(`INSERT INTO "agent_items"
          ("id", "sessionId", "turnId", "stepId", "taskId", "type", "status", "phase", "content", "startedAt", "updatedAt")
          SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $10 ${guard.sql}
          AND ($4::text IS NULL OR EXISTS (SELECT 1 FROM "agent_steps" AS owner_step
            WHERE owner_step."id" = $4::text AND owner_step."turnId" = $3 AND owner_step."sessionId" = $2
              AND owner_step."taskId" = $5 AND owner_step."attempt" = ${stepAttempt}))
          ON CONFLICT ("id") DO NOTHING RETURNING "id", "revision"`, [input.itemId, input.owner.sessionId, input.owner.turnId, input.stepId, input.owner.taskId, input.type, input.status, input.phase, JSON.stringify(input.content), input.now, ...guard.values])
        if (result.rows[0]) return result.rows[0]
        const existing = await client.query<Row>(`SELECT item."id", item."revision", item."taskId", item."stepId", item."type", item."status", item."phase", item."content"
          FROM "agent_items" AS item JOIN "agent_turns" AS turn ON turn."id" = item."turnId"
          WHERE item."id" = $1 AND item."sessionId" = $2 AND item."turnId" = $3 AND turn."userId" = $4`, [input.itemId, input.owner.sessionId, input.owner.turnId, input.owner.userId])
        if (!existing.rows[0]) throw conflict(`item ${input.itemId}`)
        const row = existing.rows[0]
        if (row.taskId !== input.owner.taskId || row.stepId !== input.stepId || row.type !== input.type || row.status !== input.status
          || row.phase !== input.phase || !sameJson(row.content, input.content)) throw conflict(`item ${input.itemId} identity`)
        return { id: String(row.id), revision: Number(row.revision) }
      })
    },
    async updateItem(input): Promise<TurnEngineItem> {
      return tenantTransaction(pool, input.owner.userId, async client => {
        if (!await lockOpenSession(client, input.owner)) throw conflict(`item ${input.itemId}`)
        if (!await lockOwnedTurn(client, input.owner, true)) throw conflict(`item ${input.itemId}`)
        await assertCurrentItemLineage(client, input.owner, input.itemId)
        const guard = ownedTurn(input.owner, 12, 9, 8, true)
        const stepAttempt = input.owner.kind === "task" ? 'owner_task."attemptCount"' : "1"
        const updateResultItem = async (): Promise<TurnEngineItem> => {
          const result = await client.query<{ id: string; revision: number }>(`UPDATE "agent_items" AS item SET "status" = $1, "phase" = $2, "content" = $3::jsonb,
          "revision" = item."revision" + 1, "startedAt" = $4, "completedAt" = $5, "updatedAt" = $6 ${guard.sql}
          AND item."id" = $7 AND item."sessionId" = $8 AND item."turnId" = $9 AND item."taskId" = $10
          AND item."revision" = $11 AND turn."id" = item."turnId" AND turn."sessionId" = item."sessionId"
          AND (item."stepId" IS NULL OR EXISTS (SELECT 1 FROM "agent_steps" AS owner_step
            WHERE owner_step."id" = item."stepId" AND owner_step."turnId" = item."turnId" AND owner_step."sessionId" = item."sessionId"
              AND owner_step."taskId" = item."taskId" AND owner_step."attempt" = ${stepAttempt}))
            RETURNING item."id", item."revision"`, [input.status, input.phase, JSON.stringify(input.content), input.startedAt, input.completedAt, input.now, input.itemId, input.owner.sessionId, input.owner.turnId, input.owner.taskId, input.expectedRevision, ...guard.values])
          if (!result.rows[0]) throw conflict(`item ${input.itemId} revision ${input.expectedRevision}`)
          return result.rows[0]
        }
        if (enableJobSourceProofWrites && input.jobSourceProof) {
          if (input.status !== "completed" || input.phase !== null || input.completedAt === null) throw conflict(`item ${input.itemId} source proof state`)
          return updateItemWithJobSourceProofWithClient(client, {
            owner: input.owner, proof: input.jobSourceProof, resultItemId: input.itemId,
            expectedRevision: input.expectedRevision, now: input.now,
          }, updateResultItem)
        }
        return updateResultItem()
      })
    },
    async appendEvent(input, proof): Promise<{ id: string }> {
      if (!hasAgendaContextBinding(input)) {
        if (proof) throw new Error("agenda_context_binding_required")
        return (await appendTurnEngineEventBatch(pool, [input], undefined, objectiveHistoryBuildIntent))[0]!
      }
      const retiredProof = proof && "closeId" in proof ? proof : undefined
      const client = await pool.connect(); let committed = false, commitAttempted = false, discard: Error | undefined
      let knownRollback = false, retiredAdmission: Awaited<ReturnType<typeof admitRetiredAgendaModelStart>> | undefined
      try {
        await client.query("BEGIN"); await client.query("SELECT set_config($1, $2, true)", ["app.user_id", input.owner.userId])
        if (retiredProof) retiredAdmission = await admitRetiredAgendaModelStart(client, retiredProof, input)
        else if (proof) await admitCommittedAgendaModelStart(client, proof as Parameters<typeof admitCommittedAgendaModelStart>[1], input)
        if (input.type === "model.started") await assertAgendaContextModelStart(client, input)
        const event = (await appendTurnEngineEventBatch(pool, [input], client))[0]!
        commitAttempted = true; const result = await client.query("COMMIT")
        if (retiredAdmission && result.command === "ROLLBACK") { knownRollback = true; retiredAdmission.afterRollback(); throw new Error("retired_agenda_model_start_rolled_back") }
        if (result.command !== "COMMIT") throw new Error("pre_agenda_commit_unconfirmed")
        committed = true; retiredAdmission?.afterCommit(); return event
      } catch (error: unknown) {
        let rolledBack = false
        if (!committed) { try { rolledBack = (await client.query("ROLLBACK")).command === "ROLLBACK" } catch { rolledBack = false } }
        if (retiredAdmission && !knownRollback && !committed) { if (commitAttempted || !rolledBack) retiredAdmission.uncertain(); else retiredAdmission.afterRollback() }
        if (retiredProof && !retiredAdmission && !committed) {
          const uncertain = commitAttempted || !rolledBack
          settleRetiredAgendaProof(retiredProof, uncertain)
          if (uncertain) discard = new Error("pre_agenda_commit_unconfirmed")
        }
        if (commitAttempted && !committed && !knownRollback) { discard = new Error("pre_agenda_commit_unconfirmed"); throw discard }
        throw error
      }
      finally { client.release(discard) }
    },
    async appendEvents(inputs): Promise<readonly { id: string }[]> { return appendTurnEngineEventBatch(pool, inputs) }, async recordProviderResultUnknown(input) { return commitProviderResultUnknown(pool, input, (events, client) => appendTurnEngineEventBatch(pool, events, client)) },
    async recordFinalResponse(input) {
      if (input.owner.kind !== "turn") throw conflict(`child final response ${input.owner.taskId}`)
      if (input.terminal) return commitTurnTerminal(pool, { ...input.terminal, owner: input.owner, response: input.response, now: input.now }, terminalGuard, options.terminalLocatorOptions)
      if (input.noProgress) return commitTurnNoProgress(pool, input.owner, input.response, input.now, input.noProgress, appendTurnEngineEventBatch, options.terminalLocatorOptions)
      return tenantTransaction(pool, input.owner.userId, async (client: QueryClient) => {
        if (!await lockOpenSession(client, input.owner)) throw conflict(`turn ${input.owner.turnId}`)
        const guard = ownerFenceSql(input.owner, 5, true)
        const result = await client.query(`UPDATE "agent_turns" AS turn SET "finalResponse" = $1, "updatedAt" = $2 ${guard.joins} WHERE turn."id" = $3 AND turn."sessionId" = $4 AND ${guard.where}`, [input.response, input.now, input.owner.turnId, input.owner.sessionId, ...guard.values])
        if (result.rowCount !== 1) throw conflict(`final response for turn ${input.owner.turnId}`)
      })
    },
  }, pool)
}
