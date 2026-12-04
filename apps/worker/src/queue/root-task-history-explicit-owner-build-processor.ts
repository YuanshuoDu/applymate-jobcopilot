import { setTimeout as sleep } from "node:timers/promises"
import { UnrecoverableError } from "bullmq"
import type pg from "pg"
import { isRootTaskHistoryEligibleSourceGeneration } from "../runtime/context/root-task-history-eligible-directory-generation.js"
import {
  runExplicitObjectiveRootTaskHistoryEligibleOwnerBuildStep,
  type RootTaskHistoryEligibleOwnerBuildIntent,
} from "../runtime/context/root-task-history-eligible-owner-build-step.js"
import { verifyLockedRootTaskHistoryEligibleOwnerBuildIntent } from "./root-task-history-eligible-owner-build-intent.js"
import {
  confirmRootTaskHistoryOwnerBuildLease, confirmsRootTaskHistoryOwnerBuildCertificate, delayRootTaskHistoryOwnerBuildDelivery,
  ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_LOCK_MS,
  type RootTaskHistoryEligibleOwnerBuildJobBinding, type RootTaskHistoryOwnerBuildDelivery,
} from "./root-task-history-eligible-owner-build-job.js"
import { closedRecord, ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3 } from "./root-task-history-eligible-owner-build-job-wire.js"
import { continueRootTaskHistoryExplicitBootstrap } from "./root-task-history-explicit-bootstrap-continuation.js"

type ExpectedIntent = Readonly<{ sessionId: string; binding: RootTaskHistoryEligibleOwnerBuildJobBinding }>
type Completion = Readonly<{ status: "unavailable" }> | Readonly<{ status: "ready"; replayed: boolean }>
  | Readonly<{ status: "bootstrapped"; sourceGeneration: string; successorJobId: string; replayed: boolean }>

function invalidResult(): Error { return new Error("root_task_history_owner_build_result_invalid") }

async function confirmLease(job: RootTaskHistoryOwnerBuildDelivery, binding: RootTaskHistoryEligibleOwnerBuildJobBinding,
  token?: string): Promise<string> {
  const timer = new AbortController()
  try {
    // A disconnected Redis client can wait indefinitely. Never hold the owner transaction for that wait.
    const deadline = sleep(ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_LOCK_MS / 2, undefined, { signal: timer.signal, ref: false })
      .then(() => { throw new Error("root_task_history_owner_build_lock_unconfirmed") })
    return await Promise.race([confirmRootTaskHistoryOwnerBuildLease(job, binding, token), deadline])
  } finally { timer.abort() }
}

/** The private Worker supplies a committed, owner-scoped v3 intent and the original BullMQ lease. */
export async function processRootTaskHistoryExplicitOwnerBuildJob(pool: Pick<pg.Pool, "connect">,
  job: RootTaskHistoryOwnerBuildDelivery, token: string | undefined, expected: ExpectedIntent): Promise<Completion> {
  const { sessionId, binding } = expected, { data } = binding
  if (data.schemaVersion !== ROOT_TASK_HISTORY_ELIGIBLE_OWNER_BUILD_JOB_SCHEMA_V3 || data.sourceSessionId !== sessionId) {
    throw new UnrecoverableError("root_task_history_owner_build_identity_invalid")
  }
  const lease = await confirmLease(job, binding, token)
  const scope = Object.freeze({ userId: data.userId }), { expectedConsentVersion } = data
  const intent: RootTaskHistoryEligibleOwnerBuildIntent = Object.freeze(data.kind === "bootstrap"
    ? { kind: "bootstrap", expectedConsentVersion }
    : { kind: "advance", expectedConsentVersion, expectedSourceGeneration: data.expectedSourceGeneration })

  let successorJobId: string | undefined
  const result = await runExplicitObjectiveRootTaskHistoryEligibleOwnerBuildStep(pool, scope, intent, async (client, owner) => {
    if (!await verifyLockedRootTaskHistoryEligibleOwnerBuildIntent(client, owner, expected)) return false
    // Waiting on owner chronology and the native anchor may outlast the first Redis confirmation.
    await confirmLease(job, binding, lease)
    return true
  }, async (client, owner, lock, bootstrap) => {
    successorJobId = await continueRootTaskHistoryExplicitBootstrap(client, owner, lock, binding, bootstrap)
    return successorJobId !== undefined
  }, async () => {
    await confirmLease(job, binding, lease)
  })

  if (result?.status === "unavailable" && closedRecord(result, ["status"])) return { status: "unavailable" }
  if (data.kind === "bootstrap") {
    if (result?.status !== "bootstrapped" || !closedRecord(result, ["status", "sourceGeneration", "replayed"])
      || !isRootTaskHistoryEligibleSourceGeneration(result.sourceGeneration)
      || typeof result.replayed !== "boolean" || !successorJobId) throw invalidResult()
    return { status: "bootstrapped", sourceGeneration: result.sourceGeneration, successorJobId, replayed: result.replayed }
  }
  if (result?.status === "ready" && closedRecord(result, ["status", "certificate", "replayed"])
    && typeof result.replayed === "boolean" && confirmsRootTaskHistoryOwnerBuildCertificate(result.certificate, data)) {
    return { status: "ready", replayed: result.replayed }
  }
  if (result?.status !== "advanced" || !closedRecord(result, ["status", "phase", "sourceGeneration"])
    || (result.phase !== "producer" && result.phase !== "verifier") || result.sourceGeneration !== data.expectedSourceGeneration) {
    throw invalidResult()
  }
  return delayRootTaskHistoryOwnerBuildDelivery(job, binding, lease)
}
