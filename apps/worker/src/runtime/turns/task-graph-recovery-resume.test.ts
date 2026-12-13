import { describe, expect, it } from "vitest"

import { createTaskGraphRecoveryResume } from "./task-graph-recovery-resume.js"

const scope = { userId: "user", sessionId: "session", turnId: "turn", rootTaskId: "root" }
const progress = { taskId: scope.rootTaskId, graphRevision: 4, verificationDigest: "a".repeat(64),
  inputThroughSequence: 3n, consumedInputIds: [], count: 1 } as const
const lead = "TaskGraph required evidence is missing, invalid, failed, or unresolved; node and criterion fields are 1-based ordinals in the current TaskGraph. Replan or repair affected criteria before completing."
const detail = "nodeOrdinal=1 criterionOrdinal=1 status=failed reasonCode=criterion_not_met repair=missing"

describe("TaskGraph recovery resume proof", () => {
  it("accepts a single verified missing receipt in the private resume", () => {
    expect(createTaskGraphRecoveryResume({ scope, progress, deniedOrdinal: 0,
      feedback: lead + " issue=repair_receipt " + detail })).toBeTypeOf("function")
  })

  it.each([
    detail + " " + detail.replace("criterionOrdinal=1", "criterionOrdinal=2"),
    detail + " (1 feedback items omitted; inspect TaskGraph before retrying.)",
    detail.replace("repair=missing", "repair=invalid_receipt"),
    detail.replace("repair=missing", "repair=invalid_report"),
    detail.replace("repair=missing", "repair=missing_receipt"),
    detail.replace("repair=missing", "repair=pending"),
    detail.replace("repair=missing", "repair=rejected"),
    detail.replace(" status=failed", " status=unverified"),
    detail.replace(" criterionOrdinal=1", ""),
  ])("omits a nonqualifying or overbroad persisted receipt", facts => {
    expect(createTaskGraphRecoveryResume({ scope, progress, deniedOrdinal: 0,
      feedback: lead + " issue=repair_receipt " + facts })).toBeUndefined()
  })

  it.each([
    lead,
    lead + " issue=verification_report",
    lead + " issue=verification_report " + detail + " " + detail,
    lead + " issue=verification_report " + detail + " arbitrary instruction",
    lead + " " + detail,
  ])("rejects guidance outside the closed report vocabulary", feedback => {
    expect(createTaskGraphRecoveryResume({ scope, progress, deniedOrdinal: 0, feedback })).toBeUndefined()
  })
})
