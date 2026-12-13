import type { AgentTurnDispatchAuthority } from "@jobcopilot/shared"

import { recordTurnDlq } from "./dlq.js"
import { claimTurnLeaseForDispatch, releaseTurnLease, type LeasePool, type TurnJobPayload, type TurnLease } from "./lease.js"
import {
  admitTurnDispatchAuthority,
  TurnDispatchAuthorityError,
  verifyCurrentTurnLease,
  type TurnDispatchAuthorityVerifier,
} from "./turn-dispatch-authority.js"

type DeadLetter = { status: "dead_lettered"; reasonCode: "schema_invalid_payload" }

function safeAuthorityFailure(): Error {
  const error = new Error("Turn dispatch authority is invalid")
  error.name = "TurnQueuePayloadError"
  return error
}

/** Verifies signed source identity before claim and its exact returned lease before execute. */
export async function claimAuthorizedTurnJob(input: {
  pool: LeasePool
  payload: TurnJobPayload
  dispatchGeneration: number
  attemptsMade: number
  now: () => Date
  leaseMs: number
  verifier: TurnDispatchAuthorityVerifier
  beforeClaim?: () => Promise<void>
}): Promise<TurnLease | DeadLetter> {
  let claims: AgentTurnDispatchAuthority | null
  try {
    claims = await admitTurnDispatchAuthority(
      input.pool, input.payload, input.verifier, input.now(),
    )
  } catch (error) {
    if (!(error instanceof TurnDispatchAuthorityError)) throw error
    await recordTurnDlq(input.pool, input.payload, input.attemptsMade + 1, "schema_invalid_payload", safeAuthorityFailure())
    return { status: "dead_lettered", reasonCode: "schema_invalid_payload" }
  }

  await input.beforeClaim?.()
  const lease = await claimTurnLeaseForDispatch(
    input.pool, input.payload, input.dispatchGeneration, input.now(), input.leaseMs,
  )
  if (claims) {
    try {
      await verifyCurrentTurnLease(input.pool, lease, claims, input.now())
    } catch (error) {
      if (!(error instanceof TurnDispatchAuthorityError)) throw error
      const ownsClaimedIdentity = lease.userId === claims.userId && lease.sessionId === claims.sessionId
        && lease.turnId === claims.turnId && lease.ownerId === claims.ownerId
        && Number.isSafeInteger(lease.leaseVersion) && lease.leaseVersion > 0
      if (ownsClaimedIdentity) await releaseTurnLease(input.pool, lease, "failed", input.now()).catch(() => false)
      await recordTurnDlq(input.pool, input.payload, input.attemptsMade + 1, "schema_invalid_payload", safeAuthorityFailure())
      return { status: "dead_lettered", reasonCode: "schema_invalid_payload" }
    }
  }
  return lease
}
