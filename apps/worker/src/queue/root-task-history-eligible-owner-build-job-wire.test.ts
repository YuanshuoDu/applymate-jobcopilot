import { createHash } from "node:crypto"
import { describe, expect, it } from "vitest"
import {
  parseRootTaskHistoryEligibleOwnerBuildJobDataV3,
  rootTaskHistoryEligibleOwnerBuildJobV3Id,
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3,
} from "./root-task-history-eligible-owner-build-job-wire.js"
import { EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION } from "../runtime/context/root-task-history-origin.js"

const advance = {
  kind: "advance" as const, expectedConsentVersion: 4, expectedSourceGeneration: "9007199254740993",
  schemaVersion: ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3,
  semanticsVersion: EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION, userId: "owner-a",
  sourceSessionId: "session-a", sourceTurnId: "turn-a", sourceRootTaskId: "root-a",
  nativeStartEventId: "start-a", nativeStartEventIdempotencyKey: "turn:turn-a:event:turn-started",
  nativeStartOutboxId: "agent-outbox-start-a", nativeStartOutboxTopic: "agent.events" as const,
  nativeStartOutboxIdempotencyKey: "agent-event:start-a", startWitnessEventId: "witness-a", startWitnessXid8: "23",
} as const

describe("native owner build job v3 wire", () => {
  it("parses the exact flat v3 envelope and hashes the canonical commitment order", () => {
    expect(parseRootTaskHistoryEligibleOwnerBuildJobDataV3(advance)).toEqual(advance)
    const key = [advance.schemaVersion, advance.semanticsVersion, advance.userId, advance.expectedConsentVersion,
      advance.kind, advance.expectedSourceGeneration, advance.sourceSessionId, advance.sourceTurnId,
      advance.sourceRootTaskId, advance.nativeStartEventId, advance.nativeStartEventIdempotencyKey,
      advance.nativeStartOutboxId, advance.nativeStartOutboxTopic, advance.nativeStartOutboxIdempotencyKey,
      advance.startWitnessEventId, advance.startWitnessXid8]
    const digest = createHash("sha256").update(JSON.stringify(key)).digest("hex")
    expect(rootTaskHistoryEligibleOwnerBuildJobV3Id(advance)).toBe(`root-task-history-eligible-owner-build-${digest}`)
    expect(JSON.stringify(key)).toBe(`["${advance.schemaVersion}",${advance.semanticsVersion},"owner-a",4,"advance",` +
      `"9007199254740993","session-a","turn-a","root-a","start-a","turn:turn-a:event:turn-started",` +
      `"agent-outbox-start-a","agent.events","agent-event:start-a","witness-a","23"]`)
  })

  it("keeps bootstrap's no-generation shape explicit in the identity", () => {
    const bootstrap: Record<string, unknown> = { ...advance, kind: "bootstrap" }
    expect(parseRootTaskHistoryEligibleOwnerBuildJobDataV3(bootstrap)).toBeUndefined()
    delete bootstrap.expectedSourceGeneration
    const parsed = parseRootTaskHistoryEligibleOwnerBuildJobDataV3(bootstrap)
    expect(parsed).toEqual(bootstrap)
    if (!parsed) throw new Error("test_v3_bootstrap_shape_invalid")
    const key = [parsed.schemaVersion, parsed.semanticsVersion, parsed.userId, parsed.expectedConsentVersion,
      "bootstrap", null, parsed.sourceSessionId, parsed.sourceTurnId, parsed.sourceRootTaskId,
      parsed.nativeStartEventId, parsed.nativeStartEventIdempotencyKey, parsed.nativeStartOutboxId,
      parsed.nativeStartOutboxTopic, parsed.nativeStartOutboxIdempotencyKey, parsed.startWitnessEventId, parsed.startWitnessXid8]
    expect(rootTaskHistoryEligibleOwnerBuildJobV3Id(parsed)).toBe(
      `root-task-history-eligible-owner-build-${createHash("sha256").update(JSON.stringify(key)).digest("hex")}`)
  })

  it.each([
    { semanticsVersion: 2 },
    { schemaVersion: "agent-harness.v2.root-task-history-eligible-owner-build-job.v2" },
    { sourceTurnId: "turn-b" },
    { nativeStartEventIdempotencyKey: "unrelated" },
    { startWitnessXid8: "023" },
    { expectedConsentVersion: -0 },
    { extra: true },
  ])("rejects mixed, malformed, or open v3 envelopes", changes => {
    expect(parseRootTaskHistoryEligibleOwnerBuildJobDataV3({ ...advance, ...changes })).toBeUndefined()
  })
})
