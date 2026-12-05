import { describe, expect, it } from "vitest";
import {
  COMPLETED_FILL_DISPATCH_TOPIC, createCompletedFillPrivateIntent, createSubmitIntent,
  matchesCompletedFillPrivateIntent, readCompletedFillDispatchMode, selectCompletedFillDispatchIntent,
} from "./completed-fill-dispatch-intent";

const payload = {
  applicationTaskId: "task", jobId: "job", userId: "user", sessionId: "session", fillTurnId: "turn",
  receiptId: "approval", constraintHash: "a".repeat(64), operation: "submit" as const,
  applyUrl: "https://jobs.example/apply", personaId: "server-side", resumePath: "",
};

describe("completed Fill private dispatch identity", () => {
  it("keeps the original unique identity while separating the durable topic", () => {
    const ordinary = createSubmitIntent(payload);
    const intent = createCompletedFillPrivateIntent(payload);
    expect(ordinary.id).toBe("application-submit-outbox-e81272f95881fe733e20af943d3045aed977a6670a3bef1a9cd9a54a4c1e44b8");
    expect(ordinary.idempotencyKey).toBe("application-submit:e81272f95881fe733e20af943d3045aed977a6670a3bef1a9cd9a54a4c1e44b8");
    expect(ordinary.payload.workerTaskId).toBe("apply-submit-e81272f95881fe733e20af943d3045aed977a6670a3bef1a9cd9a54a4c1e44b8");
    expect(intent).toEqual({ ...ordinary, topic: COMPLETED_FILL_DISPATCH_TOPIC });
    expect(intent?.topic).not.toBe(ordinary.topic);
    expect(intent?.payload.submitPayload).toEqual(payload);
  });

  it("keeps dispatch default-off and accepts only the private-v1 operator value", () => {
    expect(readCompletedFillDispatchMode(undefined)).toBe("legacy");
    expect(readCompletedFillDispatchMode("")).toBe("legacy");
    expect(readCompletedFillDispatchMode("private-v1")).toBe("private");
    expect(readCompletedFillDispatchMode("true")).toBe("invalid");
    expect(selectCompletedFillDispatchIntent(payload, "private", false)?.topic).toBe("application.submit.dispatch");
    expect(selectCompletedFillDispatchIntent(payload, "private", true)?.topic).toBe(COMPLETED_FILL_DISPATCH_TOPIC);
    expect(selectCompletedFillDispatchIntent(payload, "invalid", true)).toBeNull();
  });

  it("matches the persisted private intent on read-only replay with an omitted URL", () => {
    const stored = createCompletedFillPrivateIntent(payload)!;
    const replay = createSubmitIntent({ ...payload, applyUrl: "" });
    expect(matchesCompletedFillPrivateIntent(stored, replay)).toBe(true);
    expect(matchesCompletedFillPrivateIntent({ ...stored, topic: "application.submit.dispatch" }, replay)).toBe(false);
    expect(matchesCompletedFillPrivateIntent({ ...stored, payload: { ...stored.payload, extra: true } }, replay)).toBe(false);
    expect(matchesCompletedFillPrivateIntent({ ...stored, payload: { ...stored.payload,
      submitPayload: { ...payload, applyUrl: "http://unsafe.example" } } }, replay)).toBe(false);
    expect(matchesCompletedFillPrivateIntent({ ...stored, payload: { ...stored.payload,
      submitPayload: { ...payload, userId: "foreign" } } }, replay)).toBe(false);
  });

  it.each([
    { personaId: "profile" }, { resumePath: "/private/resume" }, { coverLetterPath: "/private/letter" },
    { constraintHash: "bad" }, { constraintHash: { toString: () => "a".repeat(64) } },
    { receiptId: " approval" }, { applyUrl: "http://jobs.example/apply" },
    { applyUrl: "https://user:password@jobs.example/apply" }, { operation: "fill" },
  ])("rejects extra, malformed or private request material: %j", change => {
    expect(createCompletedFillPrivateIntent({ ...payload, ...change } as unknown as typeof payload)).toBeNull();
  });
});
