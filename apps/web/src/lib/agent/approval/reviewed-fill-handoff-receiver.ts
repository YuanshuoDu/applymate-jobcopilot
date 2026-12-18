import type { PrismaClient } from "@prisma/client"
import {
  parseReviewedFillHandoffOutboxRow, REVIEWED_FILL_HANDOFF_TOPIC, type ReviewedFillHandoffOutboxRow,
} from "@jobcopilot/shared"
import { createReviewedFillOwnerLookupProof, reviewedFillOwnerLookupProofConfigured, type TenantDatabaseIdentity } from "@/lib/db/tenant-context-proof"

export type ReviewedFillHandoffStatus = "queued" | "duplicate" | "deferred" | "terminal"
export type ReviewedFillDelivery = { row: ReviewedFillHandoffOutboxRow; published: boolean }
type ReceiverClient = Pick<PrismaClient, "agentOutbox">
type OwnerResolverClient = Pick<PrismaClient, "$transaction">

export class ReviewedFillHandoffNotFoundError extends Error {
  constructor() {
    super("Reviewed fill handoff was not found")
    this.name = "ReviewedFillHandoffNotFoundError"
  }
}

/** Resolves the owner only through a one-use proof bound to this database transaction. */
export async function resolveReviewedFillHandoffOwner(
  db: OwnerResolverClient, outboxId: string,
): Promise<{ userId: string; authVersion: number } | null> {
  if (!/^[A-Za-z0-9_-]{1,256}$/.test(outboxId)
    || process.env.RLS_CANDIDATE_ROLE?.trim() !== "applymate_candidate"
    || !reviewedFillOwnerLookupProofConfigured()) return null
  try {
    return await db.$transaction(async tx => {
      await tx.$executeRawUnsafe('SET LOCAL ROLE "applymate_candidate"')
      const identities = await tx.$queryRaw<Array<{
        backend_pid: number; transaction_id: string; database_name: string; session_user: string; active_role: string
      }>>`
        SELECT pg_backend_pid() AS backend_pid, txid_current()::text AS transaction_id,
          current_database()::text AS database_name, session_user::text AS session_user,
          current_setting('role', true) AS active_role
      `
      if (identities.length !== 1 || !identities[0]) return null
      const identity = identities[0]
      const proof = await createReviewedFillOwnerLookupProof(outboxId, {
        backendPid: identity.backend_pid, transactionId: identity.transaction_id, databaseName: identity.database_name,
        sessionUser: identity.session_user, activeRole: identity.active_role,
      } satisfies TenantDatabaseIdentity)
      if (!proof) return null
      await tx.$executeRaw`SELECT set_config('app.reviewed_fill_owner_lookup_proof', ${proof.payload}, true)`
      await tx.$executeRaw`SELECT set_config('app.reviewed_fill_owner_lookup_signature', ${proof.signature}, true)`
      const owners = await tx.$queryRaw<Array<{ user_id: string; auth_version: number }>>`
        SELECT user_id, auth_version FROM app_private.resolve_reviewed_fill_handoff_owner(${outboxId})
      `
      const owner = owners.length === 1 ? owners[0] : null
      return owner && /^[A-Za-z0-9_-]{1,128}$/.test(owner.user_id)
        && Number.isSafeInteger(owner.auth_version) && owner.auth_version >= 0
        ? { userId: owner.user_id, authVersion: owner.auth_version } : null
    })
  } catch {
    return null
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
  const row = parseReviewedFillHandoffOutboxRow(value)
  return row ? { row, published: publishedAt !== null } : null
}

export async function receiveReviewedFillHandoff(
  db: ReceiverClient, outboxId: string, dispatch: (delivery: ReviewedFillDelivery) => Promise<ReviewedFillHandoffStatus>,
): Promise<ReviewedFillHandoffStatus> {
  const delivery = await readReviewedFillDelivery(db, outboxId)
  return delivery ? dispatch(delivery) : "terminal"
}
