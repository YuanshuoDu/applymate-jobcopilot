import type { TurnLease } from "../turns/lease.js"
import { validWakeId } from "./types.js"

export type ResumedApprovalOwner = Readonly<{ lease: TurnLease; approvalRevision: number; turnRevision: number }>
type Identity = Readonly<{ userId: string; sessionId: string; fillTurnId: string }>

/** Matches an already resumed approval against the caller's current owner lease. */
export function matchesResumedApprovalOwner(
  root: Readonly<Record<string, unknown>>, identity: Identity, resumed: ResumedApprovalOwner,
): boolean {
  const { lease, approvalRevision, turnRevision } = resumed
  const rootLeaseMatches = root.status === "running"
    ? root.leaseOwner === lease.ownerId && sameInstant(root.leaseExpiresAt, lease.leaseExpiresAt)
    : root.status === "waiting" && root.leaseOwner === null && root.leaseExpiresAt === null
  return lease.userId === identity.userId && lease.sessionId === identity.sessionId && lease.turnId === identity.fillTurnId
    && validWakeId(lease.ownerId) && Number.isSafeInteger(lease.leaseVersion) && lease.leaseVersion > 0
    && validDate(lease.leaseStartedAt) && validDate(lease.leaseExpiresAt) && lease.leaseExpiresAt > lease.leaseStartedAt
    && Number.isSafeInteger(approvalRevision) && approvalRevision >= 0 && Number.isSafeInteger(turnRevision)
    && Number.isSafeInteger(approvalRevision + 4) && turnRevision >= approvalRevision + 4
    && Number(root.turnRevision) === turnRevision && rootLeaseMatches && root.turnStatus === "in_progress"
    && root.turnSource === "user" && root.turnExecutionMode === "canonical_task_graph"
    && root.turnLeaseOwnerId === lease.ownerId && Number(root.turnLeaseVersion) === lease.leaseVersion
    && sameInstant(root.turnLeaseStartedAt, lease.leaseStartedAt) && sameInstant(root.turnLeaseExpiresAt, lease.leaseExpiresAt)
}

function sameInstant(value: unknown, expected: Date): boolean {
  const actual = value instanceof Date ? value : typeof value === "string" ? new Date(value) : null
  return validDate(actual) && actual.getTime() === expected.getTime()
}

function validDate(value: unknown): value is Date { return value instanceof Date && Number.isFinite(value.getTime()) }
