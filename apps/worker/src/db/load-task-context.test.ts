import { beforeEach, describe, it, expect, vi } from "vitest";
import { loadTaskContext } from "./load-task-context.js";
import type { Pool, QueryResult } from "pg";
import { callLlm, loadWorkerAiConfig } from "@jobcopilot/shared";
import { generateResumePdf } from "./resume-pdf.js";
import { tailorResumeKeywords } from "./tailor-resume.js";
import { lockApplicationSubmitFence } from "../queue/application-submit-fence.js";
import { createPgApprovalStore } from "../runtime/approval/pg-store.js";
import { acquireSourceMaterialFence } from "./source-material-fence.js";
import { readReviewedApplicationSubmitMaterial, readReviewedApplicationSubmitSelection } from "./reviewed-application-submit-material.js";

vi.mock("@jobcopilot/shared", async original => ({
  ...await original<typeof import("@jobcopilot/shared")>(),
  callLlm: vi.fn(),
  loadWorkerAiConfig: vi.fn(),
}));
vi.mock("./resume-pdf.js", () => ({ generateResumePdf: vi.fn() }));
vi.mock("../queue/application-submit-fence.js", async original => ({
  ...await original<typeof import("../queue/application-submit-fence.js")>(), lockApplicationSubmitFence: vi.fn(),
}));
vi.mock("../runtime/approval/pg-store.js", async original => ({
  ...await original<typeof import("../runtime/approval/pg-store.js")>(), createPgApprovalStore: vi.fn(),
}));
vi.mock("./source-material-fence.js", async original => ({
  ...await original<typeof import("./source-material-fence.js")>(), acquireSourceMaterialFence: vi.fn(),
}));
vi.mock("./reviewed-application-submit-material.js", async original => ({
  ...await original<typeof import("./reviewed-application-submit-material.js")>(),
  readReviewedApplicationSubmitMaterial: vi.fn(), readReviewedApplicationSubmitSelection: vi.fn(),
}));

function mockPool(userRow: Record<string, unknown> | null, jobRow: Record<string, unknown> | null): Pool {
  return {
    query: async (sql: string, params: unknown[]) => {
      const sqlStr = String(sql);
      if (sqlStr.includes('"User"')) {
        return { rows: userRow ? [userRow] : [] } as unknown as QueryResult;
      }
      if (sqlStr.includes('"Job"')) {
        return { rows: jobRow ? [jobRow] : [] } as unknown as QueryResult;
      }
      return { rows: [] } as unknown as QueryResult;
    },
  } as unknown as Pool;
}

describe("loadTaskContext", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(generateResumePdf).mockResolvedValue("/tmp/bound-resume.pdf");
  });
  it("happy path: returns correct persona (base + learned merged)", async () => {
    const pool = mockPool(
      {
        accountStatus: "active",
        name: "Jean Dupont",
        email: "jean@example.com",
        phone: "+33 6 12 34 56 78",
        location: "Paris",
        linkedin: "https://linkedin.com/in/jeandupont",
        personaFields: [
          { key: "workAuthorization", value: "EU Citizen" },
          { key: "noticePeriod", value: "1 month" },
        ],
      },
      {
        role: "Senior Software Engineer",
        company: "Booking.com",
        keywords: "TypeScript, React, Node.js",
        url: "https://boards.greenhouse.io/booking/jobs/12345",
        coverLetter: "Dear Hiring Manager...",
      }
    );

    const ctx = await loadTaskContext(pool, "user-1", "job-1", "https://fallback.com");

    expect(ctx.persona.fullName).toBe("Jean Dupont");
    expect(ctx.persona.email).toBe("jean@example.com");
    expect(ctx.persona.workAuthorization).toBe("EU Citizen");
    expect(ctx.persona.noticePeriod).toBe("1 month");
    expect(ctx.jobTitle).toBe("Senior Software Engineer");
    expect(ctx.jobCompany).toBe("Booking.com");
    expect(ctx.jobKeywords).toBe("TypeScript, React, Node.js");
    expect(ctx.applyUrl).toBe("https://boards.greenhouse.io/booking/jobs/12345");
    expect(ctx.coverLetterText).toBe("Dear Hiring Manager...");
  });

  it("missing job: throws with job ID in message", async () => {
    const pool = mockPool({ accountStatus: "active", name: "Jean" }, null);
    await expect(
      loadTaskContext(pool, "user-1", "job-missing", "https://fallback.com")
    ).rejects.toThrow(/job-missing/);
  });

  it("empty personaFields (null): base fields still present", async () => {
    const pool = mockPool(
      { accountStatus: "active", name: "Jean", email: "jean@test.com", phone: null, location: null, linkedin: null, personaFields: null },
      { role: "Engineer", company: "Corp", keywords: null, url: null, coverLetter: null }
    );

    const ctx = await loadTaskContext(pool, "user-1", "job-1", "https://fallback.com");

    expect(ctx.persona.fullName).toBe("Jean");
    expect(ctx.persona.email).toBe("jean@test.com");
    expect(ctx.persona.phone).toBe("");
    expect(ctx.persona.location).toBe("");
    expect(ctx.jobTitle).toBe("Engineer");
    expect(ctx.jobCompany).toBe("Corp");
    expect(ctx.applyUrl).toBe("https://fallback.com");  // falls back
    expect(ctx.coverLetterText).toBeNull();
  });

  it("personaFields with entries: learned fields merged on top of base", async () => {
    const pool = mockPool(
      {
        accountStatus: "active",
        name: "Jane",
        email: "jane@test.com",
        personaFields: [
          { key: "workAuthorization", value: "Visa required" },
          { key: "", value: "ignored" },           // empty key → skipped
          { key: "emptyVal", value: "" },           // empty value → skipped
          { key: "salary", value: "€80k" },
        ],
      },
      { role: "Dev", company: "Inc", keywords: "", url: "https://job.com", coverLetter: null }
    );

    const ctx = await loadTaskContext(pool, "user-1", "job-1", "");

    expect(ctx.persona.fullName).toBe("Jane");
    expect(ctx.persona.workAuthorization).toBe("Visa required");
    expect(ctx.persona.salary).toBe("€80k");
    // Empty key/value should NOT appear
    expect(ctx.persona[""]).toBeUndefined();
    expect(ctx.persona.emptyVal).toBeUndefined();
  });

  it("preserves the default resume and saved letter for ordinary contexts", async () => {
    const defaultResume = { name: "Ordinary candidate", skills: ["TypeScript"] };
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('"User"')) return { rows: [{ accountStatus: "active", email: "ordinary@example.invalid" }] };
      if (sql.includes('"Job"')) return { rows: [{ coverLetter: "Existing ordinary letter", keywords: "SQL" }] };
      if (sql.includes('"Resume"')) return { rows: [{ content: defaultResume }] };
      return { rows: [{ confirmedAnswers: { notice: "Two weeks" } }] };
    });
    const pool = { query } as unknown as Pool;
    const context = await loadTaskContext(pool, "ordinary-user", "ordinary-job", "https://example.invalid", "ordinary-task");
    expect(query).toHaveBeenCalledWith(expect.stringContaining('"isDefault" = true'), ["ordinary-user"]);
    expect(generateResumePdf).toHaveBeenCalledWith("ordinary-user", tailorResumeKeywords(defaultResume, "SQL"));
    expect(context).toMatchObject({ coverLetterText: "Existing ordinary letter", confirmedAnswers: { notice: "Two weeks" } });
  });
});

const reviewed = { userId: "owner", sessionId: "session", jobId: "job", fillTurnId: "fill", applicationTaskId: "task",
  approvalId: "approval", constraintHash: "a".repeat(64) };
const resumeContent = { name: "Bound reviewed candidate", skills: ["TypeScript"] };
const reviewedJob = {
  id: "job", role: "Engineer", company: "Synthetic company", keywords: "SQL," + "x".repeat(8_000),
  url: "https://example.invalid/current", location: null, status: "saved", score: null, source: "synthetic", salary: null, description: null,
};
const reviewedBaseResume = {
  id: "resume", name: "Bound reviewed candidate", kind: "base", origin: "manual", isDefault: true, content: resumeContent,
  createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z",
};
const reviewedSnapshot = { job: reviewedJob, baseResume: reviewedBaseResume };
type ReviewedSnapshot = {
  job: Omit<typeof reviewedJob, "url" | "keywords"> & { url: string | null; keywords: string | null };
  baseResume: Omit<typeof reviewedBaseResume, "content"> & { content: unknown };
};
const reviewedUser = {
  name: "Candidate", email: "candidate@example.invalid", accountStatus: "active",
  personaFields: [{ key: "coverLetter", value: "Legacy learned wording" }, { key: "notice", value: "Two weeks" }],
};
const reviewedTask = { confirmedAnswers: { eligibility: "Confirmed", "": "ignored", blank: " ", invented: true } };
const freshApproval = {
  id: "approval", status: "approved", consumedAt: null, payload: { opaque: true },
  scope: { resourceHash: "a".repeat(64), materialHash: "b".repeat(64), answersHash: "c".repeat(64) },
};
type ApprovalFixture = Omit<typeof freshApproval, "consumedAt" | "payload"> & { consumedAt: Date | null; payload: unknown };

function reviewedPool(options: {
  users?: readonly Record<string, unknown>[]; tasks?: readonly Record<string, unknown>[];
  resumeSource?: ReviewedSnapshot | null;
  fence?: "current" | "superseded"; approval?: ApprovalFixture | null; inspectionError?: Error;
  selection?: { kind: string; sourceTurnId?: string };
} = {}) {
  const query = vi.fn(async (sql: string, values?: unknown[]) => {
    if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql) || sql.includes("set_config")) return { rows: [] };
    if (sql.includes('FROM "User"')) return { rows: options.users ?? [reviewedUser] };
    if (sql.includes('FROM "application_tasks"')) return { rows: options.tasks ?? [reviewedTask] };
    return { rows: [] };
  });
  const release = vi.fn();
  const pool = { query: vi.fn(), connect: vi.fn(async () => ({ query, release })) };
  vi.mocked(acquireSourceMaterialFence).mockResolvedValue(undefined);
  vi.mocked(lockApplicationSubmitFence).mockResolvedValue(options.fence ?? "current");
  vi.mocked(readReviewedApplicationSubmitSelection).mockResolvedValue(
    (options.selection ?? { kind: "selected", sourceTurnId: "source-turn" }) as never,
  );
  const inspect = vi.fn().mockImplementation(() => options.inspectionError
    ? Promise.reject(options.inspectionError)
    : Promise.resolve(options.approval === undefined ? freshApproval : options.approval));
  vi.mocked(createPgApprovalStore).mockReturnValue({ inspectSubmissionInTransaction: inspect } as never);
  vi.mocked(readReviewedApplicationSubmitMaterial).mockResolvedValue(options.resumeSource === null
    ? { artifactHash: "a".repeat(64), reviewedCoverLetter: "Approved private letter." }
    : {
      artifactHash: "a".repeat(64), reviewedCoverLetter: "Approved private letter.",
      resumeSource: options.resumeSource ?? reviewedSnapshot,
    });
  return { pool, query, release, client: pool as unknown as Pool, inspect };
}

describe("reviewed submit task context", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(generateResumePdf).mockResolvedValue("/tmp/bound-resume.pdf");
  });

  it("generates the PDF from the exact digest-bound source snapshot for an approved unconsumed receipt", async () => {
    const db = reviewedPool();
    const context = await loadTaskContext(db.client, "owner", "job", "https://example.invalid/stale", "task", reviewed);
    expect(db.query).toHaveBeenCalledWith("SELECT set_config($1, $2, true)", ["app.user_id", "owner"]);
    expect(acquireSourceMaterialFence).toHaveBeenCalledExactlyOnceWith(expect.anything(), ["owner"]);
    expect(lockApplicationSubmitFence).toHaveBeenCalledExactlyOnceWith(expect.anything(), reviewed);
    expect(readReviewedApplicationSubmitSelection).toHaveBeenCalledExactlyOnceWith(expect.anything(), reviewed);
    expect(db.inspect).toHaveBeenCalledExactlyOnceWith(expect.anything(), "approval", reviewed);
    expect(readReviewedApplicationSubmitMaterial).toHaveBeenCalledExactlyOnceWith({
      client: expect.anything(), identity: reviewed, sourceTurnId: "source-turn",
      approval: { ...freshApproval.scope, payload: freshApproval.payload }, currentSource: true, includeResumeSource: true,
    });
    expect(vi.mocked(acquireSourceMaterialFence).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(lockApplicationSubmitFence).mock.invocationCallOrder[0]!);
    expect(vi.mocked(lockApplicationSubmitFence).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(readReviewedApplicationSubmitSelection).mock.invocationCallOrder[0]!);
    expect(vi.mocked(readReviewedApplicationSubmitSelection).mock.invocationCallOrder[0]).toBeLessThan(db.inspect.mock.invocationCallOrder[0]!);
    expect(db.query.mock.calls.some(([sql]) => /FROM "(?:Job|Resume)"/.test(sql))).toBe(false);
    const keywords = reviewedJob.keywords.slice(0, 8_000);
    expect(generateResumePdf).toHaveBeenCalledExactlyOnceWith("owner", tailorResumeKeywords(resumeContent, keywords));
    expect(context).toMatchObject({ applyUrl: reviewedJob.url, jobKeywords: keywords, coverLetterText: null,
      resumeTempPath: "/tmp/bound-resume.pdf", confirmedAnswers: { eligibility: "Confirmed" } });
    expect(context.persona).toEqual({ fullName: "Candidate", email: "candidate@example.invalid", phone: "", location: "", linkedinUrl: "", notice: "Two weeks" });
    expect(db.release).toHaveBeenCalledOnce();
    expect(db.pool.query).not.toHaveBeenCalled();
    expect(loadWorkerAiConfig).not.toHaveBeenCalled();
    expect(callLlm).not.toHaveBeenCalled();
  });

  it.each([
    ["missing bound task", { tasks: [] }],
    ["ambiguous task", { tasks: [reviewedTask, reviewedTask] }],
    ["unavailable Resume", { resumeSource: null }],
    ["invalid Resume", { resumeSource: { ...reviewedSnapshot, baseResume: { ...reviewedBaseResume, content: [] } } }],
    ["missing canonical destination", { resumeSource: { ...reviewedSnapshot, job: { ...reviewedJob, url: null } } }],
    ["suspended account", { users: [] }],
  ] as const)("fails closed for %s without default resume or legacy generation", async (_label, options) => {
    const db = reviewedPool(options);
    await expect(loadTaskContext(db.client, "owner", "job", "https://example.invalid/stale", "task", reviewed))
      .rejects.toThrow("Reviewed application context is unavailable");
    expect(db.pool.query).not.toHaveBeenCalled();
    expect(generateResumePdf).not.toHaveBeenCalled();
    expect(loadWorkerAiConfig).not.toHaveBeenCalled();
    expect(callLlm).not.toHaveBeenCalled();
  });

  it.each([
    ["malformed receipt", { approval: null }],
    ["rejected receipt", { approval: { ...freshApproval, status: "rejected" } }],
    ["already consumed receipt", { approval: { ...freshApproval, status: "consumed", consumedAt: new Date("2026-01-03T00:00:00.000Z") } }],
    ["integrity failure", { inspectionError: new Error("approval_integrity_error") }],
    ["expired receipt", { inspectionError: new Error("approval_expired") }],
  ] as const)("fails closed on %s before preparing Resume bytes", async (_label, options) => {
    const db = reviewedPool(options);
    const result = loadTaskContext(db.client, "owner", "job", "", "task", reviewed);
    if ("inspectionError" in options && options.inspectionError) await expect(result).rejects.toThrow(options.inspectionError.message);
    else await expect(result).rejects.toThrow("Reviewed application context is unavailable");
    expect(readReviewedApplicationSubmitMaterial).not.toHaveBeenCalled();
    expect(generateResumePdf).not.toHaveBeenCalled();
  });

  it.each(["userId", "jobId", "applicationTaskId"] as const)("rejects an inconsistent internal %s before reading", async field => {
    const db = reviewedPool();
    await expect(loadTaskContext(db.client, "owner", "job", "", "task", { ...reviewed, [field]: "other" }))
      .rejects.toThrow("scope changed");
    expect(db.pool.connect).not.toHaveBeenCalled();
    expect(db.pool.query).not.toHaveBeenCalled();
  });

  it.each(["sessionId", "fillTurnId"] as const)("rejects a foreign bound %s without falling back", async field => {
    const db = reviewedPool({ fence: "superseded" });
    await expect(loadTaskContext(db.client, "owner", "job", "", "task", { ...reviewed, [field]: "foreign" }))
      .rejects.toThrow("Reviewed application context is unavailable");
    expect(readReviewedApplicationSubmitSelection).not.toHaveBeenCalled();
    expect(db.pool.query).not.toHaveBeenCalled();
    expect(generateResumePdf).not.toHaveBeenCalled();
    expect(callLlm).not.toHaveBeenCalled();
  });

  it("propagates an unavailable owned read without using legacy context", async () => {
    const db = reviewedPool();
    db.query.mockImplementationOnce(async () => { throw new Error("database unavailable"); });
    await expect(loadTaskContext(db.client, "owner", "job", "", "task", reviewed))
      .rejects.toThrow("database unavailable");
    expect(db.pool.query).not.toHaveBeenCalled();
    expect(generateResumePdf).not.toHaveBeenCalled();
    expect(callLlm).not.toHaveBeenCalled();
  });
});
