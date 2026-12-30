import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT } from "@jobcopilot/agent-protocol"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "@jobcopilot/shared"
import { EXPLICIT_OBJECTIVE_INCOMPATIBLE_INPUT_KEYS, rootTaskHistoryExplicitObjectiveTurnPredicate } from "../context/root-task-history-origin.js"
import {
  persistExplicitObjectiveRootTaskHistoryEligibleOwnerBuildIntent, persistRootTaskHistoryEligibleOwnerBuildIntent,
} from "../../queue/root-task-history-eligible-owner-build-intent.js"
import { readRootTaskHistoryOwnerBuildStartAnchor } from "../../queue/root-task-history-owner-build-start-anchor.js"
import {
  acquireRootTaskHistoryChronologyLock, appendRootTaskHistoryChronologyWitness, assertRootTaskHistoryChronologyTransaction,
  readRootTaskHistoryChronologyWitness, type RootTaskHistoryChronologyLock,
} from "../context/root-task-history-chronology-witness.js"
import { readRootTaskHistoryEligibleSourceGeneration } from "../context/root-task-history-eligible-generation.js"
import { classifyRootTaskHistoryExplicitConsentGenerationStamp } from "../context/root-task-history-explicit-consent-generation.js"
import type { CanonicalTurnRuntimeOptions } from "../canonical-turn-runtime.js"
import type { TurnExecutionOwnerFence } from "../execution-owner.js"
import { SESSION_WORK_ADMISSION } from "../session-gate.js"
import { TurnEngineError } from "./turn-engine-output.js"
import { ownerFenceSql, type TurnEngineQueryClient as QueryClient, type TurnEngineRow as Row } from "./turn-engine-owner-sql.js"
import { conflict } from "./turn-engine-terminal-commit.js"
import type { TurnEngineEventInput } from "./turn-engine-types.js"

const SAVEPOINT = "objective_history_owner_build_intent"
const OBJECTIVE_INTENT = JSON.stringify(OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT)
export type ObjectiveHistoryBuildIntentMode = true | "explicit-v3"

export function isObjectiveHistoryBuildIntentMode(value: unknown): value is ObjectiveHistoryBuildIntentMode {
  return value === true || value === "explicit-v3"
}

function isNativeRootStart(input: TurnEngineEventInput): boolean {
  const { owner, payload } = input
  if (owner.kind !== "turn" || owner.taskId !== owner.rootTaskId || input.type !== "turn.started"
    || input.idempotencyKey !== `turn:${owner.turnId}:event:turn-started`) return false
  if (typeof input.id !== "string" || !input.id.trim() || input.id.trim() !== input.id
    || input.itemId !== null || input.correlationId !== owner.turnId
    || !payload || typeof payload !== "object" || Array.isArray(payload)
    || payload.taskId !== owner.rootTaskId || payload.rootTaskId !== owner.rootTaskId) throw conflict("root turn-start boundary")
  return true
}

export function findNativeRootStart(inputs: readonly TurnEngineEventInput[]): TurnEngineEventInput | undefined {
  const starts = inputs.filter(isNativeRootStart)
  if (starts.length > 1) throw conflict("multiple root turn-start boundaries")
  return starts[0]
}

function unconfirmed(): TurnEngineError {
  return new TurnEngineError("persistence_conflict", "Objective history request transaction recovery could not be verified.")
}

/** The ordinary start can proceed only after success or a confirmed rollback of the optional work. */
async function optionalEffect(client: QueryClient, run: () => Promise<boolean>): Promise<boolean> {
  if ((await client.query(`SAVEPOINT ${SAVEPOINT}`)).command !== "SAVEPOINT") throw unconfirmed()
  try {
    if (await run()) {
      if ((await client.query(`RELEASE SAVEPOINT ${SAVEPOINT}`)).command !== "RELEASE") throw unconfirmed()
      return true
    }
  } catch {
    // Roll back before allowing the normal native start to proceed.
  }
  try {
    if ((await client.query(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`)).command !== "ROLLBACK"
      || (await client.query(`RELEASE SAVEPOINT ${SAVEPOINT}`)).command !== "RELEASE") throw unconfirmed()
  } catch { throw unconfirmed() }
  return false
}

async function consentLock(client: QueryClient, owner: TurnExecutionOwnerFence): Promise<boolean> {
  const lock = await client.query<Row>("SELECT pg_try_advisory_xact_lock(hashtextextended('applymate:agent-task-history-memory:' || $1::text, 0)) AS acquired",
    [owner.userId])
  return lock.command === "SELECT" && lock.rowCount === 1 && lock.rows.length === 1 && lock.rows[0]?.acquired === true
}

async function currentObjectiveConsent(client: QueryClient, owner: TurnExecutionOwnerFence, explicitObjectiveV3 = false): Promise<number | undefined> {
  const fence = ownerFenceSql(owner, 4)
  const intentPredicate = explicitObjectiveV3 ? rootTaskHistoryExplicitObjectiveTurnPredicate("$8", "$9")
    : `turn."source"='user' AND turn."executionMode"='canonical_task_graph' AND turn."input"->'intent'=$8::jsonb`
  const result = await client.query<Row>(`SELECT profile."id",profile."agentTaskHistoryMemoryEnabled",profile."agentTaskHistoryMemoryConsentVersion"
    FROM "agent_turns" AS turn
    JOIN "agent_sessions" AS session ON session."id"=turn."sessionId" AND session."userId"=turn."userId"
    JOIN "User" AS profile ON profile."id"=session."userId"
    JOIN "sub_agent_tasks" AS root ON root."id"=turn."rootTaskId" AND root."rootTaskId"=root."id"
      AND root."sessionId"=session."id" AND root."turnId"=turn."id"
    WHERE ${fence.where} AND ${SESSION_WORK_ADMISSION}
      AND turn."sessionId"=$1 AND turn."userId"=$2 AND turn."id"=$3 AND turn."rootTaskId"=$7
      AND root."interruptRequestedAt" IS NULL
      AND turn."userId"=NULLIF(current_setting('app.user_id', true), '')
      AND current_setting('transaction_isolation')='read committed'
      AND turn."leaseExpiresAt" > clock_timestamp()
      AND ${intentPredicate}
    FOR SHARE OF root`,
  [owner.sessionId, owner.userId, owner.turnId, ...fence.values, OBJECTIVE_INTENT,
    ...(explicitObjectiveV3 ? [EXPLICIT_OBJECTIVE_INCOMPATIBLE_INPUT_KEYS] : [])])
  if (result.command !== "SELECT" || result.rowCount !== 1 || result.rows.length !== 1) return
  const row = result.rows[0], epoch = row?.agentTaskHistoryMemoryConsentVersion
  if (row?.id === owner.userId && row.agentTaskHistoryMemoryEnabled === true && typeof epoch === "number"
    && Number.isInteger(epoch) && epoch >= 0 && epoch <= 2_147_483_647) return epoch
}

async function stageObjectiveHistoryIntent(client: QueryClient, owner: TurnExecutionOwnerFence,
  lock: RootTaskHistoryChronologyLock, nativeStartEventId: string): Promise<boolean> {
  await assertRootTaskHistoryChronologyTransaction(client, owner.userId, lock)
  const expectedConsentVersion = await currentObjectiveConsent(client, owner)
  if (expectedConsentVersion === undefined) return false
  const scope = { userId: owner.userId }
  const generation = await readRootTaskHistoryEligibleSourceGeneration(client, { ...scope, semanticsVersion: OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION })
  const intent = generation.status === "absent" ? { kind: "bootstrap", expectedConsentVersion } as const
    : { kind: "advance", expectedConsentVersion, expectedSourceGeneration: generation.generation } as const
  const anchor = await readRootTaskHistoryOwnerBuildStartAnchor(client, scope, { sessionId: owner.sessionId,
    turnId: owner.turnId, rootTaskId: owner.rootTaskId, nativeStartEventId }, lock)
  if (!anchor) return false
  const stored = await persistRootTaskHistoryEligibleOwnerBuildIntent(client, scope, owner.sessionId, intent, anchor)
  return stored.status === "exact"
}

async function stageExplicitObjectiveHistoryIntent(client: QueryClient, owner: TurnExecutionOwnerFence,
  lock: RootTaskHistoryChronologyLock, nativeStartEventId: string): Promise<boolean> {
  await assertRootTaskHistoryChronologyTransaction(client, owner.userId, lock)
  const expectedConsentVersion = await currentObjectiveConsent(client, owner, true)
  if (expectedConsentVersion === undefined) return false
  const stamp = await classifyRootTaskHistoryExplicitConsentGenerationStamp(client, owner.userId, expectedConsentVersion, lock)
  const intent = stamp.status === "absent" || stamp.status === "older"
    ? { kind: "bootstrap", expectedConsentVersion } as const
    : stamp.status === "current" ? { kind: "advance", expectedConsentVersion, expectedSourceGeneration: stamp.sourceGeneration } as const
      : undefined
  if (!intent) return false
  const scope = { userId: owner.userId }
  const anchor = await readRootTaskHistoryOwnerBuildStartAnchor(client, scope, { sessionId: owner.sessionId,
    turnId: owner.turnId, rootTaskId: owner.rootTaskId, nativeStartEventId }, lock, "explicit-objective-v3")
  if (!anchor) return false
  const stored = await persistExplicitObjectiveRootTaskHistoryEligibleOwnerBuildIntent(client, scope, owner.sessionId, intent, anchor)
  return stored.status === "exact"
}

/** Set up before the event writer locks Session and Turn. The returned writer shares that transaction. */
export async function prepareNativeRootStart(client: QueryClient, owner: TurnExecutionOwnerFence,
  objectiveHistoryBuildIntent?: ObjectiveHistoryBuildIntentMode): Promise<(eventId: string, created: boolean) => Promise<void>> {
  const buildIntentMode = isObjectiveHistoryBuildIntentMode(objectiveHistoryBuildIntent) ? objectiveHistoryBuildIntent : undefined
  const chronology = await acquireRootTaskHistoryChronologyLock(client, owner.userId)
  const historyConsentLocked = buildIntentMode !== undefined && await optionalEffect(client, () => consentLock(client, owner))
  return async (eventId, created) => {
    const witness = { userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.rootTaskId,
      boundary: "turn_start" as const, boundaryEventId: eventId }
    if (!created) {
      await readRootTaskHistoryChronologyWitness(client, witness)
      return
    }
    await appendRootTaskHistoryChronologyWitness(client, witness, chronology)
    if (historyConsentLocked) await optionalEffect(client, () => buildIntentMode === "explicit-v3"
      ? stageExplicitObjectiveHistoryIntent(client, owner, chronology, eventId)
      : stageObjectiveHistoryIntent(client, owner, chronology, eventId))
  }
}

type RuntimeOptions = Pick<CanonicalTurnRuntimeOptions, "privateTerminalHistoryMaintenance" | "privateObjectiveHistoryBuildIntent"
  | "productionFlags" | "turnEngineStoreFactory" | "contextBuilderFactory">

export function objectiveHistoryRuntimeOptions(options: RuntimeOptions) {
  const { privateTerminalHistoryMaintenance: historyMode, productionFlags, turnEngineStoreFactory, contextBuilderFactory } = options
  const crossSessionRootTaskHistoryEnabled = productionFlags?.crossSessionRootTaskHistoryEnabled === true
  const explicit = historyMode === "certified-explicit"
  const certifiedObjectiveSnapshot = explicit ? historyMode : historyMode === "certified"
  if (certifiedObjectiveSnapshot && (!crossSessionRootTaskHistoryEnabled || turnEngineStoreFactory || contextBuilderFactory))
    throw new TypeError("certified_history_requires_native_runtime_and_cross_session_history")
  const buildIntent = options.privateObjectiveHistoryBuildIntent === true && historyMode === "certified" ? true
    : options.privateObjectiveHistoryBuildIntent === "explicit-v3" && historyMode === "certified-explicit" ? "explicit-v3" : undefined
  const terminalLocatorOptions = !turnEngineStoreFactory && (historyMode === true || certifiedObjectiveSnapshot)
    ? Object.freeze({ persistTerminalLocator: true, maintainEligibleDirectory: true,
      ...(explicit ? { maintainExplicitObjectiveDirectory: true } : {}) } as const) : undefined
  const turnStoreLocatorOptions = buildIntent === "explicit-v3" && terminalLocatorOptions
    ? Object.freeze({ ...terminalLocatorOptions, refreshExplicitObjectiveBuild: true } as const) : terminalLocatorOptions
  return { crossSessionRootTaskHistoryEnabled, terminalLocatorOptions, certifiedObjectiveSnapshot,
    turnStoreOptions: (objective: boolean) => objective && buildIntent !== undefined ? { terminalLocatorOptions: turnStoreLocatorOptions, objectiveHistoryBuildIntent: buildIntent } as const
      : terminalLocatorOptions ? { terminalLocatorOptions } : undefined }
}
