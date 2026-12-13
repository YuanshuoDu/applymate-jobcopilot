import type { PrismaClient } from "@prisma/client"
import {
  unknownApplicationSubmissionEvidence,
  type ApplicationSubmissionEvidence,
  type SubmissionEvidenceTask,
} from "@/lib/agent/application-submission-evidence"

export type SubmissionEvidenceTaskSnapshot = SubmissionEvidenceTask & Readonly<{ updatedAt: Date }>
type SnapshotClient = Pick<PrismaClient, "agentSession" | "applicationTask">

export type SubmissionEvidenceSnapshotCheck = Readonly<{
  status: "verified" | "unavailable"
  driftedTaskIds: ReadonlySet<string>
}>

function exactTaskSnapshot(base: SubmissionEvidenceTaskSnapshot, row: SubmissionEvidenceTaskSnapshot): boolean {
  return base.id === row.id && base.userId === row.userId && base.jobId === row.jobId &&
    base.sessionId === row.sessionId && base.fillTurnId === row.fillTurnId &&
    base.fillTurnSessionId === row.fillTurnSessionId && base.fillTurnUserId === row.fillTurnUserId &&
    base.workerTaskId === row.workerTaskId && base.status === row.status && base.checkpoint === row.checkpoint &&
    base.updatedAt.getTime() === row.updatedAt.getTime()
}

export async function verifySubmissionEvidenceSnapshot(
  client: SnapshotClient,
  userId: string,
  sessionId: string,
  tasks: readonly SubmissionEvidenceTaskSnapshot[],
): Promise<SubmissionEvidenceSnapshotCheck> {
  const taskIds = [...new Set(tasks.map(task => task.id))]
  try {
    if (taskIds.length !== tasks.length) return { status: "verified", driftedTaskIds: new Set(taskIds) }
    const owner = await client.agentSession.findFirst({
      where: { id: sessionId, userId }, select: { id: true, userId: true },
    })
    if (!owner || owner.id !== sessionId || owner.userId !== userId) {
      return { status: "verified", driftedTaskIds: new Set(taskIds) }
    }
    const rows = await client.applicationTask.findMany({
      where: { userId, sessionId, id: { in: taskIds } },
      select: { id: true, userId: true, jobId: true, sessionId: true, fillTurnId: true,
        fillTurnSessionId: true, fillTurnUserId: true, workerTaskId: true, status: true, checkpoint: true, updatedAt: true },
    })
    const rowById = new Map<string, SubmissionEvidenceTaskSnapshot>()
    const driftedTaskIds = new Set<string>()
    const expectedTaskIds = new Set(taskIds)
    for (const row of rows) {
      if (!expectedTaskIds.has(row.id)) {
        for (const taskId of taskIds) driftedTaskIds.add(taskId)
        continue
      }
      if (rowById.has(row.id)) driftedTaskIds.add(row.id)
      else rowById.set(row.id, row)
    }
    for (const task of tasks) {
      const current = rowById.get(task.id)
      if (task.userId !== userId || task.sessionId !== sessionId || !current || !exactTaskSnapshot(task, current)) {
        driftedTaskIds.add(task.id)
      }
    }
    return { status: "verified", driftedTaskIds }
  } catch {
    return { status: "unavailable", driftedTaskIds: new Set() }
  }
}

export function unavailableSubmissionEvidence(
  previous: ReadonlyMap<string, ApplicationSubmissionEvidence>,
  tasks: readonly { id: string }[],
): ReadonlyMap<string, ApplicationSubmissionEvidence> {
  return new Map(tasks.map(task => [task.id,
    unknownApplicationSubmissionEvidence(previous.get(task.id)?.visible === true, "unavailable")] as const))
}

export function bindSubmissionEvidenceToSnapshot(
  current: ReadonlyMap<string, ApplicationSubmissionEvidence>,
  tasks: readonly { id: string }[],
  snapshot: SubmissionEvidenceSnapshotCheck,
  previous: ReadonlyMap<string, ApplicationSubmissionEvidence>,
): ReadonlyMap<string, ApplicationSubmissionEvidence> {
  if (snapshot.status !== "verified") return unavailableSubmissionEvidence(previous, tasks)
  const result = new Map(current)
  for (const task of tasks) {
    const evidence = current.get(task.id)
    if (snapshot.driftedTaskIds.has(task.id)) {
      result.set(task.id, unknownApplicationSubmissionEvidence(
        evidence?.visible === true || previous.get(task.id)?.visible === true, "unknown"))
    } else if (!evidence) {
      result.set(task.id, unknownApplicationSubmissionEvidence(previous.get(task.id)?.visible === true, "unknown"))
    }
  }
  return result
}

export function mergeSubmissionEvidenceFallback(
  previous: ReadonlyMap<string, ApplicationSubmissionEvidence>,
  current: ReadonlyMap<string, ApplicationSubmissionEvidence>,
  tasks: readonly { id: string }[],
  snapshot: SubmissionEvidenceSnapshotCheck,
): ReadonlyMap<string, ApplicationSubmissionEvidence> {
  if (snapshot.status !== "verified") return unavailableSubmissionEvidence(previous, tasks)
  const merged = new Map(bindSubmissionEvidenceToSnapshot(current, tasks, snapshot, previous))
  for (const task of tasks) {
    const prior = previous.get(task.id)
    const next = current.get(task.id)
    if (!snapshot.driftedTaskIds.has(task.id) && prior?.visible === true && prior.availability === "available" &&
        prior.workerReport === "submitted" && next?.availability === "unavailable") merged.set(task.id, prior)
  }
  return merged
}

export function recordSnapshotDrift(vetoedTaskIds: Set<string>, snapshot: SubmissionEvidenceSnapshotCheck): void {
  if (snapshot.status === "verified") for (const taskId of snapshot.driftedTaskIds) vetoedTaskIds.add(taskId)
}

export function recordAuthoritativeEvidenceVetoes(
  vetoedTaskIds: Set<string>,
  current: ReadonlyMap<string, ApplicationSubmissionEvidence>,
  tasks: readonly { id: string }[],
): void {
  for (const task of tasks) {
    const item = current.get(task.id)
    if (item?.availability !== "unavailable" && !(item?.availability === "available" && item.workerReport === "submitted")) {
      vetoedTaskIds.add(task.id)
    }
  }
}

export function recoverSubmissionEvidenceAfterTransactionFailure(
  previous: ReadonlyMap<string, ApplicationSubmissionEvidence>,
  tasks: readonly { id: string }[],
  snapshot: SubmissionEvidenceSnapshotCheck,
  vetoedTaskIds: ReadonlySet<string> = new Set(),
): ReadonlyMap<string, ApplicationSubmissionEvidence> {
  const unavailable = unavailableSubmissionEvidence(previous, tasks)
  if (snapshot.status !== "verified") return unavailable
  return new Map(tasks.map(task => {
    const prior = previous.get(task.id)
    const vetoed = snapshot.driftedTaskIds.has(task.id) || vetoedTaskIds.has(task.id)
    if (vetoed) return [task.id, unknownApplicationSubmissionEvidence(prior?.visible === true, "unknown")] as const
    if (prior?.availability === "available" && (prior.visible !== true || prior.workerReport !== "submitted")) {
      return [task.id, unknownApplicationSubmissionEvidence(prior.visible, "unknown")] as const
    }
    return [task.id, prior ?? unavailable.get(task.id)!] as const
  }))
}
