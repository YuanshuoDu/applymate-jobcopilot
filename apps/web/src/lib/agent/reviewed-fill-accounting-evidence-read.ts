import type { Prisma } from '@prisma/client'
import { createHash, createPublicKey } from 'node:crypto'
import { REVIEWED_FILL_ACCOUNTING_TOPIC, REVIEWED_FILL_ACCOUNTING_SIGNATURE_TOPIC,
  reviewedFillAccountingRecoveryChainDigest, reviewedFillAccountingTerminalEventDigest, verifyReviewedFillAccountingSignature, type ReviewedFillAccountingPublicKeys } from '@jobcopilot/shared/reviewed-fill-accounting-signature'
import type { ApplicationSubmissionEvidence, SubmissionEvidenceTask } from './application-submission-evidence'

type Client = Pick<Prisma.TransactionClient, 'agentSession' | 'agentOutbox' | 'agentTurn' | 'agentStep' | 'subAgentTask' | 'agentEvent' | 'applicationTaskEvent'>
type Task = SubmissionEvidenceTask & Readonly<{ updatedAt: Date }>
const MAX_TASKS = 20
const code = 'active_reviewed_fill_accounting_pending'
const RECLAIM_KEYS = 'schemaVersion,generationEventId,sourceTurnId,rootTaskId,rootAttemptCount,rootLeaseOwnerId,rootLeaseExpiresAt,fillerTaskId,fillerAttemptCount,userId,sessionId,turnId,fillTurnId,applicationTaskId,jobId,workerTaskId,approvalId,constraintHash,reservationId,artifactHash,consumedAt,executionId,startEventId,turnOwnerId,turnLeaseVersion,turnLeaseStartedAt,generationLeaseExpiresAt,turnRevision,effectiveLeaseExpiresAt,effectiveRootLeaseExpiresAt,priorDispatchId,priorDispatchKey,priorDispatchOwnerId,priorDispatchAttemptCount,priorDispatchPublishedAt,queuedStatus,queuedLeaseOwnerId,queuedLeaseStartedAt,queuedLeaseExpiresAt,queuedLeaseVersion,queuedRevision,reclaimedAt'
const LINK_KEYS = 'schemaVersion,state,reclaimOutboxId,reclaimIdempotencyKey,userId,sessionId,turnId,rootTaskId,turnOwnerId,queuedStatus,queuedLeaseOwnerId,queuedLeaseStartedAt,queuedLeaseExpiresAt,queuedLeaseVersion,queuedRevision,priorDispatchId,priorDispatchKey,priorDispatchOwnerId,priorDispatchAttemptCount,priorDispatchPublishedAt,dispatchId,dispatchKey,dispatchOwnerId,dispatchGeneration'
function closed(value: Record<string, unknown>, keys: string): boolean { return Object.keys(value).sort().join(',') === keys.split(',').sort().join(',') }
function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512 && value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value)
}
function positive(value: unknown): value is number { return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 }
function iso(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const date = new Date(value)
  return Number.isFinite(date.getTime()) && date.toISOString() === value
}
const rowSelect = { id: true, topic: true, aggregateId: true, idempotencyKey: true, payload: true,
  publishedAt: true, attemptCount: true, lastError: true } as const

/** Only public verifier material is accepted; no private or general Worker secret is read. */
export function readReviewedFillAccountingVerificationKeys(env: Readonly<Record<string, string | undefined>>): ReviewedFillAccountingPublicKeys {
  const id = env.REVIEWED_FILL_ACCOUNTING_PUBLIC_KEY_ID, pem = env.REVIEWED_FILL_ACCOUNTING_PUBLIC_KEY
  if (!id || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id) || !pem || pem.length > 2048
    || !/^-----BEGIN PUBLIC KEY-----\r?\n/.test(pem)) return {}
  try { const key = createPublicKey(pem); return key.type === 'public' && key.asymmetricKeyType === 'ed25519' ? { [id]: key } : {} }
  catch { return {} }
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}
function exactly(value: unknown, fields: Record<string, unknown>): boolean {
  const row = record(value)
  return !!row && Object.keys(row).length === Object.keys(fields).length
    && Object.entries(fields).every(([key, expected]) => row[key] === expected)
}

/** Use only with the same owner-fenced repeatable-read transaction as the submission evidence. */
export async function readReviewedFillAccountingEvidence(
  client: Client, userId: string, sessionId: string, tasks: readonly Task[],
  evidence: ReadonlyMap<string, ApplicationSubmissionEvidence>, keys: ReviewedFillAccountingPublicKeys,
): Promise<ReadonlySet<string>> {
  const empty = new Set<string>()
  if (!userId || !sessionId || !keys || Object.keys(keys).length === 0 || tasks.length > MAX_TASKS) return empty
  const eligible = tasks.filter(task => task.userId === userId && task.sessionId === sessionId
    && task.fillTurnSessionId === sessionId && task.fillTurnUserId === userId && task.fillTurnId && task.workerTaskId
    && task.status === 'submitted' && task.checkpoint === 'submission_verified'
    && evidence.get(task.id)?.availability === 'available' && evidence.get(task.id)?.workerReport === 'submitted')
  if (!eligible.length) return empty
  {
    const sessions = await client.agentSession.findMany({ where: { id: sessionId, userId }, take: 2, select: { id: true, userId: true } })
    if (sessions.length !== 1 || sessions[0]?.id !== sessionId || sessions[0]?.userId !== userId) return empty
    const pending = await client.agentOutbox.findMany({ where: { aggregateId: sessionId, topic: REVIEWED_FILL_ACCOUNTING_TOPIC },
      select: rowSelect, take: MAX_TASKS + 1 })
    if (pending.length > MAX_TASKS) return empty
    const signatures = await client.agentOutbox.findMany({ where: { aggregateId: sessionId, topic: REVIEWED_FILL_ACCOUNTING_SIGNATURE_TOPIC },
      select: rowSelect, take: MAX_TASKS + 1 })
    if (signatures.length > MAX_TASKS) return empty
    const candidates = pending.flatMap(row => {
      const task = eligible.find(candidate => candidate.id === record(row.payload)?.applicationTaskId)
      if (!task || pending.filter(other => record(other.payload)?.applicationTaskId === task.id).length !== 1) return []
      const related = signatures.filter(signature => signature.idempotencyKey.startsWith(`active-reviewed-fill-interrupted-accounting-signature:v1:${row.idempotencyKey}:`))
      if (related.length !== 1) return []
      const verified = verifyReviewedFillAccountingSignature(row, related[0], keys)
      if (!verified) return []
      const p = verified.pending
      return p.userId === userId && p.sessionId === sessionId && p.turnId === task.fillTurnId
        && p.applicationTaskId === task.id && p.jobId === task.jobId && p.workerTaskId === task.workerTaskId
        ? [{ p, task, attempt: verified.submissionAttemptId, terminalEventDigest: verified.terminalEventDigest,
          recoveryChainDigest: verified.recoveryChainDigest }] : []
    })
    if (!candidates.length) return empty
    for (const { p, task, attempt, terminalEventDigest, recoveryChainDigest } of candidates) {
      const linkKey = `active-reviewed-fill-dispatch-link:v1:${p.reclaimOutboxId}`
      const [turns, roots, steps, events, records, origins, dispatchRows, links] = await Promise.all([
        client.agentTurn.findMany({ where: { id: p.turnId, sessionId, userId }, take: 2,
          select: { id: true, rootTaskId: true, source: true, executionMode: true, status: true, error: true, leaseVersion: true,
            leaseOwnerId: true, leaseExpiresAt: true, completedAt: true, terminalEventSequence: true } }),
        client.subAgentTask.findMany({ where: { id: p.rootTaskId, sessionId, turnId: p.turnId }, take: 2,
          select: { id: true, rootTaskId: true, parentTaskId: true, role: true, taskType: true, status: true, failureReason: true,
            attemptCount: true, leaseOwner: true, leaseExpiresAt: true, interruptRequestedAt: true, completedAt: true } }),
        client.agentStep.findMany({ where: { id: p.stepId, sessionId, turnId: p.turnId, taskId: p.rootTaskId }, take: 2,
          select: { id: true, status: true, errorCode: true, ordinal: true, attempt: true, inputThroughSequence: true, completedAt: true } }),
        client.agentEvent.findMany({ where: { sessionId, turnId: p.turnId, type: { in: ['turn.interrupted', 'turn.completed', 'turn.failed', 'turn.interrupt.requested'] } }, take: 2,
          select: { type: true, actor: true, itemId: true, taskId: true, correlationId: true, idempotencyKey: true, sequence: true, payload: true } }),
        client.applicationTaskEvent.findMany({ where: { taskId: task.id, type: { in: ['submission_evidence_recorded',
          'submission_execution_started', 'submission_execution_settled', 'submission_terminal_observed'] } }, take: 5,
          select: { id: true, taskId: true, type: true, actor: true, body: true, data: true, createdAt: true } }),
        client.agentOutbox.findMany({ where: { id: p.stepOriginOutboxId, aggregateId: sessionId }, select: rowSelect, take: 2 }),
        client.agentOutbox.findMany({ where: { id: { in: [p.dispatchId, p.reclaimOutboxId] }, aggregateId: sessionId }, select: rowSelect, take: 3 }),
        client.agentOutbox.findMany({ where: { idempotencyKey: linkKey, aggregateId: sessionId }, select: rowSelect, take: 2 }),
      ])
      const turn = turns[0], root = roots[0], step = steps[0], event = events[0], origin = origins[0]
      const submission = records.find(row => row.type === 'submission_evidence_recorded'), data = record(submission?.data)
      const started = records.find(row => row.type === 'submission_execution_started')
      const settled = records.find(row => row.type === 'submission_execution_settled')
      const terminal = records.find(row => row.type === 'submission_terminal_observed'), terminalData = record(terminal?.data)
      const dispatch = dispatchRows.find(row => row.id === p.dispatchId), reclaim = dispatchRows.find(row => row.id === p.reclaimOutboxId)
      const reclaimData = record(reclaim?.payload), link = links[0], linkData = record(link?.payload)
      if (turns.length !== 1 || roots.length !== 1 || steps.length !== 1 || events.length !== 1 || records.length !== 4 || origins.length !== 1
        || dispatchRows.length !== 2 || links.length !== 1 || !dispatch || !reclaim || !reclaimData || !link || !linkData
        || !turn || !root || !step || !event || !data || submission?.actor !== 'worker') continue
      if (reviewedFillAccountingRecoveryChainDigest(reclaim, link) !== recoveryChainDigest) continue
      if (dispatch.topic !== 'agent.turn.dispatch' || dispatch.idempotencyKey !== p.dispatchKey || p.dispatchKey !== `turn-dispatch:${p.turnId}`
        || dispatch.attemptCount !== p.dispatchGeneration + 1 || !(dispatch.publishedAt instanceof Date) || dispatch.lastError !== null
        || !exactly(dispatch.payload, { sessionId, turnId: p.turnId, ownerId: p.claimOwnerId })
        || p.claimOwnerId !== `active-reviewed-fill-recovery:${p.reclaimOutboxId}`
        || reclaim.topic !== 'agent.reviewed-fill.active-reclaim.v1' || reclaim.idempotencyKey !== p.reclaimIdempotencyKey
        || reclaim.publishedAt !== null || reclaim.attemptCount !== 0 || reclaim.lastError !== null
        || !closed(reclaimData, RECLAIM_KEYS) || reclaimData.schemaVersion !== 'agent-harness.v2.active-reviewed-fill-reclaim.v1'
        || !['rootLeaseExpiresAt','turnLeaseStartedAt','generationLeaseExpiresAt','effectiveLeaseExpiresAt',
          'effectiveRootLeaseExpiresAt','priorDispatchPublishedAt','consumedAt','reclaimedAt'].every(field => iso(reclaimData[field]))
        || !['generationEventId','sourceTurnId','rootTaskId','rootLeaseOwnerId','fillerTaskId','userId','sessionId','turnId','fillTurnId',
          'applicationTaskId','jobId','workerTaskId','approvalId','reservationId','executionId','startEventId','turnOwnerId',
          'priorDispatchId','priorDispatchKey','priorDispatchOwnerId'].every(field => validId(reclaimData[field]))
        || !positive(reclaimData.fillerAttemptCount) || !positive(reclaimData.priorDispatchAttemptCount)
        || reclaimData.fillTurnId !== p.turnId || reclaimData.queuedStatus !== 'queued' || reclaimData.queuedLeaseOwnerId !== null
        || reclaimData.queuedLeaseStartedAt !== null || reclaimData.queuedLeaseExpiresAt !== null
        || reclaimData.userId !== p.userId || reclaimData.sessionId !== p.sessionId || reclaimData.turnId !== p.turnId
        || reclaimData.rootTaskId !== p.rootTaskId || reclaimData.applicationTaskId !== p.applicationTaskId
        || reclaimData.jobId !== p.jobId || reclaimData.workerTaskId !== p.workerTaskId || reclaimData.approvalId !== p.approvalId
        || reclaimData.executionId !== p.executionId || reclaimData.constraintHash !== p.constraintHash
        || reclaimData.sourceTurnId !== p.sourceTurnId || reclaimData.reservationId !== p.reservationId
        || reclaimData.artifactHash !== p.artifactHash || reclaimData.startEventId !== p.startEventId
        || p.reclaimIdempotencyKey !== `active-reviewed-fill-reclaim:v1:${p.turnId}:${p.originTurnLeaseVersion}:${p.executionId}`
        || p.reclaimOutboxId !== `agent-active-reviewed-fill-reclaim-${createHash('sha256').update(p.reclaimIdempotencyKey).digest('hex')}`
        || reclaimData.generationEventId !== `evt_reviewed_submit_generation_${p.executionId}` || p.startEventId !== `evt_${p.executionId}`
        || !positive(reclaimData.queuedLeaseVersion) || reclaimData.queuedLeaseVersion + 1 !== p.claimLeaseVersion
        || reclaimData.queuedLeaseVersion !== p.originTurnLeaseVersion + 1 || reclaimData.queuedRevision !== p.originTurnRevision + 1
        || reclaimData.turnLeaseVersion !== p.originTurnLeaseVersion || reclaimData.turnLeaseStartedAt !== p.originTurnLeaseStartedAt
        || reclaimData.turnRevision !== p.originTurnRevision || reclaimData.rootAttemptCount !== p.originRootAttemptCount
        || reclaimData.rootLeaseOwnerId !== p.originRootLeaseOwnerId || reclaimData.turnOwnerId !== p.originRootLeaseOwnerId
        || reclaimData.rootLeaseExpiresAt !== reclaimData.effectiveRootLeaseExpiresAt || reclaimData.effectiveLeaseExpiresAt !== reclaimData.effectiveRootLeaseExpiresAt
        || Date.parse(reclaimData.effectiveLeaseExpiresAt as string) > Date.parse(reclaimData.reclaimedAt as string)
        || !(Date.parse(reclaimData.generationLeaseExpiresAt as string) > Date.parse(p.originTurnLeaseStartedAt))
        || Date.parse(p.recordedAt) < Date.parse(p.claimLeaseStartedAt) || Date.parse(p.recordedAt) >= Date.parse(p.claimLeaseExpiresAt)
        || link.id !== `agent-${linkKey}` || link.topic !== 'agent.reviewed-fill.active-dispatch-link.v1'
        || link.idempotencyKey !== linkKey || link.publishedAt !== null || link.attemptCount !== 0 || link.lastError !== null
        || !closed(linkData, LINK_KEYS) || linkData.schemaVersion !== 'agent-harness.v2.active-reviewed-fill-dispatch-link.v1'
        || linkData.state !== 'armed' || linkData.reclaimOutboxId !== p.reclaimOutboxId || linkData.reclaimIdempotencyKey !== p.reclaimIdempotencyKey
        || linkData.userId !== p.userId || linkData.sessionId !== p.sessionId || linkData.turnId !== p.turnId || linkData.rootTaskId !== p.rootTaskId
        || linkData.dispatchId !== p.dispatchId || linkData.dispatchKey !== p.dispatchKey || linkData.dispatchOwnerId !== p.claimOwnerId
        || linkData.dispatchGeneration !== p.dispatchGeneration || linkData.queuedLeaseVersion !== reclaimData.queuedLeaseVersion
        || linkData.priorDispatchId !== p.dispatchId || linkData.priorDispatchKey !== p.dispatchKey
        || linkData.priorDispatchOwnerId !== p.originRootLeaseOwnerId || !positive(linkData.priorDispatchAttemptCount)
        || linkData.priorDispatchAttemptCount + 1 !== p.dispatchGeneration
        || ['turnOwnerId','queuedStatus','queuedLeaseOwnerId','queuedLeaseStartedAt','queuedLeaseExpiresAt','queuedRevision',
          'priorDispatchId','priorDispatchKey','priorDispatchOwnerId','priorDispatchAttemptCount','priorDispatchPublishedAt']
          .some(field => linkData[field] !== reclaimData[field])) continue
      if (turn.rootTaskId !== p.rootTaskId || turn.source !== 'user' || turn.executionMode !== 'canonical_task_graph'
        || turn.status !== 'interrupted' || turn.error !== code || turn.leaseVersion !== p.claimLeaseVersion
        || turn.leaseOwnerId !== null || turn.leaseExpiresAt !== null || !(turn.completedAt instanceof Date)
        || root.rootTaskId !== p.rootTaskId || root.parentTaskId !== null || root.role !== 'orchestrator' || root.taskType !== 'root'
        || root.status !== 'interrupted' || root.failureReason !== code || root.attemptCount !== p.originRootAttemptCount
        || root.leaseOwner !== null || root.leaseExpiresAt !== null || root.interruptRequestedAt !== null || !(root.completedAt instanceof Date)
        || step.status !== 'interrupted' || step.errorCode !== code || step.ordinal !== p.stepOrdinal || step.attempt !== p.stepAttempt
        || !(step.completedAt instanceof Date)
        || step.inputThroughSequence.toString() !== p.inputThroughSequence || event.type !== 'turn.interrupted'
        || event.actor !== 'orchestrator' || event.itemId !== null || event.taskId !== p.rootTaskId || event.correlationId !== p.turnId
        || event.idempotencyKey !== `turn:${p.turnId}:event:turn-interrupted` || event.sequence !== turn.terminalEventSequence
        || !exactly(event.payload, { turnId: p.turnId, taskId: p.rootTaskId, errorCode: code })) continue
      const o = record(origin?.payload)
      const originKey = `active-reviewed-fill-step-origin:v1:${createHash('sha256').update(`${p.turnId}\0${p.stepId}`).digest('hex')}`
      if (!origin || origin.topic !== 'agent.reviewed-fill.active-step-origin.v1' || origin.idempotencyKey !== p.stepOriginIdempotencyKey
        || p.stepOriginIdempotencyKey !== originKey || p.stepOriginOutboxId !== `agent-reviewed-fill-step-origin-${createHash('sha256').update(originKey).digest('hex')}`
        || origin.publishedAt !== null || origin.attemptCount !== 0 || origin.lastError !== null || !o
        || Object.keys(o).sort().join(',') !== ['schemaVersion','userId','sessionId','turnId','rootTaskId','turnOwnerId','turnLeaseVersion',
          'turnLeaseStartedAt','turnLeaseExpiresAt','turnRevision','rootAttemptCount','rootLeaseOwnerId','rootLeaseExpiresAt','stepId',
          'stepOrdinal','stepAttempt','inputThroughSequence','recordedAt'].sort().join(',')
        || o.schemaVersion !== 'agent-harness.v2.active-reviewed-fill-step-origin.v1' || o.turnOwnerId !== p.originRootLeaseOwnerId
        || o.rootAttemptCount !== 1 || o.turnLeaseExpiresAt !== o.rootLeaseExpiresAt
        || Date.parse(p.originRecordedAt) < Date.parse(p.originTurnLeaseStartedAt) || Date.parse(p.originRecordedAt) >= Date.parse(p.originTurnLeaseExpiresAt)
        || o.userId !== p.userId || o.sessionId !== p.sessionId || o.turnId !== p.turnId || o.rootTaskId !== p.rootTaskId
        || o.stepId !== p.stepId || o.stepOrdinal !== p.stepOrdinal || o.stepAttempt !== p.stepAttempt
        || o.inputThroughSequence !== p.inputThroughSequence || o.turnLeaseVersion !== p.originTurnLeaseVersion
        || o.turnLeaseStartedAt !== p.originTurnLeaseStartedAt || o.turnLeaseExpiresAt !== p.originTurnLeaseExpiresAt
        || o.turnRevision !== p.originTurnRevision || o.rootAttemptCount !== p.originRootAttemptCount
        || o.rootLeaseOwnerId !== p.originRootLeaseOwnerId || o.rootLeaseExpiresAt !== p.originRootLeaseExpiresAt
        || o.recordedAt !== p.originRecordedAt) continue
      if (started?.id !== p.startEventId || settled?.id !== p.settledEventId || terminal?.id !== p.terminalEventId
        || started.actor !== 'worker' || settled.actor !== 'worker' || terminal.actor !== 'worker'
        || Object.keys(terminalData ?? {}).sort().join(',') !== ['applicationTaskId','approvalId','attempts','attemptsMade',
          'constraintHash','fillTurnId','jobId','receiptId','sessionId','terminalState','userId','workerTaskId'].sort().join(',')
        || terminalData?.terminalState !== 'completed' || terminalData.approvalId !== p.approvalId
        || !Number.isSafeInteger(terminalData.attempts) || !Number.isSafeInteger(terminalData.attemptsMade)
        || Number(terminalData.attemptsMade) < 0 || Number(terminalData.attempts) < 1
        || terminalData.receiptId !== p.approvalId || terminalData.userId !== p.userId || terminalData.sessionId !== p.sessionId
        || terminalData.fillTurnId !== p.turnId || terminalData.applicationTaskId !== p.applicationTaskId || terminalData.jobId !== p.jobId
        || terminalData.workerTaskId !== p.workerTaskId || terminalData.constraintHash !== p.constraintHash) continue
      if (!(terminal.createdAt instanceof Date) || !Number.isFinite(terminal.createdAt.getTime())
        || terminal.createdAt.getTime() > Date.parse(p.recordedAt) || reviewedFillAccountingTerminalEventDigest(terminal) !== terminalEventDigest) continue
      if (data.userId !== p.userId || data.sessionId !== p.sessionId || data.fillTurnId !== p.turnId
        || data.applicationTaskId !== p.applicationTaskId || data.jobId !== p.jobId || data.workerTaskId !== p.workerTaskId
        || data.approvalId !== p.approvalId || data.constraintHash !== p.constraintHash || data.executionId !== p.executionId
        || data.attemptId !== attempt || data.artifactHash !== p.artifactHash) continue
      empty.add(task.id)
    }
    return empty
  }
}
