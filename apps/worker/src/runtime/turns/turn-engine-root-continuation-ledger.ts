import { createHash } from "node:crypto"
import type pg from "pg"
import type { RootStepReservations } from "./turn-engine-root-step-reservations.js"
import { hasExactRootBudgetWaitBinding, outcomeFromRootBudgetWaitRow, validateRootBudgetWaitAnchor,
  type RootBudgetWaitRow } from "../subagents/root-budget-wait-db.js"
import { parseRootBudgetWaitTargetTaskIds, rootBudgetWaitCandidateStepId } from "../subagents/root-budget-wait-protocol.js"
import { readRootAllTerminalResultProjection, type RootAllTerminalResultProjection } from "./turn-engine-root-terminal-result-projection.js"

type QueryClient = Pick<pg.PoolClient, "query">
type Owner = Readonly<{ userId: string; sessionId: string; turnId: string; rootTaskId: string }>
type Anchor = NonNullable<RootStepReservations["continuationAnchor"]>
type Phase = "none" | "wait_and_wake" | "wait_pending" | "wake_pending" | "wake_candidate"
  | "stopped" | "all_terminal_evaluation" | "all_terminal_consumed"
type ContinuationLedgerStage = "wait_rows_entered" | "wait_rows_returned" | "wait_shape_validated" | "wait_anchor_entered"
  | "wait_anchor_returned" | "wait_anchor_validated" | "candidate_rows_entered" | "candidate_rows_returned"
  | "binding_rows_entered" | "binding_rows_returned" | "candidate_identity_validated" | "binding_consumption_validated"
  | "exact_binding_entered" | "exact_binding_returned" | "candidate_unbound_wait_pending" | "candidate_unbound_streaming"
  | "candidate_unbound_waiting_for_tool" | "candidate_unbound_waiting_for_approval" | "candidate_unbound_waiting_for_user"
  | "candidate_unbound_waiting_for_dependency" | "candidate_unbound_completed" | "candidate_unbound_failed"
  | "candidate_unbound_interrupted" | "candidate_unbound_other" | "candidate_accepted"
type Input = Readonly<{ owner: Owner; anchor?: Anchor; activeTaskRows: number; totalTaskRows: number }>
export type RootContinuationLedger = Readonly<{ remaining: number; phase: Phase; waitId?: string; stepId?: string;
  terminalResults?: RootAllTerminalResultProjection }>
type Row = Record<string, unknown>

function reportContinuationLedgerStage(stage: ContinuationLedgerStage): void {
  if (process.env.AGENT_ROOT_BUDGET_WAIT_RESUME_TEST_DIAGNOSTICS !== "1") return
  try { process.stderr.write(`ROOT_CONTINUATION_LEDGER_STAGE ${stage}\n`) } catch { /* Diagnostics cannot affect ledger behavior. */ }
}

function unboundCandidateFailureStage(waitStatus: unknown, candidateStatus: unknown): ContinuationLedgerStage {
  if (waitStatus === "waiting") return "candidate_unbound_wait_pending"
  switch (candidateStatus) {
    case "streaming": return "candidate_unbound_streaming"
    case "waiting_for_tool": return "candidate_unbound_waiting_for_tool"
    case "waiting_for_approval": return "candidate_unbound_waiting_for_approval"
    case "waiting_for_user": return "candidate_unbound_waiting_for_user"
    case "waiting_for_dependency": return "candidate_unbound_waiting_for_dependency"
    case "completed": return "candidate_unbound_completed"
    case "failed": return "candidate_unbound_failed"
    case "interrupted": return "candidate_unbound_interrupted"
    default: return "candidate_unbound_other"
  }
}

function invalid(): never { throw new Error("root_step_budget_history_invalid") }
function exactAnchor(row: Row, anchor: Anchor): boolean {
  return row.anchorKind === anchor.kind && row.anchorReceiptEventId === anchor.receiptEventId && row.anchorStepId === anchor.stepId
    && Number(row.anchorStepOrdinal) === anchor.stepOrdinal
    && (row.anchorRevision == null ? null : Number(row.anchorRevision)) === anchor.revision
}
function usableId(value: unknown): value is string { return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(value) }
function safeOrdinal(value: unknown): number | null {
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null
}

export function rootBudgetAllTerminalEvaluationStepId(rootTaskId: string, receiptEventId: string): string {
  const digest = createHash("sha256").update(`${rootTaskId}\0${receiptEventId}`, "utf8").digest("hex")
  return `root-budget-evaluate:${digest}`
}

async function terminalEvaluation(client: QueryClient, input: Input, anchor: Anchor): Promise<RootContinuationLedger> {
  if (input.totalTaskRows < 1 || input.activeTaskRows !== 0) return invalid()
  let terminalResults: RootAllTerminalResultProjection
  try { terminalResults = await readRootAllTerminalResultProjection(client, {
    scope: { userId: input.owner.userId, sessionId: input.owner.sessionId, turnId: input.owner.turnId,
      rootTaskId: input.owner.rootTaskId, parentTaskId: input.owner.rootTaskId },
    expectedDescendantCount: input.totalTaskRows,
  }) } catch { return invalid() }
  const stepId = rootBudgetAllTerminalEvaluationStepId(input.owner.rootTaskId, anchor.receiptEventId)
  const rows = await client.query<Row>(`SELECT "id", "taskId", "attempt", "ordinal", "status" FROM "agent_steps"
    WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3`, [stepId, input.owner.sessionId, input.owner.turnId])
  if (rows.rows.length > 1) return invalid()
  const step = rows.rows[0]
  if (!step) return { remaining: 1, phase: "all_terminal_evaluation", stepId, terminalResults }
  const ordinal = safeOrdinal(step.ordinal)
  if (step.id !== stepId || step.taskId !== input.owner.rootTaskId || Number(step.attempt) !== 1 || ordinal === null
    || ordinal <= anchor.stepOrdinal || !["queued", "streaming", "waiting_for_tool", "waiting_for_approval", "waiting_for_user",
      "waiting_for_dependency", "completed", "failed", "interrupted"].includes(String(step.status))) return invalid()
  const events = await client.query<Row>(`SELECT "id", "taskId", "type", "actor", "correlationId", "causationId", "idempotencyKey", "payload"
    FROM "agent_events" WHERE "sessionId" = $1 AND "turnId" = $2 AND "taskId" = $3
      AND "idempotencyKey" = $4`, [input.owner.sessionId, input.owner.turnId, input.owner.rootTaskId,
    `turn:${input.owner.turnId}:event:step-started:${stepId}`])
  const event = events.rows[0], payload = event?.payload && typeof event.payload === "object" ? event.payload as Row : null
  if (events.rows.length !== 1 || !event || event.taskId !== input.owner.rootTaskId || event.type !== "step.started"
    || event.actor !== "orchestrator" || event.correlationId !== stepId || event.causationId !== null
    || event.idempotencyKey !== `turn:${input.owner.turnId}:event:step-started:${stepId}`
    || !payload || Object.keys(payload).sort().join(",") !== "ordinal,stepId,taskId"
    || payload.stepId !== stepId || Number(payload.ordinal) !== ordinal || payload.taskId !== input.owner.rootTaskId) return invalid()
  return { remaining: 0, phase: "all_terminal_consumed", stepId,
    ...(step.status === "queued" || step.status === "streaming" || step.status === "waiting_for_tool"
      || step.status === "waiting_for_approval" || step.status === "waiting_for_user" || step.status === "waiting_for_dependency"
      ? { terminalResults } : {}) }
}

export async function readRootContinuationLedger(client: QueryClient, input: Input): Promise<RootContinuationLedger> {
  if (!input.anchor) return { remaining: 0, phase: "none" }
  if (!Number.isSafeInteger(input.activeTaskRows) || input.activeTaskRows < 0 || !Number.isSafeInteger(input.totalTaskRows)
    || input.totalTaskRows < input.activeTaskRows) return invalid()
  const { owner, anchor } = input
  reportContinuationLedgerStage("wait_rows_entered")
  const rows = await client.query<Row>(`SELECT wait.*, step."id" AS "waitStepId", step."taskId" AS "waitStepTaskId",
      step."attempt" AS "waitStepAttempt", step."ordinal" AS "waitStepOrdinal", step."status" AS "waitStepStatus"
    FROM "agent_root_budget_waits" AS wait JOIN "agent_steps" AS step ON step."id" = wait."stepId"
      AND step."sessionId" = wait."sessionId" AND step."turnId" = wait."turnId"
    WHERE wait."userId" = $1 AND wait."sessionId" = $2 AND wait."turnId" = $3 AND wait."rootTaskId" = $4
      AND (wait."consumedAt" IS NULL OR (wait."anchorKind" = $5 AND wait."anchorReceiptEventId" = $6
        AND wait."anchorStepId" = $7 AND wait."anchorStepOrdinal" = $8 AND wait."anchorRevision" IS NOT DISTINCT FROM $9))
    ORDER BY wait."createdAt", wait."id"`, [owner.userId, owner.sessionId, owner.turnId, owner.rootTaskId,
    anchor.kind, anchor.receiptEventId, anchor.stepId, anchor.stepOrdinal, anchor.revision])
  reportContinuationLedgerStage("wait_rows_returned")
  if (rows.rows.length > 1) return invalid()
  const row = rows.rows[0]
  if (!row) {
    if (input.activeTaskRows > 0) return { remaining: 2, phase: "wait_and_wake" }
    return terminalEvaluation(client, input, anchor)
  }
  if (!exactAnchor(row, anchor)) return invalid()
  const wait = row as RootBudgetWaitRow, targetIds = parseRootBudgetWaitTargetTaskIds(row.targetTaskIds)
  const waitOrdinal = safeOrdinal(row.waitStepOrdinal), candidateId = usableId(row.id) ? rootBudgetWaitCandidateStepId(row.id) : null
  if (row.protocolVersion !== 1 || !usableId(row.id) || row.idempotencyKey !== row.id || !targetIds || !candidateId
    || row.stepId !== row.waitStepId || row.waitStepTaskId !== owner.rootTaskId || Number(row.waitStepAttempt) !== 1
    || waitOrdinal === null || waitOrdinal <= anchor.stepOrdinal) return invalid()
  reportContinuationLedgerStage("wait_shape_validated")
  reportContinuationLedgerStage("wait_anchor_entered")
  const anchorValid = await validateRootBudgetWaitAnchor(client, wait)
  reportContinuationLedgerStage("wait_anchor_returned")
  if (!anchorValid) return invalid()
  reportContinuationLedgerStage("wait_anchor_validated")
  if (row.status !== "waiting") outcomeFromRootBudgetWaitRow(wait)
  if (row.status === "interrupted" || row.status === "closed") {
    if (row.consumedAt != null) return invalid()
    return { remaining: 0, phase: "stopped", waitId: String(row.id) }
  }
  if (!["waiting", "ready", "timed_out", "scope_conflict"].includes(String(row.status))) return invalid()
  reportContinuationLedgerStage("candidate_rows_entered")
  const candidateRows = await client.query<Row>(`SELECT "id", "taskId", "attempt", "ordinal", "status" FROM "agent_steps"
    WHERE "id" = $1 AND "sessionId" = $2 AND "turnId" = $3`, [candidateId, owner.sessionId, owner.turnId])
  reportContinuationLedgerStage("candidate_rows_returned")
  if (candidateRows.rows.length > 1) return invalid()
  reportContinuationLedgerStage("binding_rows_entered")
  const bindingRows = await client.query<Row>(`SELECT "waitId" FROM "agent_root_budget_wait_bindings"
    WHERE "waitId" = $1 AND "userId" = $2 AND "sessionId" = $3 AND "turnId" = $4 AND "rootTaskId" = $5`,
  [row.id, owner.userId, owner.sessionId, owner.turnId, owner.rootTaskId])
  reportContinuationLedgerStage("binding_rows_returned")
  if (bindingRows.rows.length > 1) return invalid()
  const candidate = candidateRows.rows[0]
  if (!candidate) {
    if (bindingRows.rows.length || row.consumedAt != null) return invalid()
    return row.status === "waiting" ? { remaining: 1, phase: "wait_pending", waitId: String(row.id) }
      : { remaining: 1, phase: "wake_pending", waitId: String(row.id) }
  }
  const ordinal = safeOrdinal(candidate.ordinal), bound = bindingRows.rows.length === 1
  if (candidate.id !== candidateId || candidate.taskId !== owner.rootTaskId || Number(candidate.attempt) !== 1 || ordinal === null
    || ordinal <= waitOrdinal) return invalid()
  reportContinuationLedgerStage("candidate_identity_validated")
  if (bound !== (row.consumedAt != null)) return invalid()
  reportContinuationLedgerStage("binding_consumption_validated")
  if (bound) {
    reportContinuationLedgerStage("exact_binding_entered")
    const bindingValid = await hasExactRootBudgetWaitBinding(client, wait)
    reportContinuationLedgerStage("exact_binding_returned")
    if (!bindingValid) return invalid()
  } else if (row.status === "waiting" || candidate.status !== "queued") {
    reportContinuationLedgerStage(unboundCandidateFailureStage(row.status, candidate.status))
    return invalid()
  }
  reportContinuationLedgerStage("candidate_accepted")
  return { remaining: 0, phase: "wake_candidate", waitId: String(row.id), stepId: candidateId }
}
