import type { PoolClient } from "pg"
import type { TurnLease } from "../turns/lease.js"
import { validWakeId, type AgentTurnWakeupPayload } from "./types.js"

export type ResumedApprovalOwner = Readonly<{ lease: TurnLease; approvalRevision: number; turnRevision: number }>
type Identity = Readonly<{ userId: string; sessionId: string; fillTurnId: string }>
type PendingWakeIdentity = Identity & Readonly<{ approvalId: string; itemId: string; toolCallId: string }>
type Client = Pick<PoolClient, "query">

/** Reads the current Stop/Pause fence inside the caller's owner-locked transaction. */
export async function canResumeApprovedDependencyWake(client: Client, identity: Identity): Promise<boolean> {
  const result = await client.query<{ allowed: boolean }>(
    `SELECT current_setting('app.user_id',true)=$3
      AND NOT EXISTS (SELECT 1 FROM "agent_events" WHERE "sessionId"=$1 AND "turnId"=$2
        AND "type" IN ('turn.interrupted','turn.interrupt.requested'))
      AND NOT EXISTS (SELECT 1 FROM "agent_outbox" WHERE "idempotencyKey"=$4)
      AND NOT EXISTS (SELECT 1 FROM "agent_events" AS pause WHERE pause."sessionId"=$1 AND pause."turnId"=$2
        AND pause."type"='session.pause_requested' AND NOT EXISTS (SELECT 1 FROM "agent_events" AS resumed
          WHERE resumed."sessionId"=$1 AND resumed."turnId"=$2 AND resumed."type"='session.resume_requested'
            AND resumed."sequence">pause."sequence")) AS "allowed"`,
    [identity.sessionId, identity.fillTurnId, identity.userId,
      `agent-task-graph-stop:${identity.sessionId}:${identity.fillTurnId}`],
  )
  return result.rows.length === 1 && result.rows[0]?.allowed === true
}

/** Checks a locked projection; the caller must prove the persisted approval and dependency receipt. */
export function matchesPendingApprovedDependencyWake(
  root: Readonly<Record<string, unknown>>, identity: PendingWakeIdentity, wake: AgentTurnWakeupPayload | undefined,
): boolean {
  return !!wake && validWakeId(wake.eventId) && wake.status === "approved" && wake.waitKind === "approval"
    && wake.sessionId === identity.sessionId && wake.turnId === identity.fillTurnId && wake.itemId === identity.itemId
    && wake.waitId === identity.approvalId && wake.toolCallId === identity.toolCallId
    && Number.isSafeInteger(wake.nextTurnRevision) && root.status === "waiting"
    && root.leaseOwner === null && root.leaseExpiresAt === null
    && root.turnStatus === "waiting_for_approval" && root.turnSource === "user"
    && root.turnExecutionMode === "canonical_task_graph" && root.turnRevision === wake.nextTurnRevision
    && root.turnLeaseOwnerId === null && root.turnLeaseStartedAt === null && root.turnLeaseExpiresAt === null
}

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
