import { Buffer } from "node:buffer"
import type { TenantScope } from "@jobcopilot/agent-protocol"
import type pg from "pg"
import { TurnEngineError } from "../turns/turn-engine-output.js"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION } from "./objective-history-projection.js"
import {
  EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION, type RootTaskHistoryCoverageSemanticsVersion,
} from "./root-task-history-origin.js"
import { acquireRootTaskHistoryChronologyLock, type RootTaskHistoryChronologyLock } from "./root-task-history-chronology-witness.js"
import {
  issueRootTaskHistoryEligibleCoverageCertificate, readRootTaskHistoryEligibleCoverageCertificate,
  type RootTaskHistoryEligibleCoverageCertificate,
} from "./root-task-history-eligible-coverage-certificate.js"
import {
  beginOrResumeRootTaskHistoryEligibleCoverageCheckpoint, readRootTaskHistoryEligibleCoverageCheckpoint,
} from "./root-task-history-eligible-coverage-checkpoint.js"
import { runRootTaskHistoryEligibleCoverageStep } from "./root-task-history-eligible-coverage-step.js"
import {
  isRootTaskHistoryEligibleSourceGeneration, ROOT_TASK_HISTORY_ELIGIBLE_INITIAL_GENERATION,
} from "./root-task-history-eligible-directory-generation.js"
import { bootstrapRootTaskHistoryEligibleSourceGeneration } from "./root-task-history-eligible-generation-maintenance.js"
import { readRootTaskHistoryEligibleSourceGenerationForUpdate } from "./root-task-history-eligible-generation.js"
import { runRootTaskHistoryExplicitConsentGenerationBuild } from "./root-task-history-explicit-consent-generation.js"
import { isEligibleHistoryIdentifier } from "./root-task-history-eligible-run-insert.js"
import { ROOT_TASK_HISTORY_ELIGIBLE_SESSION_PAGE_SIZE } from "./root-task-history-eligible-session-page.js"
import {
  beginOrResumeRootTaskHistoryEligibleVerifierCheckpoint, readRootTaskHistoryEligibleVerifierCheckpoint,
} from "./root-task-history-eligible-verifier-checkpoint.js"
import { runRootTaskHistoryEligibleVerifierStep } from "./root-task-history-eligible-verifier-step.js"

type Client = pg.PoolClient
export type RootTaskHistoryEligibleOwnerBuildAdmission = (client: Pick<Client, "query">, scope: TenantScope) => Promise<boolean>
type Owner = Readonly<{ userId: string; semanticsVersion: RootTaskHistoryCoverageSemanticsVersion }>
export type RootTaskHistoryEligibleOwnerBuildIntent = Readonly<{ expectedConsentVersion: number }> & (
  Readonly<{ kind: "bootstrap" }> | Readonly<{ kind: "advance"; expectedSourceGeneration: string }>
)
const UNAVAILABLE = Object.freeze({ status: "unavailable" as const })
type Progress = Readonly<{ status: "advanced"; phase: "producer" | "verifier"; sourceGeneration: string }>
type Bootstrapped = Readonly<{ status: "bootstrapped"; sourceGeneration: string; replayed: boolean }>
export type RootTaskHistoryExplicitBootstrapContinuation = (client: Pick<Client, "query">, scope: TenantScope,
  lock: RootTaskHistoryChronologyLock, bootstrap: Bootstrapped) => Promise<boolean>
type Outcome = typeof UNAVAILABLE | Progress | Bootstrapped
  | Readonly<{ status: "ready"; certificate: RootTaskHistoryEligibleCoverageCertificate; replayed: boolean }>
const INITIAL = ROOT_TASK_HISTORY_ELIGIBLE_INITIAL_GENERATION
const VERIFIER_NEXT = { raw_to_candidate: "candidate_to_source", candidate_to_source: "run_integrity",
  run_integrity: "scans_exhausted" } as const

function conflict(): TurnEngineError {
  return new TurnEngineError("persistence_conflict", "Root task history owner build could not be verified.")
}
function exactFields(value: unknown, fields: readonly string[]): boolean {
  return !!value && typeof value === "object" && !Array.isArray(value) && Reflect.ownKeys(value).length === fields.length
    && fields.every(field => Object.hasOwn(Object.getOwnPropertyDescriptor(value, field) ?? {}, "value"))
}
function capture(scope: TenantScope, intent: RootTaskHistoryEligibleOwnerBuildIntent, semanticsVersion: RootTaskHistoryCoverageSemanticsVersion) {
  if (!exactFields(scope, ["userId"])) throw conflict()
  const { userId } = scope
  if (!isEligibleHistoryIdentifier(userId) || Buffer.from(userId, "utf8").toString("utf8") !== userId) throw conflict()
  const bootstrap = exactFields(intent, ["kind", "expectedConsentVersion"]) && intent.kind === "bootstrap"
  const advancing = exactFields(intent, ["kind", "expectedConsentVersion", "expectedSourceGeneration"])
    && intent.kind === "advance" && isRootTaskHistoryEligibleSourceGeneration(intent.expectedSourceGeneration)
  if (!bootstrap && !advancing) throw conflict()
  const epoch = intent.expectedConsentVersion
  if (!Number.isInteger(epoch) || epoch < 0 || epoch > 2_147_483_647) throw conflict()
  return { owner: { userId, semanticsVersion },
    epoch, bootstrap, generation: advancing ? intent.expectedSourceGeneration : INITIAL }
}
type Request = ReturnType<typeof capture>

async function currentConsent(client: Client, { owner, epoch }: Request): Promise<boolean> {
  const result = await client.query(`SELECT "id","agentTaskHistoryMemoryEnabled","agentTaskHistoryMemoryConsentVersion"
    FROM "User" WHERE "id"=$1`, [owner.userId])
  if (result.rowCount !== result.rows.length || result.rows.length > 1) throw conflict()
  const row = result.rows[0]
  return row?.id === owner.userId && row.agentTaskHistoryMemoryEnabled === true && row.agentTaskHistoryMemoryConsentVersion === epoch
}
async function lockedGeneration(client: Client, owner: Owner, lock: RootTaskHistoryChronologyLock): Promise<string | undefined> {
  const read = await readRootTaskHistoryEligibleSourceGenerationForUpdate(client, owner, lock)
  if (read?.status === "absent" && exactFields(read, ["status"])) return undefined
  if (!exactFields(read, ["status", "generation"]) || read.status !== "exact"
    || !isRootTaskHistoryEligibleSourceGeneration(read.generation)) throw conflict()
  return read.generation
}

type Checkpoint = Readonly<{ userId: string; semanticsVersion: number; sourceGeneration: string; revision: string }>
function sameBoundary(value: Checkpoint | undefined, owner: Owner, generation: string): boolean {
  return value?.userId === owner.userId && value.semanticsVersion === owner.semanticsVersion
    && value.sourceGeneration === generation && isRootTaskHistoryEligibleSourceGeneration(value.revision)
}
function advancedOnce(before: Checkpoint, after: Checkpoint): boolean {
  return BigInt(after.revision) === BigInt(before.revision) + 1n
}
function pageCount(count: number): boolean {
  return Number.isInteger(count) && count >= 0 && count <= ROOT_TASK_HISTORY_ELIGIBLE_SESSION_PAGE_SIZE
}
function exactCertificate(value: RootTaskHistoryEligibleCoverageCertificate | undefined, owner: Owner,
  generation: string, producerRevision: string, verifierRevision: string): value is RootTaskHistoryEligibleCoverageCertificate {
  return !!value && exactFields(value, ["userId", "semanticsVersion", "sourceGeneration", "producerRevision", "verifierRevision"])
    && value.userId === owner.userId && value.semanticsVersion === owner.semanticsVersion && value.sourceGeneration === generation
    && value.producerRevision === producerRevision && value.verifierRevision === verifierRevision
}

async function advanceOwner(client: Client, { owner, generation }: Request, lock: RootTaskHistoryChronologyLock): Promise<Outcome> {
  // The canonical resume helpers also reset older checkpoints under the currently locked generation.
  const producer = await beginOrResumeRootTaskHistoryEligibleCoverageCheckpoint(client, owner, lock)
  const producerStart = producer?.checkpoint
  if (!exactFields(producer, ["status", "replayed", "checkpoint"]) || producer.status !== "exact"
    || typeof producer.replayed !== "boolean" || !sameBoundary(producerStart, owner, generation)
    || (producerStart.phase !== "session_scan" && (producerStart.phase !== "raw_scan_exhausted" || !producer.replayed))) throw conflict()

  if (producerStart.phase === "session_scan") {
    const step = await runRootTaskHistoryEligibleCoverageStep(client, owner.userId, lock, owner.semanticsVersion)
    if (!exactFields(step, ["status", "scanned", "inserted", "exact", "ineligible"])
      || (step.status !== "advanced" && step.status !== "raw_scan_exhausted")
      || ![step.scanned, step.inserted, step.exact, step.ineligible].every(pageCount)
      || step.scanned !== step.inserted + step.exact + step.ineligible
      || (step.status === "raw_scan_exhausted" && step.scanned !== 0)) throw conflict()
    const saved = await readRootTaskHistoryEligibleCoverageCheckpoint(client, owner, lock)
    if (saved?.status !== "exact" || !exactFields(saved, ["status", "checkpoint"]) || !sameBoundary(saved.checkpoint, owner, generation)
      || !advancedOnce(producerStart, saved.checkpoint)
      || saved.checkpoint.phase !== (step.status === "advanced" ? "session_scan" : "raw_scan_exhausted")) throw conflict()
    return { status: "advanced", phase: "producer", sourceGeneration: generation }
  }

  const verifier = await beginOrResumeRootTaskHistoryEligibleVerifierCheckpoint(client, owner, lock)
  if (verifier?.status === "unavailable" && exactFields(verifier, ["status"])) return UNAVAILABLE
  if (!exactFields(verifier, ["status", "replayed", "checkpoint"]) || verifier.status !== "exact"
    || typeof verifier.replayed !== "boolean" || !sameBoundary(verifier.checkpoint, owner, generation)
    || verifier.checkpoint.producerRevision !== producerStart.revision) throw conflict()
  const verifierStart = verifier.checkpoint, phase = verifierStart.phase
  if (!verifier.replayed && phase !== "raw_to_candidate") throw conflict()
  if (phase !== "scans_exhausted") {
    if (!Object.hasOwn(VERIFIER_NEXT, phase)) throw conflict()
    const step = await runRootTaskHistoryEligibleVerifierStep(client, owner.userId, lock, owner.semanticsVersion)
    if ((step?.status === "unavailable" && exactFields(step, ["status"]))
      || (step?.status === "incompatible" && exactFields(step, ["status", "phase", "reason"]) && step.phase === "raw_to_candidate"
        && phase === "raw_to_candidate")) return UNAVAILABLE
    if (!step || !("verifiedCount" in step) || !exactFields(step, ["status", "phase", "verifiedCount"])
      || !pageCount(step.verifiedCount)) throw conflict()
    const next = VERIFIER_NEXT[phase]
    const status = step.phase === phase ? "advanced" : next === "scans_exhausted" ? next : "phase_advanced"
    if (step.status !== status || (step.phase !== phase && step.phase !== next)) throw conflict()
    const saved = await readRootTaskHistoryEligibleVerifierCheckpoint(client, owner, lock)
    if (saved?.status !== "exact" || !exactFields(saved, ["status", "checkpoint"]) || !sameBoundary(saved.checkpoint, owner, generation)
      || saved.checkpoint.producerRevision !== producerStart.revision || !advancedOnce(verifierStart, saved.checkpoint)
      || saved.checkpoint.phase !== step.phase) throw conflict()
    return { status: "advanced", phase: "verifier", sourceGeneration: generation }
  }

  // With both checkpoints exhausted, an unavailable certificate operation is ambiguous.
  const issued = await issueRootTaskHistoryEligibleCoverageCertificate(client, owner, lock)
  if (issued?.status === "conflict" && exactFields(issued, ["status"])) return UNAVAILABLE
  if (issued?.status !== "exact" || !exactFields(issued, ["status", "replayed", "certificate"])
    || typeof issued.replayed !== "boolean"
    || !exactCertificate(issued.certificate, owner, generation, producerStart.revision, verifierStart.revision)) throw conflict()
  const verified = await readRootTaskHistoryEligibleCoverageCertificate(client, owner, lock)
  if (verified?.status !== "exact" || !exactFields(verified, ["status", "certificate"])
    || !exactCertificate(verified.certificate, owner, generation, producerStart.revision, verifierStart.revision)) throw conflict()
  return { status: "ready", certificate: verified.certificate, replayed: issued.replayed }
}

async function work(client: Client, request: Request, requireCurrentIntent?: RootTaskHistoryEligibleOwnerBuildAdmission,
  continueBootstrap?: RootTaskHistoryExplicitBootstrapContinuation): Promise<Outcome> {
  const { owner, generation, bootstrap } = request
  const lock = await acquireRootTaskHistoryChronologyLock(client, owner.userId)
  if (owner.semanticsVersion === EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION) {
    const intent = bootstrap ? { kind: "bootstrap" as const, expectedConsentVersion: request.epoch }
      : { kind: "advance" as const, expectedConsentVersion: request.epoch, expectedSourceGeneration: generation }
    const built = await runRootTaskHistoryExplicitConsentGenerationBuild(client, owner.userId, intent, lock,
      async () => requireCurrentIntent !== undefined && typeof requireCurrentIntent === "function"
        && await requireCurrentIntent(client, Object.freeze({ userId: owner.userId })) === true,
      async sourceGeneration => {
        const outcome = await advanceOwner(client, { ...request, generation: sourceGeneration }, lock)
        return outcome.status === "unavailable" ? undefined : outcome
      })
    if (built.status === "advanced") return built.value
    if (built.status === "unavailable") return UNAVAILABLE
    // The stamped generation and its continuation commit together on this client.
    if (continueBootstrap !== undefined
      && await continueBootstrap(client, Object.freeze({ userId: owner.userId }), lock, Object.freeze(built)) !== true) return UNAVAILABLE
    return built
  }
  // Same owner consent advisory key used by the Web writer and the Worker reader.
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('applymate:agent-task-history-memory:' || $1::text, 0))", [owner.userId])
  if (!await currentConsent(client, request)) return UNAVAILABLE
  // The trusted callback may hold a Session share lock on this transaction through commit.
  if (requireCurrentIntent !== undefined
    && (typeof requireCurrentIntent !== "function" || await requireCurrentIntent(client, Object.freeze({ userId: owner.userId })) !== true)) {
    return UNAVAILABLE
  }

  let outcome: Outcome
  if (bootstrap) {
    const started = await bootstrapRootTaskHistoryEligibleSourceGeneration(client, owner, lock)
    if (!exactFields(started, ["status", "generation"]) || (started.status !== "existing" && started.status !== "initialized")
      || !isRootTaskHistoryEligibleSourceGeneration(started.generation)) throw conflict()
    if (started.generation !== INITIAL) {
      if (started.status === "initialized") throw conflict()
      return UNAVAILABLE
    }
    outcome = { status: "bootstrapped", sourceGeneration: INITIAL, replayed: started.status === "existing" }
  } else {
    if (await lockedGeneration(client, owner, lock) !== generation) return UNAVAILABLE
    outcome = await advanceOwner(client, request, lock)
  }
  return outcome.status !== "unavailable" && await currentConsent(client, request)
    && await lockedGeneration(client, owner, lock) === generation ? outcome : UNAVAILABLE
}

async function runOwnerBuildStep(pool: Pick<pg.Pool, "connect">, scope: TenantScope,
  intent: RootTaskHistoryEligibleOwnerBuildIntent, semanticsVersion: RootTaskHistoryCoverageSemanticsVersion,
  requireCurrentIntent?: RootTaskHistoryEligibleOwnerBuildAdmission,
  continueBootstrap?: RootTaskHistoryExplicitBootstrapContinuation, confirmBeforeCommit?: () => Promise<void>): Promise<Outcome> {
  const request = capture(scope, intent, semanticsVersion)
  const client = await pool.connect()
  let commitSent = false, closed = false, discard = false
  try {
    // Read the consent grant after waiting on its lock and require an actual COMMIT command tag.
    if ((await client.query("BEGIN ISOLATION LEVEL READ COMMITTED")).command !== "BEGIN") throw conflict()
    const tenant = await client.query<{ owner: string }>("SELECT set_config($1, $2, true) AS owner", ["app.user_id", request.owner.userId])
    if (tenant.rowCount !== 1 || tenant.rows.length !== 1 || tenant.rows[0]?.owner !== request.owner.userId) throw conflict()
    const result = await work(client, request, requireCurrentIntent, continueBootstrap)
    if (confirmBeforeCommit !== undefined && result.status !== "unavailable") await confirmBeforeCommit()
    commitSent = result.status !== "unavailable"
    const command = commitSent ? "COMMIT" : "ROLLBACK"
    if ((await client.query(command)).command !== command) throw conflict()
    closed = true
    return result
  } catch (error: unknown) {
    try { discard = (await client.query("ROLLBACK")).command !== "ROLLBACK" } catch { discard = true }
    throw error
  } finally { client.release(discard || (commitSent && !closed)) }
}

/** Caller supplies a trusted tenant scope and the consent epoch from its authenticated request. */
export async function runRootTaskHistoryEligibleOwnerBuildStep(pool: Pick<pg.Pool, "connect">, scope: TenantScope,
  intent: RootTaskHistoryEligibleOwnerBuildIntent, requireCurrentIntent?: RootTaskHistoryEligibleOwnerBuildAdmission): Promise<Outcome> {
  return runOwnerBuildStep(pool, scope, intent, OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION, requireCurrentIntent)
}

/** The explicit Objective caller must already have selected the private coverage-3 lane. */
export async function runExplicitObjectiveRootTaskHistoryEligibleOwnerBuildStep(pool: Pick<pg.Pool, "connect">, scope: TenantScope,
  intent: RootTaskHistoryEligibleOwnerBuildIntent, requireCurrentIntent?: RootTaskHistoryEligibleOwnerBuildAdmission,
  continueBootstrap?: RootTaskHistoryExplicitBootstrapContinuation, confirmBeforeCommit?: () => Promise<void>): Promise<Outcome> {
  return runOwnerBuildStep(pool, scope, intent, EXPLICIT_OBJECTIVE_HISTORY_COVERAGE_SEMANTICS_VERSION,
    requireCurrentIntent, continueBootstrap, confirmBeforeCommit)
}
