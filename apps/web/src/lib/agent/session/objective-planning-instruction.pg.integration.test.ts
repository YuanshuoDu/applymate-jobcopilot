import { randomUUID } from "node:crypto"
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"
import { PrismaClient } from "@prisma/client"
import { commandEventKey } from "@/lib/agent/control-plane/commands/transaction"
import { TaskMessageService } from "@/lib/agent/control-plane/commands/task-message-service"
import { buildAgentSourceMaterialFenceKey, OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT, projectObjectivePlanningPersonaFacts, redactSensitiveText } from "@jobcopilot/shared"
import { listConfirmedPersonaFacts, listDiscoveryPersonaFacts, OBJECTIVE_PLANNING_INSTRUCTION_KEY_PREFIX,
  setDiscoveryPersonaFactConsent, setObjectivePlanningPersonaFactConsent } from "@/lib/persona-facts"
import { objectivePlanningInstructionSourceRef } from "./objective-planning-instruction-source-binding"
import {
  editObjectivePlanningInstruction, listObjectivePlanningInstructions, revokeObjectivePlanningInstruction,
  saveObjectivePlanningInstruction,
} from "./objective-planning-instruction"

const DATABASE_NAME = "applymate_agent_brain_ci"
function disposableUrl(): string | null {
  const value = process.env.AGENT_RUNTIME_PG_TEST_URL
  if (!value) {
    if (process.env.AGENT_RUNTIME_PG_TEST_REQUIRED === "true") throw new Error("Planning instruction tests need the disposable CI database")
    return null
  }
  const url = new URL(value)
  if (process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true" || url.protocol !== "postgresql:" || url.hostname !== "127.0.0.1"
    || url.port !== "5432" || url.username !== "postgres" || url.password !== "postgres" || url.pathname !== `/${DATABASE_NAME}` || url.search || url.hash) {
    throw new Error("Planning instruction tests require the dedicated loopback disposable URL")
  }
  return value
}
const databaseUrl = disposableUrl(), describePg = databaseUrl ? describe : describe.skip
let prisma: PrismaClient | undefined
const owners = new Set<string>()
const mailboxSessions = new Set<string>()

async function createOwner(client: PrismaClient): Promise<string> {
  const id = `planning-instruction-owner-${randomUUID()}`
  owners.add(id)
  await client.user.create({ data: { id, email: `${id}@example.invalid` } })
  return id
}

async function createSource(client: PrismaClient, userId: string, parts: readonly unknown[] = [{ type: "text", text: "Prefer concise plans" }],
  delivery: "steer" | "follow_up" = "steer") {
  const sessionId = `planning-session-${randomUUID()}`, turnId = `planning-turn-${randomUUID()}`
  const inputId = randomUUID(), itemId = `planning-message-${randomUUID()}`, clientMessageId = randomUUID()
  const rootTaskId = `planning-root-${randomUUID()}`
  const disposition = delivery === "steer" ? "steered" : "queued_follow_up"
  await client.agentSession.create({ data: { id: sessionId, userId, goal: "Plan a job search", status: "running", source: "user" } })
  await client.agentTurn.create({ data: { id: turnId, sessionId, userId, status: "in_progress", source: "user",
    input: { schemaVersion: "test" }, modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {}, executionMode: "canonical_task_graph" } })
  await client.subAgentTask.create({ data: { id: rootTaskId, sessionId, turnId, rootTaskId, parentTaskId: null,
    path: `/${rootTaskId}`, depth: 0, role: "orchestrator", taskType: "root", status: "running", goal: "Plan the objective",
    constraints: [], successCriteria: [], allowedActions: [], context: {}, expectedOutputSchema: {} } })
  await client.agentTurn.update({ where: { id: turnId }, data: { rootTaskId } })
  await client.agentInput.create({ data: { id: inputId, sessionId, targetTurnId: turnId, userId, clientMessageId,
    delivery, status: "accepted", content: parts as never, acceptedSequence: BigInt(1) } })
  await client.agentItem.create({ data: { id: itemId, sessionId, turnId, type: "user_message", status: "completed", phase: "commentary",
    revision: 0, content: { clientMessageId, source: "user", disposition, parts } as never } })
  await client.agentEvent.create({ data: { id: randomUUID(), sessionId, turnId, itemId, taskId: null, sequence: BigInt(1),
    type: "input.accepted", actor: "user", correlationId: turnId, causationId: null, idempotencyKey: commandEventKey(clientMessageId),
    payload: { clientMessageId: redactSensitiveText(clientMessageId), delivery, disposition, inputId: redactSensitiveText(inputId), source: "user" } } })
  return { sessionId, turnId, inputId, rootTaskId, clientMessageId }
}

async function createMailboxSource(client: PrismaClient, userId: string) {
  const id = randomUUID(), sessionId = `mailbox-session-${id}`, turnId = `mailbox-turn-${id}`
  const rootTaskId = `mailbox-root-${id}`, taskId = `mailbox-child-${id}`
  mailboxSessions.add(sessionId)
  await client.agentSession.create({ data: { id: sessionId, userId, goal: "Plan a job search", status: "running", source: "user" } })
  await client.agentTurn.create({ data: { id: turnId, sessionId, userId, rootTaskId, status: "in_progress", source: "user",
    executionMode: "canonical_task_graph", input: { schemaVersion: "test" }, modelProfileSnapshot: {}, toolPolicySnapshot: {}, budgetSnapshot: {} } })
  const taskDefaults = { sessionId, turnId, rootTaskId, constraints: [], successCriteria: [], allowedActions: [], context: {}, expectedOutputSchema: {} }
  await client.subAgentTask.create({ data: { ...taskDefaults, id: rootTaskId, parentTaskId: null, path: `/${rootTaskId}`,
    depth: 0, role: "orchestrator", taskType: "root", status: "running", goal: "Plan the objective" } })
  await client.subAgentTask.create({ data: { ...taskDefaults, id: taskId, parentTaskId: rootTaskId, path: `/${rootTaskId}/${taskId}`,
    depth: 1, role: "researcher", taskType: "research", status: "running", goal: "Check the main result", attemptCount: 2,
    maxAttempts: 3, leaseOwner: "planning-instruction-fixture", leaseExpiresAt: new Date(Date.now() + 60_000) } })
  const accepted = await new TaskMessageService(client).send({ sessionId, taskId, userId,
    clientMessageId: `mailbox-source-${id}`, text: "Check the main result", expectedAttemptCount: 2 })
  return { sessionId, turnId, taskId, messageId: accepted.messageId, acceptedSequence: accepted.sequence }
}

describePg("objective planning instruction source and consent", () => {
  beforeAll(async () => { prisma = new PrismaClient({ datasources: { db: { url: databaseUrl! } } }); await prisma.$connect() })
  afterEach(async () => {
    if (!prisma) return
    // Outbox rows do not cascade with the session; the next suite drains the shared queue.
    for (const sessionId of mailboxSessions) {
      await prisma.agentOutbox.deleteMany({ where: { aggregateId: sessionId } })
    }
    mailboxSessions.clear()
    for (const id of owners) await prisma.user.delete({ where: { id } }).catch(() => undefined)
    owners.clear()
  })
  afterAll(async () => { await prisma?.$disconnect() })

  it("creates one exact-source instruction, replays idempotently, edits by CAS and revokes only objective-planning use", async () => {
    const client = prisma!, userId = await createOwner(client), source = await createSource(client, userId), requestId = randomUUID()
    const scope = { userId, sessionId: source.sessionId }
    const [first, replay] = await Promise.all([
      saveObjectivePlanningInstruction(client, scope, { sourceKind: "agent_input", sourceId: source.inputId, text: "Prefer concise plans", requestId }),
      saveObjectivePlanningInstruction(client, scope, { sourceKind: "agent_input", sourceId: source.inputId, text: "Prefer concise plans", requestId }),
    ])
    expect(replay.id).toBe(first.id)
    expect(first).toMatchObject({ sourceKind: "agent_input", sourceId: source.inputId, sourceSessionId: source.sessionId,
      sourceText: "Prefer concise plans", enabled: true })
    const stored = await client.personaFact.findUniqueOrThrow({ where: { id: first.id } })
    const sourceRef = objectivePlanningInstructionSourceRef({ sourceKind: "agent_input", sourceId: source.inputId })
    expect(stored).toMatchObject({ userId, category: "planning_instruction", source: "manual", sourceRef, allowedUses: ["objective_planning"] })
    expect(stored.evidence).toMatchObject({ sourceKind: "agent_input", sourceSessionId: source.sessionId, sourceTurnId: source.turnId,
      sourceId: source.inputId, acceptedSequence: "1", requestId })
    expect(await client.personaFact.count({ where: { userId, category: "planning_instruction", sourceRef } })).toBe(1)

    const generic = await listConfirmedPersonaFacts(userId, undefined, client)
    expect(generic.some(fact => fact.key === stored.key)).toBe(false)
    expect((await listDiscoveryPersonaFacts(userId, client)).some(fact => fact.id === first.id)).toBe(false)
    expect(await setDiscoveryPersonaFactConsent(userId, { factId: first.id, key: stored.key, expectedValue: stored.value,
      expectedNormalizedValue: stored.normalizedValue, expectedUpdatedAt: stored.updatedAt.toISOString(), enabled: true }, client)).toEqual({ kind: "not_found" })

    const replayedSource = await saveObjectivePlanningInstruction(client, scope, { sourceKind: "agent_input", sourceId: source.inputId, text: first.text, requestId })
    const revoked = await revokeObjectivePlanningInstruction(client, userId, { instructionId: first.id, expectedVersion: first.version })
    expect(revoked.enabled).toBe(false)
    expect(replayedSource.enabled).toBe(true)
    const afterRevokeReplay = await saveObjectivePlanningInstruction(client, scope, { sourceKind: "agent_input", sourceId: source.inputId, text: first.text, requestId })
    expect(afterRevokeReplay.enabled).toBe(false)
    await expect(editObjectivePlanningInstruction(client, userId, { instructionId: first.id,
      expectedVersion: revoked.version, text: "Edit while disabled" })).rejects.toMatchObject({ code: "planning_instruction_stale", status: 409 })
    const regrantRequestId = randomUUID()
    const explicitRegrant = await saveObjectivePlanningInstruction(client, scope, { sourceKind: "agent_input", sourceId: source.inputId,
      text: "Keep the plan concise", requestId: regrantRequestId })
    expect(explicitRegrant.id).toBe(first.id)
    expect(explicitRegrant.enabled).toBe(true)
    expect(explicitRegrant.text).toBe("Keep the plan concise")
    const reauthorizedRow = await client.personaFact.findUniqueOrThrow({ where: { id: first.id } })
    expect(reauthorizedRow.evidence).toMatchObject({ requestId: regrantRequestId, sourceId: source.inputId })

    const edited = await editObjectivePlanningInstruction(client, userId, { instructionId: first.id,
      expectedVersion: explicitRegrant.version, text: "Focus on remote teams" })
    expect(edited.text).toBe("Focus on remote teams")
    await expect(editObjectivePlanningInstruction(client, userId, { instructionId: first.id,
      expectedVersion: first.version, text: "Stale edit" })).rejects.toMatchObject({ code: "planning_instruction_stale", status: 409 })
    const listed = await listObjectivePlanningInstructions(client, scope)
    const listedInstruction = listed.instructions.find(instruction => instruction.id === first.id)
    expect(listedInstruction).toMatchObject({ text: edited.text, sourceSessionId: source.sessionId, sourceKind: "agent_input", sourceId: source.inputId })
    expect(listedInstruction).not.toHaveProperty("sourceTurnId")
    expect(listedInstruction).not.toHaveProperty("evidence")
    expect(listed.sources).toContainEqual(expect.objectContaining({ sourceKind: "agent_input", sourceId: source.inputId, turnId: source.turnId }))
  })

  it("rejects foreign owners and user messages that include attachments", async () => {
    const client = prisma!, owner = await createOwner(client), foreign = await createOwner(client), source = await createSource(client, owner)
    await expect(listObjectivePlanningInstructions(client, { userId: foreign, sessionId: source.sessionId }))
      .rejects.toMatchObject({ code: "planning_instruction_not_found", status: 404 })
    const contaminated = await createSource(client, owner, [{ type: "text", text: "Prefer concise plans" }, { type: "attachment", id: "file-1" }])
    await expect(saveObjectivePlanningInstruction(client, { userId: owner, sessionId: contaminated.sessionId }, {
      sourceKind: "agent_input", sourceId: contaminated.inputId, text: "Prefer concise plans", requestId: randomUUID(),
    })).rejects.toMatchObject({ code: "planning_instruction_source_invalid", status: 409 })
    expect(await client.personaFact.count({ where: { userId: owner, sourceRef: objectivePlanningInstructionSourceRef({ sourceKind: "agent_input", sourceId: contaminated.inputId }) } })).toBe(0)
  })

  it("uses the same exact Root proof for AgentInput listing, confirmation, and historical source reads", async () => {
    const client = prisma!, userId = await createOwner(client), source = await createSource(client, userId)
    const scope = { userId, sessionId: source.sessionId }
    const saved = await saveObjectivePlanningInstruction(client, scope, { sourceKind: "agent_input", sourceId: source.inputId,
      text: "Prefer concise plans", requestId: randomUUID() })
    await client.subAgentTask.update({ where: { id: source.rootTaskId }, data: { path: `/${source.rootTaskId}/wrong` } })
    const listed = await listObjectivePlanningInstructions(client, scope)
    expect(listed.sources).toEqual([])
    expect(listed.instructions).toContainEqual(expect.objectContaining({ id: saved.id, sourceText: null }))
    await expect(saveObjectivePlanningInstruction(client, scope, { sourceKind: "agent_input", sourceId: source.inputId,
      text: "Use a different plan", requestId: randomUUID() }))
      .rejects.toMatchObject({ code: "planning_instruction_source_invalid", status: 409 })
  })

  it("accepts both AgentInput follow-ups and exact task-targeted mailbox follow-ups as distinct source kinds", async () => {
    const client = prisma!, userId = await createOwner(client)
    const inputFollowUp = await createSource(client, userId, [{ type: "text", text: "Use the user's latest correction" }], "follow_up")
    const inputInstruction = await saveObjectivePlanningInstruction(client, { userId, sessionId: inputFollowUp.sessionId }, {
      sourceKind: "agent_input", sourceId: inputFollowUp.inputId, text: "Use the user's latest correction", requestId: randomUUID(),
    })
    expect(inputInstruction).toMatchObject({ sourceKind: "agent_input", sourceId: inputFollowUp.inputId,
      sourceText: "Use the user's latest correction" })

    const mailbox = await createMailboxSource(client, userId), scope = { userId, sessionId: mailbox.sessionId }
    const requestId = randomUUID(), text = "Check the main result"
    const [saved, replay] = await Promise.all([
      saveObjectivePlanningInstruction(client, scope, { sourceKind: "task_mailbox", sourceId: mailbox.messageId, text, requestId }),
      saveObjectivePlanningInstruction(client, scope, { sourceKind: "task_mailbox", sourceId: mailbox.messageId, text, requestId }),
    ])
    expect(replay.id).toBe(saved.id)
    expect(saved).toMatchObject({ sourceKind: "task_mailbox", sourceId: mailbox.messageId, sourceSessionId: mailbox.sessionId, sourceText: text })
    const ref = objectivePlanningInstructionSourceRef({ sourceKind: "task_mailbox", sourceId: mailbox.messageId })
    const stored = await client.personaFact.findUniqueOrThrow({ where: { id: saved.id } })
    expect(stored.sourceRef).toBe(ref)
    expect(stored.evidence).toMatchObject({ sourceKind: "task_mailbox", sourceId: mailbox.messageId, sourceTaskId: mailbox.taskId,
      sourceAttempt: 2, acceptedSequence: mailbox.acceptedSequence, requestId })
    const listed = await listObjectivePlanningInstructions(client, scope)
    expect(listed.sources).toContainEqual(expect.objectContaining({ sourceKind: "task_mailbox", sourceId: mailbox.messageId,
      turnId: mailbox.turnId, taskId: mailbox.taskId, attempt: 2, text }))
    expect(listed.instructions).toContainEqual(expect.objectContaining({ sourceKind: "task_mailbox", sourceId: mailbox.messageId, sourceText: text }))
  })

  it("serializes concurrent fresh reauthorizations and stores only the winning confirmed text", async () => {
    const client = prisma!, userId = await createOwner(client), source = await createSource(client, userId)
    const scope = { userId, sessionId: source.sessionId }, originalRequestId = randomUUID()
    const original = await saveObjectivePlanningInstruction(client, scope, { sourceKind: "agent_input", sourceId: source.inputId,
      text: "Initial instruction", requestId: originalRequestId })
    await revokeObjectivePlanningInstruction(client, userId, { instructionId: original.id, expectedVersion: original.version })
    const attempts = [
      { text: "Prefer a short plan", requestId: randomUUID() },
      { text: "Prefer a detailed plan", requestId: randomUUID() },
    ] as const
    const results = await Promise.allSettled(attempts.map(attempt => saveObjectivePlanningInstruction(client, scope, {
      sourceKind: "agent_input", sourceId: source.inputId, ...attempt,
    })))
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1)
    expect(results.filter(result => result.status === "rejected")).toHaveLength(1)
    const winnerIndex = results[0]?.status === "fulfilled" ? 0 : 1, winner = results[winnerIndex]!
    if (winner.status !== "fulfilled") throw new Error("Expected one serialized reauthorization")
    expect(results[1 - winnerIndex]).toMatchObject({ status: "rejected", reason: { code: "planning_instruction_source_conflict" } })
    expect(winner.value).toMatchObject({ id: original.id, text: attempts[winnerIndex]?.text, enabled: true })
    const persisted = await client.personaFact.findUniqueOrThrow({ where: { id: original.id } })
    expect(persisted.value).toBe(attempts[winnerIndex]?.text)
    expect(persisted.evidence).toMatchObject({ requestId: attempts[winnerIndex]?.requestId })
    expect(await client.personaFact.count({ where: { userId, category: "planning_instruction",
      sourceRef: objectivePlanningInstructionSourceRef({ sourceKind: "agent_input", sourceId: source.inputId }) } })).toBe(1)
  })

  it("enforces the exact shared-capacity boundary when reauthorizing an inactive instruction", async () => {
    const client = prisma!, userId = await createOwner(client), source = await createSource(client, userId)
    const scope = { userId, sessionId: source.sessionId }, original = await saveObjectivePlanningInstruction(client, scope, {
      sourceKind: "agent_input", sourceId: source.inputId, text: "Old instruction", requestId: randomUUID(),
    })
    const revoked = await revokeObjectivePlanningInstruction(client, userId, { instructionId: original.id, expectedVersion: original.version })
    const baseIds: string[] = []
    for (let index = 0; index < OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT; index += 1) {
      // Keep fixture keys compact so this case exercises the fact limit, not the byte limit.
      const id = `base-${randomUUID()}`, value = `capacity-${index}`
      baseIds.push(id)
      await client.personaFact.create({ data: { id, userId, key: value, category: "preference", value,
        normalizedValue: value, source: "manual", evidence: { label: value }, status: "confirmed", allowedUses: ["objective_planning"] } })
    }
    const requestId = randomUUID(), reauthorization = { sourceKind: "agent_input" as const, sourceId: source.inputId,
      text: "New instruction", requestId }
    await expect(saveObjectivePlanningInstruction(client, scope, reauthorization))
      .rejects.toMatchObject({ code: "planning_instruction_capacity_exceeded", status: 409 })
    expect((await client.personaFact.findUniqueOrThrow({ where: { id: original.id } })).updatedAt.toISOString()).toBe(revoked.updatedAt)
    await client.personaFact.delete({ where: { id: baseIds[0]! } })
    const reauthorized = await saveObjectivePlanningInstruction(client, scope, reauthorization)
    expect(reauthorized).toMatchObject({ id: original.id, text: reauthorization.text, enabled: true })
    expect(await client.personaFact.count({ where: { userId, allowedUses: { has: "objective_planning" }, status: "confirmed", revokedAt: null } }))
      .toBe(OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT)
  })

  it("admits the exact fact limit, rejects the next save, and still allows revoke to make room", async () => {
    const client = prisma!, userId = await createOwner(client), sources = await Promise.all([
      createSource(client, userId), createSource(client, userId),
    ])
    for (let index = 0; index < OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT - 1; index += 1) {
      const value = `value-${index}`
      await client.personaFact.create({ data: { id: `base-${randomUUID()}`, userId, key: `base-${index}`,
        category: "preference", value, normalizedValue: value, source: "manual", evidence: { label: `Base ${index}` },
        status: "confirmed", allowedUses: ["objective_planning"] } })
    }
    const requestIds = [randomUUID(), randomUUID()], texts = ["Plan concisely", "Also plan concisely"]
    const results = await Promise.allSettled(sources.map((source, index) => saveObjectivePlanningInstruction(client,
      { userId, sessionId: source.sessionId }, { sourceKind: "agent_input", sourceId: source.inputId, text: texts[index]!, requestId: requestIds[index]! })))
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1)
    expect(results.filter(result => result.status === "rejected")).toHaveLength(1)
    const winnerIndex = results[0]?.status === "fulfilled" ? 0 : 1, loserIndex = 1 - winnerIndex
    const winner = results[winnerIndex]!
    if (winner.status !== "fulfilled") throw new Error("Expected one serialized planning-instruction save")
    expect(results[loserIndex]).toMatchObject({ status: "rejected", reason: { code: "planning_instruction_capacity_exceeded", status: 409 } })
    expect(await client.personaFact.count({ where: { userId, category: "planning_instruction" } })).toBe(1)
    const revoked = await revokeObjectivePlanningInstruction(client, userId, { instructionId: winner.value.id, expectedVersion: winner.value.version })
    expect(revoked.enabled).toBe(false)
    const afterRevoke = await saveObjectivePlanningInstruction(client, { userId, sessionId: sources[loserIndex]!.sessionId }, {
      sourceKind: "agent_input", sourceId: sources[loserIndex]!.inputId, text: texts[loserIndex]!, requestId: requestIds[loserIndex]!,
    })
    expect(afterRevoke.enabled).toBe(true)
    expect(await client.personaFact.count({ where: { userId, allowedUses: { has: "objective_planning" }, status: "confirmed", revokedAt: null } }))
      .toBe(OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT)
  })

  it("rejects a prospective UTF-8 byte overflow without consuming its request key", async () => {
    const client = prisma!, userId = await createOwner(client), source = await createSource(client, userId)
    const now = new Date(), base = { id: randomUUID(), key: "byte-boundary-base", category: "preference",
      value: "x".repeat(3_200), normalizedValue: "x".repeat(3_200), source: "manual", evidence: { label: "Byte boundary" }, updatedAt: now }
    const requestId = randomUUID(), candidate = { id: randomUUID(), key: OBJECTIVE_PLANNING_INSTRUCTION_KEY_PREFIX + randomUUID(),
      category: "planning_instruction", value: "y".repeat(1_200), normalizedValue: "y".repeat(1_200), source: "manual",
      evidence: { label: "Objective planning instruction" }, updatedAt: now }
    expect(projectObjectivePlanningPersonaFacts([base]).kind).toBe("accepted")
    expect(projectObjectivePlanningPersonaFacts([base, candidate]).kind).toBe("overflow")
    await client.personaFact.create({ data: { ...base, userId, status: "confirmed", allowedUses: ["objective_planning"] } })
    await expect(saveObjectivePlanningInstruction(client, { userId, sessionId: source.sessionId }, {
      sourceKind: "agent_input", sourceId: source.inputId, text: candidate.value, requestId,
    })).rejects.toMatchObject({ code: "planning_instruction_capacity_exceeded", status: 409 })
    expect(await client.personaFact.count({ where: { userId, sourceRef: objectivePlanningInstructionSourceRef({ sourceKind: "agent_input", sourceId: source.inputId }) } })).toBe(0)
    const shortened = await saveObjectivePlanningInstruction(client, { userId, sessionId: source.sessionId }, {
      sourceKind: "agent_input", sourceId: source.inputId, text: "Short instruction", requestId,
    })
    expect(shortened.enabled).toBe(true)
  })

  it("overlaps a fact grant with an instruction save before the shared capacity lock admits one", async () => {
    const client = prisma!, userId = await createOwner(client), source = await createSource(client, userId)
    for (let index = 0; index < OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT - 1; index += 1) {
      const value = `existing-${index}`
      await client.personaFact.create({ data: { id: `cross-writer-${randomUUID()}`, userId, key: `cross_writer_${String(index).padStart(2, "0")}`,
        category: "preferences", value, normalizedValue: value, source: "manual", evidence: { label: `Existing ${index}` },
        status: "confirmed", allowedUses: ["objective_planning"], consentAt: new Date() } })
    }
    const candidate = await client.personaFact.create({ data: { id: `cross-writer-${randomUUID()}`, userId, key: "cross_writer_candidate",
      category: "preferences", value: "Dublin", normalizedValue: "dublin", source: "manual", evidence: { label: "Candidate location" },
      status: "confirmed", allowedUses: ["form_fill"], consentAt: new Date() } })
    const request = { sourceKind: "agent_input" as const, sourceId: source.inputId, text: "Prefer concise plans", requestId: randomUUID() }
    let signalLockHeld!: (result: { pid: number } | { error: unknown }) => void
    let releaseHeldLock!: () => void
    const lockHeld = new Promise<{ pid: number } | { error: unknown }>(resolve => { signalLockHeld = resolve })
    const hold = new Promise<void>(resolve => { releaseHeldLock = resolve })
    const sourceFenceKey = buildAgentSourceMaterialFenceKey(userId)
    const blocker = client.$transaction(async tx => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${sourceFenceKey}::text, 0))::text AS lock_acquired`
      const rows = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid()::int AS "pid"`
      const pid = rows[0]?.pid
      if (typeof pid !== "number") throw new Error("Expected the source-fence barrier backend PID")
      signalLockHeld({ pid })
      await hold
    }, { timeout: 30_000 }).catch(error => { signalLockHeld({ error }); throw error })
    const held = await lockHeld
    if ("error" in held) { await blocker; throw held.error }
    const holderPid = held.pid
    const race = Promise.allSettled([
      setObjectivePlanningPersonaFactConsent(userId, { factId: candidate.id, key: candidate.key, expectedValue: candidate.value,
        expectedNormalizedValue: candidate.normalizedValue, expectedUpdatedAt: candidate.updatedAt.toISOString(), enabled: true }, client),
      saveObjectivePlanningInstruction(client, { userId, sessionId: source.sessionId }, request),
    ])
    let blockedByBarrier = 0, barrierError: unknown
    const deadline = Date.now() + 10_000
    try {
      while (Date.now() < deadline) {
        const rows = await client.$queryRaw<{ waiting: number }[]>`
          SELECT COUNT(DISTINCT waiting.pid)::int AS "waiting"
          FROM pg_locks AS held
          JOIN pg_locks AS waiting
            ON waiting.locktype = held.locktype
            AND waiting.database IS NOT DISTINCT FROM held.database
            AND waiting.classid IS NOT DISTINCT FROM held.classid
            AND waiting.objid IS NOT DISTINCT FROM held.objid
            AND waiting.objsubid IS NOT DISTINCT FROM held.objsubid
          WHERE held.pid = ${holderPid} AND held.locktype = 'advisory' AND held.granted
            AND waiting.pid <> held.pid AND NOT waiting.granted
        `
        blockedByBarrier = rows[0]?.waiting ?? 0
        if (blockedByBarrier === 2) break
        await new Promise<void>(resolve => setTimeout(resolve, 10))
      }
    } catch (error) { barrierError = error }
    finally { releaseHeldLock() }
    await blocker
    const [grant, instruction] = await race
    if (barrierError) throw barrierError
    expect(blockedByBarrier).toBe(2)
    const grantAccepted = grant.status === "fulfilled" && grant.value.kind === "updated"
    const instructionAccepted = instruction.status === "fulfilled"
    expect(Number(grantAccepted) + Number(instructionAccepted)).toBe(1)

    if (grant.status === "fulfilled" && grant.value.kind === "updated") {
      expect(instruction).toMatchObject({ status: "rejected", reason: { code: "planning_instruction_capacity_exceeded", status: 409 } })
      expect(grant.value.fact.allowedUses).toContain("objective_planning")
      expect(await client.personaFact.count({ where: { userId, sourceRef: objectivePlanningInstructionSourceRef({ sourceKind: "agent_input", sourceId: source.inputId }) } })).toBe(0)
    } else {
      expect(grant).toMatchObject({ status: "fulfilled", value: { kind: "capacity_exceeded" } })
      if (instruction.status !== "fulfilled") throw new Error("Expected the serialized instruction save to win")
      expect(instruction.value.enabled).toBe(true)
      const unchanged = await client.personaFact.findUniqueOrThrow({ where: { id: candidate.id } })
      expect(unchanged.allowedUses).toEqual(["form_fill"])
      expect(unchanged.updatedAt).toEqual(candidate.updatedAt)
    }

    const active = await client.personaFact.findMany({ where: { userId, status: "confirmed", revokedAt: null,
      allowedUses: { has: "objective_planning" } }, orderBy: [{ key: "asc" }, { normalizedValue: "asc" }, { id: "asc" }],
      select: { id: true, key: true, category: true, value: true, normalizedValue: true, source: true, evidence: true, updatedAt: true } })
    const projection = projectObjectivePlanningPersonaFacts(active)
    expect(projection.kind).toBe("accepted")
    if (projection.kind !== "accepted") throw new Error("Serialized writes must leave a bounded Worker projection")
    expect(projection.payload.projection.facts).toHaveLength(OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT)
    expect(projection.payload.projection.facts.map(fact => fact.key)).toEqual(active.map(fact => fact.key))
  }, 30_000)

  it("keeps identical instruction saves and revoke available while a legacy projection is over capacity", async () => {
    const client = prisma!, userId = await createOwner(client), source = await createSource(client, userId)
    const scope = { userId, sessionId: source.sessionId }, requestId = randomUUID()
    const saved = await saveObjectivePlanningInstruction(client, scope, { sourceKind: "agent_input", sourceId: source.inputId,
      text: "Prefer concise plans", requestId })
    for (let index = 0; index < OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT + 1; index += 1) {
      const value = `legacy-${index}`
      await client.personaFact.create({ data: { id: `legacy-overflow-${randomUUID()}`, userId, key: `legacy_${String(index).padStart(2, "0")}`,
        category: "preferences", value, normalizedValue: value, source: "manual", evidence: { label: `Legacy ${index}` },
        status: "confirmed", allowedUses: ["objective_planning"], consentAt: new Date() } })
    }
    const before = await client.personaFact.findMany({ where: { userId, status: "confirmed", revokedAt: null, allowedUses: { has: "objective_planning" } },
      select: { id: true, key: true, category: true, value: true, normalizedValue: true, source: true, evidence: true, updatedAt: true } })
    expect(projectObjectivePlanningPersonaFacts(before).kind).toBe("overflow")

    const replay = await saveObjectivePlanningInstruction(client, scope, { sourceKind: "agent_input", sourceId: source.inputId,
      text: saved.text, requestId })
    expect(replay).toEqual(saved)
    const noOpEdit = await editObjectivePlanningInstruction(client, userId, { instructionId: saved.id, expectedVersion: saved.version, text: saved.text })
    expect(noOpEdit).toEqual(saved)
    const revoked = await revokeObjectivePlanningInstruction(client, userId, { instructionId: saved.id, expectedVersion: saved.version })
    expect(revoked.enabled).toBe(false)
    const after = await client.personaFact.findMany({ where: { userId, status: "confirmed", revokedAt: null, allowedUses: { has: "objective_planning" } },
      select: { id: true, key: true, category: true, value: true, normalizedValue: true, source: true, evidence: true, updatedAt: true } })
    expect(after).toHaveLength(OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT + 1)
    expect(projectObjectivePlanningPersonaFacts(after).kind).toBe("overflow")
  })
})
