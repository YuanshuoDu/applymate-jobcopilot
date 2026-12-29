import { randomUUID } from "node:crypto"
import { Prisma, type PrismaClient } from "@prisma/client"
import { acquireSourceMaterialFence } from "@/lib/agent/source-material-fence"
import { isObjectivePlanningInstructionFact, lockPersonaFacts, newObjectivePlanningInstructionKey,
  normalizePersonaFactValue, nextPersonaFactVersion,
  OBJECTIVE_PLANNING_INSTRUCTION_CATEGORY as CATEGORY,
  type ObjectivePlanningInstructionFact as Fact } from "@/lib/persona-facts"
import { checkObjectivePlanningPersonaCapacity, type ObjectivePlanningCapacityFact,
  type ObjectivePlanningPersonaCapacityChange, readObjectivePlanningPersonaDatabaseNow } from "@/lib/objective-planning-persona-capacity"
import { listObjectivePlanningInstructionSources, readObjectivePlanningInstructionSource, objectivePlanningInstructionEvidence,
  objectivePlanningInstructionSourceRef, objectivePlanningInstructionSourceRefs, objectivePlanningEvidenceMatchesSource,
  parseObjectivePlanningInstructionBinding, type ObjectivePlanningInstructionSelector,
  type ObjectivePlanningInstructionSource as VerifiedSource } from "./objective-planning-instruction-source-binding"

const PURPOSE = "objective_planning", MAX_TEXT_BYTES = 2_048, MAX_INSTRUCTIONS = 128
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
type Client = Prisma.TransactionClient
type Database = Pick<PrismaClient, "$transaction">
type Scope = Readonly<{ userId: string; sessionId: string }>
type SourceOption = Readonly<{ sourceKind: "agent_input"; sourceId: string; turnId: string; delivery: "steer" | "follow_up"
  text: string; acceptedSequence: string; createdAt: string }> | Readonly<{ sourceKind: "task_mailbox"; sourceId: string
  turnId: string; taskId: string; attempt: number; delivery: "follow_up"; text: string; acceptedSequence: string; createdAt: string }>
type Instruction = Readonly<{ id: string; sourceKind: "agent_input" | "task_mailbox"; sourceId: string; sourceSessionId: string
  sourceText: string | null; text: string
  enabled: boolean; version: string; createdAt: string; updatedAt: string }>
type ErrorCode = "invalid_planning_instruction" | "planning_instruction_not_found" | "planning_instruction_source_invalid"
  | "planning_instruction_source_conflict" | "planning_instruction_stale" | "planning_instruction_unavailable"
  | "planning_instruction_capacity_exceeded"

export class ObjectivePlanningInstructionError extends Error {
  constructor(readonly code: ErrorCode, readonly status: number) { super(code); this.name = "ObjectivePlanningInstructionError" }
}
function error(code: ErrorCode): never {
  const status = code === "planning_instruction_not_found" ? 404 : code === "planning_instruction_unavailable" ? 503
    : code === "invalid_planning_instruction" ? 400 : 409
  throw new ObjectivePlanningInstructionError(code, status)
}
function iso(value: unknown): string | null { return value instanceof Date && Number.isFinite(value.getTime()) ? value.toISOString() : null }
function text(value: unknown, limit = MAX_TEXT_BYTES): value is string {
  return typeof value === "string" && value.trim().length > 0 && value === value.trim() && value.length <= limit
    && Buffer.byteLength(value, "utf8") <= limit
}
function validId(value: unknown): value is string { return typeof value === "string" && value.length > 0 && value.length <= 128 && value.trim() === value }
function view(row: Fact, source: VerifiedSource | null, now?: Date): Instruction {
  const createdAt = iso(row.createdAt), updatedAt = iso(row.updatedAt)
  const binding = parseObjectivePlanningInstructionBinding(row.evidence, row.sourceRef)
  if (!createdAt || !updatedAt || !isObjectivePlanningInstructionFact(row) || !binding
    || source && !objectivePlanningEvidenceMatchesSource(row.evidence, row.sourceRef, source)) error("planning_instruction_unavailable")
  return { id: row.id, ...binding.selector, sourceSessionId: binding.sourceSessionId, sourceText: source?.text ?? null, text: row.value,
    enabled: row.status === "confirmed" && row.revokedAt === null && row.allowedUses.includes(PURPOSE)
      && (!row.expiresAt || !!now && row.expiresAt > now), version: updatedAt, createdAt, updatedAt }
}

export async function listObjectivePlanningInstructions(database: Database, scope: Scope): Promise<{
  sources: readonly SourceOption[]; instructions: readonly Instruction[]
}> {
  return database.$transaction(async tx => {
    const session = await tx.agentSession.findFirst({ where: { id: scope.sessionId, userId: scope.userId }, select: { id: true } })
    if (!session) error("planning_instruction_not_found")
    const now = await readObjectivePlanningPersonaDatabaseNow(tx)
    if (!now) error("planning_instruction_unavailable")
    const verifiedSources = await listObjectivePlanningInstructionSources(tx, scope.userId, scope.sessionId)
    const sources: SourceOption[] = verifiedSources.map(source => source.sourceKind === "task_mailbox"
      ? { sourceKind: source.sourceKind, sourceId: source.sourceId, turnId: source.turnId, taskId: source.taskId,
        attempt: source.attempt, delivery: source.delivery, text: source.text, acceptedSequence: source.acceptedSequence, createdAt: source.createdAt }
      : { sourceKind: source.sourceKind, sourceId: source.sourceId, turnId: source.turnId, delivery: source.delivery,
        text: source.text, acceptedSequence: source.acceptedSequence, createdAt: source.createdAt })
    const rows = await tx.personaFact.findMany({ where: { userId: scope.userId, category: CATEGORY, sourceRef: { not: null } },
      orderBy: [{ key: "asc" }, { id: "asc" }], take: MAX_INSTRUCTIONS + 1 }) as unknown as Fact[]
    if (rows.length > MAX_INSTRUCTIONS) error("planning_instruction_unavailable")
    const instructions: Instruction[] = []
    for (const row of rows) {
      if (!isObjectivePlanningInstructionFact(row) || !validId(row.id) || !text(row.value, MAX_TEXT_BYTES)) error("planning_instruction_unavailable")
      const binding = parseObjectivePlanningInstructionBinding(row.evidence, row.sourceRef)
      if (!binding) error("planning_instruction_unavailable")
      const source = await readObjectivePlanningInstructionSource(tx, scope.userId, binding.sourceSessionId, binding.selector,
        { historical: true, lockRows: false })
      if (source && !objectivePlanningEvidenceMatchesSource(row.evidence, row.sourceRef, source)) error("planning_instruction_unavailable")
      instructions.push(view(row, source, now))
    }
    return { sources, instructions }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead })
}

function normalizeText(value: unknown): string {
  if (typeof value !== "string") error("invalid_planning_instruction")
  const result = value.trim()
  if (!result || result.length > MAX_TEXT_BYTES || Buffer.byteLength(result, "utf8") > MAX_TEXT_BYTES) error("invalid_planning_instruction")
  return result
}
function expectedDate(value: unknown): Date {
  if (typeof value !== "string") error("invalid_planning_instruction")
  const date = new Date(value)
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== value) error("invalid_planning_instruction")
  return date
}
function requestId(value: unknown): string { if (typeof value !== "string" || !UUID.test(value)) error("invalid_planning_instruction"); return value }
function sourceId(scope: Scope, value: unknown): string {
  if (!validId(scope.userId) || !validId(scope.sessionId) || typeof value !== "string" || !UUID.test(value)) error("invalid_planning_instruction")
  return value
}
function existingFact(rows: readonly Fact[], source: VerifiedSource): Fact | null {
  if (rows.length > 1 || rows.some(row => !isObjectivePlanningInstructionFact(row)
    || !objectivePlanningEvidenceMatchesSource(row.evidence, row.sourceRef, source))) error("planning_instruction_unavailable")
  return rows[0] ?? null
}
function enabled(row: Fact, now: Date): boolean { return row.status === "confirmed" && row.revokedAt === null
  && row.allowedUses.includes(PURPOSE) && (!row.expiresAt || row.expiresAt > now) }
function factForSource(tx: Client, userId: string, selector: ObjectivePlanningInstructionSelector): Promise<Fact[]> {
  return tx.personaFact.findMany({ where: { userId, category: CATEGORY, sourceRef: { in: [...objectivePlanningInstructionSourceRefs(selector)] } }, take: 2 }) as unknown as Promise<Fact[]>
}
function capacityFact(row: Fact, patch: Partial<Fact> = {}): ObjectivePlanningCapacityFact {
  return { ...row, ...patch }
}
async function assertCapacity(tx: Client, userId: string, changes: readonly ObjectivePlanningPersonaCapacityChange[], now: Date): Promise<void> {
  const result = await checkObjectivePlanningPersonaCapacity(tx, userId, changes, now)
  if (result.kind === "capacity_exceeded") error("planning_instruction_capacity_exceeded")
  if (result.kind === "stale") error("planning_instruction_stale")
  if (result.kind === "unavailable") error("planning_instruction_unavailable")
}
async function saveFact(tx: Client, input: { userId: string; source: VerifiedSource; text: string; requestId: string; now: Date }): Promise<Fact> {
  const selector = { sourceKind: input.source.sourceKind, sourceId: input.source.sourceId }
  const sourceRef = objectivePlanningInstructionSourceRef(selector)
  const previous = existingFact(await factForSource(tx, input.userId, selector), input.source)
  const now = input.now, normalizedValue = normalizePersonaFactValue(input.text), evidence = objectivePlanningInstructionEvidence(input.source, input.requestId)
  const persistedEvidence = evidence as Prisma.InputJsonValue
  if (previous) {
    const priorEvidence = parseObjectivePlanningInstructionBinding(previous.evidence, previous.sourceRef)
    if (priorEvidence?.requestId === input.requestId) {
      if (previous.value !== input.text) error("planning_instruction_source_conflict")
      return previous
    }
    if (enabled(previous, now)) {
      if (previous.value !== input.text || previous.normalizedValue !== normalizedValue) error("planning_instruction_source_conflict")
      return previous
    }
    if (previous.status !== "confirmed" || previous.revokedAt !== null) error("planning_instruction_stale")
    const conflictingText = await tx.personaFact.findMany({ where: { userId: input.userId, key: previous.key,
      normalizedValue, id: { not: previous.id } }, take: 1 })
    if (conflictingText.length) error("planning_instruction_source_conflict")
    const updatedAt = nextPersonaFactVersion(previous.updatedAt, now)
    const allowedUses = [...new Set([...previous.allowedUses, PURPOSE])]
    await assertCapacity(tx, input.userId, [{ before: null, after: capacityFact(previous, { sourceRef, value: input.text,
      normalizedValue, evidence, allowedUses, status: "confirmed", revokedAt: null, expiresAt: null, updatedAt }) }], now)
    const result = await tx.personaFact.updateMany({ where: { id: previous.id, userId: input.userId, key: previous.key,
      category: CATEGORY, source: previous.source, sourceRef: previous.sourceRef, value: previous.value,
      normalizedValue: previous.normalizedValue, status: previous.status, revokedAt: null,
      expiresAt: previous.expiresAt, updatedAt: previous.updatedAt }, data: { sourceRef, value: input.text, normalizedValue,
      allowedUses, status: "confirmed", revokedAt: null, expiresAt: null,
      consentAt: now, updatedAt, evidence: persistedEvidence } })
    if (result.count !== 1) error("planning_instruction_stale")
    return { ...previous, sourceRef, value: input.text, normalizedValue, allowedUses: [...new Set([...previous.allowedUses, PURPOSE])],
      status: "confirmed", revokedAt: null, expiresAt: null, consentAt: now, updatedAt, evidence: persistedEvidence }
  }
  const id = randomUUID(), key = newObjectivePlanningInstructionKey()
  const candidate: ObjectivePlanningCapacityFact = { id, userId: input.userId, key, category: CATEGORY, value: input.text,
    normalizedValue, source: "manual", evidence, updatedAt: now, allowedUses: [PURPOSE], status: "confirmed",
    revokedAt: null, expiresAt: null }
  await assertCapacity(tx, input.userId, [{ before: null, after: candidate }], now)
  return tx.personaFact.create({ data: { id, userId: input.userId, key, category: CATEGORY, value: input.text,
    normalizedValue, source: "manual", sourceRef, evidence: persistedEvidence, confidence: 1, status: "confirmed",
    allowedUses: [PURPOSE], consentAt: now } }) as unknown as Promise<Fact>
}

export async function saveObjectivePlanningInstruction(database: Database, scope: Scope, raw: {
  sourceKind: unknown; sourceId: unknown; text: unknown; requestId: unknown
}): Promise<Instruction> {
  if (!validId(scope.userId) || !validId(scope.sessionId) || (raw.sourceKind !== "agent_input" && raw.sourceKind !== "task_mailbox")) error("invalid_planning_instruction")
  const selector = { sourceKind: raw.sourceKind, sourceId: sourceId(scope, raw.sourceId) } as ObjectivePlanningInstructionSelector
  const value = normalizeText(raw.text), request = requestId(raw.requestId)
  return database.$transaction(async tx => {
    await acquireSourceMaterialFence(tx, [scope.userId]); await lockPersonaFacts(tx, scope.userId)
    const session = await tx.agentSession.findFirst({ where: { id: scope.sessionId, userId: scope.userId }, select: { id: true } })
    if (!session) error("planning_instruction_not_found")
    const source = await readObjectivePlanningInstructionSource(tx, scope.userId, scope.sessionId, selector)
    if (!source) error("planning_instruction_source_invalid")
    const now = await readObjectivePlanningPersonaDatabaseNow(tx)
    if (!now) error("planning_instruction_unavailable")
    const row = await saveFact(tx, { userId: scope.userId, source, text: value, requestId: request, now })
    return view(row, source, now)
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })
}

async function ownedInstruction(tx: Client, userId: string, instructionId: unknown): Promise<Fact> {
  if (!validId(userId) || !validId(instructionId)) error("invalid_planning_instruction")
  const rows = await tx.personaFact.findMany({ where: { id: instructionId, userId, category: CATEGORY, sourceRef: { not: null } }, take: 2 }) as unknown as Fact[]
  if (!rows.length) error("planning_instruction_not_found")
  if (rows.length !== 1 || !isObjectivePlanningInstructionFact(rows[0]!)) error("planning_instruction_unavailable")
  return rows[0]!
}
async function instructionSource(tx: Client, userId: string, row: Fact): Promise<{
  source: VerifiedSource | null; binding: NonNullable<ReturnType<typeof parseObjectivePlanningInstructionBinding>>
}> {
  const binding = parseObjectivePlanningInstructionBinding(row.evidence, row.sourceRef)
  if (!binding) error("planning_instruction_unavailable")
  const source = await readObjectivePlanningInstructionSource(tx, userId, binding.sourceSessionId, binding.selector,
    { historical: true, lockRows: true })
  if (source && !objectivePlanningEvidenceMatchesSource(row.evidence, row.sourceRef, source)) error("planning_instruction_unavailable")
  return { source, binding }
}

export async function editObjectivePlanningInstruction(database: Database, userId: string, raw: {
  instructionId: unknown; expectedVersion: unknown; text: unknown
}): Promise<Instruction> {
  const value = normalizeText(raw.text), expected = expectedDate(raw.expectedVersion)
  return database.$transaction(async tx => {
    await acquireSourceMaterialFence(tx, [userId]); await lockPersonaFacts(tx, userId)
    const row = await ownedInstruction(tx, userId, raw.instructionId)
    const now = await readObjectivePlanningPersonaDatabaseNow(tx)
    if (!now) error("planning_instruction_unavailable")
    if (!enabled(row, now)) error("planning_instruction_stale")
    if (row.updatedAt.toISOString() !== raw.expectedVersion || !isObjectivePlanningInstructionFact(row)) error("planning_instruction_stale")
    const binding = await instructionSource(tx, userId, row)
    if (row.value === value) return view(row, binding.source, now)
    const normalizedValue = normalizePersonaFactValue(value), updatedAt = nextPersonaFactVersion(row.updatedAt, now)
    const conflict = await tx.personaFact.findMany({ where: { userId, key: row.key, normalizedValue, id: { not: row.id } }, take: 1 })
    if (conflict.length) error("planning_instruction_source_conflict")
    await assertCapacity(tx, userId, [{ before: capacityFact(row), after: capacityFact(row, { value, normalizedValue, updatedAt }) }], now)
    const result = await tx.personaFact.updateMany({ where: { id: row.id, userId, key: row.key, sourceRef: row.sourceRef,
      updatedAt: expected, status: "confirmed", revokedAt: null }, data: { value, normalizedValue, updatedAt } })
    if (result.count !== 1) error("planning_instruction_stale")
    return view({ ...row, value, normalizedValue, updatedAt }, binding.source, now)
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })
}

export async function revokeObjectivePlanningInstruction(database: Database, userId: string, raw: {
  instructionId: unknown; expectedVersion: unknown
}): Promise<Instruction> {
  const expected = expectedDate(raw.expectedVersion)
  return database.$transaction(async tx => {
    await acquireSourceMaterialFence(tx, [userId]); await lockPersonaFacts(tx, userId)
    const row = await ownedInstruction(tx, userId, raw.instructionId)
    const binding = await instructionSource(tx, userId, row)
    if (row.status !== "confirmed" || row.revokedAt !== null || !row.allowedUses.includes(PURPOSE)) return view(row, binding.source)
    if (row.updatedAt.toISOString() !== raw.expectedVersion) error("planning_instruction_stale")
    const allowedUses = row.allowedUses.filter(use => use !== PURPOSE), updatedAt = nextPersonaFactVersion(row.updatedAt, row.updatedAt)
    const result = await tx.personaFact.updateMany({ where: { id: row.id, userId, key: row.key, sourceRef: row.sourceRef,
      updatedAt: expected, status: "confirmed", revokedAt: null }, data: { allowedUses, updatedAt } })
    if (result.count !== 1) error("planning_instruction_stale")
    return view({ ...row, allowedUses, updatedAt }, binding.source)
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })
}
