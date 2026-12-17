import { describe, expect, it } from "vitest"
import type { PoolClient } from "pg"
import {
  hasExactSubmitTerminalObservation,
  persistSubmitTerminalObservation,
  persistSuccessfulSubmitTerminalObservation,
  readExactSuccessfulSubmitTerminalObservationId,
  type SubmitTerminalProofIdentity,
} from "./application-submit-success-terminal-observation.js"

const identity: SubmitTerminalProofIdentity = {
  applicationTaskId: "application-a", userId: "user-a", jobId: "job-a", sessionId: "session-a",
  fillTurnId: "turn-a", workerTaskId: "worker-a", approvalId: "approval-a", constraintHash: "c".repeat(64),
}
const observation = { terminalState: "completed" as const, attemptsMade: 2, attempts: 3 }
const proof = { ...identity, receiptId: identity.approvalId, ...observation }
const task = { status: "submitted", checkpoint: "submission_verified", workerTaskId: identity.workerTaskId }
const job = { status: "applied", workflowState: "submitted", appliedAt: new Date("2026-12-01T10:00:00Z") }
const attempt = { id: "attempt-a", userId: identity.userId, jobId: identity.jobId, receiptId: identity.approvalId,
  constraintHash: identity.constraintHash, artifactHash: "a".repeat(64), state: "submitted",
  responseRef: `application:${identity.applicationTaskId}`, errorCode: null }
const approval = { id: identity.approvalId, userId: identity.userId, sessionId: identity.sessionId,
  turnId: identity.fillTurnId, taskId: identity.applicationTaskId, jobId: identity.jobId,
  type: "submit_application", toolCallId: `application-submit:${identity.applicationTaskId}`,
  status: "consumed", scopeHash: identity.constraintHash, resourceHash: attempt.artifactHash,
  consumedAt: new Date("2026-12-01T09:00:00Z"), payload: { applicationTaskId: identity.applicationTaskId, jobId: identity.jobId } }

function client(options: {
  task?: Record<string, unknown> | null; job?: Record<string, unknown> | null
  attempt?: Record<string, unknown> | null; approval?: Record<string, unknown> | null
  events?: unknown[]
  eventIds?: unknown[]
} = {}) {
  const events = [...(options.events ?? [])]
  const calls: string[] = []
  const query = async (sql: string, values?: unknown[]) => {
    calls.push(sql)
    if (sql.includes("FROM \"application_tasks\"")) return { rows: options.task === null ? [] : [options.task ?? task], rowCount: options.task === null ? 0 : 1 }
    if (sql.includes("FROM \"Job\"")) return { rows: options.job === null ? [] : [options.job ?? job], rowCount: options.job === null ? 0 : 1 }
    if (sql.includes("FROM \"submission_attempt\"")) return { rows: options.attempt === null ? [] : [options.attempt ?? attempt], rowCount: options.attempt === null ? 0 : 1 }
    if (sql.includes("FROM \"agent_approvals\"")) return { rows: options.approval === null ? [] : [options.approval ?? approval], rowCount: options.approval === null ? 0 : 1 }
    if (sql.includes("FROM \"application_task_events\"")) return {
      rows: events.map((data, index) => ({ data, id: options.eventIds ? options.eventIds[index] : `observation-${index + 1}` })),
      rowCount: events.length,
    }
    if (sql.includes("INSERT INTO \"application_task_events\"")) {
      events.push(JSON.parse(String(values?.[1])) as unknown)
      return { rows: [], rowCount: 1 }
    }
    throw new Error("unexpected query in terminal observation fixture")
  }
  return { client: { query } as unknown as PoolClient, calls, events }
}

describe("successful submit terminal observation", () => {
  it("writes a closed completed proof only after exact task, Job, approval, and submitted attempt agree", async () => {
    const fixture = client()

    await expect(persistSuccessfulSubmitTerminalObservation(fixture.client, identity, observation)).resolves.toBe(true)

    expect(fixture.calls.map(sql => sql.includes("FROM \"application_task_events\"") ? "read-proof"
      : sql.includes("INSERT INTO \"application_task_events\"") ? "write-proof"
      : sql.includes("FROM \"application_tasks\"") ? "task" : sql.includes("FROM \"Job\"") ? "job"
      : sql.includes("FROM \"submission_attempt\"") ? "attempt" : "approval"))
      .toEqual(["task", "job", "attempt", "approval", "read-proof", "write-proof"])
    expect(fixture.events).toEqual([proof])
    expect(Object.keys(fixture.events[0] as object).sort()).toEqual(Object.keys(proof).sort())
  })

  it("replays only the identical completed proof and counters", async () => {
    const fixture = client({ events: [proof] })

    await expect(persistSuccessfulSubmitTerminalObservation(fixture.client, identity, observation)).resolves.toBe(true)
    await expect(persistSuccessfulSubmitTerminalObservation(fixture.client, identity, { ...observation, attemptsMade: 1 })).resolves.toBe(false)
    await expect(persistSuccessfulSubmitTerminalObservation(fixture.client, identity, { ...observation, terminalState: "failed" })).resolves.toBe(false)

    expect(fixture.events).toEqual([proof])
    expect(fixture.calls.some(sql => sql.startsWith("INSERT INTO"))).toBe(false)
  })

  it("accepts only a unique exact durable completed observation when the queue record is absent", async () => {
    const exact = client({ events: [proof] })
    const invalidCounters = client({ events: [{ ...proof, attempts: 0 }] })
    const failed = client({ events: [{ ...proof, terminalState: "failed", attemptsMade: 3 }] })
    const extraField = client({ events: [{ ...proof, arbitrary: "not-closed" }] })
    const duplicate = client({ events: [proof, proof] })

    await expect(persistSuccessfulSubmitTerminalObservation(exact.client, identity)).resolves.toBe(true)
    await expect(persistSuccessfulSubmitTerminalObservation(invalidCounters.client, identity)).resolves.toBe(false)
    await expect(persistSuccessfulSubmitTerminalObservation(failed.client, identity)).resolves.toBe(false)
    await expect(persistSuccessfulSubmitTerminalObservation(extraField.client, identity)).resolves.toBe(false)
    await expect(persistSuccessfulSubmitTerminalObservation(duplicate.client, identity)).resolves.toBe(false)
    expect(await hasExactSubmitTerminalObservation(exact.client, identity)).toBe(true)
  })

  it("reads only the one verified completed observation ID for a matching replay", async () => {
    const exact = client({ events: [proof] })
    expect(await readExactSuccessfulSubmitTerminalObservationId(exact.client, identity, observation)).toBe("observation-1")
    expect(await readExactSuccessfulSubmitTerminalObservationId(exact.client, identity)).toBe("observation-1")
    expect(await readExactSuccessfulSubmitTerminalObservationId(exact.client, identity, { ...observation, attemptsMade: 1 })).toBeNull()
    expect(exact.calls).toHaveLength(3)
    expect(exact.calls.every(sql => sql.includes('SELECT "data", "id"') && sql.includes("LIMIT 2 FOR SHARE"))).toBe(true)
  })

  it.each([
    { events: [proof, proof] },
    { events: [{ ...proof, approvalId: "other-approval" }] },
    { events: [{ ...proof, extra: true }] },
    { events: [{ ...proof, terminalState: "failed", attemptsMade: 3 }] },
    { events: [proof], eventIds: [] },
    { events: [proof], eventIds: [" invalid "] },
  ])("returns no observation ID for an ambiguous or incompatible receipt", async options => {
    expect(await readExactSuccessfulSubmitTerminalObservationId(client(options).client, identity)).toBeNull()
  })

  it.each([
    ["unsubmitted task", { task: { ...task, status: "filling" } }],
    ["wrong checkpoint", { task: { ...task, checkpoint: "form_filled" } }],
    ["wrong worker", { task: { ...task, workerTaskId: "worker-other" } }],
    ["unapplied Job", { job: { ...job, status: "saved" } }],
    ["wrong workflow", { job: { ...job, workflowState: "submitting" } }],
    ["unconsumed approval", { approval: { ...approval, status: "approved" } }],
    ["wrong approval action", { approval: { ...approval, type: "review_application" } }],
    ["wrong approval tool call", { approval: { ...approval, toolCallId: "application-submit:other" } }],
    ["wrong approval task payload", { approval: { ...approval, payload: { applicationTaskId: "other", jobId: identity.jobId } } }],
    ["wrong approval constraint", { approval: { ...approval, scopeHash: "d".repeat(64) } }],
    ["wrong approval artifact", { approval: { ...approval, resourceHash: "b".repeat(64) } }],
    ["wrong attempt state", { attempt: { ...attempt, state: "reserved" } }],
    ["wrong native response", { attempt: { ...attempt, responseRef: "provider-private-id" } }],
    ["wrong attempt constraint", { attempt: { ...attempt, constraintHash: "d".repeat(64) } }],
  ] as const)("does not write a success proof for %s", async (_label, override) => {
    const fixture = client(override)

    await expect(persistSuccessfulSubmitTerminalObservation(fixture.client, identity, observation)).resolves.toBe(false)
    expect(fixture.events).toHaveLength(0)
    expect(fixture.calls.some(sql => sql.startsWith("INSERT INTO"))).toBe(false)
  })

  it("does not write a new proof without a completed observation", async () => {
    const fixture = client()
    await expect(persistSuccessfulSubmitTerminalObservation(fixture.client, identity)).resolves.toBe(false)
    expect(fixture.events).toHaveLength(0)
  })

  it("keeps generic terminal replay exact for non-success recovery", async () => {
    const failed = { terminalState: "failed" as const, attemptsMade: 3, attempts: 3 }
    const fixture = client()
    await expect(persistSubmitTerminalObservation(fixture.client, identity, failed)).resolves.toBe(true)
    await expect(persistSubmitTerminalObservation(fixture.client, identity, { ...failed, attemptsMade: 4 })).resolves.toBe(false)
    expect(fixture.events).toEqual([{ ...identity, receiptId: identity.approvalId, ...failed }])
  })
})
