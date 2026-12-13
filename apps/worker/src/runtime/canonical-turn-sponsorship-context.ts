import type pg from "pg"

import type { StepContextRequest, StepContextSnapshot, ContextBlock } from "./context/step-context-builder.js"
import type { TurnLease } from "./turns/lease.js"
import { readPrivateSponsorshipContext } from "./subagents/sponsorship-private-context-reader.js"
import { hasSponsorshipWaitHint, withPrivateSponsorshipContext } from "./subagents/sponsorship-private-context-projection.js"

type ContextInput = Readonly<{
  pool: Pick<pg.Pool, "connect">
  planningEnabled: boolean
  selectedJobMode: boolean
  rootTaskId: string
  rootAttemptCount: number
  lease: TurnLease
}>
type Request = Pick<StepContextRequest, "scope" | "sessionId" | "turnId" | "stepId" | "taskId">

export async function readCanonicalTurnSponsorshipContext(input: ContextInput, request: Request,
  snapshot: StepContextSnapshot): Promise<ContextBlock[]> {
  if (!input.planningEnabled || input.selectedJobMode || !hasSponsorshipWaitHint(snapshot)) return []
  try {
    const entries = await readPrivateSponsorshipContext(input.pool, {
      userId: request.scope.userId, sessionId: request.sessionId, turnId: request.turnId,
      taskId: request.taskId ?? "", rootTaskId: input.rootTaskId, rootAttemptCount: input.rootAttemptCount,
      turnLeaseOwner: input.lease.ownerId, turnLeaseVersion: input.lease.leaseVersion, stepId: request.stepId,
    }, snapshot.toolObservations.filter(observation => observation.id.startsWith("wait-result:")))
    return withPrivateSponsorshipContext([], entries)
  } catch {
    // Optional source enrichment must never stop the Root's ordinary planning step.
    return []
  }
}
