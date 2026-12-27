import { describe, expect, it, vi } from "vitest"
import type pg from "pg"

import { questionId, questionItemId } from "../turns/turn-question-store-guards.js"
import { OBJECTIVE_ANALYST_LOCATION_PURPOSE, OBJECTIVE_ANALYST_LOCATION_QUESTION, parseTurnQuestionArguments,
  TURN_QUESTION_INTENT_SCHEMA } from "../turns/turn-question-contract.js"
import { readObjectiveLocationQuestionProof } from "../turns/turn-question-objective-location-choice.js"
import { issueNativeQuestionControlReceipt } from "../turns/native-question-attestation.js"
import * as planningHistory from "../turns/turn-question-planning-history.js"
import { canonicalNativeVerificationJson, type NativeVerificationEvidence } from "./native-verification-contract.js"
import { readNativeVerificationQuestionSource, type NativeVerificationQuestionIdentity } from "./native-verification-question-source.js"

vi.mock("../turns/turn-question-objective-location-choice.js", () => ({ readObjectiveLocationQuestionProof: vi.fn() }))

type Row = Record<string, unknown>
const identity: NativeVerificationQuestionIdentity = {
  userId: "history-user", sessionId: "history-session", turnId: "history-turn", rootTaskId: "history-root",
}
const question = "Which city should I prioritize?"
const options = [{ label: "Dublin", value: "dublin" }, { label: "Cork", value: "cork" }]

function answeredSource(answer = "Cork is my preference; café & <research> 🙂", key = "history", sequence = 11): {
  item: Row; start: Row; answered: Row; step: Row; call: Row; result: Row; evidence: NativeVerificationEvidence
} {
  const stepId = `${key}-step`, toolCallId = `${key}-call`
  const waitId = questionId(identity, stepId, toolCallId), itemId = questionItemId(waitId)
  const intent = { schemaVersion: TURN_QUESTION_INTENT_SCHEMA, kind: "user_question", stage: "user_input",
    question, options }
  const content = { waitKind: "question", questionId: waitId, toolCallId, stage: "user_input", question,
    options, answer, answerAvailable: true }
  const item = { id: itemId, revision: 3, sessionId: identity.sessionId, turnId: identity.turnId, stepId,
    taskId: identity.rootTaskId, type: "question", status: "completed", userId: identity.userId,
    turnUserId: identity.userId, content }
  const start = { id: `${key}-start`, sessionId: identity.sessionId, turnId: identity.turnId,
    taskId: identity.rootTaskId, itemId, actor: "orchestrator", sequence: String(sequence), type: "item.started",
    correlationId: itemId, causationId: waitId, idempotencyKey: `agent-wait:${itemId}:started`,
    userId: identity.userId, turnUserId: identity.userId,
    payload: { itemId, waitKind: "question", questionId: waitId, toolCallId } }
  const answered = { id: `${key}-answered`, sessionId: identity.sessionId, turnId: identity.turnId,
    taskId: null, itemId, actor: "user", sequence: String(sequence + 1), type: "question.answered", correlationId: waitId,
    causationId: itemId, idempotencyKey: `agent-wait-command:${key}-answer`, userId: identity.userId,
    turnUserId: identity.userId,
    payload: { waitKind: "question", waitId, itemId, turnId: identity.turnId, toolCallId, status: "answered",
      nextTurnRevision: 7, answerAvailable: true } }
  const step = { id: stepId, taskId: identity.rootTaskId, status: "waiting_for_user", attempt: 1,
    finishReason: "tool_calls", errorCode: null, inputTokens: 43, outputTokens: 17, estimatedCostUsd: 0.006 }
  const callContent = { toolCallId, toolName: "agent.ask_user", toolVersion: "1", status: "completed",
    errorCode: null, input: { question, choices: options } }
  const call = { id: `${key}-call-item`, revision: 1, sessionId: identity.sessionId, turnId: identity.turnId,
    stepId, taskId: identity.rootTaskId, type: "tool_call", status: "completed", content: callContent }
  const result = { id: `${key}-result-item`, revision: 1, sessionId: identity.sessionId, turnId: identity.turnId,
    stepId, taskId: identity.rootTaskId, type: "tool_result", status: "completed",
    content: { toolCallId, output: intent, errorCode: null } }
  return { item, start, answered, step, call, result,
    evidence: { referenceId: "", kind: "user_self_attestation", summary: canonicalNativeVerificationJson({
      kind: "user_self_attestation", stage: "user_input", question, options, answer,
    }) } }
}

function clientFor(source: ReturnType<typeof answeredSource>, options: { queryError?: Error; duplicatePair?: boolean;
  later?: ReturnType<typeof answeredSource>; renewalRows?: readonly Row[] } = {}) {
  const sources = options.later ? [source, options.later] : [source]
  const query = vi.fn(async (sql: string, values?: readonly unknown[]) => {
    if (sql.includes('AS "issuedAt"')) return { rows: options.renewalRows ?? [] }
    if (options.queryError && sql.includes('FROM "agent_events" AS event')) throw options.queryError
    const scoped = values?.[0] === identity.sessionId && values?.[1] === identity.turnId
      && values?.[2] === identity.userId && values?.[3] === identity.rootTaskId
    if (sql.includes('FROM "agent_items" AS item')) {
      if (!scoped) return { rows: [] }
      if (sql.includes('AS "toolCallId"')) return { rows: sources.map(({ item }) => ({ id: item.id, toolCallId: (item.content as Row).toolCallId })) }
      return { rows: sources.map(({ item }) => item) }
    }
    const step = sources.find(item => item.step.id === (sql.includes('FROM "agent_items"') ? values?.[2] : values?.[0]))
    if (sql.includes('FROM "agent_items"') && sql.includes('"type" IN') && step) {
      return { rows: options.duplicatePair ? [step.call, step.result, step.result] : [step.call, step.result] }
    }
    if (sql.includes('FROM "agent_items"') && sql.includes("'tool_call'")) {
      if (sql.includes("= ANY($4::text[])")) return { rows: sources.map(({ call }) => call) }
      return { rows: step ? [step.call] : [] }
    }
    if (sql.includes('FROM "agent_items"') && sql.includes("'tool_result'")) return { rows: step ? [step.result] : [] }
    if (sql.includes('FROM "agent_steps"')) {
      if (sql.includes("= ANY($4::text[])")) return { rows: sources.map(({ step }) => ({ id: step.id, taskId: step.taskId })) }
      return { rows: step ? [step.step] : [] }
    }
    if (sql.includes('FROM "agent_events" AS event')) return { rows: sources.flatMap(({ start, answered }) => [start, answered]) }
    return { rows: [] }
  })
  return { client: { query } as unknown as Pick<pg.PoolClient, "query">, query }
}

function structuredAnswer(key: string, selected: "cork" | "dublin", sequence: number) {
  const source = answeredSource(`${key}-token-${selected}`, key, sequence)
  const stepId = String(source.step.id), toolCallId = `${key}-call`, callItemId = String(source.call.id), resultItemId = String(source.result.id)
  const input = { purpose: OBJECTIVE_ANALYST_LOCATION_PURPOSE }, intent = parseTurnQuestionArguments(input)!
  const attestation = issueNativeQuestionControlReceipt({ identity: { ...identity, taskId: identity.rootTaskId, stepId },
    toolCallId, toolName: "agent.ask_user", toolVersion: "1", actorRole: "orchestrator", capabilities: ["canManageChildren"],
    requestInput: input, effectiveInput: input, toolOutput: intent })!.attestation
  const choices = ["cork", "dublin"].map(label => ({ label, value: `${key}-token-${label}` }))
  source.call.userId = identity.userId
  source.call.content = { ...(source.call.content as Row), input }
  source.result.content = { toolCallId, output: { question: "[REDACTED]", choices: [] }, errorCode: null, nativeQuestionAttestation: attestation }
  source.item.content = { ...(source.item.content as Row), question: OBJECTIVE_ANALYST_LOCATION_QUESTION, options: choices,
    answeredAt: "2026-12-01T10:00:00.000Z" }
  const wait = { stepId, toolCallId, waitId: questionId(identity, stepId, toolCallId), questionItemId: String(source.item.id) }
  const proof = { eventId: `${key}-issue`, selectedLocation: selected, options: choices,
    receipt: { ...identity, ...wait, callItemId, resultItemId, schemaVersion: "agent-harness.v2.objective-location-question.v1" as const,
      rootAttemptCount: 1, graphRevisionAtAsk: 2, inputThroughSequence: "8", criterionId: "where",
      objectiveScopeDigest: "sha256:" + "a".repeat(64), confirmedLocationSteerSequence: null, locations: ["cork", "dublin"] } }
  return { source, wait, proof, intent }
}

describe("native verification question source", () => {
  it("uses only the fresh replacement answer as evidence and requires both original and replacement lineage", async () => {
    const old = structuredAnswer("old", "cork", 11), renewed = structuredAnswer("fresh", "dublin", 21)
    renewed.source.answered.sequence = "24"
    const renewal = { type: "agent.plan.objective_location_question", actor: "orchestrator", taskId: identity.rootTaskId, turnId: identity.turnId,
      itemId: null, causationId: renewed.proof.eventId, correlationId: identity.turnId, sequence: "23", issuedAt: "20", published: false,
      idempotencyKey: `turn:${identity.turnId}:event:objective-location-question-renewal:${identity.rootTaskId}`,
      payload: { ...identity, schemaVersion: "agent-harness.v2.objective-location-question-renewal.v1",
        stepId: renewed.wait.stepId, toolCallId: renewed.wait.toolCallId, issuanceEventId: renewed.proof.eventId,
        source: { sourceStepId: old.wait.stepId, sourceStepOrdinal: 1, sourceCallId: old.wait.toolCallId, sourceWaitId: old.wait.waitId,
          sourceQuestionItemId: old.wait.questionItemId, rootAttemptCount: 1, graphRevision: 2, criterionId: "where",
          objectiveScopeDigest: renewed.proof.receipt.objectiveScopeDigest, answerEventId: old.source.answered.id,
          sourceAnswerSequence: old.source.answered.sequence, wakeupEventId: "old-wake", resumeEventId: "old-resume",
          scout: { nodeKey: "scout", taskId: "scout-task", attemptCount: 1, nodeDigest: "a".repeat(64),
            resultDigest: "b".repeat(64), evidenceDigest: "c".repeat(64), reportDigest: "d".repeat(64) } } } }
    const reader = vi.spyOn(planningHistory, "readAnsweredObjectiveLocationRenewal").mockResolvedValue({
      observedPlanRevision: 2, graphRevisionAtAsk: 2, pendingSteerCount: 0, unconsumedSteerCount: 0, inputThroughSequence: "8",
    })
    vi.mocked(readObjectiveLocationQuestionProof).mockClear().mockResolvedValueOnce(renewed.proof)
    try {
      const both = clientFor(old.source, { later: renewed.source, renewalRows: [renewal] })
      const evidence = await readNativeVerificationQuestionSource(both.client, identity, 16)
      expect(evidence).toHaveLength(1)
      expect(evidence?.[0]?.summary).toContain("fresh-token-dublin")
      expect(evidence?.[0]?.summary).not.toContain("old-token")
      expect(reader).toHaveBeenCalledExactlyOnceWith(both.client, identity, { ...renewal.payload, linkedAt: 23n })
      expect(readObjectiveLocationQuestionProof).toHaveBeenCalledExactlyOnceWith(both.client, identity, renewed.wait,
        { callItemId: renewed.source.call.id, resultItemId: renewed.source.result.id, intent: renewed.intent }, renewed.source.item.content)
      for (const source of [old.source, renewed.source]) await expect(readNativeVerificationQuestionSource(
        clientFor(source, { renewalRows: [renewal] }).client, identity, 16)).resolves.toBeNull()
    } finally { reader.mockRestore() }
  })

  it("uses the verified structured Question and preserves the user-statement evidence shape", async () => {
    const source = answeredSource(), stepId = String(source.step.id), toolCallId = "history-call", callItemId = String(source.call.id)
    const resultItemId = String(source.result.id), waitId = questionId(identity, stepId, toolCallId), questionItemId = String(source.item.id)
    const input = { purpose: OBJECTIVE_ANALYST_LOCATION_PURPOSE }
    const intent = parseTurnQuestionArguments(input)!
    const attestation = issueNativeQuestionControlReceipt({
      identity: { ...identity, taskId: identity.rootTaskId, stepId }, toolCallId, toolName: "agent.ask_user", toolVersion: "1",
      actorRole: "orchestrator", capabilities: ["canManageChildren"], requestInput: input, effectiveInput: input, toolOutput: intent,
    })!.attestation
    source.call.userId = identity.userId
    source.call.content = { ...(source.call.content as Row), input }
    source.result.content = { toolCallId, output: { question: "[REDACTED]", choices: [] }, errorCode: null, nativeQuestionAttestation: attestation }
    const choices = [{ label: "cork", value: "issued-cork" }, { label: "dublin", value: "issued-dublin" }]
    const content = { ...(source.item.content as Row), question: OBJECTIVE_ANALYST_LOCATION_QUESTION, options: choices,
      answer: "issued-dublin", answeredAt: "2026-12-01T10:00:00.000Z" }
    source.item.content = content
    const f = clientFor(source)
    const wait = { stepId, toolCallId, waitId, questionItemId }
    const proof = { eventId: "private-event", selectedLocation: "dublin", options: choices,
      receipt: { ...identity, ...wait, callItemId, resultItemId, schemaVersion: "agent-harness.v2.objective-location-question.v1" as const,
        rootAttemptCount: 1, graphRevisionAtAsk: 2, inputThroughSequence: "8", criterionId: "where",
        objectiveScopeDigest: "private-objective-digest", confirmedLocationSteerSequence: null, locations: ["cork", "dublin"] } }
    vi.mocked(readObjectiveLocationQuestionProof).mockResolvedValueOnce(null).mockResolvedValueOnce(proof)
    await expect(readNativeVerificationQuestionSource(f.client, identity, 16)).resolves.toBeNull()
    const result = await readNativeVerificationQuestionSource(f.client, identity, 16)
    expect(readObjectiveLocationQuestionProof).toHaveBeenLastCalledWith(f.client, identity, wait, { callItemId, resultItemId, intent }, content)
    expect(result).toHaveLength(1)
    expect(JSON.parse(result![0]!.summary)).toEqual({ kind: "user_self_attestation", stage: "user_input",
      question: OBJECTIVE_ANALYST_LOCATION_QUESTION, options: choices, answer: "issued-dublin" })
    expect(JSON.stringify(result)).not.toMatch(/private-event|private-objective-digest|rootAttemptCount/)
  })

  it("rederives one complete root answer with the whole original UTF-8 bytes", async () => {
    const source = answeredSource(), fixture = clientFor(source)
    const evidence = await readNativeVerificationQuestionSource(fixture.client, identity, 16)
    expect(evidence).toHaveLength(1)
    expect(evidence?.[0]).toMatchObject({ kind: "user_self_attestation", summary: source.evidence.summary })
    expect(evidence?.[0]?.referenceId).toMatch(/^user-self-attestation:[a-f0-9]{64}$/)
    expect(evidence?.[0]?.summary).toContain("café & <research> 🙂")
    expect(fixture.query).toHaveBeenCalled()
  })

  it("labels prior-turn evidence as an earlier user statement without changing current-turn evidence", async () => {
    const source = answeredSource(), fixture = clientFor(source)
    const current = await readNativeVerificationQuestionSource(fixture.client, identity, 16)
    const earlier = await readNativeVerificationQuestionSource(fixture.client, identity, 16, { turnRelation: "earlier_turn" })
    expect(JSON.parse(current![0]!.summary)).not.toHaveProperty("turnRelation")
    expect(JSON.parse(earlier![0]!.summary)).toMatchObject({
      kind: "user_self_attestation", statementSource: "user_statement", turnRelation: "earlier_turn",
      stage: "user_input", question, options, answer: "Cork is my preference; café & <research> 🙂",
    })
    expect(earlier![0]!.referenceId).not.toBe(current![0]!.referenceId)
  })

  it("returns an empty result for a source identity outside the owned session", async () => {
    const source = answeredSource(), fixture = clientFor(source)
    await expect(readNativeVerificationQuestionSource(fixture.client, { ...identity, sessionId: "other-session" }, 16))
      .resolves.toEqual([])
  })

  it("fails closed on duplicate pairs and propagates DB errors carrying lineage-like messages", async () => {
    const source = answeredSource()
    await expect(readNativeVerificationQuestionSource(clientFor(source, { duplicatePair: true }).client, identity, 16))
      .resolves.toBeNull()

    const failures = [
      Object.assign(new Error("question_recovery_event_scope_invalid"), { code: "XX000" }),
      Object.assign(new Error("question_recovery_event_scope_invalid"), { severity: "ERROR" }),
      Object.assign(new Error("question_recovery_event_scope_invalid"), { detail: "database detail" }),
    ]
    for (const failure of failures) {
      await expect(readNativeVerificationQuestionSource(clientFor(source, { queryError: failure }).client, identity, 16))
        .rejects.toBe(failure)
    }

    const validatorError = new Error("question_recovery_event_scope_invalid")
    await expect(readNativeVerificationQuestionSource(clientFor(source, { queryError: validatorError }).client, identity, 16))
      .resolves.toBeNull()
  })
})
