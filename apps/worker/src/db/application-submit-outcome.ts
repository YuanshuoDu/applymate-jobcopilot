import type { Pool, PoolClient } from "pg";
import { redactSensitiveText } from "@jobcopilot/shared";
import type { ApplicationSubmitIdentity } from "../queue/application-submit-fence.js";
import type { InsertApplyResult } from "./apply-results.js";
import {
  withExactSubmissionClientWrite,
  withExactSubmissionSourceWrite,
  withExactSubmissionWrite,
} from "./submission-guard.js";

export type ApplicationTaskFinishResult = "current" | "already_current" | "superseded" | "unconfirmed";
export type ApplicationSubmitTaskStatus = "submitted" | "failed" | "waiting_for_user" | "waiting_for_authorization";
export type ApplicationSubmitJobTarget = {
  readonly status: string;
  readonly workflowState: string;
  readonly applied?: boolean;
  readonly expectedStatuses: readonly string[];
  readonly expectedWorkflowStates: readonly string[];
};
export type ApplicationSubmitResultDraft = Omit<InsertApplyResult, "userId" | "jobId" | "submissionIdentity">;
export type ApplicationSubmitOutcomeInput = {
  readonly identity: ApplicationSubmitIdentity;
  readonly status: ApplicationSubmitTaskStatus;
  readonly checkpoint: string;
  readonly error: string | null;
  readonly job?: ApplicationSubmitJobTarget;
  readonly applyResult?: ApplicationSubmitResultDraft;
  readonly phase?: string;
};

/** Persists one Task outcome, optionally paired with its Job projection in the same source-fenced transaction. */
export async function persistApplicationSubmitOutcome(
  pool: Pool, input: ApplicationSubmitOutcomeInput,
): Promise<ApplicationTaskFinishResult> {
  if (input.applyResult && !input.job) throw new Error("An application submit result requires a paired Job outcome.");
  const write = (client: PoolClient) => writeOutcome(client, input);
  try {
    if (!input.job) return unwrap(await withExactSubmissionWrite(pool, input.identity, "finish_application_task", write));
    return unwrap(await withExactSubmissionSourceWrite(pool, input.identity, input.phase ?? "finish_application_submit_outcome", write));
  } catch (error: unknown) {
    if (error instanceof UnconfirmedSubmitOutcomeError) return "unconfirmed";
    throw error;
  }
}

/** Uses the caller's client and transaction; it never begins, commits, or reconnects. */
export async function persistApplicationSubmitTaskWithClient(
  client: PoolClient, input: Omit<ApplicationSubmitOutcomeInput, "job" | "applyResult" | "phase">,
): Promise<ApplicationTaskFinishResult> {
  return unwrap(await withExactSubmissionClientWrite(client, input.identity, "finish_application_task", () => writeTaskOutcome(client, input)));
}

function unwrap<T>(result: { readonly kind: "current"; readonly value: T } | { readonly kind: "superseded" }): T | "superseded" {
  return result.kind === "superseded" ? result.kind : result.value;
}

async function writeOutcome(client: PoolClient, input: ApplicationSubmitOutcomeInput): Promise<ApplicationTaskFinishResult> {
  const task = await writeTaskOutcome(client, input);
  if (task === "unconfirmed" || !input.job) return task;
  const job = await writeJobTarget(client, input.identity, input.job);
  if (job === "unconfirmed" && task === "current") throw new UnconfirmedSubmitOutcomeError();
  if (job === "unconfirmed" || task === "already_current") return job === "unconfirmed" ? job : task;
  if (task === "current" && input.applyResult) await insertApplyResult(client, input.identity, input.applyResult);
  return task;
}

/** Private submit writer: it is reachable only after the exact Task and Job are confirmed in this transaction. */
async function insertApplyResult(
  client: PoolClient, identity: ApplicationSubmitIdentity, result: ApplicationSubmitResultDraft,
): Promise<void> {
  const inserted = await client.query<{ id: number }>(
    `INSERT INTO apply_results (user_id, job_id, mode, ats_type, flow_used, status, error, duration_ms)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [identity.userId, identity.jobId, result.mode ?? "unattended", result.atsType ?? null,
      result.flowUsed ?? null, result.status, result.error ?? null, result.durationMs ?? null],
  );
  if (inserted.rowCount !== 1 || inserted.rows.length !== 1 || !Number.isSafeInteger(inserted.rows[0]?.id) || inserted.rows[0]!.id <= 0) {
    throw new UnconfirmedSubmitOutcomeError();
  }
}

async function writeTaskOutcome(client: PoolClient, input: ApplicationSubmitOutcomeInput): Promise<ApplicationTaskFinishResult> {
  const { identity, status, checkpoint, error } = input;
  const result = await client.query<{ sessionId: string | null }>(
    `UPDATE application_tasks SET status = $2, "checkpoint" = $3, error = $4,
       "completedAt" = CASE WHEN $2 IN ('submitted', 'failed') THEN NOW() ELSE NULL END, "updatedAt" = NOW()
     WHERE id = $1 AND "userId" = $5 AND "jobId" = $6 AND "sessionId" = $7 AND "fillTurnId" = $8 AND (
       status NOT IN ('cancelled', 'submitted') OR (status = 'cancelled' AND "checkpoint" = 'turn_stopped_before_submit'
         AND $2 = 'waiting_for_user' AND $3 = 'submission_uncertain'))
       AND NOT ("checkpoint" IN ('submission_uncertain', 'admin_review') AND $2 <> 'submitted')
       AND NOT ("checkpoint" = 'submission_request_started' AND NOT ($2 = 'submitted'
         OR ($2 = 'waiting_for_user' AND $3 = 'submission_uncertain')))
       AND (status IS DISTINCT FROM $2 OR "checkpoint" IS DISTINCT FROM $3 OR error IS DISTINCT FROM $4)
     RETURNING "sessionId"`,
    [identity.applicationTaskId, status, checkpoint, error, identity.userId, identity.jobId, identity.sessionId, identity.fillTurnId],
  );
  if (result.rowCount === 1 && result.rows.length !== 1) throw new UnconfirmedSubmitOutcomeError();
  if (result.rowCount === 1 && result.rows[0]?.sessionId !== identity.sessionId) throw new UnconfirmedSubmitOutcomeError();
  if (result.rowCount !== 1) {
    if (result.rowCount !== 0 || result.rows.length !== 0) throw new Error("Application submit Task write returned an ambiguous row count.");
    const current = await client.query<{ status: string; checkpoint: string; error: string | null }>(
      `SELECT status, "checkpoint", error FROM application_tasks
       WHERE id = $1 AND "userId" = $2 AND "jobId" = $3 AND "sessionId" = $4 AND "fillTurnId" = $5 FOR UPDATE`,
      [identity.applicationTaskId, identity.userId, identity.jobId, identity.sessionId, identity.fillTurnId],
    );
    const row = current.rows[0];
    if (current.rowCount !== 1 || current.rows.length !== 1 || row?.status !== status || row.checkpoint !== checkpoint || row.error !== error) {
      return "unconfirmed";
    }
    return "already_current";
  }
  await client.query(
    `INSERT INTO application_task_events (id, "taskId", type, actor, body, "createdAt")
     VALUES ('evt_' || md5(random()::text || clock_timestamp()::text), $1, $2, 'worker', $3, NOW())`,
    [identity.applicationTaskId, status, redactSensitiveText(error ?? checkpoint)],
  );
  const sessionId = result.rows[0]?.sessionId;
  if (sessionId) await refreshSessionStatus(client, sessionId);
  return "current";
}

async function writeJobTarget(
  client: PoolClient, identity: ApplicationSubmitIdentity, target: ApplicationSubmitJobTarget,
): Promise<"current" | "already_current" | "unconfirmed"> {
  const write = await client.query<{ id: string }>(
    `UPDATE "Job" SET status = $1::"JobStatus", "workflowState" = $2::"JobWorkflowState",
       "appliedAt" = CASE WHEN $3 AND "appliedAt" IS NULL THEN NOW() ELSE "appliedAt" END, "updatedAt" = NOW()
     WHERE id = $4 AND "userId" = $5 AND "workflowState"::text = ANY($6::text[]) AND status::text = ANY($7::text[])
       AND (status IS DISTINCT FROM $1::"JobStatus" OR "workflowState" IS DISTINCT FROM $2::"JobWorkflowState" OR ($3 AND "appliedAt" IS NULL))
     RETURNING id`,
    [target.status, target.workflowState, target.applied === true, identity.jobId, identity.userId, target.expectedWorkflowStates, target.expectedStatuses],
  );
  if (write.rowCount === 1) {
    if (write.rows.length !== 1 || write.rows[0]?.id !== identity.jobId) throw new UnconfirmedSubmitOutcomeError();
    return "current";
  }
  if (write.rowCount !== 0 || write.rows.length !== 0) throw new Error("Application submit Job write returned an ambiguous row count.");
  const current = await client.query<{ id: string; userId: string; status: string; workflowState: string; appliedAt: Date | string | null }>(
    `SELECT id, "userId", status::text AS status, "workflowState"::text AS "workflowState", "appliedAt" FROM "Job"
     WHERE id = $1 AND "userId" = $2 FOR UPDATE`,
    [identity.jobId, identity.userId],
  );
  const row = current.rows[0];
  return current.rowCount === 1 && current.rows.length === 1 && row?.id === identity.jobId && row.userId === identity.userId
    && row.status === target.status
    && row.workflowState === target.workflowState && (target.applied !== true || row.appliedAt !== null)
    ? "already_current" : "unconfirmed";
}

async function refreshSessionStatus(client: PoolClient, sessionId: string): Promise<void> {
  const result = await client.query<{ status: string }>(`SELECT status FROM application_tasks WHERE "sessionId" = $1`, [sessionId]);
  const statuses = result.rows.map(row => row.status);
  const status = statuses.includes("filling") ? "running"
    : statuses.some(value => value === "waiting_for_user" || value === "waiting_for_authorization") ? "waiting_for_user" : "completed";
  await client.query(
    `UPDATE agent_sessions SET status = $2, "completedAt" = CASE WHEN $2 = 'completed' THEN NOW() ELSE NULL END, "updatedAt" = NOW()
      WHERE id = $1 AND status NOT IN ('aborted', 'archived', 'completed', 'failed')`,
    [sessionId, status],
  );
}

class UnconfirmedSubmitOutcomeError extends Error {}
