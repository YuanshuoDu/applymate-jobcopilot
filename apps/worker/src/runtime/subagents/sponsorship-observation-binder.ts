import type pg from "pg"
import { toSponsorshipObservationPublicFrame } from "./sponsorship-observation-contract.js"
import { failedSponsorshipTaskObservations, readSponsorshipTaskObservationsWithClient as readVerifiedTaskObservationsWithClient,
  sponsorshipCandidateJobIds, type BoundSponsorshipObservation, type SponsorshipCandidateSourceTask } from "./sponsorship-candidate-source-verifier.js"
import type { CoordinationTaskView, SponsorshipWaitObservation } from "../tools/coordination-types.js"

type Pool = Readonly<{ connect(): Promise<pg.PoolClient> }>
export type SponsorshipWaitTask = SponsorshipCandidateSourceTask
export type { BoundSponsorshipObservation }
const GUIDANCE = "Use owner-scoped jobs.get for this Job. Sponsorship interpretation remains unverified without an independent same-role, same-country review bound to the exact source." as const

/** Adds a savepoint so a failed private read never poisons the caller's transaction. */
export async function readSponsorshipTaskObservationsWithClient(client: Pick<pg.PoolClient, "query">,
  task: SponsorshipWaitTask): Promise<readonly BoundSponsorshipObservation[] | undefined> {
  const jobIds = sponsorshipCandidateJobIds(task)
  if (!jobIds?.length) return undefined
  let savepointOpen = false
  try {
    await client.query("SAVEPOINT sponsorship_wait_observations"); savepointOpen = true
    const observations = await readVerifiedTaskObservationsWithClient(client, task)
    if (!observations || observations.length !== jobIds.length) throw new Error("sponsorship_observation_count_mismatch")
    await client.query("RELEASE SAVEPOINT sponsorship_wait_observations")
    return observations
  } catch {
    if (savepointOpen) {
      await client.query("ROLLBACK TO SAVEPOINT sponsorship_wait_observations").catch(() => undefined)
      await client.query("RELEASE SAVEPOINT sponsorship_wait_observations").catch(() => undefined)
    }
    return failedSponsorshipTaskObservations(task)
  }
}

/** Public wait projection stays redacted and typed independently from model-only context. */
export async function readSponsorshipWaitObservationsWithClient(client: Pick<pg.PoolClient, "query">,
  task: SponsorshipWaitTask): Promise<readonly SponsorshipWaitObservation[] | undefined> {
  return publicFrames(await readSponsorshipTaskObservationsWithClient(client, task))
}

export async function readSponsorshipWaitObservations(pool: Pool, task: CoordinationTaskView): Promise<readonly SponsorshipWaitObservation[] | undefined> {
  const jobIds = sponsorshipCandidateJobIds(task)
  if (!jobIds?.length) return undefined
  let client: Awaited<ReturnType<Pool["connect"]>>
  try { client = await pool.connect() } catch { return publicFrames(failedSponsorshipTaskObservations(task)) ?? [] }
  let transactionOpen = false
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"); transactionOpen = true
    await client.query("SELECT set_config('app.user_id', $1, true)", [task.userId])
    const observations = await readSponsorshipWaitObservationsWithClient(client, task)
    await client.query("COMMIT"); transactionOpen = false
    return observations
  } catch {
    if (transactionOpen) await client.query("ROLLBACK").catch(() => undefined)
    return publicFrames(failedSponsorshipTaskObservations(task)) ?? []
  } finally { client.release() }
}

function publicFrames(observations: readonly BoundSponsorshipObservation[] | undefined): readonly SponsorshipWaitObservation[] | undefined {
  return observations?.map(({ jobId, observation }) => ({ jobId, sourceRef: "saved_job_listing",
    observation: toSponsorshipObservationPublicFrame(observation), guidance: GUIDANCE }))
}

export { sponsorshipCandidateJobIds }
