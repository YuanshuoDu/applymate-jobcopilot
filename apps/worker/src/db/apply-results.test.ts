import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ApplicationSubmitIdentity } from "../queue/application-submit-fence.js";

const RUN_INTEGRATION = process.env.RUN_INTEGRATION_TESTS === "1";
const identity: ApplicationSubmitIdentity = {
  applicationTaskId: "task-1",
  userId: "user-1",
  jobId: "job-1",
  sessionId: "session-1",
  fillTurnId: "turn-1",
  approvalId: "approval-1",
  constraintHash: "c".repeat(64),
};

async function loadMockedApplyResults() {
  vi.resetModules();
  const query = vi.fn().mockResolvedValue({ rows: [{ id: 19 }], rowCount: 1 });
  const release = vi.fn();
  const client = { query, release };
  const pool = { connect: vi.fn().mockResolvedValue(client), end: vi.fn() };
  vi.doMock("pg", () => ({ default: { Pool: vi.fn(() => pool) } }));
  return { module: await import("./apply-results.js"), query, release, pool, client };
}

afterEach(() => {
  vi.doUnmock("pg");
  vi.resetModules();
});

describe("apply-results exact-attempt writes", () => {
  it("rejects canonical submit results without a paired Task and Job transaction", async () => {
    const { module } = await loadMockedApplyResults();

    await expect(module.insertApplyResult({
      userId: "user-1", jobId: "job-1", flowUsed: "application.submit", status: "submitted",
    })).rejects.toThrow("Canonical submit results require a confirmed Task and Job outcome transaction.");
  });

  it("rejects submit results from the public writer even when an attempt identity is supplied", async () => {
    const { module, query, pool } = await loadMockedApplyResults();

    await expect(module.insertApplyResult({
      userId: "user-1", jobId: "job-1", flowUsed: null, status: "submitted",
      submissionIdentity: identity,
    })).rejects.toThrow("Canonical submit results require a confirmed Task and Job outcome transaction.");

    expect(pool.connect).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it("keeps fill-only result insertion behavior unchanged", async () => {
    const { module, query, pool, client } = await loadMockedApplyResults();

    await expect(module.insertApplyResult({
      userId: "user-1", jobId: "job-1", flowUsed: "greenhouse", status: "filled",
    })).resolves.toBe(19);

    expect(pool.connect).toHaveBeenCalledOnce();
    expect(client.release).toHaveBeenCalledOnce();
    expect(query).toHaveBeenCalledWith(expect.stringContaining("INSERT INTO apply_results"), [
      "user-1", "job-1", "unattended", null, "greenhouse", "filled", null, null,
    ]);
  });
});

describe.runIf(RUN_INTEGRATION)("apply-results (integration — real Postgres)", () => {
  beforeAll(async () => {
    const { ensureApplyResultsTable } = await import("./apply-results.js");
    await ensureApplyResultsTable();
  });

  afterAll(async () => {
    const { closePool } = await import("./apply-results.js");
    await closePool();
  });

  it("inserts an apply result and returns an id", async () => {
    const { insertApplyResult } = await import("./apply-results.js");
    const id = await insertApplyResult({
      userId: `test-${Date.now()}`,
      jobId: "job-integration-1",
      status: "dry-run",
      durationMs: 250,
    });
    expect(id).toBeGreaterThan(0);
  });

  it("inserts a failed result with error message", async () => {
    const { insertApplyResult } = await import("./apply-results.js");
    const id = await insertApplyResult({
      userId: `test-${Date.now()}`,
      jobId: "job-integration-2",
      status: "failed",
      error: "Connection timeout",
      durationMs: 5000,
    });
    expect(id).toBeGreaterThan(0);
  });
});
