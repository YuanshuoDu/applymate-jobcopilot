import type { Pool, PoolClient } from "pg";
import { callLlm, loadWorkerAiConfig } from "@jobcopilot/shared";
import { lockApplicationSubmitFence, type ApplicationSubmitIdentity } from "../queue/application-submit-fence.js";
import { createPgApprovalStore } from "../runtime/approval/pg-store.js";
import { turnEngineTenantTransaction } from "../runtime/turns/turn-engine-owner-sql.js";
import { generateResumePdf, type ResumeContent } from "./resume-pdf.js";
import { acquireSourceMaterialFence } from "./source-material-fence.js";
import { tailorResumeKeywords } from "./tailor-resume.js";
import { readReviewedApplicationSubmitMaterial, readReviewedApplicationSubmitSelection } from "./reviewed-application-submit-material.js";

export interface TaskContext {
  persona: Record<string, string>;
  jobTitle: string;
  jobCompany: string;
  jobKeywords: string;
  applyUrl: string;
  coverLetterText: string | null;
  resumeTempPath?: string;
  confirmedAnswers: Record<string, string>;
}

type PersonaSource = {
  name?: string | null; email?: string | null; phone?: string | null; location?: string | null; linkedin?: string | null;
  personaFields?: Array<{ key: string; value: string }> | null;
};
type ReviewedUserRow = PersonaSource & { accountStatus: string };

export async function loadTaskContext(
  pool: Pool,
  userId: string,
  jobId: string,
  fallbackApplyUrl: string,
  applicationTaskId?: string,
  reviewedSubmit?: ApplicationSubmitIdentity,
): Promise<TaskContext> {
  if (reviewedSubmit) {
    if (reviewedSubmit.applicationTaskId !== applicationTaskId || reviewedSubmit.userId !== userId || reviewedSubmit.jobId !== jobId) {
      throw new Error("Reviewed application context scope changed.");
    }
    return loadReviewedSubmitContext(pool, reviewedSubmit);
  }
  const [userRes, jobRes, resumeRes] = await Promise.all([
    pool.query<PersonaSource & { accountStatus: string }>(
      'SELECT name, email, phone, location, linkedin, "personaFields", "accountStatus" FROM "User" WHERE id = $1',
      [userId]
    ),
    pool.query(
      'SELECT role, company, keywords, description, url, "coverLetter" FROM "Job" WHERE id = $1 AND "userId" = $2',
      [jobId, userId]
    ),
    pool.query(
      'SELECT content FROM "Resume" WHERE "userId" = $1 AND "isDefault" = true LIMIT 1',
      [userId]
    ),
  ]);

  if (!jobRes.rows[0]) {
    throw new Error(`Job ${jobId} not found for user ${userId}`);
  }

  const user = userRes.rows[0];
  if (user?.accountStatus !== "active") throw new Error("Account is not active");
  const job = jobRes.rows[0];
  const persona = buildPersona(user);

  // Export default resume to temp PDF file for file uploads
  let resumeTempPath: string | undefined;
  if (resumeRes.rows[0]?.content) {
    const baseContent = resumeRes.rows[0].content as ResumeContent;
    // Tailor skills section with missing JD keywords (improves ATS pass rate)
    const tailored = job.keywords
      ? tailorResumeKeywords(baseContent, job.keywords)
      : baseContent;
    resumeTempPath = await generateResumePdf(userId, tailored);
  }

  const confirmedAnswers = applicationTaskId
    ? await loadConfirmedAnswers(pool, applicationTaskId, userId, jobId)
    : {};

  // Generate cover letter via LLM if not saved
  let coverLetterText: string | null = job.coverLetter ?? null;

  if (!coverLetterText && job.description && persona.email) {
    try {
      const aiConfig = await loadWorkerAiConfig(userId);
      const result = await callLlm(
        [
          {
            role: "user",
            content: [
              "Write a concise professional cover letter (150-200 words) for this job.",
              "CANDIDATE: " + (persona.fullName || ""),
              "JOB: " + (job.role ?? "") + " at " + (job.company ?? ""),
              "KEY REQUIREMENTS: " + (job.keywords ?? ""),
              "JD EXCERPT: " + (job.description ?? "").slice(0, 600),
              "Start with why excited about the role. No Dear/Subject. Body only.",
            ].join("\n"),
          },
        ],
        aiConfig,
        { userId, featureKey: "coverLetter", runtime: "worker" },
      ).catch(() => null);

      if (result?.text) {
        coverLetterText = result.text.trim();
        await pool
          .query(
            `UPDATE "Job" SET "coverLetter" = $1, "updatedAt" = NOW() WHERE id = $2`,
            [coverLetterText, jobId]
          )
          .catch(() => {});
      }
    } catch {
      // Cover letter generation unavailable — continue without it
    }
  }

  return {
    persona,
    jobTitle: job.role ?? "",
    jobCompany: job.company ?? "",
    jobKeywords: job.keywords ?? "",
    applyUrl: job.url?.trim() || fallbackApplyUrl,
    coverLetterText,
    resumeTempPath,
    confirmedAnswers,
  };
}

async function loadReviewedSubmitContext(pool: Pool, scope: ApplicationSubmitIdentity): Promise<TaskContext> {
  const { applicationTaskId, userId, jobId, sessionId, fillTurnId } = scope;
  const snapshot = await turnEngineTenantTransaction(pool, userId, async client => {
    const transactionClient = client as PoolClient;
    await acquireSourceMaterialFence(transactionClient, [userId]);
    if (await lockApplicationSubmitFence(transactionClient, scope) !== "current") return null;
    const selection = await readReviewedApplicationSubmitSelection(client, scope);
    if (selection.kind !== "selected") return null;
    const approval = await createPgApprovalStore(pool, { userId })
      .inspectSubmissionInTransaction(transactionClient, scope.approvalId, scope);
    // The browser claim consumes this receipt later; context loading only reads the approved state.
    if (!approval || approval.status !== "approved" || approval.consumedAt !== null) return null;
    const material = await readReviewedApplicationSubmitMaterial({
      client: transactionClient, identity: scope, sourceTurnId: selection.sourceTurnId,
      approval: { ...approval.scope, payload: approval.payload }, currentSource: true, includeResumeSource: true,
    });
    if (!material?.reviewedCoverLetter || !material.resumeSource) return null;
    const [users, tasks] = await Promise.all([
      client.query<ReviewedUserRow>(
        `SELECT name, email, phone, location, linkedin, "personaFields", "accountStatus"
           FROM "User" WHERE id = $1 AND "accountStatus" = 'active'`, [userId],
      ),
      client.query<{ confirmedAnswers: unknown }>(
        `SELECT "confirmedAnswers" FROM "application_tasks" WHERE "id"=$1 AND "userId"=$2 AND "jobId"=$3
           AND "sessionId"=$4 AND "fillTurnId"=$5 AND "fillTurnSessionId"=$4 AND "fillTurnUserId"=$2`,
        [applicationTaskId, userId, jobId, sessionId, fillTurnId],
      ),
    ]);
    return users.rows.length === 1 && tasks.rows.length === 1
      ? { user: users.rows[0]!, answers: tasks.rows[0]!.confirmedAnswers, ...material.resumeSource } : null;
  });
  const applyUrl = snapshot?.job.url?.trim();
  if (!snapshot || !applyUrl || !snapshot.baseResume.content || typeof snapshot.baseResume.content !== "object"
    || Array.isArray(snapshot.baseResume.content)) {
    throw new Error("Reviewed application context is unavailable.");
  }
  const persona = buildPersona(snapshot.user);
  delete persona.coverLetter;
  const jobKeywords = (snapshot.job.keywords ?? "").slice(0, 8_000);
  const resumeTempPath = await generateResumePdf(userId, tailorResumeKeywords(snapshot.baseResume.content as ResumeContent, jobKeywords));
  return {
    persona, jobTitle: snapshot.job.role, jobCompany: snapshot.job.company, jobKeywords, applyUrl,
    coverLetterText: null, resumeTempPath, confirmedAnswers: parseConfirmedAnswers(snapshot.answers, true),
  };
}

function buildPersona(user: PersonaSource): Record<string, string> {
  const base: Record<string, string> = {
    fullName: user.name ?? "", email: user.email ?? "", phone: user.phone ?? "",
    location: user.location ?? "", linkedinUrl: user.linkedin ?? "",
  };
  const learned: Record<string, string> = {};
  for (const field of user.personaFields ?? []) if (field.key && field.value) learned[field.key] = field.value;
  return { ...base, ...learned };
}

async function loadConfirmedAnswers(
  pool: Pool,
  taskId: string,
  userId: string,
  jobId: string,
): Promise<Record<string, string>> {
  const result = await pool.query(
    `SELECT "confirmedAnswers" FROM application_tasks
      WHERE id = $1 AND "userId" = $2 AND "jobId" = $3`,
    [taskId, userId, jobId],
  );
  return parseConfirmedAnswers(result.rows[0]?.confirmedAnswers);
}

function parseConfirmedAnswers(value: unknown, requireNonEmptyKey = false): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, string] =>
      (!requireNonEmptyKey || Boolean(entry[0].trim())) && typeof entry[1] === "string" && entry[1].trim().length > 0,
    ),
  );
}
