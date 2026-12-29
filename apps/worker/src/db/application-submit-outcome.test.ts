import type { Pool, PoolClient } from "pg";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApplicationSubmitIdentity } from "../queue/application-submit-fence.js";

const withExactAttemptFence = vi.hoisted(() => vi.fn());
const appendFencedSubmitAudit = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const acquireSourceMaterialFence = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("@jobcopilot/shared", () => ({ redactSensitiveText: (value: string) => value }));
vi.mock("../queue/application-submit-fence.js", () => ({ withExactAttemptFence, appendFencedSubmitAudit }));
vi.mock("./source-material-fence.js", () => ({ acquireSourceMaterialFence }));

import { persistApplicationSubmitOutcome } from "./application-submit-outcome.js";

const identity: ApplicationSubmitIdentity = {
  applicationTaskId: "task-1", userId: "user-1", jobId: "job-1", sessionId: "session-1",
  fillTurnId: "turn-1", approvalId: "approval-1", constraintHash: "a".repeat(64),
};
const input = {
  identity, status: "submitted" as const, checkpoint: "submission_verified", error: null,
  phase: "finish_apply_job_state",
  job: { status: "applied", workflowState: "submitted", applied: true, expectedStatuses: ["saved"], expectedWorkflowStates: ["submitting"] },
};
const inputWithResult = {
  ...input,
  applyResult: { status: "submitted", mode: "unattended", atsType: "greenhouse", flowUsed: "application.submit", error: null, durationMs: 42 },
};

function poolWith(...responses: Array<{ rowCount?: number | null; rows?: unknown[] }>) {
  const query = vi.fn(async (sql: string, _values?: unknown[]) => {
    if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql) || sql.includes("set_config")) return { rows: [], rowCount: 1 };
    return responses.shift() ?? { rowCount: 0, rows: [] };
  });
  const release = vi.fn();
  const client = { query, release };
  const connect = vi.fn().mockResolvedValue(client);
  return { pool: { connect } as unknown as Pool, client, query, release };
}

beforeEach(() => {
  withExactAttemptFence.mockReset().mockImplementation(async (
    _client: PoolClient, _identity: ApplicationSubmitIdentity, write: () => Promise<unknown>,
  ) => ({ kind: "current", value: await write() }));
  appendFencedSubmitAudit.mockClear();
  acquireSourceMaterialFence.mockReset().mockResolvedValue(undefined);
});

describe("persistApplicationSubmitOutcome", () => {
  it("writes Task, event, Session, and Job under the same ordered source and attempt fences", async () => {
    const order: string[] = [];
    const { pool, client, query, release } = poolWith(
      { rowCount: 1, rows: [{ sessionId: identity.sessionId }] },
      { rowCount: 1, rows: [] },
      { rowCount: 1, rows: [{ status: "submitted" }] },
      { rowCount: 1, rows: [] },
      { rowCount: 1, rows: [{ id: identity.jobId }] },
    );
    acquireSourceMaterialFence.mockImplementationOnce(async (fencedClient: PoolClient, userIds: readonly string[]) => {
      expect(fencedClient).toBe(client);
      expect(userIds).toEqual([identity.userId]);
      order.push("source-fence");
    });
    withExactAttemptFence.mockImplementationOnce(async (
      fencedClient: PoolClient, attempt: ApplicationSubmitIdentity, write: () => Promise<unknown>,
    ) => {
      expect(fencedClient).toBe(client);
      expect(attempt).toEqual(identity);
      order.push("attempt-fence");
      return { kind: "current", value: await write() };
    });
    query.mockImplementation(async (sql: string, values?: unknown[]) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK" || sql.includes("set_config")) return { rowCount: 1, rows: [] };
      if (sql.includes("UPDATE application_tasks SET status")) order.push("task-write");
      if (sql.includes("INSERT INTO application_task_events")) order.push("task-event");
      if (sql.includes("UPDATE agent_sessions")) order.push("session-write");
      if (sql.includes('UPDATE "Job" SET status')) order.push("job-write");
      if (sql.includes("INSERT INTO apply_results")) order.push("apply-result-write");
      return values && sql.includes('UPDATE "Job" SET status') ? { rowCount: 1, rows: [{ id: identity.jobId }] }
        : sql.includes("UPDATE application_tasks SET status") ? { rowCount: 1, rows: [{ sessionId: identity.sessionId }] }
        : sql.includes('SELECT status FROM application_tasks') ? { rowCount: 1, rows: [{ status: "submitted" }] }
        : sql.includes("INSERT INTO apply_results") ? { rowCount: 1, rows: [{ id: 19 }] }
        : { rowCount: 1, rows: [] };
    });

    await expect(persistApplicationSubmitOutcome(pool, inputWithResult)).resolves.toBe("current");

    expect(order).toEqual(["source-fence", "attempt-fence", "task-write", "task-event", "session-write", "job-write", "apply-result-write"]);
    expect(acquireSourceMaterialFence).toHaveBeenCalledOnce();
    expect(withExactAttemptFence).toHaveBeenCalledOnce();
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('"appliedAt" = CASE WHEN $3 AND "appliedAt" IS NULL THEN NOW()'),
      ["applied", "submitted", true, identity.jobId, identity.userId, ["submitting"], ["saved"]],
    );
    expect(query).toHaveBeenCalledWith(expect.stringContaining("INSERT INTO apply_results"), [
      identity.userId, identity.jobId, "unattended", "greenhouse", "application.submit", "submitted", null, 42,
    ]);
    expect(query).toHaveBeenCalledWith("COMMIT");
    expect(release).toHaveBeenCalledOnce();
  });

  it("confirms an exact replay without another event, Session write, or applied timestamp", async () => {
    const { pool, query } = poolWith(
      { rowCount: 0, rows: [] },
      { rowCount: 1, rows: [{ status: "submitted", checkpoint: "submission_verified", error: null }] },
      { rowCount: 0, rows: [] },
      { rowCount: 1, rows: [{ id: identity.jobId, userId: identity.userId, status: "applied", workflowState: "submitted", appliedAt: new Date("2026-01-01T00:00:00Z") }] },
    );

    await expect(persistApplicationSubmitOutcome(pool, inputWithResult)).resolves.toBe("already_current");

    expect(query).toHaveBeenCalledTimes(7);
    expect(query.mock.calls.some(([sql]) => String(sql).includes("INSERT INTO application_task_events"))).toBe(false);
    expect(query.mock.calls.some(([sql]) => String(sql).includes("UPDATE agent_sessions"))).toBe(false);
    expect(query.mock.calls.some(([sql]) => String(sql).includes("INSERT INTO apply_results"))).toBe(false);
    const jobWrite = String(query.mock.calls[4]?.[0]);
    expect(jobWrite).toContain('"appliedAt" = CASE WHEN $3 AND "appliedAt" IS NULL THEN NOW()');
    expect(jobWrite).toContain('status IS DISTINCT FROM $1::"JobStatus" OR "workflowState" IS DISTINCT FROM $2::"JobWorkflowState" OR ($3 AND "appliedAt" IS NULL)');
    expect(jobWrite).toContain('status = $1::"JobStatus", "workflowState" = $2::"JobWorkflowState"');
    expect(query.mock.calls[4]?.[1]).toEqual(["applied", "submitted", true, identity.jobId, identity.userId, ["submitting"], ["saved"]]);
    expect(query.mock.calls[5]?.[1]).toEqual([identity.jobId, identity.userId]);
  });

  it("rejects a changed Job status even when its workflow state still looks current", async () => {
    const { pool, query } = poolWith(
      { rowCount: 1, rows: [{ sessionId: identity.sessionId }] },
      { rowCount: 1, rows: [] },
      { rowCount: 1, rows: [{ status: "submitted" }] },
      { rowCount: 1, rows: [] },
      { rowCount: 0, rows: [] },
      { rowCount: 1, rows: [{ id: identity.jobId, userId: identity.userId, status: "archived", workflowState: "submitting", appliedAt: null }] },
    );

    await expect(persistApplicationSubmitOutcome(pool, input)).resolves.toBe("unconfirmed");

    expect(query.mock.calls.some(([sql]) => String(sql).includes("status::text = ANY($7::text[])"))).toBe(true);
    expect(query).toHaveBeenCalledWith("ROLLBACK");
    expect(query).not.toHaveBeenCalledWith("COMMIT");
  });

  it("does not accept an updated Task row returned for another Session", async () => {
    const { pool, query } = poolWith({ rowCount: 1, rows: [{ sessionId: "another-session" }] });

    await expect(persistApplicationSubmitOutcome(pool, input)).resolves.toBe("unconfirmed");

    expect(query).toHaveBeenCalledWith("ROLLBACK");
    expect(query).not.toHaveBeenCalledWith("COMMIT");
    expect(query.mock.calls.some(([sql]) => String(sql).includes("INSERT INTO application_task_events"))).toBe(false);
    expect(query.mock.calls.some(([sql]) => String(sql).includes('UPDATE "Job" SET status'))).toBe(false);
  });

  it("does not accept a Job write receipt for another Job id", async () => {
    const { pool, query } = poolWith(
      { rowCount: 1, rows: [{ sessionId: identity.sessionId }] },
      { rowCount: 1, rows: [] },
      { rowCount: 1, rows: [{ status: "submitted" }] },
      { rowCount: 1, rows: [] },
      { rowCount: 1, rows: [{ id: "another-job" }] },
    );

    await expect(persistApplicationSubmitOutcome(pool, input)).resolves.toBe("unconfirmed");

    expect(query).toHaveBeenCalledWith("ROLLBACK");
    expect(query).not.toHaveBeenCalledWith("COMMIT");
  });

  it("does not write a Job when the exact Task postcondition is unconfirmed", async () => {
    const { pool, query } = poolWith(
      { rowCount: 0, rows: [] },
      { rowCount: 1, rows: [{ status: "waiting_for_user", checkpoint: "submission_uncertain", error: "uncertain" }] },
    );

    await expect(persistApplicationSubmitOutcome(pool, input)).resolves.toBe("unconfirmed");

    expect(query.mock.calls.some(([sql]) => String(sql).includes('UPDATE "Job" SET status'))).toBe(false);
    expect(query.mock.calls.some(([sql]) => String(sql).includes("INSERT INTO application_task_events"))).toBe(false);
  });

  it("rolls back a newly written Task when its Job state is not the expected successor", async () => {
    const { pool, query, release } = poolWith(
      { rowCount: 1, rows: [{ sessionId: identity.sessionId }] },
      { rowCount: 1, rows: [] },
      { rowCount: 1, rows: [{ status: "submitted" }] },
      { rowCount: 1, rows: [] },
      { rowCount: 0, rows: [] },
      { rowCount: 1, rows: [{ id: identity.jobId, userId: identity.userId, status: "saved", workflowState: "ready_to_apply", appliedAt: null }] },
    );

    await expect(persistApplicationSubmitOutcome(pool, input)).resolves.toBe("unconfirmed");

    expect(query).toHaveBeenCalledWith("ROLLBACK");
    expect(query).not.toHaveBeenCalledWith("COMMIT");
    expect(release).toHaveBeenCalledOnce();
  });

  it("does not add a public result when only the Job advances after the Task is already current", async () => {
    const { pool, query } = poolWith(
      { rowCount: 0, rows: [] },
      { rowCount: 1, rows: [{ status: "submitted", checkpoint: "submission_verified", error: null }] },
      { rowCount: 1, rows: [{ id: identity.jobId }] },
    );

    await expect(persistApplicationSubmitOutcome(pool, inputWithResult)).resolves.toBe("already_current");

    expect(query.mock.calls.some(([sql]) => String(sql).includes('UPDATE "Job" SET status'))).toBe(true);
    expect(query.mock.calls.some(([sql]) => String(sql).includes("INSERT INTO apply_results"))).toBe(false);
    expect(query.mock.calls.some(([sql]) => String(sql).includes("INSERT INTO application_task_events"))).toBe(false);
  });

  it("rolls back Task and Job when the result insert has no exact receipt", async () => {
    const { pool, query } = poolWith(
      { rowCount: 1, rows: [{ sessionId: identity.sessionId }] },
      { rowCount: 1, rows: [] },
      { rowCount: 1, rows: [{ status: "submitted" }] },
      { rowCount: 1, rows: [] },
      { rowCount: 1, rows: [{ id: identity.jobId }] },
      { rowCount: 0, rows: [] },
    );

    await expect(persistApplicationSubmitOutcome(pool, inputWithResult)).resolves.toBe("unconfirmed");

    expect(query).toHaveBeenCalledWith("ROLLBACK");
    expect(query).not.toHaveBeenCalledWith("COMMIT");
    expect(query.mock.calls.some(([sql]) => String(sql).includes("INSERT INTO apply_results"))).toBe(true);
  });

  it("does not treat a superseded exact attempt as an application result", async () => {
    const { pool, query } = poolWith();
    withExactAttemptFence.mockResolvedValueOnce({ kind: "superseded" });

    await expect(persistApplicationSubmitOutcome(pool, input)).resolves.toBe("superseded");

    expect(query.mock.calls.some(([sql]) => String(sql).includes("UPDATE application_tasks"))).toBe(false);
    expect(query.mock.calls.some(([sql]) => String(sql).includes('UPDATE "Job"'))).toBe(false);
    expect(appendFencedSubmitAudit).toHaveBeenCalledOnce();
  });
});
