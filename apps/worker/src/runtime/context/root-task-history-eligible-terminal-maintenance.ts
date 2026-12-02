import { Buffer } from "node:buffer"
import type pg from "pg"
import { TurnEngineError } from "../turns/turn-engine-output.js"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import {
  EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION, isRootTaskHistoryCoverageSemanticsVersion,
  type RootTaskHistoryCoverageSemanticsVersion,
} from "./root-task-history-origin.js"
import { isRelevantExplicitObjectiveTerminal, verifyExplicitObjectiveTerminalMembership } from "./root-task-history-explicit-terminal-maintenance.js"
import {
  assertRootTaskHistoryChronologyTransaction, parseRootTaskHistoryChronologyXid8,
  type RootTaskHistoryChronologyLock, type RootTaskHistoryChronologyOwner,
} from "./root-task-history-chronology-witness.js"
import {
  admitRootTaskHistoryEligibleSourceGeneration, revalidateRootTaskHistoryEligibleSourceGenerationAdmission,
  type RootTaskHistoryEligibleGenerationAdmission,
} from "./root-task-history-eligible-generation-maintenance.js"
import { isRootTaskHistoryEligibleSourceGeneration } from "./root-task-history-eligible-directory-generation.js"
import { isEligibleHistoryIdentifier, insertRootTaskHistoryEligibleRunCandidate } from "./root-task-history-eligible-run-insert.js"
import {
  readRootTaskHistoryEligibleCoverageCertificateStrict,
  type RootTaskHistoryEligibleCoverageCertificate,
} from "./root-task-history-eligible-coverage-certificate.js"
import {
  readRootTaskHistoryEligibleSource, type RootTaskHistoryEligibleSourceTuple,
} from "./root-task-history-eligible-window-source.js"

type Client = Pick<pg.PoolClient, "query">
type Scope = Readonly<{ userId: string; semanticsVersion: RootTaskHistoryCoverageSemanticsVersion }>
type Row = Record<string, unknown>
type Certificate = RootTaskHistoryEligibleCoverageCertificate
type PreparedCertificate = Certificate | null
type InvalidReason = "coverage_unavailable" | "source_incompatible" | "candidate_integrity_conflict"
export type RootTaskHistoryTerminalWitnessEvidence = "unavailable"
  | Readonly<{ terminalEventId: string; eventId: string; xid8: string }>
export type RootTaskHistoryEligibleTerminalMaintenanceResult =
  | Readonly<{ status: "ineligible" }>
  | Readonly<{ status: "maintained"; projection: "inserted" | "exact" }>
  | Readonly<{ status: "invalidated"; reason: InvalidReason; generation: string }>
export type RootTaskHistoryEligibleTerminalPreparation =
  | Readonly<{ status: "dormant" }>
  | Readonly<{ status: "prepared"; maintain: (evidence?: RootTaskHistoryTerminalWitnessEvidence) => Promise<RootTaskHistoryEligibleTerminalMaintenanceResult> }>

const OWNER_KEYS = ["userId", "sessionId", "turnId", "rootTaskId"] as const
const SOURCE_KEYS = ["userId", "sessionId", "turnId", "rootTaskId", "terminalEventId", "witnessEventId", "xid8", "semanticsVersion", "scopeKey"] as const
const CERTIFICATE_KEYS = ["userId", "semanticsVersion", "sourceGeneration", "producerRevision", "verifierRevision"] as const
const INCOMPATIBILITIES = ["ambiguous_raw_candidates", "locator_mismatch", "invalid_scope", "invalid_receipt"] as const
const MAX_INT8 = 9223372036854775807n
const SAVEPOINT = "root_history_eligible_terminal_projection"
const activeClients = new WeakSet<Client>()

function conflict(): TurnEngineError {
  return new TurnEngineError("persistence_conflict", "Root task history terminal maintenance could not be verified.")
}
function ownValues(value: unknown, keys: readonly string[]): Record<string, unknown> | undefined {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
    const own = Reflect.ownKeys(value)
    if (own.length !== keys.length || keys.some(key => !own.includes(key))) return undefined
    const result: Record<string, unknown> = {}
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (!descriptor || !("value" in descriptor)) return undefined
      result[key] = descriptor.value
    }
    return result
  } catch { return undefined }
}
function ownerSnapshot(value: unknown): RootTaskHistoryChronologyOwner {
  const row = ownValues(value, OWNER_KEYS)
  if (!row || OWNER_KEYS.some(key => !isEligibleHistoryIdentifier(row[key])
    || Buffer.from(row[key] as string, "utf8").toString("utf8") !== row[key])) throw conflict()
  return Object.freeze({ userId: row.userId as string, sessionId: row.sessionId as string,
    turnId: row.turnId as string, rootTaskId: row.rootTaskId as string })
}
function certificate(value: unknown, scope: Scope, admission: RootTaskHistoryEligibleGenerationAdmission): Certificate | null {
  if (ownValues(value, ["status"])?.status === "unavailable") return null
  const result = ownValues(value, ["status", "certificate"])
  if (!result || result.status !== "exact") throw conflict()
  const row = ownValues(result.certificate, CERTIFICATE_KEYS)
  if (!row || row.userId !== scope.userId || row.semanticsVersion !== scope.semanticsVersion
    || row.sourceGeneration !== admission.generation || !isRootTaskHistoryEligibleSourceGeneration(row.sourceGeneration)
    || !isRootTaskHistoryEligibleSourceGeneration(row.producerRevision)
    || !isRootTaskHistoryEligibleSourceGeneration(row.verifierRevision)) throw conflict()
  return Object.freeze({ userId: row.userId as string, semanticsVersion: row.semanticsVersion as number,
    sourceGeneration: row.sourceGeneration, producerRevision: row.producerRevision, verifierRevision: row.verifierRevision })
}
function sameCertificate(left: Certificate, right: Certificate): boolean {
  return CERTIFICATE_KEYS.every(key => left[key] === right[key])
}
function proofSource(value: unknown, owner: RootTaskHistoryChronologyOwner, xid8: string,
  semanticsVersion: RootTaskHistoryCoverageSemanticsVersion): RootTaskHistoryEligibleSourceTuple | undefined {
  const row = ownValues(value, SOURCE_KEYS)
  if (!row || row.userId !== owner.userId || row.sessionId !== owner.sessionId || row.turnId !== owner.turnId
    || row.rootTaskId !== owner.rootTaskId || !isEligibleHistoryIdentifier(row.terminalEventId)
    || !isEligibleHistoryIdentifier(row.witnessEventId) || row.xid8 !== xid8
    || parseRootTaskHistoryChronologyXid8(row.xid8) === undefined
    || row.semanticsVersion !== semanticsVersion
    || typeof row.scopeKey !== "string" || !/^[0-9a-f]{64}$/.test(row.scopeKey)) return undefined
  return Object.freeze({ userId: row.userId as string, sessionId: row.sessionId as string, turnId: row.turnId as string,
    rootTaskId: row.rootTaskId as string, terminalEventId: row.terminalEventId as string,
    witnessEventId: row.witnessEventId as string, xid8: row.xid8 as string,
    semanticsVersion: row.semanticsVersion as number, scopeKey: row.scopeKey })
}
function sourceDisposition(value: unknown, owner: RootTaskHistoryChronologyOwner, xid8: string, semanticsVersion: RootTaskHistoryCoverageSemanticsVersion):
  | { kind: "ineligible" } | { kind: "incompatible" } | { kind: "proved"; source: RootTaskHistoryEligibleSourceTuple } {
  const status = value && typeof value === "object" ? Object.getOwnPropertyDescriptor(value, "status")?.value : undefined
  if (status === "ineligible" && ownValues(value, ["status"])) return { kind: "ineligible" }
  if (status === "incompatible") {
    const row = ownValues(value, ["status", "reason"])
    if (!row || !INCOMPATIBILITIES.includes(row.reason as typeof INCOMPATIBILITIES[number])) throw conflict()
    return { kind: "incompatible" }
  }
  if (status === "proved") {
    const row = ownValues(value, ["status", "source"])
    if (!row) throw conflict()
    const source = proofSource(row.source, owner, xid8, semanticsVersion)
    return source ? { kind: "proved", source } : { kind: "incompatible" }
  }
  throw conflict()
}
function candidateConflict(error: unknown): boolean {
  if (error instanceof TurnEngineError) return error.code === "persistence_conflict"
  if (!error || typeof error !== "object") return false
  const code = Object.getOwnPropertyDescriptor(error, "code")?.value
  return code === "23503" || code === "23505" || code === "23514"
}
async function releaseSavepoint(client: Client): Promise<void> {
  const result = await client.query(`RELEASE SAVEPOINT ${SAVEPOINT}`)
  if (result.command !== "RELEASE") throw conflict()
}
async function rollbackSavepoint(client: Client): Promise<void> {
  const result = await client.query(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`)
  if (result.command !== "ROLLBACK") throw conflict()
  await releaseSavepoint(client)
}
async function bumpGeneration(client: Client, scope: Scope, lock: RootTaskHistoryChronologyLock,
  admission: RootTaskHistoryEligibleGenerationAdmission, reason: InvalidReason): Promise<RootTaskHistoryEligibleTerminalMaintenanceResult> {
  await revalidateRootTaskHistoryEligibleSourceGenerationAdmission(client, scope, admission)
  if (BigInt(admission.generation) >= MAX_INT8) throw conflict()
  const expected = (BigInt(admission.generation) + 1n).toString()
  const updated = await client.query<Row>(`UPDATE "agent_root_history_eligible_source_generations"
    SET "generation" = "generation" + 1::bigint
    WHERE "userId"=$1 AND "semanticsVersion"=$2 AND "generation"=$3::bigint
      AND "generation" < $4::bigint
    RETURNING "userId", "semanticsVersion", "generation"::text AS "generation"`,
  [scope.userId, scope.semanticsVersion, admission.generation, MAX_INT8.toString()])
  const row = updated.rows[0]
  if (updated.rowCount !== 1 || updated.rows.length !== 1 || !row || row.userId !== scope.userId
    || row.semanticsVersion !== scope.semanticsVersion || row.generation !== expected) throw conflict()
  await assertRootTaskHistoryChronologyTransaction(client, scope.userId, lock)
  return { status: "invalidated", reason, generation: expected }
}

/** Captures the existing generation and certificate before a terminal caller locks Session/Turn/Root rows. */
export async function prepareRootTaskHistoryEligibleTerminalMaintenance(client: Client,
  ownerInput: RootTaskHistoryChronologyOwner, lock: RootTaskHistoryChronologyLock,
  semanticsVersion: number = OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION): Promise<RootTaskHistoryEligibleTerminalPreparation> {
  if (!isRootTaskHistoryCoverageSemanticsVersion(semanticsVersion)) throw conflict()
  const owner = ownerSnapshot(ownerInput), lockXid8 = lock?.xid8
  if (lock?.userId !== owner.userId || parseRootTaskHistoryChronologyXid8(lockXid8) === undefined) throw conflict()
  const scope = Object.freeze({ userId: owner.userId, semanticsVersion })
  const admitted = await admitRootTaskHistoryEligibleSourceGeneration(client, scope, lock)
  if (lock.userId !== owner.userId || lock.xid8 !== lockXid8) throw conflict()
  if (admitted.status === "dormant") return Object.freeze({ status: "dormant" })

  const admission = admitted.admission
  const preparedCertificate = certificate(await readRootTaskHistoryEligibleCoverageCertificateStrict(client, scope, lock), scope, admission)
  if (lock.userId !== owner.userId || lock.xid8 !== lockXid8) throw conflict()
  await revalidateRootTaskHistoryEligibleSourceGenerationAdmission(client, scope, admission)
  const maintain = (evidence?: RootTaskHistoryTerminalWitnessEvidence) =>
    maintainTerminalSource(client, owner, scope, lock, lockXid8, admission, preparedCertificate, evidence)
  return Object.freeze({ status: "prepared", maintain })
}

async function maintainTerminalSource(client: Client, owner: RootTaskHistoryChronologyOwner, scope: Scope, lock: RootTaskHistoryChronologyLock,
  xid8: string, admission: RootTaskHistoryEligibleGenerationAdmission,
  preparedCertificate: PreparedCertificate, evidence?: RootTaskHistoryTerminalWitnessEvidence): Promise<RootTaskHistoryEligibleTerminalMaintenanceResult> {
  if (activeClients.has(client)) throw conflict()
  activeClients.add(client)
  try {
    await revalidateRootTaskHistoryEligibleSourceGenerationAdmission(client, scope, admission)
    const explicit = scope.semanticsVersion === EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION
    if (!explicit && evidence !== undefined) throw conflict()
    if (explicit && !await isRelevantExplicitObjectiveTerminal(client, owner)) return { status: "ineligible" }
    if (evidence === "unavailable") return await bumpGeneration(client, scope, lock, admission, "source_incompatible")
    const proof = await readRootTaskHistoryEligibleSource(client, owner, lock, scope.semanticsVersion)
    const disposition = sourceDisposition(proof, owner, evidence?.xid8 ?? xid8, scope.semanticsVersion)
    if (disposition.kind === "ineligible" && !explicit) return { status: "ineligible" }
    if (disposition.kind !== "proved" || (evidence && (disposition.source.terminalEventId !== evidence.terminalEventId
      || disposition.source.witnessEventId !== evidence.eventId))) return await bumpGeneration(client, scope, lock, admission, "source_incompatible")
    if (!preparedCertificate) return await bumpGeneration(client, scope, lock, admission, "coverage_unavailable")

    const candidate = Object.freeze({ ...disposition.source, sourceGeneration: admission.generation })
    const opened = await client.query(`SAVEPOINT ${SAVEPOINT}`)
    if (opened.command !== "SAVEPOINT") throw conflict()
    let projection: "inserted" | "exact"
    try {
      projection = evidence ? "exact" : await insertRootTaskHistoryEligibleRunCandidate(client, candidate)
      if (explicit && (projection === "inserted" || projection === "exact")) await verifyExplicitObjectiveTerminalMembership(client, candidate)
    } catch (error: unknown) {
      await rollbackSavepoint(client)
      if (candidateConflict(error)) return await bumpGeneration(client, scope, lock, admission, "candidate_integrity_conflict")
      throw error
    }
    if (projection !== "inserted" && projection !== "exact") {
      await rollbackSavepoint(client)
      throw conflict()
    }
    let coverageChanged = false
    try {
      await revalidateRootTaskHistoryEligibleSourceGenerationAdmission(client, scope, admission)
      const current = certificate(await readRootTaskHistoryEligibleCoverageCertificateStrict(client, scope, lock), scope, admission)
      coverageChanged = !current || !sameCertificate(current, preparedCertificate)
      if (!coverageChanged) {
        await releaseSavepoint(client)
        return { status: "maintained", projection }
      }
    } catch (error: unknown) {
      await rollbackSavepoint(client)
      throw error
    }
    await rollbackSavepoint(client)
    return await bumpGeneration(client, scope, lock, admission, "coverage_unavailable")
  } finally { activeClients.delete(client) }
}
