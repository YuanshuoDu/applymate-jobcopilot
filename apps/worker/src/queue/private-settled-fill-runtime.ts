import type { ApplyTaskSubmitPayload } from "@jobcopilot/shared"
import type { Queue } from "bullmq"
import type { Pool } from "pg"
import { turnEngineTenantTransaction, type TurnEnginePool, type TurnEngineQueryClient } from "../runtime/turns/turn-engine-owner-sql.js"
import { startAgentWakeupConsumer } from "../runtime/wakeup/consumer.js"
import { createSettledFillWakeupOptions } from "../runtime/wakeup/settled-fill-hold.js"
import { prepareApplicationSubmitOutboxOwnerScope, requireApplicationSubmitOutboxOwnerScope, submitOutboxTransaction,
  type ApplicationSubmitOutboxOwnerScope } from "./application-submit-outbox-owner-scope.js"
import type { SubmitOutboxQueue } from "./application-submit-outbox-terminal-recovery.js"
import { startApplicationSubmitOutboxPublisher } from "./application-submit-outbox.js"
import { createOwnerScopedSettledFillResumeNominationSource, startSettledApprovedFillResumePublisher,
  type SettledFillResumeNominationSource } from "./settled-approved-fill-resume-publisher.js"
import { SETTLED_APPROVED_FILL_RESUME_TOPIC } from "./settled-approved-fill-resume-outbox.js"

type AuthorizedSubmitQueue = SubmitOutboxQueue & Pick<Queue<ApplyTaskSubmitPayload>, "waitUntilReady">
type PrepareInput = Readonly<{
  workerPool: Pool
  submitQueue: AuthorizedSubmitQueue
  nomination: Readonly<{ pool: TurnEnginePool; owners: readonly string[] }>
}>
type PreparedResources = Readonly<{
  workerPool: Pool
  submitQueue: AuthorizedSubmitQueue
  ownerScope: ApplicationSubmitOutboxOwnerScope
  ownerUserIds: readonly string[]
  nomination: SettledFillResumeNominationSource
}>
declare const preparationBrand: unique symbol
export type PrivateSettledFillRuntimePreparation = Readonly<{ [preparationBrand]: true }>
const preparations = new WeakMap<PrivateSettledFillRuntimePreparation, PreparedResources>()

type RequiredRelation = Readonly<{ name: string; select: string; insert?: string; update?: string; lock?: true; rls?: true }>

// Access used by the sealed settled consumer and the attached submit publisher, including recovery.
const workerRelations: readonly RequiredRelation[] = [
  { name: "agent_sessions", rls: true, lock: true, select: "id userId status eventSequence",
    update: "eventSequence status completedAt updatedAt" },
  { name: "agent_turns", rls: true, lock: true,
    select: "id sessionId userId rootTaskId source executionMode input status revision leaseOwnerId leaseVersion leaseStartedAt leaseExpiresAt error completedAt finalResponse startedAt durationMs",
    update: "status revision leaseOwnerId leaseVersion leaseStartedAt leaseExpiresAt updatedAt finalResponse error inputTokens outputTokens estimatedCostUsd durationMs completedAt terminalEventSequence terminalEventAt" },
  { name: "sub_agent_tasks", rls: true, lock: true,
    select: "id rootTaskId sessionId turnId parentTaskId role taskType depth attemptCount status leaseOwner leaseExpiresAt interruptRequestedAt closedAt completedAt nextAttemptAt failureReason result allowedActions budgetSnapshot",
    update: "status leaseOwner leaseExpiresAt updatedAt result failureReason completedAt" },
  { name: "agent_steps", rls: true, lock: true,
    select: "id sessionId turnId taskId ordinal attempt status finishReason errorCode inputThroughSequence consumedInputIds modelProfileSnapshot inputTokens outputTokens estimatedCostUsd startedAt completedAt providerResponseId providerConversationId parentStepId inputSnapshotId",
    insert: "id sessionId turnId taskId ordinal attempt status inputThroughSequence consumedInputIds modelProfileSnapshot startedAt",
    update: "status finishReason errorCode inputTokens outputTokens estimatedCostUsd completedAt" },
  { name: "agent_items", rls: true, lock: true,
    select: "id sessionId turnId stepId taskId type status phase revision content createdAt completedAt",
    insert: "id sessionId turnId stepId taskId type status phase revision content startedAt completedAt updatedAt" },
  { name: "agent_events", rls: true, lock: true,
    select: "id sessionId turnId itemId taskId sequence type actor correlationId causationId idempotencyKey payload createdAt",
    insert: "id sessionId turnId itemId taskId sequence type actor correlationId causationId idempotencyKey payload" },
  { name: "agent_inputs", rls: true,
    select: "id sessionId targetTurnId userId clientMessageId content delivery status acceptedSequence consumedByStepId consumedAt cancelledAt" },
  { name: "agent_outbox", rls: true, lock: true,
    select: "id topic aggregateId idempotencyKey payload createdAt publishedAt attemptCount lastError",
    insert: "id topic aggregateId idempotencyKey payload", update: "publishedAt attemptCount lastError" },
  { name: "agent_approvals", rls: true, lock: true,
    select: "id sessionId taskId userId turnId toolCallId jobId type status title body impact payload resourceHash materialHash answersHash scopeHash nonceHash revision expiresAt decidedAt consumedAt createdAt" },
  { name: "agent_wait_conditions", rls: true, select: "id userId sessionId consumedAt" },
  { name: "application_tasks", rls: true, lock: true,
    select: "id userId jobId sessionId fillTurnId fillTurnSessionId fillTurnUserId workerTaskId status checkpoint completedAt error question resumeId coverLetterId confirmedAnswers",
    update: "status checkpoint error completedAt updatedAt" },
  { name: "application_task_events", rls: true, lock: true,
    select: "id taskId type actor body data createdAt", insert: "id taskId type actor body data createdAt" },
  { name: "Job", rls: true, lock: true, select: "id userId status workflowState appliedAt url", update: "workflowState updatedAt" },
  { name: "User", rls: true, select: "id accountStatus" },
  // These legacy relations use explicit owner and job predicates in the sealed material proof.
  { name: "submission_attempt", lock: true, select: "id userId jobId receiptId constraintHash artifactHash state responseRef errorCode createdAt updatedAt" },
  { name: "agent_artifact", select: "id userId jobId artifactType lifecycle content hash baseId baseHash previousHash version constraintHash provenanceRefs evidenceRefs" },
]

async function assertWorkerSql(client: TurnEngineQueryClient): Promise<void> {
  const { rows } = await client.query<{ relations: boolean; rls: boolean; acl: boolean; functions: boolean }>(`
    WITH required AS (
      SELECT spec.*, to_regclass(quote_ident(spec.name)) AS oid
      FROM jsonb_to_recordset($1::jsonb) AS spec(name text, "select" text, "insert" text, "update" text, lock boolean, rls boolean)
    )
    SELECT
      COALESCE(bool_and(oid IS NOT NULL), false) AS relations,
      COALESCE(bool_and(NOT COALESCE(rls, false) OR row_security_active(oid) IS TRUE), false) AS rls,
      COALESCE(bool_and(CASE WHEN oid IS NULL THEN false ELSE
        (NOT COALESCE(lock, false) OR has_any_column_privilege(oid, 'UPDATE')) AND NOT EXISTS (
          SELECT 1
          FROM (VALUES ('SELECT', required."select"), ('INSERT', required."insert"), ('UPDATE', required."update")) AS access(privilege, columns)
          CROSS JOIN LATERAL unnest(string_to_array(access.columns, ' ')) AS needed(name)
          LEFT JOIN pg_catalog.pg_attribute AS attribute
            ON attribute.attrelid = required.oid AND attribute.attname = needed.name AND attribute.attnum > 0 AND NOT attribute.attisdropped
          WHERE attribute.attnum IS NULL OR has_column_privilege(required.oid, attribute.attnum, access.privilege) IS NOT TRUE
        ) END), false) AS acl,
      (SELECT bool_and(COALESCE(has_function_privilege(to_regprocedure(signature), 'EXECUTE'), false)) FROM (VALUES
        ('pg_catalog.pg_current_xact_id()'), ('pg_catalog.pg_advisory_xact_lock(bigint)'),
        ('pg_catalog.hashtextextended(text,bigint)')) AS procedures(signature)) AS functions
    FROM required`, [JSON.stringify(workerRelations)])
  const result = rows[0]
  if (rows.length !== 1 || result?.relations !== true || result.functions !== true)
    throw new Error("private_settled_fill_worker_sql_schema_unavailable")
  if (result.rls !== true) throw new Error("private_settled_fill_worker_rls_unavailable")
  if (result.acl !== true) throw new Error("private_settled_fill_worker_acl_unavailable")

  await client.query(`SELECT "id", "userId", "jobId", "receiptId", "constraintHash", "artifactHash",
      "state", "responseRef", "errorCode", "createdAt", "updatedAt"
    FROM "submission_attempt" WHERE FALSE FOR UPDATE`)
}

type Visibility = Readonly<{ sessionId: string; outboxId: string }>

async function readOwnedVisibility(
  client: TurnEngineQueryClient, userId: string, outsideOwner: string, expected?: Visibility,
): Promise<Visibility> {
  // A pre-existing Session envelope suffices for visibility before a settled receipt exists.
  const bounds = expected ? 'AND session."id" = $2 AND receipt."id" = $3 LIMIT 2' : 'ORDER BY session."id", receipt."id" LIMIT 1'
  const { rows } = await client.query<Visibility>(`SELECT session."id" AS "sessionId", receipt."id" AS "outboxId"
    FROM "agent_sessions" AS session JOIN "agent_outbox" AS receipt ON receipt."aggregateId" = session."id"
    WHERE session."userId" = $1 AND current_setting('app.user_id', true) = $1 ${bounds}`,
  expected ? [userId, expected.sessionId, expected.outboxId] : [userId])
  const visible = rows[0]
  if (expected && (rows.length !== 1 || visible?.sessionId !== expected.sessionId || visible.outboxId !== expected.outboxId))
    throw new Error("private_settled_fill_nomination_visibility_mismatch")
  if (rows.length !== 1 || typeof visible?.sessionId !== "string" || !visible.sessionId
    || typeof visible.outboxId !== "string" || !visible.outboxId) throw new Error("private_settled_fill_owner_visibility_unavailable")

  await client.query("SELECT set_config($1, $2, true)", ["app.user_id", outsideOwner])
  const outside = await client.query<{ sessionVisible: boolean; outboxVisible: boolean }>(`SELECT
    EXISTS (SELECT 1 FROM "agent_sessions" WHERE "id" = $1) AS "sessionVisible",
    EXISTS (SELECT 1 FROM "agent_outbox" WHERE "id" = $2) AS "outboxVisible"`, [visible.sessionId, visible.outboxId])
  if (outside.rows.length !== 1 || outside.rows[0]?.sessionVisible !== false || outside.rows[0].outboxVisible !== false)
    throw new Error("private_settled_fill_owner_visibility_not_isolated")
  return visible
}

async function assertNominationVisibility(pool: TurnEnginePool, userId: string, outsideOwner: string, expected: Visibility): Promise<void> {
  await turnEngineTenantTransaction(pool, userId, async client => {
    const { rows } = await client.query<{ scoped: boolean }>(`SELECT
      row_security_active('agent_sessions'::regclass) AND row_security_active('agent_outbox'::regclass) AS "scoped"`)
    if (rows.length !== 1 || rows[0]?.scoped !== true) throw new Error("private_settled_fill_nomination_rls_unavailable")
    await client.query(`SELECT session."userId", receipt."id"
      FROM "agent_outbox" AS receipt JOIN "agent_sessions" AS session
        ON session."id" = receipt."aggregateId" AND session."userId" = $1
      WHERE receipt."topic" = $2 AND receipt."publishedAt" IS NULL ORDER BY receipt."id" LIMIT 0`,
    [userId, SETTLED_APPROVED_FILL_RESUME_TOPIC])
    await readOwnedVisibility(client, userId, outsideOwner, expected)
  })
}

/** Prepares the real components without starting a publisher or granting wake authority. */
export async function preparePrivateSettledFillRuntime(input: PrepareInput): Promise<PrivateSettledFillRuntimePreparation> {
  const { workerPool, submitQueue, nomination: { pool: nominationPool, owners } } = input
  const ownerUserIds = Object.freeze([...new Set(owners)])
  const nomination = createOwnerScopedSettledFillResumeNominationSource(nominationPool, ownerUserIds)
  const ownerScope = await prepareApplicationSubmitOutboxOwnerScope(workerPool, ownerUserIds)

  for (const [index, userId] of ownerUserIds.entries()) {
    const outsideOwner = ownerUserIds.length > 1 ? ownerUserIds[(index + 1) % ownerUserIds.length]! : ""
    const workerVisibility = await submitOutboxTransaction(workerPool, async client => {
      await assertWorkerSql(client)
      return readOwnedVisibility(client, userId, outsideOwner)
    }, { userId, cursors: {} })
    await assertNominationVisibility(nominationPool, userId, outsideOwner, workerVisibility)
  }

  const connection = await submitQueue.waitUntilReady()
  if (connection !== await submitQueue.client || typeof await submitQueue.isPaused() !== "boolean")
    throw new Error("private_settled_fill_submit_queue_unavailable")
  const lockProbe = await connection.get(submitQueue.toKey("private-settled-fill-readiness:lock"))
  if (lockProbe !== null && typeof lockProbe !== "string") throw new Error("private_settled_fill_submit_queue_unavailable")

  const prepared = Object.freeze({}) as PrivateSettledFillRuntimePreparation
  preparations.set(prepared, Object.freeze({ workerPool, submitQueue, ownerUserIds, nomination, ownerScope }))
  return prepared
}

export function requirePrivateSettledFillRuntimePreparation(prepared: PrivateSettledFillRuntimePreparation): PreparedResources {
  const resources = preparations.get(prepared)
  if (!resources) throw new Error("private_settled_fill_preparation_invalid")
  return resources
}

type Intake = { close(): Promise<void> }

async function closeIntake(...handles: Array<Intake | undefined>): Promise<void> {
  const results = await Promise.allSettled(handles.map(async handle => handle?.close()))
  const failure = results.find(result => result.status === "rejected")
  if (failure?.status === "rejected") throw failure.reason
}

async function closeRuntime(wake: Intake, ...publishers: Array<Intake | undefined>): Promise<void> {
  try {
    await wake.close()
  } catch (error: unknown) {
    await closeIntake(...publishers).catch(() => undefined)
    throw error
  }
  await closeIntake(...publishers)
}

/** Starts one private runtime from a successfully prepared, single-use token. */
export async function startPrivateSettledFillRuntime(
  prepared: PrivateSettledFillRuntimePreparation,
): Promise<Intake> {
  const { workerPool, submitQueue, ownerUserIds, ownerScope, nomination } = requirePrivateSettledFillRuntimePreparation(prepared)
  preparations.delete(prepared)
  requireApplicationSubmitOutboxOwnerScope(workerPool, ownerScope)
  const wakeOptions = createSettledFillWakeupOptions(workerPool, ownerUserIds)

  let settled: Intake | undefined
  let submit: Intake | undefined
  try {
    settled = await startSettledApprovedFillResumePublisher(workerPool, nomination)
    submit = startApplicationSubmitOutboxPublisher(workerPool, submitQueue, { ownerScope })
    const wake = startAgentWakeupConsumer(workerPool, wakeOptions)
    let closing: Promise<void> | undefined
    return { close: () => closing ??= closeRuntime(wake, submit, settled) }
  } catch (error: unknown) {
    await closeIntake(submit, settled).catch(() => undefined)
    throw error
  }
}
