import { randomUUID } from "node:crypto"
import { createRequire } from "node:module"
import { Pool } from "pg"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import type { ModelAdapter } from "@jobcopilot/agent-model"

import { StepContextBuilder, createPgContextOwnerFence } from "../context/step-context-builder.js"
import { createPgInputClaimStore } from "../context/input-claim-store.js"
import { executionOwnerFence } from "../execution-owner.js"
import { loadCanonicalTurnState } from "../canonical-turn-state.js"
import { readCanonicalAgendaReceipt, validateCanonicalAgendaResumeFence } from "../canonical-turn-agenda-resume.js"
import { createPgRootTaskStore } from "../subagents/root-task-store.js"
import { COGNITIVE_AGENDA_EVENT_TYPE } from "./cognitive-agenda-receipt.js"
import { claimTurnLease } from "./lease.js"
import { readCommittedAgendaRetirement } from "./turn-committed-agenda-supersession.js"
import { TurnEngine } from "./turn-engine.js"
import { createPgTurnEngineStore } from "./turn-engine-store.js"
import { toRepositoryJson, type TurnEngineEventInput, type TurnEngineOptions, type TurnEngineStore } from "./turn-engine-types.js"

function disposableUrl(): string | null {
  const value = process.env.AGENT_RUNTIME_PG_TEST_URL
  if (!value) {
    if (process.env.AGENT_RUNTIME_PG_TEST_REQUIRED === "true") throw new Error("Disposable PostgreSQL is required")
    return null
  }
  const url = new URL(value)
  if (process.env.CI !== "true" || process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true"
    || url.protocol !== "postgresql:" || url.hostname !== "127.0.0.1" || url.port !== "5432"
    || url.username !== "postgres" || url.password !== "postgres" || url.pathname !== "/applymate_agent_brain_ci"
    || url.search !== "" || url.hash !== "") throw new Error("A dedicated disposable PostgreSQL fixture is required")
  return value
}

const databaseUrl = disposableUrl()
const describeWithPostgres = databaseUrl ? describe : describe.skip
const webRequire = createRequire(new URL("../../../../web/package.json", import.meta.url))
type Prisma = { $disconnect(): Promise<void> }
type Start = { start(input: { sessionId: string; userId: string; clientMessageId: string; source: "user"; objective: string;
  content: readonly { type: "text"; text: string }[]; verificationRequirements: { schemaVersion: "agent-harness.v2.objective-requirements.v1";
    requirements: readonly { id: string; check: { kind: "candidate_count_gte"; minimum: number } }[] } }): Promise<{ turnId: string; inputId: string; disposition: string }> }
type Steer = { steer(input: { sessionId: string; userId: string; clientMessageId: string; source: "user"; expectedTurnId: string;
  content: { type: "text"; text: string }[] }): Promise<{ turnId: string; disposition: string }> }

async function webCommands() {
  const loaded: unknown = webRequire("@prisma/client")
  const constructor = loaded && typeof loaded === "object" ? (loaded as { PrismaClient?: unknown }).PrismaClient : undefined
  if (typeof constructor !== "function") throw new Error("Disposable Prisma client is unavailable")
  const prisma = new (constructor as new (options: { datasourceUrl: string }) => Prisma)({ datasourceUrl: databaseUrl! })
  try {
    const startName = "@/lib/agent/control-plane/commands/objective-start"
    const steerName = "@/lib/agent/control-plane/commands/agent-command-service"
    const startModule: unknown = await import(startName), steerModule: unknown = await import(steerName)
    const startCtor = (startModule as { ObjectiveStartCommandService?: unknown }).ObjectiveStartCommandService
    const steerCtor = (steerModule as { AgentCommandService?: unknown }).AgentCommandService
    if (typeof startCtor !== "function" || typeof steerCtor !== "function") throw new Error("Disposable command services are unavailable")
    return { prisma, start: new (startCtor as new (db: unknown) => Start)(prisma), steer: new (steerCtor as new (db: unknown) => Steer)(prisma) }
  } catch (error: unknown) { await prisma.$disconnect(); throw error }
}

function gate() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}
async function bounded<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try { return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(label)), 15_000) })]) }
  finally { if (timer) clearTimeout(timer) }
}
async function rejected(operation: Promise<unknown>): Promise<boolean> {
  try { await operation; return false } catch { return true }
}
function resumedFailureCategory(error: unknown): string {
  if (!error || typeof error !== "object") return "non_error"
  const value = error as { code?: unknown; message?: unknown; name?: unknown }
  if (value.code === "persistence_conflict") return "engine_persistence_conflict"
  if (value.message === "pre_agenda_commit_unconfirmed") return "step_commit_unconfirmed"
  if (value.message === "committed_agenda_model_start_invalid") return "model_start_rejected"
  const messageCategories: Readonly<Record<string, string>> = {
    agenda_context_binding_invalid: "agenda_binding_invalid",
    agenda_context_binding_conflict: "agenda_binding_conflict",
    agenda_context_binding_target_invalid: "agenda_binding_target_invalid",
    agenda_context_binding_receipt_missing: "agenda_receipt_missing",
    agenda_context_binding_receipt_conflict: "agenda_receipt_conflict",
    agenda_context_model_start_scope_invalid: "model_start_scope_invalid",
    agenda_context_model_start_receipt_missing: "model_start_receipt_missing",
    agenda_context_binding_required: "agenda_binding_required",
    turn_budget_limit_invalid: "budget_limit_invalid",
    turn_budget_usage_invalid: "budget_usage_invalid",
    root_step_budget_required_steps_invalid: "step_budget_invalid",
    execution_lost: "execution_lost",
  }
  if (typeof value.message === "string" && messageCategories[value.message]) return messageCategories[value.message]!
  if (value.name === "TypeError") return "type_error"
  if (value.name === "DatabaseError" || value.name === "PostgresError") return "database_error"
  if (value.name === "AbortError") return "aborted"
  if (typeof value.code === "string") return "coded_error"
  return "other"
}

/** Execute the real COMMIT, then simulate losing only its acknowledgement. */
function loseCommitAcknowledgement(pool: Pool): { pool: Pick<Pool, "connect">; discarded: () => boolean } {
  let discarded = false
  const wrapped = { connect: async () => {
    const client = await pool.connect()
    return new Proxy(client, { get(target, property) {
      if (property === "query") return async (...args: unknown[]) => {
        const result: unknown = await Reflect.apply(target.query, target, args)
        if (args[0] === "COMMIT") throw new Error("fixture_commit_ack_lost")
        return result
      }
      if (property === "release") return (reason?: Error | boolean) => { discarded = reason === true || reason instanceof Error; target.release(reason) }
      const value: unknown = Reflect.get(target, property, target)
      return typeof value === "function" ? value.bind(target) : value
    } })
  } } as unknown as Pick<Pool, "connect">
  return { pool: wrapped, discarded: () => discarded }
}

const profile: ModelAdapter["profile"] = { provider: "fixture", model: "fixture-model", nativeTools: true, structuredOutput: true,
  streaming: true, continuationCursor: false, supportsParallelTools: false, supportsStreamingToolArgs: false,
  supportsReasoningSummary: false, supportsResponseContinuation: false, supportsProviderConversation: false,
  supportsBackgroundResponse: false, maxContextTokens: null, maxOutputTokens: 128, costClass: "low" }

describeWithPostgres("committed Objective Step on disposable PostgreSQL", () => {
  let pool: Pool
  beforeAll(() => { pool = new Pool({ connectionString: databaseUrl!, max: 5 }) })
  afterAll(async () => { if (pool) await pool.end() })

  it.each(["steer", "model_started"] as const)("keeps the original Step fenced against %s", async scenario => {
    const suffix = randomUUID(), userId = `agenda-owner-${suffix}`, sessionId = `agenda-session-${suffix}`
    const objective = "Review the isolated Objective evidence"
    const commands = await webCommands(), holdOriginal = gate(), agendaCommitted = gate(), holdModel = gate(), modelEntered = gate()
    const originalAbort = new AbortController(), resumedAbort = new AbortController()
    let originalRun: Promise<unknown> | undefined, resumedRun: Promise<unknown> | undefined
    let joined = false
    try {
      await pool.query(`INSERT INTO "User" ("id", "email", "updatedAt") VALUES ($1, $2, CURRENT_TIMESTAMP)`, [userId, `${userId}@example.invalid`])
      await pool.query(`INSERT INTO "agent_sessions" ("id", "userId", "goal", "status", "source", "updatedAt")
        VALUES ($1, $2, $3, 'running', 'test', CURRENT_TIMESTAMP)`, [sessionId, userId, objective])
      const started = await commands.start.start({ sessionId, userId, clientMessageId: `agenda-start-${suffix}`, source: "user", objective,
        content: [{ type: "text", text: objective }], verificationRequirements: { schemaVersion: "agent-harness.v2.objective-requirements.v1",
          requirements: [{ id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 1 } }] } })
      if (started.disposition !== "started") throw new Error("Objective fixture was not started")
      const turnId = started.turnId
      const lease = await claimTurnLease(pool, { sessionId, turnId, ownerId: `agenda-worker-${suffix}` }, new Date(), 300_000)
      const root = await createPgRootTaskStore(pool).ensure({ lease, goal: objective, modelProfileSnapshot: toRepositoryJson(profile) })
      const initialState = await loadCanonicalTurnState(pool, lease)
      if (!initialState.ordinaryObjectiveContextBinding) throw new Error("fixture_ordinary_objective_binding_missing")
      const owner = executionOwnerFence({ kind: "turn", taskId: root.id, lease })
      if (owner.kind !== "turn") throw new Error("fixture_turn_owner_expected")
      const realStore = createPgTurnEngineStore(pool)
      const originalStore: TurnEngineStore = { ...realStore, async appendEvent(input, proof) {
        const event = await realStore.appendEvent(input, proof)
        if (input.type === COGNITIVE_AGENDA_EVENT_TYPE) {
          agendaCommitted.resolve()
          await holdOriginal.promise
          if (originalAbort.signal.aborted) throw new Error("fixture_original_stopped")
        }
        return event
      } }
      const originalStream = vi.fn(async function* () { throw new Error("fixture_original_model_unexpected") })
      const builder = () => new StepContextBuilder(createPgInputClaimStore(pool, { userId }), createPgContextOwnerFence(pool))
      const options: TurnEngineOptions = { lease, rootTaskId: root.id, scope: { userId }, goal: objective,
        snapshot: initialState.snapshot, ordinaryObjectiveContextBinding: initialState.ordinaryObjectiveContextBinding,
        contextBuilder: builder(), store: originalStore, model: { id: "fixture-original", profile, stream: originalStream },
        tools: [], executeTool: async () => { throw new Error("fixture_tool_unexpected") }, rootInputId: initialState.rootInputId ?? started.inputId,
        signal: originalAbort.signal, maxSteps: 4 }
      originalRun = new TurnEngine(options).run()
      void originalRun.catch(() => undefined)
      await bounded(Promise.race([agendaCommitted.promise, originalRun.then(() => { throw new Error("fixture_original_finished_early") }, () => { throw new Error("fixture_original_failed_early") })]), "fixture_agenda_timeout")
      const state = await loadCanonicalTurnState(pool, lease)
      const proof = state.resume?.preAgendaStep
      if (!proof || !state.resume) throw new Error("fixture_committed_step_proof_missing")
      const unknownCommit = loseCommitAcknowledgement(pool)
      let unknownCommitResult = "unexpected"
      try { await loadCanonicalTurnState(unknownCommit.pool, lease) }
      catch (error: unknown) { unknownCommitResult = error instanceof Error && error.message === "fixture_commit_ack_lost" ? "ack_lost" : "other" }
      expect(unknownCommitResult).toBe("ack_lost")
      expect(unknownCommit.discarded()).toBe(true)
      const reentry = { owner, stepId: proof.stepId, ordinal: proof.ordinal, attempt: proof.attempt,
        inputThroughSequence: proof.inputThroughSequence, consumedInputIds: proof.consumedInputIds, modelProfileSnapshot: toRepositoryJson(profile), now: new Date(), preAgendaStep: proof }
      expect(await rejected(realStore.startStep({ ...reentry, owner: { ...owner, userId: `foreign-${suffix}` } }))).toBe(true)
      expect(await rejected(realStore.startStep({ ...reentry, owner: { ...owner, leaseVersion: owner.leaseVersion + 1 } }))).toBe(true)
      expect(await rejected(realStore.startStep({ ...reentry, preAgendaStep: { ...proof } }))).toBe(true)
      const event: TurnEngineEventInput = { owner, id: `agenda-model-${suffix}`, itemId: null, type: "model.started", correlationId: proof.stepId,
        causationId: proof.committedAgenda.eventId, idempotencyKey: `turn:${turnId}:event:model-started:${proof.stepId}`,
        payload: { taskId: root.id, provider: profile.provider, model: profile.model } }
      const unconfirmedState = await loadCanonicalTurnState(pool, lease)
      const unconfirmedProof = unconfirmedState.resume?.preAgendaStep
      if (!unconfirmedProof) throw new Error("fixture_unconfirmed_proof_missing")
      const unconfirmedCommit = loseCommitAcknowledgement(pool)
      expect(await rejected(createPgTurnEngineStore(unconfirmedCommit.pool).startStep({ ...reentry, preAgendaStep: unconfirmedProof }))).toBe(true)
      expect(unconfirmedCommit.discarded()).toBe(true)
      expect(await rejected(realStore.appendEvent(event, unconfirmedProof))).toBe(true)
      const restartState = await loadCanonicalTurnState(pool, lease)
      const restartProof = restartState.resume?.preAgendaStep
      if (!restartState.resume || !restartProof || restartProof.stepId !== proof.stepId
        || restartProof.startEventId !== proof.startEventId || restartProof.committedAgenda.eventId !== proof.committedAgenda.eventId)
        throw new Error("fixture_restart_proof_missing")
      const restartReentry = { ...reentry, preAgendaStep: restartProof }

      if (scenario === "steer") {
        const reopened = await realStore.startStep(restartReentry)
        expect(reopened.id === proof.stepId && reopened.ordinal === proof.ordinal).toBe(true)
        const accepted = await commands.steer.steer({ sessionId, userId, clientMessageId: `agenda-steer-${suffix}`, source: "user", expectedTurnId: turnId,
          content: [{ type: "text", text: "Use a different bounded criterion" }] })
        expect(accepted.disposition).toBe("steered")
        expect(await rejected(realStore.appendEvent(event, restartProof))).toBe(true)
        expect(await rejected(realStore.appendEvent(event, restartProof))).toBe(true)
        expect(await rejected(loadCanonicalTurnState(pool, lease))).toBe(true)
        const retired = await realStore.retirePreAgendaStep!({ owner, proof: restartProof })
        const closed = readCommittedAgendaRetirement(retired)
        expect(!!closed && closed.stepId === proof.stepId && closed.agendaEventId === proof.committedAgenda.eventId).toBe(true)
        const closure = await pool.query<{ exact: boolean }>(`SELECT EXISTS (
          SELECT 1 FROM "agent_steps" AS step JOIN "agent_events" AS event
            ON event."sessionId" = step."sessionId" AND event."turnId" = step."turnId" AND event."correlationId" = step."id"
          WHERE step."id" = $1 AND step."sessionId" = $2 AND step."turnId" = $3 AND step."taskId" = $4
            AND step."status" = 'interrupted' AND step."errorCode" = 'agenda_superseded_by_steer'
            AND event."id" = $5 AND event."type" = 'step.completed' AND event."causationId" IN (
              SELECT accepted."id" FROM "agent_events" AS accepted JOIN "agent_inputs" AS input
                ON input."sessionId" = accepted."sessionId" AND input."targetTurnId" = accepted."turnId"
                AND input."acceptedSequence" = accepted."sequence"
              WHERE accepted."sessionId" = $2 AND accepted."turnId" = $3 AND accepted."type" = 'input.accepted'
                AND input."userId" = $6 AND input."delivery" = 'steer' AND input."clientMessageId" = $7)) AS "exact"`,
        [proof.stepId, sessionId, turnId, root.id, closed?.eventId, userId, `agenda-steer-${suffix}`])
        expect(closure.rows[0]?.exact).toBe(true)
        expect(await realStore.retirePreAgendaStep!({ owner, proof: restartProof })).toBeUndefined()
      } else {
        const stream = vi.fn(async function* () {
          modelEntered.resolve()
          await holdModel.promise
          if (resumedAbort.signal.aborted) throw new Error("fixture_resumed_stopped")
          yield { type: "completed", finishReason: "stop" } as const
        })
        resumedRun = new TurnEngine({ ...options, store: realStore, contextBuilder: builder(), snapshot: restartState.snapshot,
          rootInputId: restartState.rootInputId, resume: restartState.resume, signal: resumedAbort.signal, model: { id: "fixture-resumed", profile, stream } }).run()
        void resumedRun.catch(() => undefined)
        const resumedFailure = resumedRun.then(() => { throw new Error("fixture_resumed_finished_early") }, error => {
          throw new Error(`fixture_resumed_failed_early_${resumedFailureCategory(error)}`)
        })
        await bounded(Promise.race([modelEntered.promise, resumedFailure]), "fixture_model_timeout")
        expect(stream).toHaveBeenCalledTimes(1)
        expect(await rejected(loadCanonicalTurnState(pool, lease))).toBe(true)
      }
      const counts = await pool.query<{ steps: string; starts: string; exactStep: boolean; exactStart: boolean }>(`SELECT
        (SELECT COUNT(*) FROM "agent_steps" WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3) AS "steps",
        (SELECT COUNT(*) FROM "agent_events" WHERE "sessionId" = $1 AND "turnId" = $2 AND "type" = 'model.started') AS "starts",
        EXISTS (SELECT 1 FROM "agent_steps" WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3 AND "id" = $4) AS "exactStep",
        EXISTS (SELECT 1 FROM "agent_events" WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3 AND "type" = 'model.started' AND "correlationId" = $4) AS "exactStart"`,
      [sessionId, turnId, root.id, proof.stepId])
      expect(counts.rows[0]).toEqual({ steps: "1", starts: scenario === "steer" ? "0" : "1", exactStep: true, exactStart: scenario === "model_started" })
      expect(originalStream).not.toHaveBeenCalled()
    } finally {
      originalAbort.abort(); resumedAbort.abort(); holdOriginal.resolve(); holdModel.resolve()
      try { await bounded(Promise.allSettled([originalRun, resumedRun].filter((run): run is Promise<unknown> => !!run)), "fixture_join_timeout"); joined = true }
      finally {
        await commands.prisma.$disconnect()
        if (joined) {
          await pool.query(`DELETE FROM "agent_outbox" WHERE "aggregateId" = $1`, [sessionId])
          await pool.query(`DELETE FROM "User" WHERE "id" = $1`, [userId])
        }
      }
    }
  }, 45_000)

  it("rejects an older streaming Root in the real historical successor query", async () => {
    const suffix = randomUUID(), userId = `agenda-history-owner-${suffix}`, sessionId = `agenda-history-session-${suffix}`
    const objective = "Review the isolated historical Objective"
    const commands = await webCommands(), secondClosed = gate(), continueAfterSteer = gate(), successorReady = gate(), releaseSuccessor = gate()
    const abort = new AbortController()
    let running: Promise<unknown> | undefined, joined = false
    try {
      await pool.query(`INSERT INTO "User" ("id", "email", "updatedAt") VALUES ($1, $2, CURRENT_TIMESTAMP)`, [userId, `${userId}@example.invalid`])
      await pool.query(`INSERT INTO "agent_sessions" ("id", "userId", "goal", "status", "source", "updatedAt")
        VALUES ($1, $2, $3, 'running', 'test', CURRENT_TIMESTAMP)`, [sessionId, userId, objective])
      const started = await commands.start.start({ sessionId, userId, clientMessageId: `agenda-history-start-${suffix}`, source: "user", objective,
        content: [{ type: "text", text: objective }], verificationRequirements: { schemaVersion: "agent-harness.v2.objective-requirements.v1",
          requirements: [{ id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 1 } }] } })
      if (started.disposition !== "started") throw new Error("fixture_history_objective_not_started")
      const turnId = started.turnId
      const lease = await claimTurnLease(pool, { sessionId, turnId, ownerId: `agenda-history-worker-${suffix}` }, new Date(), 300_000)
      const root = await createPgRootTaskStore(pool).ensure({ lease, goal: objective, modelProfileSnapshot: toRepositoryJson(profile) })
      const initialState = await loadCanonicalTurnState(pool, lease), realStore = createPgTurnEngineStore(pool)
      let completed = 0, builds = 0, modelCalls = 0
      const originalStore: TurnEngineStore = { ...realStore, async appendEvent(input, proof) {
        const event = await realStore.appendEvent(input, proof)
        if (input.type === "step.completed" && ++completed === 2) { secondClosed.resolve(); await continueAfterSteer.promise }
        return event
      } }
      const realBuilder = new StepContextBuilder(createPgInputClaimStore(pool, { userId }), createPgContextOwnerFence(pool))
      const contextBuilder: TurnEngineOptions["contextBuilder"] = { async build(request) {
        const context = await realBuilder.build(request)
        if (++builds === 3) { successorReady.resolve(); await releaseSuccessor.promise; if (abort.signal.aborted) throw new Error("fixture_history_stopped") }
        return context
      } }
      const model: ModelAdapter = { id: "fixture-history", profile, async *stream() {
        modelCalls += 1
        if (modelCalls > 2) throw new Error("fixture_history_extra_model")
        yield { type: "tool_call_completed", callId: `fixture-call-${modelCalls}`, name: "fixture.inspect", arguments: {} }
        yield { type: "completed", finishReason: "tool_calls" }
      } }
      const options: TurnEngineOptions = { lease, rootTaskId: root.id, scope: { userId }, goal: objective,
        snapshot: initialState.snapshot, rootInputId: initialState.rootInputId ?? started.inputId,
        contextBuilder, store: originalStore, model, tools: [{ name: "fixture.inspect", version: "1" }],
        validateToolArguments: () => true, signal: abort.signal, maxSteps: 4,
        executeTool: async ({ call }) => ({ id: call.id, toolName: call.toolName, toolVersion: call.toolVersion,
          status: "completed", output: { ok: true }, errorCode: null }) }
      running = new TurnEngine(options).run()
      void running.catch(() => undefined)
      await bounded(Promise.race([secondClosed.promise, running.then(() => { throw new Error("fixture_history_finished_early") }, () => { throw new Error("fixture_history_failed_early") })]), "fixture_history_close_timeout")
      const accepted = await commands.steer.steer({ sessionId, userId, clientMessageId: `agenda-history-steer-${suffix}`, source: "user", expectedTurnId: turnId,
        content: [{ type: "text", text: "Review the updated bounded criterion" }] })
      expect(accepted.disposition).toBe("steered")
      continueAfterSteer.resolve()
      await bounded(Promise.race([successorReady.promise, running.then(() => { throw new Error("fixture_history_finished_early") }, () => { throw new Error("fixture_history_failed_early") })]), "fixture_history_successor_timeout")
      const rows = await pool.query<Record<string, unknown>>(`SELECT "id", "taskId", "ordinal", "attempt", "status", "errorCode",
        "inputThroughSequence", "consumedInputIds" FROM "agent_steps" WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3 ORDER BY "ordinal"`,
      [sessionId, turnId, root.id])
      if (rows.rows.length !== 3) throw new Error("fixture_history_step_count")
      const [older, previous, successor] = rows.rows
      const events = await pool.query<Record<string, unknown>>(`SELECT event.*, session."userId" FROM "agent_events" AS event
        JOIN "agent_sessions" AS session ON session."id" = event."sessionId" AND session."userId" = $3
        WHERE event."sessionId" = $1 AND event."turnId" = $2 AND event."type" IN ('cognitive.agenda', 'step.completed', 'model.started')
        ORDER BY event."sequence"`, [sessionId, turnId, userId])
      const receipt = readCanonicalAgendaReceipt(events.rows, lease, root.id)
      const client = await pool.connect()
      try {
        await client.query("BEGIN")
        await client.query("SELECT set_config('app.user_id', $1, true)", [userId])
        const input = { client, receipt, steps: [previous!, successor!], events: events.rows, ordinaryObjective: { userId, sessionId, turnId, rootTaskId: root.id } }
        await expect(validateCanonicalAgendaResumeFence(input)).resolves.toBe("historical")
        for (const form of ["key", "nested"] as const) {
          await client.query("SAVEPOINT conflicting_model_start")
          await client.query(`INSERT INTO "agent_events" ("id", "sessionId", "turnId", "taskId", "sequence", "type", "actor", "correlationId", "idempotencyKey", "payload")
            SELECT $1, $2, $3, 'foreign-diagnostic-task', COALESCE(MAX("sequence"), 0) + 1, 'model.started', 'orchestrator', 'unrelated-step', $4, $5::jsonb
            FROM "agent_events" WHERE "sessionId" = $2`,
          [`diagnostic-${randomUUID()}`, sessionId, turnId,
            form === "key" ? `turn:${turnId}:event:model-started:${successor!.id}` : `diagnostic-${randomUUID()}`,
            JSON.stringify(form === "nested" ? { payload: { stepId: successor!.id } } : {})])
          await expect(validateCanonicalAgendaResumeFence(input)).rejects.toThrow("cognitive_agenda_resume_fence_invalid")
          await client.query("ROLLBACK TO SAVEPOINT conflicting_model_start")
        }
        const changed = await client.query(`UPDATE "agent_steps" SET "status" = 'streaming' WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3 AND "taskId" = $4`,
          [older!.id, sessionId, turnId, root.id])
        expect(changed.rowCount).toBe(1)
        // The deliberately incomplete input leaves the database query responsible for finding the older Step.
        await expect(validateCanonicalAgendaResumeFence(input)).rejects.toThrow("cognitive_agenda_resume_fence_invalid")
      } finally { await client.query("ROLLBACK"); client.release() }
      expect(modelCalls).toBe(2)
    } finally {
      abort.abort(); continueAfterSteer.resolve(); releaseSuccessor.resolve()
      try { await bounded(Promise.allSettled(running ? [running] : []), "fixture_history_join_timeout"); joined = true }
      finally {
        await commands.prisma.$disconnect()
        if (joined) {
          await pool.query(`DELETE FROM "agent_outbox" WHERE "aggregateId" = $1`, [sessionId])
          await pool.query(`DELETE FROM "User" WHERE "id" = $1`, [userId])
        }
      }
    }
  }, 45_000)
})
