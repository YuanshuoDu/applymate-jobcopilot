import type { TenantScope } from "@jobcopilot/agent-protocol"
import type pg from "pg"
import type { RootTaskHistoryChronologyLock } from "../runtime/context/root-task-history-chronology-witness.js"
import { isRootTaskHistoryEligibleSourceGeneration } from "../runtime/context/root-task-history-eligible-directory-generation.js"
import { TurnEngineError } from "../runtime/turns/turn-engine-output.js"
import {
  persistExplicitObjectiveRootTaskHistoryEligibleOwnerBuildIntent,
  readRootTaskHistoryEligibleOwnerBuildIntent,
} from "./root-task-history-eligible-owner-build-intent.js"
import {
  bindExplicitObjectiveRootTaskHistoryEligibleOwnerBuildJob, type RootTaskHistoryEligibleOwnerBuildJobBinding,
} from "./root-task-history-eligible-owner-build-job.js"
import {
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3, sameRootTaskHistoryEligibleOwnerBuildJobPayload,
} from "./root-task-history-eligible-owner-build-job-wire.js"
import { readRootTaskHistoryOwnerBuildStartAnchor } from "./root-task-history-owner-build-start-anchor.js"

const TOPIC = "agent.root-task-history.owner-build.bootstrap-continuation.v1"
type Client = Pick<pg.PoolClient, "query">
type Bootstrapped = Readonly<{ sourceGeneration: string; replayed: boolean }>

function conflict(): TurnEngineError {
  return new TurnEngineError("persistence_conflict", "Root task history bootstrap continuation could not be verified.")
}

/** In the stamped bootstrap transaction, seal one advance or read the original pair back. */
export async function continueRootTaskHistoryExplicitBootstrap(client: Client, scope: TenantScope,
  lock: RootTaskHistoryChronologyLock, bootstrap: RootTaskHistoryEligibleOwnerBuildJobBinding,
  { sourceGeneration, replayed }: Bootstrapped): Promise<string | undefined> {
  const { id: bootstrapJobId, data } = bootstrap
  if (data.schemaVersion !== ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3 || data.kind !== "bootstrap"
    || data.userId !== scope.userId || !isRootTaskHistoryEligibleSourceGeneration(sourceGeneration)) return undefined

  const sessionId = data.sourceSessionId, expectedConsentVersion = data.expectedConsentVersion
  const anchor = await readRootTaskHistoryOwnerBuildStartAnchor(client, scope, {
    sessionId, turnId: data.sourceTurnId, rootTaskId: data.sourceRootTaskId, nativeStartEventId: data.nativeStartEventId,
  }, lock, "explicit-objective-v3")
  if (!anchor) return undefined
  const original = bindExplicitObjectiveRootTaskHistoryEligibleOwnerBuildJob(scope, { kind: "bootstrap", expectedConsentVersion }, anchor)
  if (original.id !== bootstrapJobId || !sameRootTaskHistoryEligibleOwnerBuildJobPayload(data, original.data)) return undefined

  const advance = { kind: "advance", expectedConsentVersion, expectedSourceGeneration: sourceGeneration } as const
  const successor = bindExplicitObjectiveRootTaskHistoryEligibleOwnerBuildJob(scope, advance, anchor)
  const id = "agent-outbox-" + bootstrapJobId + "-continuation"
  const link = JSON.stringify({ bootstrapJobId, successorJobId: successor.id, sourceGeneration, expectedConsentVersion })
  const values = [id, TOPIC, sessionId, TOPIC + ":" + bootstrapJobId, link]
  if (!replayed) {
    const staged = await persistExplicitObjectiveRootTaskHistoryEligibleOwnerBuildIntent(client, scope, sessionId, advance, anchor)
    if (staged.status !== "exact" || staged.sessionId !== sessionId || staged.jobId !== successor.id) throw conflict()
    const inserted = await client.query<{ id: string }>(`INSERT INTO "agent_outbox" ("id","topic","aggregateId","idempotencyKey","payload")
      VALUES ($1,$2,$3,$4,$5::jsonb) ON CONFLICT DO NOTHING RETURNING "id"`, values)
    if (inserted.command !== "INSERT" || inserted.rowCount !== 1 || inserted.rows.length !== 1 || inserted.rows[0]?.id !== id) {
      throw conflict()
    }
  }

  const saved = await client.query<{ id: string }>(`SELECT receipt."id" FROM "agent_outbox" AS receipt
    JOIN "agent_sessions" AS session ON session."id"=receipt."aggregateId"
    WHERE receipt."id"=$1 AND receipt."topic"=$2 AND session."id"=$3 AND receipt."idempotencyKey"=$4 AND receipt."payload"=$5::jsonb
      AND session."userId"=$6 AND session."userId"=NULLIF(current_setting('app.user_id', true), '')
    FOR SHARE OF receipt`, [...values, scope.userId])
  if (saved.command !== "SELECT" || saved.rowCount !== saved.rows.length || saved.rows.length > 1) throw conflict()
  if (saved.rows[0]?.id !== id) {
    if (!replayed) throw conflict()
    return undefined
  }
  if (replayed) {
    // Missing or drifted links never nominate an advance for the generation read on redelivery.
    const stored = await readRootTaskHistoryEligibleOwnerBuildIntent(client, scope, successor.id)
    if (stored.status !== "exact" || stored.sessionId !== sessionId || stored.binding.id !== successor.id
      || !sameRootTaskHistoryEligibleOwnerBuildJobPayload(stored.binding.data, successor.data)) return undefined
  }
  return successor.id
}
