import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import { redactSensitiveText } from "@jobcopilot/shared"
import type pg from "pg"
import { createPgInputClaimStore } from "../context/input-claim-store.js"
import { buildCognitiveActionAgenda } from "./cognitive-action-agenda.js"
import { buildCognitiveAgendaReceipt, cognitiveAgendaReceiptIdempotencyKey } from "./cognitive-agenda-receipt.js"
import type { StepContext } from "../context/step-context-builder.js"
import type { TurnEnginePool } from "./turn-engine-owner-sql.js"
import { toRepositoryJson, type TurnEngineStore } from "./turn-engine-types.js"
import type { TurnExecutionOwnerFence } from "../execution-owner.js"

type Client = Pick<pg.PoolClient, "query">
type Scope = Readonly<{ userId: string; sessionId: string; turnId: string; rootTaskId: string }>
export type CanonicalEffectRuntime = Readonly<{ owner: TurnExecutionOwnerFence; stepId: string; inputId: string;
  profile: Readonly<{ provider: string; model: string }>; now: Date }>
const FIXED_URL = "postgresql://postgres:postgres@127.0.0.1:5432/applymate_agent_brain_ci"
function guard(scope: Scope): void {
  if (process.env.AGENT_RUNTIME_PG_TEST_URL !== FIXED_URL || process.env.DATABASE_URL !== FIXED_URL
    || process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true" || process.env.AGENT_RUNTIME_PG_TEST_REQUIRED !== "true") throw new Error("canonical_effect_runtime_guard")
  const ids = [scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId]
  const match = /^oefc-([a-z0-9]{1,24})-/.exec(scope.userId)
  if (!match || ids.some(id => !id.startsWith(`oefc-${match[1]}-`) || !/^oefc-[a-z0-9]{1,24}-[A-Za-z0-9._:-]+$/.test(id) || id.length > 96)
    || new Set(ids).size !== 4) throw new Error("canonical_effect_runtime_scope")
}
/** Seeds only the synthetic ordinary Objective and its accepted user input, never a Step or model-start evidence. */
export async function seedCanonicalEffectRuntime(client: Client, scope: Scope): Promise<CanonicalEffectRuntime> {
  guard(scope)
  const prefix = scope.rootTaskId, stepId = `${prefix}:step`, inputId = `${prefix}:input`, itemId = `${prefix}:item`
  const messageId = `${prefix}:message`, ownerId = `${prefix}:worker`, goal = "Find suitable roles"
  const content = [{ type: "text", text: goal }], now = new Date(), leaseExpiresAt = new Date(now.getTime() + 300_000)
  const owner: TurnExecutionOwnerFence = { kind: "turn", ...scope, taskId: scope.rootTaskId, ownerId, leaseVersion: 1, leaseExpiresAt }
  await client.query("BEGIN")
  let sent = false
  try {
    await client.query(`INSERT INTO "User" ("id","email","updatedAt") VALUES ($1,$2,CURRENT_TIMESTAMP)`, [scope.userId, `${scope.userId}@example.invalid`])
    await client.query(`INSERT INTO "agent_sessions" ("id","userId","goal","status","source","eventSequence","updatedAt")
      VALUES ($1,$2,$3,'running','test',1,CURRENT_TIMESTAMP)`, [scope.sessionId, scope.userId, goal])
    await client.query(`INSERT INTO "agent_turns" ("id","sessionId","userId","status","source","executionMode","input","modelProfileSnapshot",
      "toolPolicySnapshot","budgetSnapshot","rootTaskId","leaseOwnerId","leaseExpiresAt","leaseStartedAt","leaseVersion","updatedAt")
      VALUES ($1,$2,$3,'in_progress','user','canonical_task_graph',$4::jsonb,'{}','{}','{}',NULL,$5,$6,CURRENT_TIMESTAMP,1,CURRENT_TIMESTAMP)`,
    [scope.turnId, scope.sessionId, scope.userId, JSON.stringify({ goal, content, clientMessageId: messageId, intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT }), ownerId, leaseExpiresAt])
    await client.query(`INSERT INTO "sub_agent_tasks" ("id","sessionId","turnId","rootTaskId","parentTaskId","path","depth","role","taskType","status",
      "goal","constraints","successCriteria","allowedActions","context","expectedOutputSchema","modelProfileSnapshot","toolPolicySnapshot","budgetSnapshot",
      "attemptCount","maxAttempts","leaseOwner","leaseExpiresAt","updatedAt") VALUES ($1,$2,$3,NULL,NULL,'/root',0,'orchestrator','root','running',$4,
      '[]','[]','[]','{}','{}','{}','{}','{}',1,1,$5,$6,CURRENT_TIMESTAMP)`, [scope.rootTaskId, scope.sessionId, scope.turnId, goal, ownerId, leaseExpiresAt])
    await client.query(`UPDATE "sub_agent_tasks" SET "rootTaskId"=$1 WHERE "id"=$1`, [scope.rootTaskId])
    await client.query(`UPDATE "agent_turns" SET "rootTaskId"=$1 WHERE "id"=$2 AND "sessionId"=$3`, [scope.rootTaskId, scope.turnId, scope.sessionId])
    await client.query(`INSERT INTO "agent_items" ("id","sessionId","turnId","stepId","taskId","type","status","phase","revision","content","startedAt","completedAt","updatedAt")
      VALUES ($1,$2,$3,NULL,NULL,'user_message','completed','commentary',0,$4::jsonb,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
    [itemId, scope.sessionId, scope.turnId, JSON.stringify({ parts: content, clientMessageId: messageId, source: "user", disposition: "started" })])
    await client.query(`INSERT INTO "agent_inputs" ("id","sessionId","targetTurnId","userId","clientMessageId","delivery","status","content","acceptedSequence")
      VALUES ($1,$2,$3,$4,$5,'follow_up','accepted',$6::jsonb,1)`, [inputId, scope.sessionId, scope.turnId, scope.userId, messageId, JSON.stringify(content)])
    await client.query(`INSERT INTO "agent_events" ("id","sessionId","turnId","itemId","taskId","sequence","type","actor","correlationId","causationId","idempotencyKey","payload")
      VALUES ($1,$2,$3,$4,NULL,1,'input.accepted','user',$3,NULL,$5,$6::jsonb)`, [`${prefix}:accepted`, scope.sessionId, scope.turnId, itemId,
      `agent-command:${messageId}`, JSON.stringify({ inputId, clientMessageId: redactSensitiveText(messageId), delivery: "follow_up", source: "user", disposition: "started" })])
    sent = true
    if ((await client.query("COMMIT")).command !== "COMMIT") throw new Error("canonical_effect_runtime_commit_unconfirmed")
  } catch (error: unknown) { if (!sent) await client.query("ROLLBACK").catch(() => undefined); throw error }
  return Object.freeze({ owner, stepId, inputId, profile: Object.freeze({ provider: "fixture", model: "fixture" }), now })
}
/** Uses the ordinary production Store and input claim; it never creates a model start or signed witness. */
export async function prepareCanonicalEffectAgenda(store: TurnEngineStore, pool: TurnEnginePool, fixture: CanonicalEffectRuntime) {
  const { owner, stepId, inputId, profile, now } = fixture
  guard(owner)
  const step = await store.startStep({ owner, stepId, ordinal: 0, attempt: 1, inputThroughSequence: 0n, consumedInputIds: [], modelProfileSnapshot: profile, now })
  if (!step.ordinaryAgenda) throw new Error("canonical_effect_ordinary_agenda_unavailable")
  const start = await store.appendEvent({ owner, id: `${stepId}:started`, type: "step.started", itemId: null, correlationId: stepId,
    causationId: null, idempotencyKey: `turn:${owner.turnId}:event:step-started:${stepId}`, payload: { stepId, ordinal: step.ordinal, taskId: owner.taskId } })
  const claim = createPgInputClaimStore(pool, { userId: owner.userId })
  const lease = { ownerId: owner.ownerId, leaseVersion: owner.leaseVersion, now }
  await claim.withTransaction(async tx => {
    const checkpoint = { inputThroughSequence: 0n, consumedInputIds: [] }
    const result = await tx.claimInputs({ sessionId: owner.sessionId, turnId: owner.turnId, stepId, checkpoint, rootInputId: inputId, lease, now })
    if (result.newlyClaimedInputIds.length !== 1 || result.newlyClaimedInputIds[0] !== inputId) throw new Error("canonical_effect_input_claim_failed")
    await tx.persistCheckpoint({ sessionId: owner.sessionId, turnId: owner.turnId, stepId,
      checkpoint: { inputThroughSequence: 1n, consumedInputIds: [inputId] }, lease })
  })
  const context: StepContext = { schemaVersion: "agent-harness.v2", sessionId: owner.sessionId, turnId: owner.turnId,
    stepId, inputThroughSequence: 1n, consumedInputIds: [inputId], canonicalJson: "{}", blocks: [], taskGraphRevision: 1 }
  const receipt = buildCognitiveAgendaReceipt({ sessionId: owner.sessionId, turnId: owner.turnId, taskId: owner.taskId, stepId,
    agenda: buildCognitiveActionAgenda(context), inputThroughSequence: 1n, consumedInputIds: [inputId] })
  const key = cognitiveAgendaReceiptIdempotencyKey(stepId)
  if (!receipt || !key) throw new Error("canonical_effect_agenda_unavailable")
  const agenda = await store.appendEvent({ owner, id: `${stepId}:agenda`, type: "cognitive.agenda", itemId: null, correlationId: stepId,
    causationId: start.id, idempotencyKey: `turn:${owner.turnId}:event:${key}`, payload: toRepositoryJson(receipt) })
  return { step, agendaEventId: agenda.id }
}
