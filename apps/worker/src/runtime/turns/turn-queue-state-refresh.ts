import { isCommittedQuestionSteeringRefreshRetryError } from "./turn-execution-question.js"
import { releaseTurnLease, type LeasePool, type TurnJobPayload, type TurnLease } from "./lease.js"

type RefreshQueueResult = Readonly<{ status: "requeued" | "skipped"; reasonCode: string }>

export async function assertCanonicalAutomationMode(pool: LeasePool, payload: TurnJobPayload): Promise<void> {
  const client = await pool.connect()
  try {
    const result = await client.query<{ source: string; executionMode: string | null }>(
      `SELECT turn."source", turn."executionMode"
       FROM "agent_turns" AS turn
       JOIN "agent_sessions" AS session
         ON session."id" = turn."sessionId" AND session."userId" = turn."userId"
       WHERE turn."id" = $1 AND turn."sessionId" = $2`,
      [payload.turnId, payload.sessionId],
    )
    const row = result.rows[0]
    if (row?.source === "automation" && row.executionMode !== "canonical_task_graph") {
      const error = new Error("Canonical Turn queue rejected an automation Turn without a canonical execution pin")
      error.name = "AgentRunModeQueueError"
      Object.assign(error, { code: "automation_mode_not_canonical" })
      throw error
    }
  } finally {
    client.release()
  }
}

/** Hands off only a committed question-steering refresh through the current exact Turn lease. */
export async function releaseCommittedQuestionSteeringRefresh(
  error: unknown,
  pool: LeasePool,
  lease: TurnLease,
  now: Date,
): Promise<RefreshQueueResult | null> {
  if (!isCommittedQuestionSteeringRefreshRetryError(error)) return null
  const released = await releaseTurnLease(pool, lease, "queued", now)
  return released
    ? { status: "requeued", reasonCode: "question_steering_refresh_committed" }
    : { status: "skipped", reasonCode: "lease_lost" }
}
