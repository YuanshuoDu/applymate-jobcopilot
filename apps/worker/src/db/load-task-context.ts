import type { Pool } from "pg";
import { callLlm, loadWorkerAiConfig } from "@jobcopilot/shared";
import type { ApplicationSubmitIdentity } from "../queue/application-submit-fence.js";
import { turnEngineTenantTransaction } from "../runtime/turns/turn-engine-owner-sql.js";
import { generateResumePdf, type ResumeContent } from "./resume-pdf.js";
import { tailorResumeKeywords } from "./tailor-resume.js";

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
type ReviewedTaskRow = PersonaSource & {
  accountStatus: string; role: string | null; company: string | null; keywords: string | null; url: string | null;
  resumeContent: unknown; confirmedAnswers: unknown;
};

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
  const row = await turnEngineTenantTransaction(pool, userId, async client => {
    const result = await client.query<ReviewedTaskRow>(
      `SELECT usr.name, usr.email, usr.phone, usr.location, usr.linkedin, usr."personaFields", usr."accountStatus",
         job.role, job.company, job.keywords, job.url, resume.content AS "resumeContent", app."confirmedAnswers"
       FROM "application_tasks" app
       JOIN "User" usr ON usr.id = app."userId"
       JOIN "Job" job ON job.id = app."jobId" AND job."userId" = app."userId"
       JOIN "Resume" resume ON resume.id = app."resumeId" AND resume."userId" = app."userId"
       WHERE app.id = $1 AND app."userId" = $2 AND app."jobId" = $3 AND app."sessionId" = $4
         AND app."fillTurnId" = $5 AND app."fillTurnSessionId" = $4 AND app."fillTurnUserId" = $2 LIMIT 2`,
      [applicationTaskId, userId, jobId, sessionId, fillTurnId],
    );
    return result.rows.length === 1 ? result.rows[0] : null;
  });
  const applyUrl = row?.url?.trim();
  if (!row || row.accountStatus !== "active" || !applyUrl ||
    !row.resumeContent || typeof row.resumeContent !== "object" || Array.isArray(row.resumeContent)) {
    throw new Error("Reviewed application context is unavailable.");
  }
  const persona = buildPersona(row);
  delete persona.coverLetter;
  // Match the reviewed Fill's deterministic PDF preparation for the bound resume.
  const jobKeywords = (row.keywords ?? "").slice(0, 8_000);
  const resumeTempPath = await generateResumePdf(userId, tailorResumeKeywords(row.resumeContent as ResumeContent, jobKeywords));
  return {
    persona, jobTitle: row.role ?? "", jobCompany: row.company ?? "", jobKeywords, applyUrl,
    coverLetterText: null, resumeTempPath, confirmedAnswers: parseConfirmedAnswers(row.confirmedAnswers, true),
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
