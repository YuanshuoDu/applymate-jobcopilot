import { createHash, randomUUID } from "node:crypto"
import { Pool, type PoolClient } from "pg"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { consumeSettledApprovedFillResume } from "./settled-approved-fill-resume-consumer.js"
import type { SettledFillResumeReceipt } from "./settled-approved-fill-resume-claim.js"
import { parkedSettledFillProof } from "../runtime/turns/approved-fill-settled-terminal-proof.js"
import { acquireRootTaskHistoryChronologyLock, appendRootTaskHistoryChronologyWitness } from "../runtime/context/root-task-history-chronology-witness.js"
import { appendTerminalEvent, withTurnTerminalTransaction } from "../runtime/turns/turn-engine-terminal-transaction.js"
import type { TurnLease } from "../runtime/turns/lease.js"

const proofReader = vi.hoisted(() => vi.fn())
vi.mock("../runtime/turns/approved-fill-settled-terminal-proof.js", async original => ({
  ...await original<typeof import("../runtime/turns/approved-fill-settled-terminal-proof.js")>(),
  readApprovedFillSettledTerminalProof: proofReader,
}))

function disposableUrl(): string | null {
  const value = process.env.AGENT_RUNTIME_PG_TEST_URL
  const required = process.env.AGENT_RUNTIME_PG_TEST_REQUIRED === "true"
  if (process.env.CI === "true" && !required) return null
  if (!value) {
    if (required) throw new Error("Missing required disposable PostgreSQL URL")
    return null
  }
  const url = new URL(value)
  const expected = process.env.CI === "true" ? "/applymate_agent_brain_ci" : "/applymate_settled_fill_1573"
  if (process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true" || url.protocol !== "postgresql:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) || !url.port || url.username !== "postgres" || url.pathname !== expected || url.search || url.hash)
    throw new Error("Settled Fill consumer integration requires an expressly disposable loopback database")
  return value
}
const databaseUrl = disposableUrl()
const describeWithServices = databaseUrl ? describe : describe.skip
const schema = "settled_fill_1573_" + randomUUID().replaceAll("-", "")
const receipts = new Map<string, SettledFillResumeReceipt>()

// The fixture substitutes the external submission/material proof. The claim, rebind, existing terminal writer,
// receipt/chronology verification and transaction/ACK use real PostgreSQL.
describeWithServices("settled Fill consumer PostgreSQL atomicity", () => {
  let pool: Pool
  beforeAll(async () => {
    pool = new Pool({ connectionString: databaseUrl!, options: `-c search_path=${schema}`, max: 4, statement_timeout: 8_000 })
    await pool.query(`
      CREATE SCHEMA "${schema}";
      CREATE TABLE "agent_sessions" ("id" text PRIMARY KEY, "userId" text, "status" text, "eventSequence" bigint DEFAULT 0);
      CREATE TABLE "agent_turns" ("id" text PRIMARY KEY, "sessionId" text, "userId" text, "rootTaskId" text, "source" text,
        "executionMode" text, "status" text, "revision" int, "leaseVersion" int, "leaseOwnerId" text, "leaseStartedAt" timestamp(3),
        "leaseExpiresAt" timestamp(3), "finalResponse" text, "error" text, "input" jsonb DEFAULT '{}'::jsonb,
        "inputTokens" int, "outputTokens" int, "estimatedCostUsd" numeric(12,8), "durationMs" int, "startedAt" timestamp(3) DEFAULT NOW(),
        "completedAt" timestamp(3), "updatedAt" timestamp(3), "terminalEventSequence" bigint, "terminalEventAt" timestamp(3));
      CREATE TABLE "sub_agent_tasks" ("id" text PRIMARY KEY, "rootTaskId" text, "sessionId" text, "turnId" text, "parentTaskId" text,
        "role" text, "taskType" text, "depth" int, "attemptCount" int, "status" text, "leaseOwner" text, "leaseExpiresAt" timestamp(3),
        "interruptRequestedAt" timestamp(3), "closedAt" timestamp(3), "completedAt" timestamp(3), "nextAttemptAt" timestamp(3),
        "failureReason" text, "result" jsonb, "allowedActions" jsonb DEFAULT '[]'::jsonb, "budgetSnapshot" jsonb DEFAULT '{}'::jsonb, "updatedAt" timestamp(3));
      CREATE TABLE "agent_approvals" ("id" text PRIMARY KEY, "userId" text, "sessionId" text, "turnId" text, "taskId" text,
        "jobId" text, "type" text, "status" text, "toolCallId" text, "scopeHash" text, "title" text, "body" text, "revision" int,
        "expiresAt" timestamp(3), "decidedAt" timestamp(3), "consumedAt" timestamp(3));
      CREATE TABLE "agent_inputs" ("id" text, "userId" text, "sessionId" text, "targetTurnId" text, "status" text, "delivery" text,
        "consumedByStepId" text, "consumedAt" timestamp(3), "cancelledAt" timestamp(3));
      CREATE TABLE "agent_steps" ("id" text PRIMARY KEY, "sessionId" text, "turnId" text, "taskId" text, "ordinal" int, "attempt" int,
        "status" text, "finishReason" text, "errorCode" text, "inputThroughSequence" bigint, "consumedInputIds" jsonb,
        "modelProfileSnapshot" jsonb, "inputTokens" int DEFAULT 0, "outputTokens" int DEFAULT 0, "estimatedCostUsd" numeric(12,8) DEFAULT 0,
        "startedAt" timestamp(3), "completedAt" timestamp(3), "providerResponseId" text, "providerConversationId" text, "parentStepId" text, "inputSnapshotId" text);
      CREATE TABLE "agent_items" ("id" text PRIMARY KEY, "sessionId" text, "turnId" text, "stepId" text, "taskId" text,
        "type" text, "status" text, "phase" text, "revision" int, "content" jsonb, "startedAt" timestamp(3), "completedAt" timestamp(3),
        "updatedAt" timestamp(3), "createdAt" timestamp(3) DEFAULT NOW());
      CREATE TABLE "agent_events" ("id" text PRIMARY KEY, "sessionId" text, "turnId" text, "itemId" text, "taskId" text,
        "sequence" bigint, "type" text, "actor" text, "correlationId" text, "causationId" text, "idempotencyKey" text UNIQUE,
        "payload" jsonb, "createdAt" timestamp(3) DEFAULT NOW());
      CREATE TABLE "agent_outbox" ("id" text PRIMARY KEY, "topic" text, "aggregateId" text, "idempotencyKey" text UNIQUE,
        "payload" jsonb, "publishedAt" timestamp(3), "attemptCount" int DEFAULT 0, "lastError" text);
      CREATE FUNCTION test_ack_guard() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW."topic"='agent.reviewed-fill.settled-resume' AND NEW."aggregateId"='session-ack-fail' THEN RETURN NULL; END IF;
        RETURN NEW;
      END; $$;
      CREATE TRIGGER test_ack_guard BEFORE UPDATE ON "agent_outbox" FOR EACH ROW EXECUTE FUNCTION test_ack_guard();
      CREATE FUNCTION test_writer_guard() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW."turnId"='turn-writer-fail' AND NEW."ordinal">0 THEN RAISE EXCEPTION 'fixture terminal step failure'; END IF;
        RETURN NEW;
      END; $$;
      CREATE TRIGGER test_writer_guard BEFORE INSERT ON "agent_steps" FOR EACH ROW EXECUTE FUNCTION test_writer_guard();
    `)
    proofReader.mockImplementation(async (client: PoolClient, { lease, rootTaskId }: { lease: TurnLease; rootTaskId: string }, parked: unknown) => {
      const expected = receipts.get(lease.turnId)
      const { rows } = await client.query(`SELECT turn."leaseVersion",turn."leaseOwnerId",root."status",root."leaseOwner"
        FROM "agent_turns" turn JOIN "sub_agent_tasks" root ON root."id"=turn."rootTaskId" AND root."sessionId"=turn."sessionId"
        WHERE turn."id"=$1 AND turn."sessionId"=$2 AND turn."userId"=$3 AND root."id"=$4 AND turn."status"='in_progress'`,
      [lease.turnId, lease.sessionId, lease.userId, rootTaskId])
      const row = rows[0], nomination = parked === parkedSettledFillProof
      if (!expected || rows.length !== 1 || row.leaseVersion !== lease.leaseVersion || row.leaseOwnerId !== lease.ownerId
        || row.status !== (nomination ? "waiting_for_user" : "running") || row.leaseOwner !== (nomination ? null : lease.ownerId)) return null
      const { schemaVersion: _schema, constraintHash, ...identity } = expected.payload
      const hash = `sha256:${"f".repeat(64)}`
      return { ...identity, schemaVersion: "agent-harness.v2.approved-fill-settled-terminal-proof.v1",
        terminalEventId: !nomination && lease.turnId === "turn-proof-changed" ? "changed-after-rebind" : identity.terminalEventId,
        turnOwnerId: lease.ownerId, turnLeaseVersion: lease.leaseVersion, turnLeaseStartedAt: lease.leaseStartedAt.toISOString(),
        turnLeaseExpiresAt: lease.leaseExpiresAt.toISOString(), rootAttemptCount: 1, submittedResponsePresent: true,
        approvalScopeHash: constraintHash, fillerTaskId: "filler", fillerAttemptCount: 1, sourceTurnId: "source", sourceGraphRevision: 1,
        sourceRootTaskId: "source-root", writerTaskId: "writer", reviewerTaskId: "reviewer", reviewerToolCallId: "review-call",
        reviewHash: hash, reviewedArtifactId: "reviewed-artifact", reviewedArtifactVersion: 1, reviewedContentHash: hash, sourceDigest: hash,
        artifactHash: "1".repeat(64), approvalRevision: 3, approvalConsumedAt: lease.leaseStartedAt.toISOString(), materialHash: "2".repeat(64),
        answersHash: "3".repeat(64), outboxId: "native-outbox", outboxPublishedAt: lease.leaseStartedAt.toISOString(),
        queuedEventId: "queued", terminalState: "completed", attemptsMade: 1, attempts: 3 }
    })
  })
  afterAll(async () => {
    if (!pool) return
    try { await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`) } finally { await pool.end() }
  })

  async function seed(label: string): Promise<SettledFillResumeReceipt> {
    const userId = `user-${label}`, sessionId = `session-${label}`, turnId = `turn-${label}`, rootTaskId = `root-${label}`
    const applicationTaskId = `application-${label}`, jobId = `job-${label}`, approvalId = `application-fill:${applicationTaskId}:${turnId}`
    const itemId = `agent-wait:approval:${approvalId}`, toolCallId = `application-submit:${applicationTaskId}`
    const constraintHash = "a".repeat(64), executionId = `execution-${label}`
    const key = createHash("sha256").update(JSON.stringify([applicationTaskId, turnId])).digest("hex")
    const workerTaskId = "apply-submit-" + createHash("sha256").update(JSON.stringify([applicationTaskId, turnId, approvalId])).digest("hex")
    const receipt: SettledFillResumeReceipt = { id: `settled-fill-resume-outbox-${key}`, topic: "agent.reviewed-fill.settled-resume",
      aggregateId: sessionId, idempotencyKey: `settled-fill-resume:${key}`, payload: {
        schemaVersion: "agent-harness.v2.settled-approved-fill-resume.v1", userId, sessionId, fillTurnId: turnId, rootTaskId, applicationTaskId,
        jobId, approvalId, constraintHash, workerTaskId, executionId, submissionAttemptId: `attempt-${label}`,
        startedEventId: `evt_${executionId}`, settledEventId: `settled-${label}`, terminalEventId: `observed-${label}`,
      } }
    await withTurnTerminalTransaction(pool, userId, { guarded: true, reviewedFillSourceFence: true }, async client => {
      const chronologyLock = await acquireRootTaskHistoryChronologyLock(client, userId)
      await client.query(`INSERT INTO "agent_sessions" ("id","userId","status") VALUES ($1,$2,'completed')`, [sessionId,userId])
      await client.query(`INSERT INTO "agent_turns" ("id","sessionId","userId","rootTaskId","source","executionMode","status","revision","leaseVersion")
        VALUES ($1,$2,$3,$4,'user','canonical_task_graph','waiting_for_approval',5,4)`, [turnId,sessionId,userId,rootTaskId])
      await client.query(`INSERT INTO "sub_agent_tasks" ("id","rootTaskId","sessionId","turnId","role","taskType","depth","attemptCount","status","result")
        VALUES ($1,$1,$2,$3,'orchestrator','root',0,1,'waiting_for_user',$4)`,
      [rootTaskId,sessionId,turnId,{ status:"waiting_for_approval",stepCount:1,toolCallCount:0,finalItemId:null,waitId:approvalId }])
      await client.query(`INSERT INTO "agent_steps" ("id","sessionId","turnId","taskId","ordinal","attempt","status","inputThroughSequence",
          "consumedInputIds","modelProfileSnapshot","inputTokens","outputTokens","estimatedCostUsd","completedAt")
        VALUES ($1,$2,$3,$4,0,1,'completed',6,'[]','{}',2,3,0.001,NOW())`, [`prior-step-${label}`,sessionId,turnId,rootTaskId])
      const start = `turn:${turnId}:event:turn-started`
      await appendTerminalEvent(client, { id:start, idempotencyKey:start, type:"turn.started", itemId:null, correlationId:turnId, causationId:null,
        owner:{ kind:"turn", userId, sessionId, turnId, taskId:rootTaskId, rootTaskId, ownerId:"prior-owner", leaseVersion:4, leaseExpiresAt:new Date() },
        payload:{ taskId:rootTaskId, rootTaskId } })
      await appendRootTaskHistoryChronologyWitness(client, { userId,sessionId,turnId,rootTaskId,boundary:"turn_start",boundaryEventId:start }, chronologyLock)
      const decidedAt = new Date(Date.UTC(2026, 11, 1, 10)), expiresAt = new Date(decidedAt.getTime() + 900_000)
      const title = "Final submission authorization", body = "Review approved materials before submission."
      await client.query(`INSERT INTO "agent_approvals" VALUES ($1,$2,$3,$4,$5,$6,'submit_application','consumed',$7,$8,$9,$10,3,$11,$12,$12)`,
      [approvalId,userId,sessionId,turnId,applicationTaskId,jobId,toolCallId,constraintHash,title,body,expiresAt,decidedAt])
      const content = { waitKind:"approval",approvalId,toolCallId,action:"submit_application",title,body,
        impact:{ externalSubmission:true,jobId },scopeHash:constraintHash,receiptRevision:3,expiresAt:expiresAt.toISOString(),
        decision:"approved", respondedAt:decidedAt.toISOString(),responseAvailable:true }
      await client.query(`INSERT INTO "agent_items" ("id","sessionId","turnId","type","status","phase","revision","content","completedAt")
        VALUES ($1,$2,$3,'approval_request','completed','commentary',1,$4,NOW())`, [itemId,sessionId,turnId,content])
      await client.query(`INSERT INTO "agent_events" ("id","sessionId","turnId","itemId","taskId","sequence","type","actor","correlationId","causationId","idempotencyKey","payload")
        VALUES ($1,$2,$3,NULL,$4,3,'approval.requested','orchestrator',$5,NULL,$1,$6),
          ($7,$2,$3,$8,$4,4,'approval.resolved','user',$5,$8,$7,$9)`, [
        `approval:${approvalId}:requested`,sessionId,turnId,applicationTaskId,approvalId,{ approvalId,action:"submit_application",scopeHash:constraintHash,revision:3 },
        `resolved-${label}`,itemId,{ waitKind:"approval",waitId:approvalId,itemId,turnId,toolCallId,status:"approved",nextTurnRevision:5,answerAvailable:false },
      ])
      await client.query(`UPDATE "agent_sessions" SET "eventSequence"=4 WHERE "id"=$1`, [sessionId])
      await client.query(`INSERT INTO "agent_outbox" ("id","topic","aggregateId","idempotencyKey","payload") VALUES ($1,$2,$3,$4,$5)`,
      [receipt.id,receipt.topic,sessionId,receipt.idempotencyKey,receipt.payload])
    })
    receipts.set(turnId, receipt)
    return receipt
  }

  async function state(receipt: SettledFillResumeReceipt) {
    const { rows } = await pool.query(`SELECT turn."status",turn."leaseVersion",turn."leaseOwnerId",turn."leaseStartedAt",turn."leaseExpiresAt",
        turn."inputTokens",turn."outputTokens", root."status" AS "rootStatus",root."leaseOwner",root."attemptCount" AS "rootAttempt", outbox."publishedAt",outbox."attemptCount",
        (SELECT COUNT(*)::int FROM "agent_steps" WHERE "turnId"=$1) AS "steps",
        (SELECT COUNT(*)::int FROM "agent_events" WHERE "turnId"=$1 AND "type"='turn.completed') AS "terminals",
        (SELECT COUNT(*)::int FROM "agent_events" WHERE "turnId"=$1 AND "type" LIKE 'model.%') AS "models",
        (SELECT COUNT(*)::int FROM "agent_outbox" WHERE "aggregateId"=turn."sessionId" AND "topic"='agent.turn.dispatch') AS "dispatches"
      FROM "agent_turns" turn JOIN "sub_agent_tasks" root ON root."id"=turn."rootTaskId" JOIN "agent_outbox" outbox ON outbox."id"=$2
      WHERE turn."id"=$1`, [receipt.payload.fillTurnId,receipt.id])
    return rows[0]
  }

  it("serializes concurrent claims into one complete writer+ACK and verifies exact committed replay", async () => {
    const receipt = await seed("concurrent")
    const deliveries = await Promise.all([consumeSettledApprovedFillResume(pool, receipt), consumeSettledApprovedFillResume(pool, receipt)])
    expect(deliveries.map(value => value.kind).sort()).toEqual(["already_completed","completed"])
    expect(deliveries[0]).toMatchObject({ finalItemId: expect.any(String) })
    expect(Reflect.get(deliveries[0]!, "finalItemId")).toBe(Reflect.get(deliveries[1]!, "finalItemId"))
    expect(await state(receipt)).toMatchObject({ status:"completed",rootStatus:"completed",leaseVersion:5,leaseOwnerId:null,
      leaseStartedAt:null,leaseExpiresAt:null,leaseOwner:null,rootAttempt:1,steps:2,terminals:1,models:0,dispatches:0,
      inputTokens:2,outputTokens:3,publishedAt:expect.any(Date),attemptCount:1 })
    const changed = { ...receipt, payload: { ...receipt.payload, terminalEventId:"different-observation" } }
    await pool.query(`UPDATE "agent_outbox" SET "payload"=$2 WHERE "id"=$1`, [receipt.id,changed.payload])
    await expect(consumeSettledApprovedFillResume(pool, changed)).resolves.toEqual({ kind:"unavailable" })
    expect(await state(receipt)).toMatchObject({ steps:2,terminals:1,attemptCount:1 })
  })

  it.each(["ack-fail","writer-fail"])("rolls back both effects on %s using the real writer and ACK", async label => {
    const receipt = await seed(label)
    const prior = await state(receipt)
    await expect(consumeSettledApprovedFillResume(pool, receipt)).rejects.toThrow(label === "ack-fail"
      ? "settled_fill_resume_ack_unconfirmed" : "fixture terminal step failure")
    expect(await state(receipt)).toEqual(prior)
  })

  it("rolls back the actual rebind when the final strict proof no longer matches", async () => {
    const receipt = await seed("proof-changed"), prior = await state(receipt)
    await expect(consumeSettledApprovedFillResume(pool, receipt)).rejects.toThrow("settled_approved_fill_terminal_proof_invalid")
    expect(await state(receipt)).toEqual(prior)
  })

  it.each(["ordinary-wake", "stopped", "paused", "expired-before-consumption"])("leaves parked work untouched after %s", async label => {
    const receipt = await seed(label), { fillTurnId, sessionId } = receipt.payload
    if (label === "ordinary-wake") {
      await pool.query(`INSERT INTO "agent_outbox" ("id","topic","aggregateId","idempotencyKey","payload")
        VALUES ('fresh-ordinary-wake','agent.turn.wakeup',$1,'fresh-ordinary-wake',$2)`, [sessionId,{ turnId:fillTurnId }])
    } else if (label === "expired-before-consumption") {
      await pool.query(`UPDATE "agent_approvals" SET "consumedAt"="expiresAt" WHERE "id"=$1`, [receipt.payload.approvalId])
    } else {
      await pool.query(`INSERT INTO "agent_events" ("id","sessionId","turnId","sequence","type","actor","correlationId","payload")
        VALUES ($1,$2,$3,5,$4,'user',$3,'{}')`, [label,sessionId,fillTurnId,label === "stopped" ? "turn.interrupted" : "session.pause_requested"])
    }
    const prior = await state(receipt)
    await expect(consumeSettledApprovedFillResume(pool, receipt)).resolves.toEqual({ kind:"unavailable" })
    expect(await state(receipt)).toEqual(prior)
  })
})
