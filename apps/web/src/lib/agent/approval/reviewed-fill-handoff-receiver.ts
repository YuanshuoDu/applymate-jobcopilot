import type { PrismaClient } from "@prisma/client"
import {
  parseReviewedFillHandoffOutboxRow, REVIEWED_FILL_HANDOFF_TOPIC, type ReviewedFillHandoffOutboxRow,
} from "@jobcopilot/shared"

export type ReviewedFillHandoffStatus = "queued" | "duplicate" | "deferred" | "terminal"
export type ReviewedFillDelivery = { row: ReviewedFillHandoffOutboxRow; published: boolean }
type ReceiverClient = Pick<PrismaClient, "agentOutbox">

export class ReviewedFillHandoffNotFoundError extends Error {
  constructor() {
    super("Reviewed fill handoff was not found")
    this.name = "ReviewedFillHandoffNotFoundError"
  }
}

/** Read the persisted intent and bind its closed payload to the selected outbox row. */
export async function readReviewedFillDelivery(client: ReceiverClient, outboxId: string): Promise<ReviewedFillDelivery | null> {
  const saved = await client.agentOutbox.findUnique({
    where: { id: outboxId },
    select: { id: true, topic: true, aggregateId: true, idempotencyKey: true, payload: true, publishedAt: true },
  })
  if (!saved || saved.id !== outboxId || saved.topic !== REVIEWED_FILL_HANDOFF_TOPIC) throw new ReviewedFillHandoffNotFoundError()
  const { publishedAt, ...value } = saved
  if (publishedAt !== null && (!(publishedAt instanceof Date) || !Number.isFinite(publishedAt.getTime()))) return null
  const row = parseReviewedFillHandoffOutboxRow(value)
  return row ? { row, published: publishedAt !== null } : null
}

export async function receiveReviewedFillHandoff(
  db: ReceiverClient, outboxId: string, dispatch: (delivery: ReviewedFillDelivery) => Promise<ReviewedFillHandoffStatus>,
): Promise<ReviewedFillHandoffStatus> {
  const delivery = await readReviewedFillDelivery(db, outboxId)
  return delivery ? dispatch(delivery) : "terminal"
}
