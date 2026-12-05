import type { Pool, PoolClient } from "pg"
import { markSubmissionRequestStarted, type ApplicationSubmissionStartScope } from "../../db/application-task-state.js"
import { isCompletedFillExecutionGrantedWithClient, matchesCompletedFillLedgerScope, transitionCompletedFillExecutionWithClient,
  type CompletedFillLedgerIdentity } from "../../db/application-completed-fill-execution-ledger.js"
import {
  hasExactApplicationSubmissionDispatchGrantWithClient,
  recordApplicationSubmissionStopStage,
} from "../../db/application-submission-stop-state.js"
import {
  inspectApplicationSubmitRequestFence,
  type SubmissionRequestProof,
} from "../../db/reviewed-application-submit-request-fence.js"

export type ApplicationSubmissionStartGate = Readonly<{
  arm(): Promise<"armed" | "stopped" | "inactive" | "uncertain">
  grant(): Promise<"granted" | "duplicate" | "stopped" | "inactive" | "uncertain">
  holdGranted(): Promise<ApplicationSubmissionHeldBoundary>
}>
type ApplicationSubmissionHeldBoundary = Readonly<{ state: "ready"; release(commit: boolean): Promise<"committed" | "rolled_back" | "uncertain"> }>
  | Readonly<{ state: "inactive" | "uncertain" }>

const heldGrantPorts = new WeakMap<ApplicationSubmissionStartGate, ApplicationSubmissionStartGate["holdGranted"]>()

/** Uses the original one-use hold closure of the exact staged gate instance. */
export async function holdExactApplicationSubmissionGrant(gate: ApplicationSubmissionStartGate): Promise<ApplicationSubmissionHeldBoundary> {
  const hold = heldGrantPorts.get(gate)
  return hold ? hold() : { state: "inactive" }
}

type Decision<T extends string, V = undefined> = Readonly<{ result: T; commit: boolean; value?: V }>
type TransactionOutcome<T extends string, V = undefined> =
  | Readonly<{ kind: "committed" | "rolled_back"; result: T; value?: V }>
  | Readonly<{ kind: "uncertain" }>

/** Private staged coordinator. Neither phase releases or continues a browser request. */
export function createApplicationSubmissionStartGate(
  pool: Pool,
  scope: ApplicationSubmissionStartScope,
  ledger?: CompletedFillLedgerIdentity,
): ApplicationSubmissionStartGate {
  let invalidLedger = false
  if (ledger) {
    try {
      scope = Object.freeze({ ...scope })
      ledger = Object.freeze({ ...ledger, scope: Object.freeze({ ...ledger.scope }) })
      invalidLedger = !matchesCompletedFillLedgerScope(ledger, scope, ledger.sourceTurnId, ledger.artifactHash)
    } catch { invalidLedger = true }
  }
  let armedProof: SubmissionRequestProof | undefined
  let freshGrantProof: SubmissionRequestProof | undefined
  let armAttempted = false
  let grantAttempted = false
  let holdAttempted = false
  const gate: ApplicationSubmissionStartGate = {
    arm: async () => {
      if (invalidLedger || armAttempted || grantAttempted) return "inactive"
      armAttempted = true
      const outcome = await inTransaction(pool, scope.userId, client => arm(client))
      if (outcome.kind === "uncertain") return "uncertain"
      if (outcome.kind === "committed" && outcome.result === "armed" && outcome.value?.kind === "reviewed") {
        armedProof = outcome.value
        return "armed"
      }
      return outcome.result
    },
    grant: async () => {
      if (!armedProof || armedProof.kind !== "reviewed" || grantAttempted) return "inactive"
      const expected = armedProof
      armedProof = undefined
      grantAttempted = true
      const outcome = await inTransaction(pool, scope.userId, client => grant(client, expected))
      if (outcome.kind === "committed" && outcome.result === "granted" && outcome.value?.kind === "reviewed"
        && sameProof(expected, outcome.value)) {
        freshGrantProof = outcome.value
        return "granted"
      }
      return outcome.kind === "uncertain" || (outcome.kind === "committed" && outcome.result === "granted")
        ? "uncertain" : outcome.result
    },
    holdGranted: async () => {
      if (!freshGrantProof || holdAttempted) return { state: "inactive" }
      const expected = freshGrantProof
      freshGrantProof = undefined
      holdAttempted = true
      return acquireGrantedBoundary(pool, scope, expected, ledger)
    },
  }
  heldGrantPorts.set(gate, gate.holdGranted)
  return Object.freeze(gate)

  async function arm(client: PoolClient): Promise<Decision<"armed" | "stopped" | "inactive", SubmissionRequestProof>> {
    if (!matchesFillTurn(scope)) return decline("inactive")
    const observed = await inspectApplicationSubmitRequestFence(pool, client, scope, { kind: "normal_completed_marker" })
    if (observed.kind === "stopped" || observed.kind === "stopped_before_release") return decline("stopped")
    if (observed.kind !== "current" || observed.proof.kind !== "reviewed") return decline("inactive")
    if (await markSubmissionRequestStarted(client, scope) !== "started") return decline("inactive")
    const armed = await recordApplicationSubmissionStopStage(pool, client, scope, "armed")
    if (armed === "stopped") return decline("stopped")
    if (armed === "recorded" && ledger && (!matchesCompletedFillLedgerScope(ledger, scope, observed.proof.sourceTurnId, observed.proof.artifactHash)
      || !await transitionCompletedFillExecutionWithClient(client, ledger, observed.proof.reservationId, "armed"))) return decline("inactive")
    return armed === "recorded" ? commit("armed", observed.proof) : decline("inactive")
  }

  async function grant(client: PoolClient, expected: SubmissionRequestProof): Promise<Decision<"granted" | "duplicate" | "stopped" | "inactive", SubmissionRequestProof>> {
    if (!matchesFillTurn(scope)) return decline("inactive")
    const observed = await inspectApplicationSubmitRequestFence(pool, client, scope, { kind: "normal_completed_grant", marker: expected })
    if (observed.kind === "stopped" || observed.kind === "stopped_before_release") return decline("stopped")
    if (observed.kind !== "current" || observed.proof.kind !== "reviewed") return decline("inactive")
    const granted = await recordApplicationSubmissionStopStage(pool, client, scope, "dispatch_granted")
    if (granted === "stopped") return decline("stopped")
    if (granted === "recorded" && ledger && (!matchesCompletedFillLedgerScope(ledger, scope, observed.proof.sourceTurnId, observed.proof.artifactHash)
      || !await transitionCompletedFillExecutionWithClient(client, ledger, observed.proof.reservationId, "granted"))) return decline("inactive")
    if (granted === "recorded") return commit("granted", observed.proof)
    return granted === "duplicate" ? decline("duplicate") : decline("inactive")
  }
}

async function acquireGrantedBoundary(
  pool: Pool, scope: ApplicationSubmissionStartScope, expected: SubmissionRequestProof, ledger?: CompletedFillLedgerIdentity,
): Promise<ApplicationSubmissionHeldBoundary> {
  if (!matchesFillTurn(scope) || expected.kind !== "reviewed") return { state: "inactive" }
  let client: PoolClient | undefined
  let open = false
  let released = false
  let discardClient = false
  const dispose = (): void => {
    if (released || !client) return
    released = true
    client.release(discardClient)
  }
  const rollback = async (): Promise<void> => {
    if (!client || !open) return
    try { if ((await client.query("ROLLBACK")).command !== "ROLLBACK") discardClient = true }
    catch { discardClient = true }
    finally { open = false }
  }
  try {
    client = await pool.connect()
    try { if ((await client.query("BEGIN")).command !== "BEGIN") throw new Error("begin_unconfirmed"); open = true }
    catch (error: unknown) { discardClient = true; throw error }
    await client.query("SELECT set_config($1, $2, true)", ["app.user_id", scope.userId])
    const observed = await inspectApplicationSubmitRequestFence(pool, client, scope, {
      kind: "normal_completed_grant", marker: expected,
    })
    if (observed.kind !== "current" || observed.proof.kind !== "reviewed" || !sameProof(expected, observed.proof)
      || !await hasExactApplicationSubmissionDispatchGrantWithClient(client, scope)
      || (ledger && (!matchesCompletedFillLedgerScope(ledger, scope, expected.sourceTurnId, expected.artifactHash)
        || !await isCompletedFillExecutionGrantedWithClient(client, ledger, expected.reservationId)))) {
      await rollback(); dispose()
      return { state: "uncertain" }
    }
    let closeResult: Promise<"committed" | "rolled_back" | "uncertain"> | undefined
    const release = (commit: boolean): Promise<"committed" | "rolled_back" | "uncertain"> => {
      if (closeResult) return closeResult
      closeResult = (async () => {
        let result: "committed" | "rolled_back" | "uncertain" = "uncertain"
        try {
          if (commit) {
            try {
              if ((await client!.query("COMMIT")).command !== "COMMIT") throw new Error("commit_unconfirmed")
              open = false; result = "committed"
            } catch (error: unknown) { discardClient = true; throw error }
          } else {
            await rollback()
            if (!discardClient) result = "rolled_back"
          }
        } catch {
          await rollback()
        } finally {
          try { dispose() } catch { result = "uncertain" }
        }
        return result
      })()
      return closeResult
    }
    return { state: "ready", release }
  } catch {
    await rollback()
    try { dispose() } catch { /* The held state remains uncertain. */ }
    return { state: "uncertain" }
  }
}

async function inTransaction<T extends string, V = undefined>(
  pool: Pool,
  userId: string,
  work: (client: PoolClient) => Promise<Decision<T, V>>,
): Promise<TransactionOutcome<T, V>> {
  let client: PoolClient | undefined
  let open = false
  let discardClient = false
  let outcome: TransactionOutcome<T, V> = { kind: "uncertain" }
  const rollback = async (): Promise<void> => {
    if (!client || !open) return
    try { if ((await client.query("ROLLBACK")).command !== "ROLLBACK") discardClient = true }
    catch { discardClient = true }
    finally { open = false }
  }
  try {
    client = await pool.connect()
    try { if ((await client.query("BEGIN")).command !== "BEGIN") throw new Error("begin_unconfirmed"); open = true }
    catch (error: unknown) { discardClient = true; throw error }
    await client.query("SELECT set_config($1, $2, true)", ["app.user_id", userId])
    const decision = await work(client)
    if (!decision.commit) {
      await rollback()
      outcome = discardClient ? { kind: "uncertain" }
        : { kind: "rolled_back", result: decision.result, ...(decision.value === undefined ? {} : { value: decision.value }) }
    } else {
      try {
        if ((await client.query("COMMIT")).command !== "COMMIT") throw new Error("commit_unconfirmed")
        open = false
      } catch (error: unknown) { discardClient = true; throw error }
      outcome = { kind: "committed", result: decision.result, ...(decision.value === undefined ? {} : { value: decision.value }) }
    }
  } catch {
    await rollback()
    outcome = { kind: "uncertain" }
  }
  if (client) {
    try { client.release(discardClient) }
    catch { outcome = { kind: "uncertain" } }
  }
  return outcome
}

function matchesFillTurn(scope: ApplicationSubmissionStartScope): boolean {
  return scope.turnId === scope.fillTurnId && !!scope.turnId.trim()
}
function sameProof(a: SubmissionRequestProof, b: SubmissionRequestProof): boolean {
  return a.kind === "reviewed" && b.kind === "reviewed" && a.sourceTurnId === b.sourceTurnId
    && a.reservationId === b.reservationId && a.artifactHash === b.artifactHash && a.consumedAt === b.consumedAt
}
function decline<T extends string, V = undefined>(result: T): Decision<T, V> { return { result, commit: false } }
function commit<T extends string, V = undefined>(result: T, value?: V): Decision<T, V> {
  return { result, commit: true, ...(value === undefined ? {} : { value }) }
}
