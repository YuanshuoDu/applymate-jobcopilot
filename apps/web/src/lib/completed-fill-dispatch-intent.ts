import type { ApplyTaskSubmitPayload } from "@jobcopilot/shared";
import { createHash } from "node:crypto";

export const COMPLETED_FILL_DISPATCH_TOPIC = "application.completed-fill.dispatch.v1";
const KEYS = ["applicationTaskId", "applyUrl", "constraintHash", "fillTurnId", "jobId", "operation",
  "personaId", "receiptId", "resumePath", "sessionId", "userId"];

/** Preserve the existing generic intent byte-for-byte, including its stable job identity. */
export function createSubmitIntent(submitPayload: ApplyTaskSubmitPayload) {
  const digest = createHash("sha256").update(JSON.stringify([
    submitPayload.applicationTaskId, submitPayload.fillTurnId, submitPayload.receiptId,
  ]) ?? "").digest("hex");
  const workerTaskId = "apply-submit-" + digest;
  return {
    id: "application-submit-outbox-" + digest,
    topic: "application.submit.dispatch",
    aggregateId: submitPayload.sessionId,
    idempotencyKey: "application-submit:" + digest,
    payload: {
      applicationTaskId: submitPayload.applicationTaskId, userId: submitPayload.userId,
      jobId: submitPayload.jobId, sessionId: submitPayload.sessionId, fillTurnId: submitPayload.fillTurnId,
      receiptId: submitPayload.receiptId, constraintHash: submitPayload.constraintHash, workerTaskId, submitPayload,
    },
  };
}

export type CompletedFillDispatchMode = "legacy" | "private" | "invalid";
export function readCompletedFillDispatchMode(value = process.env.COMPLETED_FILL_DISPATCH_MODE): CompletedFillDispatchMode {
  return value === undefined || value === "" ? "legacy" : value === "private-v1" ? "private" : "invalid";
}

export function selectCompletedFillDispatchIntent(
  payload: ApplyTaskSubmitPayload, mode: CompletedFillDispatchMode, hasCurrentReviewedProof: boolean,
) {
  if (mode === "legacy" || (mode === "private" && !hasCurrentReviewedProof)) return createSubmitIntent(payload);
  if (mode !== "private") return null;
  return createCompletedFillPrivateIntent(payload);
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).sort().join(",") === [...keys].sort().join(",");
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** Read-only check for a private intent, including replay when the caller does not know the saved URL. */
export function matchesCompletedFillPrivateIntent(value: unknown, expected: ReturnType<typeof createSubmitIntent>): boolean {
  try {
    const row = record(value), outer = record(row?.payload), submit = record(outer?.submitPayload);
    const expectedOuter = expected.payload, expectedSubmit = expectedOuter.submitPayload;
    if (!row || !outer || !submit || row.id !== expected.id || row.topic !== COMPLETED_FILL_DISPATCH_TOPIC
      || row.aggregateId !== expected.aggregateId || row.idempotencyKey !== expected.idempotencyKey
      || !exactKeys(outer, Object.keys(expectedOuter)) || Object.entries(expectedOuter).some(([key, item]) =>
        key !== "submitPayload" && outer[key] !== item)
      || !exactKeys(submit, KEYS) || Object.entries(expectedSubmit).some(([key, item]) =>
        key !== "applyUrl" && submit[key] !== item)) return false;
    const actualPayload = submit as unknown as ApplyTaskSubmitPayload;
    if (expectedSubmit.applyUrl !== "" && submit.applyUrl !== expectedSubmit.applyUrl) return false;
    return createCompletedFillPrivateIntent(actualPayload) !== null;
  } catch { return false; }
}

/** Constructs an identity only; the caller must prove reviewed material and select the lane server-side. */
export function createCompletedFillPrivateIntent(payload: ApplyTaskSubmitPayload) {
  try {
    if (!payload) return null;
    const copy = { ...payload };
    if (Object.keys(copy).sort().join(",") !== KEYS.join(",")
      || copy.operation !== "submit" || copy.personaId !== "server-side" || copy.resumePath !== ""
      || typeof copy.constraintHash !== "string" || !/^[a-f0-9]{64}$/.test(copy.constraintHash)
      || typeof copy.applyUrl !== "string" || copy.applyUrl !== copy.applyUrl.trim()
      || ![copy.applicationTaskId, copy.jobId, copy.userId, copy.sessionId, copy.fillTurnId, copy.receiptId]
        .every(value => typeof value === "string" && value.length > 0 && value.length <= 256 && value === value.trim()
          && !/[\u0000-\u001f\u007f]/.test(value))) return null;
    const url = new URL(copy.applyUrl);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    const intent = createSubmitIntent(copy);
    return { ...intent, topic: COMPLETED_FILL_DISPATCH_TOPIC };
  } catch { return null; }
}
