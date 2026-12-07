import { randomUUID } from "node:crypto"
import type pg from "pg"
import type { TurnExecutionOwnerFence } from "../execution-owner.js"
import { assertSessionWorkAdmission } from "../session-gate.js"
import type { TurnLease } from "../turns/lease.js"
import { withRootBudgetWaitTransaction, type RootBudgetWaitPool } from "./root-budget-wait-db.js"
import {
  ROOT_BUDGET_WAIT_PROTOCOL_V1, ROOT_BUDGET_WAIT_STATUSES, TIMEOUT_MS,
  parseRootBudgetWaitMatchedTaskIds, parseRootBudgetWaitOutcome,
  parseRootBudgetWaitTargetTaskIds, projectRootBudgetWaitOutcome, rootBudgetWaitOutcomeDigest,
  type RootBudgetWaitProjection, type RootBudgetWaitStatus,
} from "./root-budget-wait-protocol.js"
import { lockRootBudgetWaitOwnerScope, readAndLockRootBudgetWaitTree, readRootBudgetWaitRows, rootBudgetWaitHasBinding, rootBudgetWaitTaskState,
  sameRootBudgetWaitTasks, validateRootBudgetWaitAnchor, validateRootBudgetWaitAnchorReceipt,
  validateRootBudgetWaitBindingIdentity, validateRootBudgetWaitBoundBinding, validateRootBudgetWaitBoundStep,
  validateRootBudgetWaitCandidateStep,
  type RootBudgetWaitTaskRow } from "./root-budget-wait-consumer-tree.js"

type Queryable = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/
const waitTransactionBrand: unique symbol = Symbol("RootBudgetWaitTransaction")
type WaitTransactionEvidence = { client: pg.PoolClient; userId: string; transactionId: string; lease?: TurnLease; rootTaskId?: string }
const waitTransactions = new WeakMap<object, WaitTransactionEvidence>()
export type RootBudgetWaitTransactionCapability = Readonly<{ [waitTransactionBrand]: true }>
export type RootBudgetWaitConsumerLease = Readonly<{
  transaction: RootBudgetWaitTransactionCapability; lease: TurnLease; turn: Row; now: Date
}>

export type RootBudgetWaitConsumeInput = Readonly<{
  transaction: RootBudgetWaitTransactionCapability
  lease: TurnLease
  turn: Readonly<Row>
  now: Date
  stepId?: string
}>
export type RootBudgetWaitConsumedOutcome = Readonly<{
  kind: "unbound_candidate" | "bound_replay"
  waitId: string
  stepId?: string
  outcomeDigest: string
  contextDigest?: string
  projection: RootBudgetWaitProjection
}>

function invalid(code: string): never { throw new Error(`root_budget_wait_${code}`) }
async function transactionFacts(client: pg.PoolClient): Promise<Row | undefined> {
  const rows = await client.query<Row>(`SELECT txid_current()::text AS "transactionId", current_setting('transaction_isolation') AS "isolationLevel",
    current_setting('transaction_read_only') AS "readOnly"`)
  return rows.rows[0]
}
function leaseMatches(lease: TurnLease, expected: TurnLease): boolean {
  return lease.userId === expected.userId && lease.sessionId === expected.sessionId && lease.turnId === expected.turnId
    && lease.ownerId === expected.ownerId && lease.leaseVersion === expected.leaseVersion
    && date(lease.leaseStartedAt)?.getTime() === date(expected.leaseStartedAt)?.getTime()
    && date(lease.leaseExpiresAt)?.getTime() === date(expected.leaseExpiresAt)?.getTime()
}

async function issueTransactionCapability(client: pg.PoolClient, userId: string): Promise<RootBudgetWaitTransactionCapability> {
  if (!text(userId)) invalid("transaction_owner_invalid")
  const savepoint = `root_budget_wait_${randomUUID().replaceAll("-", "")}`
  let created = false, facts: Row | undefined
  try {
    await client.query(`SAVEPOINT ${savepoint}`); created = true
    facts = await transactionFacts(client)
    await client.query(`RELEASE SAVEPOINT ${savepoint}`); created = false
  } catch {
    if (created) {
      await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`).catch(() => undefined)
      await client.query(`RELEASE SAVEPOINT ${savepoint}`).catch(() => undefined)
    }
    invalid("transaction_required")
  }
  if (typeof facts?.transactionId !== "string" || !/^[1-9][0-9]*$/.test(facts.transactionId)
    || facts.isolationLevel !== "read committed" || facts.readOnly !== "off") invalid("transaction_invalid")
  const capability = Object.freeze({ [waitTransactionBrand]: true as const })
  waitTransactions.set(capability, { client, userId, transactionId: facts.transactionId })
  return capability
}

/** Owns one checked-out PoolClient transaction; its base token authorizes no wait reads until lease binding. */
export async function withRootBudgetWaitConsumerTransaction<T>(input: {
  pool: RootBudgetWaitPool
  userId: string
  work: (context: { transaction: RootBudgetWaitTransactionCapability; client: pg.PoolClient }) => Promise<T>
}): Promise<T> {
  if (!input || !text(input.userId)) invalid("transaction_owner_invalid")
  return withRootBudgetWaitTransaction(input.pool, input.userId, async client => {
    const transaction = await issueTransactionCapability(client, input.userId)
    return input.work({ transaction, client })
  })
}

async function currentTransaction(evidence: WaitTransactionEvidence): Promise<void> {
  const facts = await transactionFacts(evidence.client)
  if (facts?.transactionId !== evidence.transactionId || facts.isolationLevel !== "read committed" || facts.readOnly !== "off") invalid("transaction_changed")
}

export async function bindRootBudgetWaitConsumerLease(input: {
  transaction: RootBudgetWaitTransactionCapability
  owner: TurnExecutionOwnerFence
  rootTaskId: string
  now: Date
}): Promise<RootBudgetWaitConsumerLease> {
  const evidence = input.transaction && waitTransactions.get(input.transaction as object), { owner, rootTaskId } = input
  const expectedExpiry = date(owner.leaseExpiresAt)
  if (!evidence || evidence.userId !== owner.userId || owner.kind !== "turn" || owner.taskId !== rootTaskId
    || owner.rootTaskId !== rootTaskId || !text(owner.sessionId) || !text(owner.turnId) || !text(owner.ownerId)
    || !integer(owner.leaseVersion, 1) || !expectedExpiry || !date(input.now)) invalid("transaction_owner_mismatch")
  await currentTransaction(evidence)
  const session = await evidence.client.query(`SELECT "id" FROM "agent_sessions" WHERE "id" = $1 AND "userId" = $2 FOR UPDATE`, [owner.sessionId, owner.userId])
  if (session.rows.length !== 1) invalid("session_fenced")
  const turns = await evidence.client.query<Row>(`SELECT "id", "sessionId", "userId", "rootTaskId", "status", "leaseOwnerId", "leaseVersion",
      "leaseStartedAt", "leaseExpiresAt", clock_timestamp() AS "dbNow"
    FROM "agent_turns" WHERE "id" = $1 AND "sessionId" = $2 AND "userId" = $3 FOR UPDATE`, [owner.turnId, owner.sessionId, owner.userId])
  const turn = turns.rows[0], dbNow = date(turn?.dbNow), startedAt = date(turn?.leaseStartedAt), expiresAt = date(turn?.leaseExpiresAt)
  if (turns.rows.length !== 1 || !turn || !dbNow || !startedAt || !expiresAt || turn.id !== owner.turnId
    || turn.sessionId !== owner.sessionId || turn.userId !== owner.userId || turn.rootTaskId !== rootTaskId || turn.status !== "in_progress"
    || turn.leaseOwnerId !== owner.ownerId || Number(turn.leaseVersion) !== owner.leaseVersion
    || expiresAt.getTime() !== expectedExpiry.getTime() || expiresAt.getTime() <= dbNow.getTime()) invalid("turn_fenced")
  await assertSessionWorkAdmission(evidence.client, { userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId })
  const roots = await evidence.client.query<Row>(`SELECT task."id", task."sessionId", task."turnId", task."rootTaskId", task."parentTaskId", task."role", task."taskType",
      task."status", task."leaseOwner", task."leaseExpiresAt", task."attemptCount", task."interruptRequestedAt", task."completedAt", task."closedAt"
    FROM "sub_agent_tasks" AS task JOIN "agent_sessions" AS session ON session."id" = task."sessionId" AND session."userId" = $4
    WHERE task."id" = $1 AND task."sessionId" = $2 AND task."turnId" = $3 AND task."rootTaskId" = $1 AND task."parentTaskId" IS NULL
      AND task."role" = 'orchestrator' AND task."taskType" = 'root' FOR UPDATE OF task`, [rootTaskId, owner.sessionId, owner.turnId, owner.userId])
  const root = roots.rows[0]
  if (roots.rows.length !== 1 || !root || root.id !== turn.rootTaskId || root.sessionId !== owner.sessionId || root.turnId !== owner.turnId
    || root.status !== "running" || Number(root.attemptCount) !== 1 || root.leaseOwner !== owner.ownerId
    || (date(root.leaseExpiresAt)?.getTime() ?? 0) <= dbNow.getTime()
    || root.interruptRequestedAt != null || root.completedAt != null || root.closedAt != null) invalid("root_fenced")
  const lease: TurnLease = { userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, ownerId: owner.ownerId,
    leaseVersion: owner.leaseVersion, leaseStartedAt: startedAt, leaseExpiresAt: expiresAt }
  evidence.lease = lease
  evidence.rootTaskId = rootTaskId
  return { transaction: input.transaction, lease, turn, now: dbNow }
}

async function transactionClient(input: RootBudgetWaitConsumeInput, rootTaskId: string): Promise<pg.PoolClient> {
  const evidence = input.transaction && waitTransactions.get(input.transaction as object)
  if (!evidence || !evidence.lease || evidence.rootTaskId !== rootTaskId || !leaseMatches(input.lease, evidence.lease)) invalid("transaction_owner_mismatch")
  await currentTransaction(evidence)
  return evidence.client
}

function date(value: unknown): Date | null {
  const parsed = value instanceof Date ? value : typeof value === "string" ? new Date(value) : null
  return parsed && Number.isFinite(parsed.getTime()) ? parsed : null
}
function text(value: unknown): value is string { return typeof value === "string" && ID.test(value) }
function integer(value: unknown, min = 0): value is number { return Number.isSafeInteger(value) && Number(value) >= min }
function seq(value: unknown): string | null {
  const result = typeof value === "bigint" ? value.toString() : typeof value === "number" && Number.isSafeInteger(value) ? String(value) : String(value ?? "")
  return /^(0|[1-9][0-9]*)$/.test(result) ? result : null
}
function idsEqual(left: readonly string[], right: readonly string[]): boolean { return left.length === right.length && left.every((id, index) => id === right[index]) }
function inputFence(input: RootBudgetWaitConsumeInput): string {
  const turn = input.turn, lease = input.lease, now = input.now.getTime(), started = date(lease.leaseStartedAt), expires = date(lease.leaseExpiresAt)
  if (!Number.isFinite(now) || !started || !expires || expires.getTime() <= now || turn.id !== lease.turnId || turn.sessionId !== lease.sessionId
    || turn.userId !== lease.userId || turn.status !== "in_progress" || turn.leaseOwnerId !== lease.ownerId
    || Number(turn.leaseVersion) !== lease.leaseVersion || date(turn.leaseStartedAt)?.getTime() !== started.getTime()
    || date(turn.leaseExpiresAt)?.getTime() !== expires.getTime()
    || !text(turn.rootTaskId)) invalid("turn_fenced")
  return turn.rootTaskId
}
async function lockOwnerScope(input: RootBudgetWaitConsumeInput, rootTaskId: string): Promise<pg.PoolClient> {
  const client = await transactionClient(input, rootTaskId), { lease, now } = input
  await lockRootBudgetWaitOwnerScope(client, lease, input.turn, rootTaskId, now)
  return client
}

async function validateWait(client: Queryable, wait: Row, input: RootBudgetWaitConsumeInput, rootTaskId: string,
  boundReplay: boolean, tasks?: readonly RootBudgetWaitTaskRow[]): Promise<{
  status: RootBudgetWaitStatus; digest: string; projection: RootBudgetWaitProjection; targetIds: readonly string[]; bound: boolean; handoff: boolean;
}> {
  const { lease, now } = input
  const status = wait.status
  if (typeof status !== "string" || !ROOT_BUDGET_WAIT_STATUSES.includes(status as RootBudgetWaitStatus)
    || wait.userId !== lease.userId || wait.sessionId !== lease.sessionId || wait.turnId !== lease.turnId || wait.rootTaskId !== rootTaskId
    || wait.protocolVersion !== ROOT_BUDGET_WAIT_PROTOCOL_V1 || !text(wait.id) || !text(wait.stepId)) invalid("wait_scope_invalid")
  if (boundReplay) validateRootBudgetWaitAnchor(wait, lease, rootTaskId)
  else await validateRootBudgetWaitAnchorReceipt(client, wait, lease, rootTaskId)
  const bound = wait.boundWaitId === wait.id
  const stepStatus = wait.waitStepStatus
  if (wait.waitStepRowId !== wait.stepId || wait.waitStepSessionId !== lease.sessionId || wait.waitStepTurnId !== lease.turnId
    || wait.waitStepTaskId !== rootTaskId || !integer(Number(wait.waitStepOrdinal)) || Number(wait.waitStepAttempt) !== 1
    || (bound ? stepStatus !== "completed" : status === "interrupted" || status === "closed"
      ? stepStatus !== "interrupted" : stepStatus !== "waiting_for_dependency")) invalid("wait_step_invalid")
  if (status === "waiting") invalid("wait_unresolved")
  if (bound && (status === "interrupted" || status === "closed") || !bound && wait.boundStepId != null) invalid("binding_invalid")
  const outcome = parseRootBudgetWaitOutcome(wait.result), digest = rootBudgetWaitOutcomeDigest(wait.result)
  const targetTaskIds = parseRootBudgetWaitTargetTaskIds(wait.targetTaskIds)
  const matchedTaskIds = targetTaskIds && parseRootBudgetWaitMatchedTaskIds(wait.matchedTaskIds, targetTaskIds)
  const deadlineAt = date(wait.deadlineAt), createdAt = date(wait.createdAt), resolvedAt = date(wait.resolvedAt)
  if (!outcome || !digest || !targetTaskIds || !matchedTaskIds || outcome.waitId !== wait.id || outcome.status !== status
    || outcome.errorCode !== (wait.errorCode ?? null) || outcome.deadlineAt !== deadlineAt?.toISOString()
    || !idsEqual(outcome.targetTaskIds, targetTaskIds) || !idsEqual(outcome.matchedTaskIds, matchedTaskIds)
    || !deadlineAt || !createdAt || deadlineAt.getTime() <= createdAt.getTime()
    || deadlineAt.getTime() > createdAt.getTime() + TIMEOUT_MS || !resolvedAt
    || status === "ready" && resolvedAt.getTime() >= deadlineAt.getTime()
    || status === "timed_out" && resolvedAt.getTime() < deadlineAt.getTime() || resolvedAt.getTime() > now.getTime()) invalid("outcome_invalid")
  if (!boundReplay && status !== "interrupted" && status !== "closed") {
    if (!tasks) invalid("task_tree_missing")
    const state = rootBudgetWaitTaskState(wait.targetTaskIds, tasks)
    if (!sameRootBudgetWaitTasks(outcome.tasks, state.expected) || status === "scope_conflict" && !state.scopeChanged
      || status !== "scope_conflict" && state.scopeChanged) invalid("outcome_task_mismatch")
  }
  if (wait.errorCode !== (status === "scope_conflict" ? "root_budget_wait_scope_changed" : null)) invalid("outcome_error_invalid")
  if (bound && wait.consumedAt == null) invalid("binding_invalid")
  const projection = projectRootBudgetWaitOutcome(outcome)
  if (!projection) invalid("projection_invalid")
  return { status: status as RootBudgetWaitStatus, digest, projection, targetIds: targetTaskIds, bound, handoff: status !== "interrupted" && status !== "closed" }
}

export async function consumeRootBudgetWaitOutcomes(input: RootBudgetWaitConsumeInput): Promise<readonly RootBudgetWaitConsumedOutcome[]> {
  const rootTaskId = inputFence(input)
  if (input.stepId !== undefined && !text(input.stepId)) invalid("step_invalid")
  const client = await lockOwnerScope(input, rootTaskId)
  const rows = await readRootBudgetWaitRows(client, input.lease, rootTaskId)
  if (rows.length === 0) return []
  const bindings: { wait: Row; proof: Awaited<ReturnType<typeof validateWait>>; binding: { stepId: string; contextDigest: string } }[] = []
  for (const wait of rows) {
    if (!validateRootBudgetWaitBindingIdentity(wait, input.lease, rootTaskId)) continue
    const proof = await validateWait(client, wait, input, rootTaskId, true)
    if (!proof.bound || !proof.handoff) invalid("binding_invalid")
    const binding = validateRootBudgetWaitBoundBinding(wait, input.lease, rootTaskId, proof.digest)
    await validateRootBudgetWaitBoundStep(client, input.lease, rootTaskId, wait, binding.stepId)
    bindings.push({ wait, proof, binding })
  }
  if (input.stepId) {
    const matches = bindings.filter(row => row.binding.stepId === input.stepId)
    if (matches.length > 1) invalid("binding_ambiguous")
    if (matches.length > 0) {
      const { wait, proof, binding } = matches[0]!
      return [{ kind: "bound_replay", waitId: String(wait.id), ...binding, outcomeDigest: proof.digest, projection: proof.projection }]
    }
  }
  const candidates = rows.filter(wait => !rootBudgetWaitHasBinding(wait))
  if (candidates.length > 1) invalid("candidate_ambiguous")
  if (candidates.length === 0) return []
  const wait = candidates[0]!, allTasks = await readAndLockRootBudgetWaitTree(client, input.lease, rootTaskId)
  const proof = await validateWait(client, wait, input, rootTaskId, false, allTasks)
  if (proof.bound) invalid("binding_invalid")
  if (!proof.handoff) return []
  const stepId = await validateRootBudgetWaitCandidateStep(client, input.lease, rootTaskId, wait, input.now, input.stepId)
  return [{ kind: "unbound_candidate", waitId: String(wait.id), stepId, outcomeDigest: proof.digest, projection: proof.projection }]
}
