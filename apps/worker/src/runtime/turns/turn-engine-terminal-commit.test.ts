import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type pg from "pg"
import type { RepositoryJsonValue } from "@jobcopilot/agent-protocol"

import { ROOT_TASK_HISTORY_CHRONOLOGY_WITNESS_EVENT_TYPE } from "../context/root-task-history-chronology-witness.js"

import { commitTurnTerminal, type TurnEngineTerminalGuard } from "./turn-engine-terminal-commit.js"
import { createCanonicalTurnTerminalGuard } from "../canonical-turn-native-verification-runtime.js"
import { prepareApprovedApplicationFillTerminal } from "../canonical-approved-application-submit-resume.js"
import type { CanonicalApprovedApplicationSubmitResumeProof } from "../canonical-approved-application-submit-resume-proof.js"
import { acquireRootTaskHistoryChronologyLock, appendRootTaskHistoryChronologyWitness } from "../context/root-task-history-chronology-witness.js"
import { SessionPauseRequestedError, sessionTerminalAdmissionKindFor } from "../session-gate.js"
import { approvedFillResumeTerminalStepData, createApprovedFillResumeTerminalStepDescriptor } from "./approved-fill-resume-terminal-step.js"
import { appendTerminalEvent, withTurnTerminalTransaction } from "./turn-engine-terminal-transaction.js"
import { applyCompletionRecovery, tagTaskGraphRepairRecovery, TASK_GRAPH_RECOVERY_REVISION } from "./completion-recovery-context.js"
import { completeTurnCandidate } from "./turn-execution-final-candidate.js"
import type { TurnExecutionEventWriter } from "./turn-execution-events.js"
import type { TurnExecutionOptions } from "./turn-execution-types.js"
import { buildGroundedTaskGraphFinalResponse } from "../subagents/task-graph-final-response.js"
import { buildTaskGraphFinalSummaryBinding, TASK_GRAPH_FINAL_SUMMARY_BINDING, type TaskGraphFinalSummaryBinding } from "../subagents/task-graph-final-summary-binding.js"
import { reduceTaskGraphFinalSummary } from "../subagents/task-graph-final-summary.js"
import { formatTaskGraphFinalSummary } from "../subagents/task-graph-final-summary-format.js"
import { taskGraphItemId, taskGraphState, TASK_GRAPH_SNAPSHOT_VERSION, type TaskGraphSnapshot } from "../subagents/task-graph-snapshot.js"
import type { GraphTaskRow, LoadedGraph } from "../subagents/task-graph-pg-state.js"

const { buildObjectiveShortlistMock } = vi.hoisted(() => ({ buildObjectiveShortlistMock: vi.fn() }))
vi.mock("../subagents/objective-verified-shortlist-proof.js", () => ({ buildCompletedObjectiveShortlist: buildObjectiveShortlistMock }))
const { terminalSteeringReadMock } = vi.hoisted(() => ({ terminalSteeringReadMock: vi.fn() }))
const { updateRootObjectiveHistoryProjectionMock } = vi.hoisted(() => ({ updateRootObjectiveHistoryProjectionMock: vi.fn(async () => true) }))
const { readApprovedClaim, readApprovedProof } = vi.hoisted(() => ({ readApprovedClaim: vi.fn(), readApprovedProof: vi.fn() }))
const { eligibleCandidateWriteMock } = vi.hoisted(() => ({ eligibleCandidateWriteMock: vi.fn() }))
const { terminalMaintenancePrepareMock, terminalMaintenanceRunMock } = vi.hoisted(() => ({
  terminalMaintenancePrepareMock: vi.fn(), terminalMaintenanceRunMock: vi.fn(),
}))
const { terminalHistoryPrepareCallMock, terminalBuildRefreshPrepareMock, terminalBuildRefreshStageMock } = vi.hoisted(() => ({
  terminalHistoryPrepareCallMock: vi.fn(), terminalBuildRefreshPrepareMock: vi.fn(), terminalBuildRefreshStageMock: vi.fn(),
}))
vi.mock("./turn-engine-terminal-history.js", async importOriginal => {
  const actual = await importOriginal<typeof import("./turn-engine-terminal-history.js")>()
  return { ...actual, prepareSuccessfulRootTerminalMaintenance: (...args: Parameters<typeof actual.prepareSuccessfulRootTerminalMaintenance>) => {
    terminalHistoryPrepareCallMock(...args)
    return actual.prepareSuccessfulRootTerminalMaintenance(...args)
  } }
})
vi.mock("./explicit-objective-terminal-build-refresh.js", () => ({
  prepareExplicitObjectiveTerminalBuildRefresh: (...args: unknown[]) => terminalBuildRefreshPrepareMock(...args),
  stageExplicitObjectiveTerminalBuildRefresh: (...args: unknown[]) => terminalBuildRefreshStageMock(...args),
}))
vi.mock("../subagents/steering-reconciliation-read.js", async importOriginal => ({
  ...await importOriginal<typeof import("../subagents/steering-reconciliation-read.js")>(),
  readSteeringReconciliationStateForTerminal: (...args: unknown[]) => terminalSteeringReadMock(...args),
}))
vi.mock("../context/objective-history-projection.js", () => ({ updateRootObjectiveHistoryProjection: updateRootObjectiveHistoryProjectionMock }))
vi.mock("./approved-fill-terminal-claim.js", async importOriginal => ({
  ...await importOriginal<typeof import("./approved-fill-terminal-claim.js")>(), getApprovedFillTerminalClaim: readApprovedClaim,
}))
vi.mock("../canonical-approved-application-submit-resume-proof.js", async importOriginal => ({
  ...await importOriginal<typeof import("../canonical-approved-application-submit-resume-proof.js")>(),
  readCanonicalApprovedApplicationSubmitResumeProof: readApprovedProof,
}))
vi.mock("../context/root-task-history-eligible-window-insert.js", () => ({
  insertRootTaskHistoryEligibleCandidate: (...args: unknown[]) => eligibleCandidateWriteMock(...args),
}))
vi.mock("../context/root-task-history-eligible-terminal-maintenance.js", () => ({
  prepareRootTaskHistoryEligibleTerminalMaintenance: (...args: unknown[]) => terminalMaintenancePrepareMock(...args),
}))
beforeEach(() => {
  terminalHistoryPrepareCallMock.mockReset()
  terminalBuildRefreshPrepareMock.mockReset().mockResolvedValue({})
  terminalBuildRefreshStageMock.mockReset().mockResolvedValue(true)
  updateRootObjectiveHistoryProjectionMock.mockReset().mockResolvedValue(true)
  eligibleCandidateWriteMock.mockReset().mockResolvedValue({ status: "inserted" })
  terminalMaintenanceRunMock.mockReset().mockResolvedValue({ status: "invalidated", reason: "source_incompatible", generation: "2" })
  terminalMaintenancePrepareMock.mockReset().mockResolvedValue({ status: "prepared", maintain: () => terminalMaintenanceRunMock() })
  buildObjectiveShortlistMock.mockReset().mockResolvedValue(null)
  terminalSteeringReadMock.mockReset().mockResolvedValue({ unresolvedInputs: [] })
  readApprovedClaim.mockReset()
  readApprovedProof.mockReset()
})
afterEach(() => vi.unstubAllEnvs())

const now = new Date("2026-09-25T10:00:00.000Z")
const owner = {
  kind: "turn" as const, userId: "user-1", sessionId: "session-1", turnId: "turn-1",
  taskId: "root-1", rootTaskId: "root-1", ownerId: "worker-1", leaseVersion: 7,
  leaseExpiresAt: new Date("2026-09-25T10:01:00.000Z"),
}
const input = {
  owner, response: "Final answer", now, stepId: "step-2", finalItemId: "final-1",
  finalContent: { parts: [{ type: "text", text: "Final answer" }] }, stepCount: 2, toolCallCount: 1,
  usage: { inputTokens: 12, outputTokens: 4, estimatedCostUsd: 0.001 },
}
type Row = Record<string, unknown>
type Call = { sql: string; values?: readonly unknown[] }
const storedTurnExpiry = new Date(owner.leaseExpiresAt.getTime() + 15_000)
const oldRootExpiry = new Date(now.getTime() - 15_000)
const idleRoot = { status: "waiting_for_user", leaseOwner: null, leaseExpiresAt: null }
const expiredRoot = { status: "running", leaseOwner: "old-owner", leaseExpiresAt: oldRootExpiry }
const isRebind = ({ sql }: Call) => sql.includes('UPDATE "sub_agent_tasks"') && sql.includes('"leaseOwner"=turn."leaseOwnerId"')
const isWrite = ({ sql }: Call) => /(?:^|\n)\s*(INSERT INTO|UPDATE) "/.test(sql)
const locatorOptIn = { persistTerminalLocator: true } as const
const dualWriteOptIn = { persistTerminalLocator: true, persistEligibleCandidate: true } as const
const terminalMaintenanceOptIn = { persistTerminalLocator: true, maintainEligibleDirectory: true } as const
const explicitBuildOptIn = { ...terminalMaintenanceOptIn, maintainExplicitObjectiveDirectory: true, refreshExplicitObjectiveBuild: true } as const
const terminalGraphId = taskGraphItemId(owner.rootTaskId)
const terminalXid8 = "9007199254740993"
const touchesTerminalLocator = ({ sql }: Call) => /SELECT graph\."id"|terminalWitnessXid8/.test(sql)

function makePool(pending: readonly Row[] = [], currentTurnInput?: unknown, options: {
  pause?: boolean; planningRoot?: boolean; rootInterrupted?: boolean; leaseActive?: boolean; sessionStatus?: string; applicationTaskRows?: number; applicationFillerRows?: number; source?: string; executionMode?: string | null
  approvedFill?: { root?: { status: string; leaseOwner: string | null; leaseExpiresAt: Date | null }; missingRoot?: boolean
    linkedRootId?: string | null; stop?: boolean; lateBlock?: "pause" | "stop" | "lease expiry" | "root tuple"; failTurnWrite?: boolean }
  linkedGraph?: boolean; locatorColumns?: boolean; failLocatorWrite?: boolean
} = {}) {
  const calls: Call[] = []
  const events = new Map<string, Row>()
  const outboxes = new Map<string, Row>()
  const items = new Map<string, Row>()
  const successors = new Map<string, Row>()
  const steps = new Map<string, Row>()
  const followUps: Row[] = pending.map((row, index) => ({
    ...row, targetTurnId: row.targetTurnId === undefined ? row.turnId : row.targetTurnId, clientMessageId: row.clientMessageId ?? `client-${row.id}`,
    content: row.content ?? [{ type: "text", text: `text:${row.id}` }], acceptedSequence: row.acceptedSequence ?? index + 1,
    delivery: row.delivery ?? "follow_up", status: row.status ?? "accepted", consumedByStepId: row.consumedByStepId ?? null,
    consumedAt: row.consumedAt ?? null, cancelledAt: row.cancelledAt ?? null,
  }))
  let sequence = 10n
  let turn: Row = { id: owner.turnId, status: "in_progress", finalResponse: null, source: options.source ?? "user", executionMode: options.executionMode ?? null,
    rootTaskId: options.approvedFill?.linkedRootId === undefined ? owner.rootTaskId : options.approvedFill.linkedRootId,
    revision: 7, leaseExpiresAt: storedTurnExpiry,
    ...(currentTurnInput === undefined ? {} : { input: currentTurnInput }),
    ...(options.locatorColumns ? { terminalEventId: null, terminalWitnessEventId: null, terminalWitnessXid8: null } : {}) }
  let root: Row = { id: owner.taskId, ...(options.approvedFill ? options.approvedFill.root ?? idleRoot
    : { status: "running", leaseOwner: owner.ownerId, leaseExpiresAt: owner.leaseExpiresAt }),
    attemptCount: 1, result: null, interruptRequestedAt: options.rootInterrupted ? now : null,
    allowedActions: options.planningRoot ? ["agent.plan"] : [] }
  const canRebind = () => ((root.status === "waiting" || root.status === "waiting_for_user") && root.leaseOwner === null && root.leaseExpiresAt === null)
    || (root.status === "running" && typeof root.leaseOwner === "string" && root.leaseExpiresAt instanceof Date && root.leaseExpiresAt <= now)
  const tables = [events, outboxes, items, steps]
  let snapshot: { tables: Map<string, Row>[]; turn: Row; root: Row; sequence: bigint } | undefined
  const client = {
    query: vi.fn(async (sql: string, values?: readonly unknown[]) => {
      calls.push({ sql, values })
      if (options.approvedFill && sql.startsWith("BEGIN")) snapshot = { tables: structuredClone(tables), turn: { ...turn }, root: { ...root }, sequence }
      if (sql === "ROLLBACK" && snapshot) {
        const saved = snapshot
        tables.forEach((table, index) => {
          table.clear()
          for (const [key, row] of saved.tables[index]!) table.set(key, row)
        })
        turn = saved.turn
        root = saved.root
        sequence = saved.sequence
      }
      if (/^BEGIN(?: ISOLATION LEVEL READ COMMITTED)?$/.test(sql) || ["COMMIT", "ROLLBACK"].includes(sql) || sql.includes("set_config")) return { rows: [], rowCount: 0 }
      if (sql.includes("AS transaction_id")) return { rows: [{ transaction_id: "100" }], rowCount: 1 }
      if (sql.includes("pg_advisory_xact_lock")) return { rows: [], rowCount: 1 }
      if (options.approvedFill && sql.includes('AS "checkedAt"')) {
        const blocked = options.pause || options.rootInterrupted || options.approvedFill.stop || turn.status !== "in_progress"
        const beforeRebind = sql.includes('SELECT root."id", wall_clock."at"')
        const validRoot = beforeRebind ? canRebind() : root.status === "running" && root.leaseOwner === owner.ownerId
          && root.leaseExpiresAt instanceof Date && root.leaseExpiresAt > now
        return { rows: !blocked && validRoot ? [beforeRebind ? { ...root, checkedAt: now, turnRevision: turn.revision } : { id: owner.turnId, checkedAt: now }] : [] }
      }
      if (options.approvedFill && sql.includes('"leaseOwner"=turn."leaseOwnerId"')) {
        const lateBlock = options.approvedFill.lateBlock
        const blocked = (lateBlock === "stop" && sql.includes('WHERE "idempotencyKey"=$8'))
          || (lateBlock === "pause" && sql.includes(`pause_request."type" = 'session.pause_requested'`))
          || (lateBlock === "lease expiry" && sql.includes('turn."leaseExpiresAt" > wall_clock."at"'))
          || (lateBlock === "root tuple" && sql.includes('root."leaseExpiresAt" IS NOT DISTINCT FROM $11'))
        const exact = values?.[3] === root.id && values?.[4] === owner.ownerId && values?.[5] === owner.leaseVersion
          && values?.[8] === root.status && values?.[9] === root.leaseOwner && values?.[10] === root.leaseExpiresAt && values?.[11] === turn.revision
        if (blocked || !canRebind() || !exact) return { rows: [], rowCount: 0 }
        root = { ...root, status: "running", leaseOwner: owner.ownerId, leaseExpiresAt: turn.leaseExpiresAt }
        return { rows: [{ id: root.id, leaseOwner: root.leaseOwner, attemptCount: root.attemptCount }], rowCount: 1 }
      }
      if (options.approvedFill && sql.includes("current_setting")) return { rows: [{ xid8: "100", userId: owner.userId }], rowCount: 1 }
      if (sql.includes("pg_current_xact_id")) return { rows: [{ xid8: options.approvedFill ? "100" : terminalXid8 }], rowCount: 1 }
      if (options.approvedFill && sql.startsWith('SELECT turn."input"')) {
        const exactScope = values?.[0] === owner.turnId && values[1] === owner.sessionId && values[2] === owner.userId
          && values[3] === turn.rootTaskId && values[4] === owner.ownerId && values[5] === owner.leaseVersion
        const allowed = options.sessionStatus === "waiting_for_user" && sql.includes(`session."status" IN ('running','waiting_for_user')`)
        const rows = exactScope && allowed && turn.status === "in_progress" ? [{ input: turn.input ?? {} }] : []
        return { rows, rowCount: rows.length }
      }
      if (sql.startsWith('SELECT graph."id"') || sql.startsWith('SELECT turn."terminalEventId"')) {
        const readingLocator = sql.startsWith('SELECT turn."terminalEventId"')
        if (readingLocator && !options.locatorColumns) throw new Error("Unmigrated fixture reached the locator columns")
        const [turnId, sessionId, userId, rootTaskId, status, graphId] = values ?? []
        const linked = options.linkedGraph && turnId === owner.turnId && sessionId === owner.sessionId
          && userId === owner.userId && rootTaskId === owner.rootTaskId && graphId === terminalGraphId
          && status === turn.status && status === root.status
        const { terminalEventId, terminalWitnessEventId, terminalWitnessXid8 } = turn
        const rows = linked ? [readingLocator ? { terminalEventId, terminalWitnessEventId, terminalWitnessXid8 } : { id: graphId }] : []
        return { rows, rowCount: rows.length }
      }
      if (sql.includes('SELECT "eventSequence" FROM "agent_sessions"')) return { rows: [{ eventSequence: sequence }], rowCount: 1 }
      if (sql.includes('JOIN "application_tasks" AS fill_task')) {
        const count = options.pause || options.sessionStatus !== "waiting_for_user" ? 0
          : (options.applicationTaskRows ?? 0) * (options.applicationFillerRows ?? 1)
        return { rows: Array.from({ length: count }, (_, index) => ({ id: `session-${index}` })), rowCount: count }
      }
      if (sql.includes('SELECT session."id" FROM "agent_sessions" AS session')) {
        return options.pause || (options.sessionStatus ?? "running") !== "running" ? { rows: [], rowCount: 0 } : { rows: [{ id: owner.sessionId }], rowCount: 1 }
      }
      if (sql.includes('FROM "agent_sessions"')) {
        const unavailable = ["aborted", "archived"].includes(options.sessionStatus ?? "running")
        const rows = values?.[0] === owner.sessionId && values?.[1] === owner.userId && !unavailable ? [{ id: owner.sessionId }] : []
        return { rows, rowCount: rows.length }
      }
      if (sql.includes('FROM "agent_turns" AS turn')) {
        if (values?.[0] !== owner.turnId || values[1] !== owner.sessionId || values[2] !== owner.userId || values[5] !== owner.taskId) return { rows: [], rowCount: 0 }
        if (options.approvedFill && turn.rootTaskId !== values[5]) return { rows: [], rowCount: 0 }
        if (options.leaseActive === false) return { rows: [], rowCount: 0 }
        if (turn.status === "completed") return { rows: [{ ...turn }], rowCount: 1 }
        if (values[3] !== owner.ownerId || values[4] !== owner.leaseVersion) return { rows: [], rowCount: 0 }
        return { rows: [{ ...turn }], rowCount: 1 }
      }
      if (sql.includes('FROM "sub_agent_tasks"')) {
        if (values?.[0] !== owner.taskId || values[1] !== owner.sessionId || values[2] !== owner.turnId) return { rows: [], rowCount: 0 }
        if (options.approvedFill?.missingRoot) return { rows: [], rowCount: 0 }
        return { rows: [{ ...root }], rowCount: 1 }
      }
      if (sql.includes('FROM "agent_steps" AS step')) {
        const [sessionId, turnId, taskId, stepId, itemId, completedEventId, parentSequence] = values ?? []
        const item = items.get(String(itemId))
        const completed = [...events.values()].find(event => event.id === completedEventId)
        const step = steps.get(String(stepId))
        const stepMatches = sessionId === owner.sessionId && turnId === owner.turnId && taskId === owner.taskId
          && (options.approvedFill ? step?.sessionId === sessionId && step?.turnId === turnId && step?.taskId === taskId && step?.status === "completed"
            : stepId === input.stepId)
        const itemMatches = item?.sessionId === owner.sessionId && item.turnId === owner.turnId && item.taskId === owner.taskId
          && item.stepId === stepId && item.type === "agent_message" && item.status === "completed"
          && item.phase === "final_answer" && item.revision === 1
        const eventPayload = completed?.payload as Row | undefined
        if (!completed || !eventPayload) throw new Error("Expected the completed final-item event fixture")
        expect(completed).toMatchObject({ sessionId: owner.sessionId, turnId: owner.turnId, taskId: owner.taskId,
          type: "item.completed", actor: "orchestrator", itemId, correlationId: itemId,
          idempotencyKey: `turn:${owner.turnId}:event:final-completed:${String(itemId)}:1` })
        expect(eventPayload).toMatchObject({ itemId, status: "completed" })
        expect(eventPayload?.content).toEqual(item?.content)
        const ordered = completed && BigInt(String(completed.sequence)) < BigInt(String(parentSequence))
        expect(stepMatches).toBe(true)
        expect(itemMatches).toBe(true)
        expect(ordered).toBeTruthy()
        return completed ? { rows: [{ ...completed }], rowCount: 1 } : { rows: [], rowCount: 0 }
      }
      if (options.approvedFill) {
        if (sql.includes('SELECT root_task."budgetSnapshot"')) return { rows: [{ budgetSnapshot: { limits: { maxSteps: 32 } } }] }
        if (sql.includes('COUNT(*)::bigint AS "used"')) return { rows: [{ used: "1" }] }
        if (sql.includes('COALESCE(MAX("ordinal")')) return { rows: [{ ordinal: 2 }] }
        if (sql.startsWith('INSERT INTO "agent_steps"')) {
          const [id, sessionId, turnId, taskId, ordinal, inputThroughSequence, model, startedAt] = values ?? []
          steps.set(String(id), { id, sessionId, turnId, taskId, ordinal, attempt: 1, status: "streaming", inputThroughSequence,
            modelProfileSnapshot: JSON.parse(String(model)), consumedInputIds: [], startedAt, providerResponseId: null,
            providerConversationId: null, inputSnapshotId: null, parentStepId: null })
          return { rows: [], rowCount: 1 }
        }
        if (sql.startsWith('UPDATE "agent_steps"')) {
          const step = steps.get(String(values?.[1]))
          if (!step) return { rows: [], rowCount: 0 }
          Object.assign(step, { status: "completed", completedAt: values?.[0], finishReason: "stop", errorCode: null,
            inputTokens: 0, outputTokens: 0, estimatedCostUsd: "0.00000000" })
          return { rows: [], rowCount: 1 }
        }
        if (sql.includes('FROM "agent_steps"')) {
          const step = steps.get(String(values?.[0]))
          return { rows: step ? [step] : [] }
        }
      }
      if (sql.includes('FROM "agent_inputs"')) {
        const found = followUps.filter(row => row.sessionId === values?.[0] && row.userId === values?.[1] && row.targetTurnId !== null
          && row.delivery === "follow_up" && ["accepted", "queued"].includes(String(row.status)) && !row.consumedByStepId && !row.consumedAt && !row.cancelledAt)
          .sort((left, right) => Number(left.acceptedSequence) - Number(right.acceptedSequence) || String(left.id).localeCompare(String(right.id)))
        return { rows: found.slice(0, 1), rowCount: Math.min(found.length, 1) }
      }
      if (sql.includes('INSERT INTO "agent_turns"')) {
        const [id, sessionId, userId, source, value, budgetSnapshot, updatedAt] = values ?? []
        successors.set(String(id), { id, sessionId, userId, source, status: "queued", input: JSON.parse(String(value)), budgetSnapshot: JSON.parse(String(budgetSnapshot)), updatedAt })
        return { rows: [{ id }], rowCount: 1 }
      }
      if (sql.includes('UPDATE "agent_inputs"')) {
        const [targetTurnId, id, sessionId, userId, oldTargetTurnId] = values ?? []
        const row = followUps.find(value => value.id === id && value.sessionId === sessionId && value.userId === userId && value.targetTurnId === oldTargetTurnId)
        if (!row) return { rows: [], rowCount: 0 }
        row.targetTurnId = targetTurnId
        return { rows: [], rowCount: 1 }
      }
      if (sql.includes('FROM "agent_events"')) {
        if (options.approvedFill && sql.includes('"taskId"=$3 AND "idempotencyKey"=$4')) {
          const event = events.get(String(values?.[3]))
          return { rows: event ? [event] : [] }
        }
        if (options.approvedFill && (sql.includes('"idempotencyKey"=ANY($2::text[])') || sql.includes('"idempotencyKey" IN ($3,$4)'))) {
          const keys = Array.isArray(values?.[1]) ? values[1] : values?.slice(2) ?? []
          return { rows: keys.flatMap(key => events.has(String(key)) ? [events.get(String(key))] : []) }
        }
        if (sql.includes('WHERE "id"=$1 AND "sessionId"=$2')) {
          const row = [...events.values()].find(event => event.id === values?.[0] && event.sessionId === values?.[1]
            && event.turnId === values?.[2] && event.taskId === values?.[3])
          return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 }
        }
        if (sql.includes('"idempotencyKey"=$1 OR "id"=$2')) {
          const row = [...events.values()].find(event => event.idempotencyKey === values?.[0] || event.id === values?.[1])
          return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 }
        }
        const key = String(values?.length === 3 ? values[2] : values?.[1] ?? "")
        const event = events.get(key)
        if (event) return { rows: [{ ...event }], rowCount: 1 }
        if (key === `turn:${owner.turnId}:event:step-completed:${input.stepId}`) return { rows: [{ id: "step-completed-event" }], rowCount: 1 }
        return { rows: [], rowCount: 0 }
      }
      if (sql.includes('INSERT INTO "agent_items"')) {
        const id = String(values?.[0]);
        if (items.has(id)) return { rows: [], rowCount: 0 }
        const row = { id, sessionId: values?.[1], turnId: values?.[2], stepId: values?.[3], taskId: values?.[4], type: "agent_message", status: "completed", phase: "final_answer", revision: 1, content: JSON.parse(String(values?.[5])) }
        items.set(id, row)
        return { rows: [{ id, revision: 1 }], rowCount: 1 }
      }
      if (sql.includes('FROM "agent_items" AS item')) {
        const row = items.get(String(values?.[0]))
        return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 }
      }
      if (sql.includes('UPDATE "agent_sessions"')) {
        sequence += 1n
        return { rows: [{ eventSequence: sequence }], rowCount: 1 }
      }
      if (sql.includes('INSERT INTO "agent_events"')) {
        if (/VALUES\s*\(\$1,\s*\$2,\s*\$3,\s*NULL,\s*\$4,\s*\$5,\s*\$6,\s*'orchestrator'/.test(sql)) {
          const [id, sessionId, turnId, taskId, seq, type, causationId, key, payload] = values ?? []
          const row = { id, sessionId, turnId, itemId: null, taskId, sequence: seq, type, actor: "orchestrator",
            correlationId: taskId, causationId, idempotencyKey: key, payload: JSON.parse(String(payload)) }
          events.set(String(key), row)
          return { rows: [], rowCount: 1 }
        }
        const [id, sessionId, turnId, itemId, taskId, seq, type, correlationId, causationId, key, payload] = values ?? []
        const row = { id, sessionId, turnId, itemId, taskId, sequence: seq, type, actor: "orchestrator", correlationId, causationId, idempotencyKey: key, payload: JSON.parse(String(payload)) }
        events.set(String(key), row)
        return { rows: [], rowCount: 1 }
      }
      if (sql.includes('INSERT INTO "agent_outbox"')) {
        if (values?.length === 5) {
          const [id, topic, aggregateId, key, payload] = values
          outboxes.set(String(key), { id, topic, aggregateId, idempotencyKey: key, payload: JSON.parse(String(payload)) })
          return { rows: [], rowCount: 1 }
        }
        const [id, aggregateId, key, payload] = values ?? []
        if (outboxes.has(String(key))) return { rows: [], rowCount: 0 }
        outboxes.set(String(key), { id, topic: sql.includes("'agent.turn.dispatch'") ? "agent.turn.dispatch" : "agent.events", aggregateId, idempotencyKey: key, payload: JSON.parse(String(payload)) })
        return { rows: [], rowCount: 1 }
      }
      if (sql.includes('FROM "agent_outbox"')) {
        if (options.approvedFill && Array.isArray(values?.[0])) {
          return { rows: values[0].flatMap(key => outboxes.has(String(key)) ? [outboxes.get(String(key))] : []) }
        }
        const row = outboxes.get(String(values?.[0]))
        return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 }
      }
      if (sql.includes('UPDATE "sub_agent_tasks"')) {
        root = { ...root, status: "completed", result: JSON.parse(String(values?.[0])), leaseOwner: null, leaseExpiresAt: null }
        return { rows: [], rowCount: 1 }
      }
      if (sql.startsWith('UPDATE "agent_turns" SET "terminalEventId"')) {
        if (!options.locatorColumns) throw new Error("Unmigrated fixture reached the locator columns")
        if (options.failLocatorWrite) return { rows: [], rowCount: 0 }
        const [, , , , , terminalEventId, terminalWitnessEventId, terminalWitnessXid8] = values ?? []
        turn = { ...turn, terminalEventId, terminalWitnessEventId, terminalWitnessXid8 }
        return { rows: [], rowCount: 1 }
      }
      if (sql.includes('UPDATE "agent_turns"')) {
        if (options.approvedFill?.failTurnWrite) return { rows: [], rowCount: 0 }
        turn = { ...turn, status: "completed", finalResponse: values?.[0] }
        return { rows: [], rowCount: 1 }
      }
      throw new Error(`Unexpected query in terminal commit fixture: ${sql}`)
    }),
    release: vi.fn(),
  }
  return {
    pool: { connect: vi.fn(async () => client) } as unknown as Pick<pg.Pool, "connect">,
    calls, events, outboxes, items, steps, successors, followUps, client,
    get state() { return { turn: { ...turn }, root: { ...root } } },
  }
}

const approvedLease = { turnId: owner.turnId, sessionId: owner.sessionId, userId: owner.userId, ownerId: owner.ownerId,
  leaseVersion: owner.leaseVersion, leaseStartedAt: now, leaseExpiresAt: owner.leaseExpiresAt }
const approvedProof: CanonicalApprovedApplicationSubmitResumeProof = {
  userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.rootTaskId,
  turnOwnerId: owner.ownerId, turnLeaseVersion: owner.leaseVersion, turnRevision: 7, applicationTaskId: "app-1", jobId: "job-1",
  fillerTaskId: "filler-1", fillerAttemptCount: 1, graphRevision: 2, graphFingerprint: "a".repeat(64),
  approvalId: "application-fill:app-1:turn-1", waitItemId: "agent-wait:approval:application-fill:app-1:turn-1", approvalRevision: 3,
  resourceHash: "b".repeat(64), materialHash: "c".repeat(64), answersHash: "d".repeat(64), approvalScopeHash: "e".repeat(64),
  state: "form_filled", workerTaskId: null, outboxId: null,
}
const submittedIntentProof = { ...approvedProof, state: "submission_authorized" as const, workerTaskId: "worker-task-1", outboxId: "submit-outbox-1" }

async function prepareApprovedCommit(
  options: NonNullable<Parameters<typeof makePool>[2]> = {}, proof = approvedProof,
) {
  const fake = makePool([], undefined, { ...options, sessionStatus: "waiting_for_user", approvedFill: options.approvedFill ?? {} })
  const key = `turn:${owner.turnId}:event:turn-started`
  await withTurnTerminalTransaction(fake.pool, owner.userId, { guarded: true, reviewedFillSourceFence: false }, async client => {
    const lock = await acquireRootTaskHistoryChronologyLock(client, owner.userId)
    const start = await appendTerminalEvent(client, { owner, id: "turn-start-1", itemId: null, type: "turn.started",
      correlationId: owner.turnId, causationId: null, idempotencyKey: key, payload: { goal: "Fill", taskId: owner.taskId, rootTaskId: owner.rootTaskId } })
    return appendRootTaskHistoryChronologyWitness(client, { ...owner, boundary: "turn_start", boundaryEventId: start.id }, lock)
  })
  fake.calls.length = 0
  readApprovedClaim.mockImplementation(lease => lease === approvedLease ? proof : undefined)
  readApprovedProof.mockResolvedValue(proof)
  const descriptor = createApprovedFillResumeTerminalStepDescriptor({ proof, lease: approvedLease, rootTaskId: owner.rootTaskId,
    ordinal: 2, inputThroughSequence: 4n, modelProfileSnapshot: {}, stepCount: input.stepCount, toolCallCount: input.toolCallCount })
  const candidate = { ...input, stepId: approvedFillResumeTerminalStepData(descriptor)!.stepId }
  return { fake, candidate, options: { approvedFillResumeStep: descriptor } }
}

async function prepareClaimedFill() {
  const { fake } = await prepareApprovedCommit({ planningRoot: true })
  const { fillerTaskId, graphRevision, rootTaskId } = approvedProof
  const binding: TaskGraphFinalSummaryBinding = {
    rootTaskId, graphRevision, graphItemId: taskGraphItemId(rootTaskId),
    members: [{ nodeIndex: 0, nodeKey: "application-fill", templateId: "application_filler", taskId: fillerTaskId,
      role: "application_filler", taskType: "application_fill_for_review", taskStatus: "completed", kind: "business" }],
    summary: reduceTaskGraphFinalSummary({ graphRevision, nodes: [{ kind: "business", taskId: fillerTaskId,
      role: "application_filler", taskStatus: "completed" }] }),
  }
  const rootTasks = { checkCompletion: vi.fn(async () => ({ ok: true as const, [TASK_GRAPH_FINAL_SUMMARY_BINDING]: binding })) }
  const terminal = await prepareApprovedApplicationFillTerminal({ pool: fake.pool, lease: approvedLease, proof: approvedProof,
    rootTasks, now: () => now, signal: new AbortController().signal,
    state: { rootTaskId, source: "user", scope: { userId: owner.userId }, goal: "Fill the approved application form", modelProfileSnapshot: {},
      toolPolicySnapshot: {}, budgetSnapshot: {}, snapshot: { system: [], profile: [], steerHistory: [], businessRefs: [], toolObservations: [] },
      resume: { nextOrdinal: 2, inputThroughSequence: 4n, stepCount: 1, toolCallCount: 1, consumedInputIds: [], usage: input.usage } },
  })
  return { fake, terminal, rootTasks, binding }
}

describe("completion-only approved Fill transaction", () => {
  it("commits the grounded preparation and zero-model Step for the exact waiting claim after submit intent lands", async () => {
    const { fake, terminal, rootTasks } = await prepareClaimedFill()
    expect(fake.state.root).toMatchObject(idleRoot)
    expect(fake.steps.size).toBe(0)
    expect(fake.calls.some(isWrite)).toBe(false)
    readApprovedProof.mockResolvedValue(submittedIntentProof)

    const written = await terminal.commit()

    expect(written.finalItemId).toBe(`turn:${owner.turnId}:item:final:${terminal.step.id}`)
    expect(fake.items.get(written.finalItemId)?.content).toMatchObject({ text: expect.stringContaining("do not confirm that an application was submitted") })
    expect(fake.steps.get(terminal.step.id)).toMatchObject({ status: "completed", inputTokens: 0, outputTokens: 0, consumedInputIds: [] })
    expect(fake.calls.some(({ sql }) => sql.startsWith('SELECT step."id" FROM "agent_steps"'))).toBe(false)
    expect(rootTasks.checkCompletion).toHaveBeenLastCalledWith(expect.objectContaining({ lease: approvedLease, rootTaskId: owner.rootTaskId,
      client: fake.client, terminalAdmission: expect.any(Object), requireTaskGraph: true }))
    expect(readApprovedProof).toHaveBeenCalledTimes(4)
    expect(fake.state).toMatchObject({ turn: { status: "completed" }, root: { status: "completed", attemptCount: 1 } })

    const replayStart = fake.calls.length
    await expect(terminal.commit()).resolves.toEqual(written)
    expect(fake.calls.slice(replayStart).some(isWrite)).toBe(false)
    expect(readApprovedProof).toHaveBeenCalledTimes(4)
  })

  it.each(["material", "graph"] as const)("rolls back the prepared commit when current %s changes after Root rebind", async changed => {
    const { fake, terminal, rootTasks, binding } = await prepareClaimedFill()
    if (changed === "material") readApprovedProof.mockResolvedValueOnce(approvedProof)
      .mockResolvedValueOnce({ ...approvedProof, materialHash: "f".repeat(64) })
    else rootTasks.checkCompletion.mockResolvedValueOnce({ ok: true, [TASK_GRAPH_FINAL_SUMMARY_BINDING]: { ...binding, graphRevision: 3 } })

    await expect(terminal.commit()).rejects.toThrow("approved_application_fill_resume_unverified")
    expect(fake.calls.filter(isRebind)).toHaveLength(1)
    expect(fake.state.root).toMatchObject(idleRoot)
    expect(fake.steps.size).toBe(0)
    expect(fake.items.size).toBe(0)
    expect(fake.calls.at(-1)?.sql).toBe("ROLLBACK")
  })

  it.each([
    { proof: approvedProof, original: idleRoot, label: "waiting-for-user before intent" },
    { proof: submittedIntentProof, original: { ...idleRoot, status: "waiting" }, label: "waiting after intent" },
    { proof: submittedIntentProof, original: expiredRoot, label: "expired previous Root owner" },
  ])("rebinds the $label and commits its exact terminal receipt under the existing locks", async ({ proof, original }) => {
    const { fake, candidate, options } = await prepareApprovedCommit({ approvedFill: { root: original } }, proof)
    readApprovedProof.mockImplementation(async () => {
      fake.calls.push({ sql: "APPROVED_PROOF" })
      if (readApprovedProof.mock.calls.length === 1) expect(fake.state.root).toMatchObject(original)
      return proof
    })
    let receipt: Parameters<typeof sessionTerminalAdmissionKindFor>[0] | undefined
    const guard = vi.fn<TurnEngineTerminalGuard>(async (client, _input, admission) => {
      expect(client).toBe(fake.client)
      expect(admission && await sessionTerminalAdmissionKindFor(admission, client, owner)).toBe("approved_fill")
      receipt = admission
      expect(fake.steps.size).toBe(0)
      expect(fake.state.root).toMatchObject({ id: owner.rootTaskId, status: "running", leaseOwner: owner.ownerId,
        leaseExpiresAt: storedTurnExpiry, attemptCount: 1, allowedActions: [] })
      fake.calls.push({ sql: "GRAPH_GUARD" })
      return { ok: true }
    })
    const written = await commitTurnTerminal(fake.pool, candidate, guard, options)
    expect(written.finalItemId).toBe(input.finalItemId)
    const index = [
      fake.calls.findIndex(({ sql }) => sql.includes("AS lock_acquired")),
      fake.calls.findIndex(({ values }) => values?.[0] === "applymate:root-task-history-chronology:"),
      fake.calls.findIndex(({ sql }) => sql.includes('FROM "agent_sessions" WHERE') && sql.includes("FOR UPDATE")),
      fake.calls.findIndex(({ sql }) => sql.includes('FROM "agent_turns" AS turn') && sql.includes("FOR UPDATE")),
      fake.calls.findIndex(({ sql }) => sql.includes('FROM "sub_agent_tasks"') && sql.includes("FOR UPDATE")),
      fake.calls.findIndex(({ sql }) => sql === "APPROVED_PROOF"),
      fake.calls.findIndex(isRebind),
      fake.calls.findIndex(({ sql }) => sql === "GRAPH_GUARD"),
      fake.calls.findIndex(({ sql }) => sql.startsWith('INSERT INTO "agent_steps"')),
      fake.calls.findIndex(({ sql }) => sql.startsWith('INSERT INTO "agent_items"')),
    ]
    expect(index[0]).toBeGreaterThan(1)
    expect(index.every((value, i) => i === 0 || value > index[i - 1]!)).toBe(true)
    const rebind = fake.calls.find(isRebind)!
    expect(rebind.sql).toContain('"leaseExpiresAt"=turn."leaseExpiresAt"')
    expect(rebind.sql).toContain('root."attemptCount"=1')
    expect(rebind.sql).toContain('root."leaseOwner" IS NOT DISTINCT FROM $10 AND root."leaseExpiresAt" IS NOT DISTINCT FROM $11')
    expect(rebind.values?.slice(8)).toEqual([original.status, original.leaseOwner, original.leaseExpiresAt, proof.turnRevision, false])
    expect(fake.calls.some(({ sql }) => sql.includes('INSERT INTO "sub_agent_tasks"'))).toBe(false)
    expect(readApprovedProof).toHaveBeenCalledTimes(2)
    expect(readApprovedProof).toHaveBeenLastCalledWith(fake.client, { lease: approvedLease, rootTaskId: owner.rootTaskId, now })
    expect(fake.steps.get(candidate.stepId)).toMatchObject({ status: "completed", consumedInputIds: [], inputTokens: 0, outputTokens: 0 })
    const completedId = `turn:${owner.turnId}:event:step-completed:${candidate.stepId}`
    expect(written.events[0]?.causationId).toBe(completedId)
    expect(fake.outboxes.get(`agent-event:${completedId}`)?.payload).toMatchObject({ eventId: completedId })
    expect(fake.state.root.status).toBe("completed")
    expect(fake.state.turn.status).toBe("completed")
    await expect(sessionTerminalAdmissionKindFor(receipt!, fake.client as unknown as pg.PoolClient, owner)).rejects.toThrow("session_terminal_admission_mismatch")

    const replayStart = fake.calls.length
    readApprovedProof.mockReset().mockResolvedValue(null)
    await expect(commitTurnTerminal(fake.pool, { ...candidate, now: new Date(now.getTime() + 100) }, guard, options)).resolves.toEqual(written)
    expect(readApprovedProof).not.toHaveBeenCalled()
    expect(guard).toHaveBeenCalledOnce()
    expect(fake.calls.slice(replayStart).some(isWrite)).toBe(false)
    expect(fake.steps.size).toBe(1)
    expect(fake.calls.filter(isRebind)).toHaveLength(1)
  })

  it("passes the newly bound Root owner to the terminal steering guard and rolls back if steering is unresolved", async () => {
    const { fake, candidate, options } = await prepareApprovedCommit({ planningRoot: true, approvedFill: { root: expiredRoot } })
    const guard = vi.fn<TurnEngineTerminalGuard>(async () => ({ ok: true }))
    terminalSteeringReadMock.mockImplementationOnce(async (client, scope, admission) => {
      expect(client).toBe(fake.client)
      expect(scope).toMatchObject({ rootTaskId: owner.rootTaskId, parentLeaseOwner: owner.ownerId, parentAttemptCount: 1 })
      await expect(sessionTerminalAdmissionKindFor(admission, client, scope)).resolves.toBe("approved_fill")
      expect(fake.state.root).toMatchObject({ status: "running", leaseOwner: owner.ownerId, allowedActions: ["agent.plan"] })
      return { unresolvedInputs: [{ id: "steer-1" }] }
    })

    await expect(commitTurnTerminal(fake.pool, candidate, guard, options)).rejects.toThrow("steering_reconciliation_pending")
    expect(terminalSteeringReadMock).toHaveBeenCalledOnce()
    expect(guard).not.toHaveBeenCalled()
    expect(fake.state.root).toMatchObject(expiredRoot)
    expect(fake.steps.size).toBe(0)
  })

  it("fails closed if a committed replay is missing a final event outbox", async () => {
    const { fake, candidate, options } = await prepareApprovedCommit()
    const guard: TurnEngineTerminalGuard = async () => ({ ok: true })
    const written = await commitTurnTerminal(fake.pool, candidate, guard, options)
    const key = `agent-event:${written.events.at(-1)!.id}`
    fake.outboxes.delete(key)
    fake.calls.length = 0
    await expect(commitTurnTerminal(fake.pool, candidate, guard, options)).rejects.toThrow("event outbox")
    expect(fake.calls.some(isWrite)).toBe(false)
    expect(fake.outboxes.has(key)).toBe(false)
  })

  it.each([
    { label: "live foreign Root", fixture: { approvedFill: { root: { ...expiredRoot, leaseExpiresAt: storedTurnExpiry } } } },
    { label: "still-live same textual Root owner", fixture: { approvedFill: { root: { ...expiredRoot, leaseOwner: owner.ownerId, leaseExpiresAt: storedTurnExpiry } } } },
    { label: "malformed waiting Root", fixture: { approvedFill: { root: { ...idleRoot, leaseOwner: "old-owner" } } } },
    { label: "non-resumable Root status", fixture: { approvedFill: { root: { ...idleRoot, status: "retrying" } } } },
    { label: "missing original Root", fixture: { approvedFill: { missingRoot: true } } },
    { label: "cleared Turn Root link", fixture: { approvedFill: { linkedRootId: null } } },
    { label: "repointed Turn Root link", fixture: { approvedFill: { linkedRootId: "another-root" } } },
    { label: "unresolved Pause", fixture: { pause: true } },
    { label: "persisted Stop", fixture: { approvedFill: { stop: true } } },
  ])("rejects $label before the proof or any Root/Step write", async ({ fixture }) => {
    const { fake, candidate, options } = await prepareApprovedCommit(fixture)
    const guard = vi.fn<TurnEngineTerminalGuard>()
    await expect(commitTurnTerminal(fake.pool, candidate, guard, options)).rejects.toThrow()
    expect(readApprovedProof).not.toHaveBeenCalled()
    expect(guard).not.toHaveBeenCalled()
    expect(fake.calls.some(isWrite)).toBe(false)
    expect(fake.calls.at(-1)?.sql).toBe("ROLLBACK")
    const admission = fake.calls.find(({ sql }) => sql.includes('SELECT root."id", wall_clock."at"'))
    if (admission) {
      expect(admission.sql).toContain(`pause_request."type" = 'session.pause_requested'`)
      expect(admission.sql).toContain(`stopped."type"='turn.interrupted'`)
      expect(admission.sql).toContain('root."leaseExpiresAt" <= wall_clock."at"')
      expect(admission.values?.slice(7)).toEqual([`agent-task-graph-stop:${owner.sessionId}:${owner.turnId}`, false])
    }
  })

  it.each(["stop", "pause", "lease expiry", "root tuple"] as const)("rechecks %s at the CAS after the same approval proof", async lateBlock => {
    const { fake, candidate, options } = await prepareApprovedCommit({ approvedFill: { lateBlock } })
    const before = fake.state.root
    const guard = vi.fn<TurnEngineTerminalGuard>()
    await expect(commitTurnTerminal(fake.pool, candidate, guard, options)).rejects.toBeInstanceOf(SessionPauseRequestedError)
    expect(readApprovedProof).toHaveBeenCalledOnce()
    expect(fake.calls.filter(isRebind)).toHaveLength(1)
    expect(fake.calls.filter(isWrite)).toEqual(fake.calls.filter(isRebind))
    expect(guard).not.toHaveBeenCalled()
    expect(fake.calls.at(-1)?.sql).toBe("ROLLBACK")
    expect(fake.state.root).toEqual(before)
  })

  it("keeps a waiting Root unclaimable by the ordinary terminal path", async () => {
    const { fake, candidate } = await prepareApprovedCommit()
    const guard = vi.fn<TurnEngineTerminalGuard>()
    await expect(commitTurnTerminal(fake.pool, candidate, guard)).rejects.toThrow("root task root-1 fence")
    expect(guard).not.toHaveBeenCalled()
    expect(fake.calls.some(isWrite)).toBe(false)
    expect(fake.calls.some(({ sql }) => sql.includes("AS lock_acquired"))).toBe(false)
  })

  it("denies an unreadable proof before admission and material drift after the graph guard", async () => {
    const { fake, candidate, options } = await prepareApprovedCommit()
    const before = fake.state.root
    const guard = vi.fn<TurnEngineTerminalGuard>(async () => ({ ok: true }))
    readApprovedProof.mockResolvedValueOnce(null)
    await expect(commitTurnTerminal(fake.pool, candidate, guard, options)).rejects.toBeInstanceOf(SessionPauseRequestedError)
    expect(guard).not.toHaveBeenCalled()
    expect(fake.calls.some(isWrite)).toBe(false)
    readApprovedProof.mockResolvedValueOnce(approvedProof).mockResolvedValueOnce({ ...approvedProof, materialHash: "another" })
    await expect(commitTurnTerminal(fake.pool, candidate, guard, options)).rejects.toThrow("approved_application_fill_terminal_step_conflict")
    expect(guard).toHaveBeenCalledOnce()
    expect(fake.calls.filter(isWrite)).toEqual(fake.calls.filter(isRebind))
    expect(fake.state.root).toEqual(before)
  })

  it("checks graph finalization before Step writes and rolls back a later terminal write failure", async () => {
    const { fake, candidate, options } = await prepareApprovedCommit({ approvedFill: { failTurnWrite: true, root: expiredRoot } })
    const original = fake.state.root
    const guard = vi.fn<TurnEngineTerminalGuard>(async () => ({ ok: false, blocker: "denied", feedback: "changed graph" }))
    await expect(commitTurnTerminal(fake.pool, candidate, guard, options)).rejects.toThrow("denied")
    expect(fake.calls.filter(isWrite)).toEqual(fake.calls.filter(isRebind))
    expect(fake.state.root).toEqual(original)
    const before = structuredClone({ events: fake.events, outboxes: fake.outboxes })
    guard.mockResolvedValueOnce({ ok: true })
    await expect(commitTurnTerminal(fake.pool, candidate, guard, options)).rejects.toThrow(`turn ${owner.turnId} completion`)
    expect(fake.calls.some(({ sql }) => sql.startsWith('INSERT INTO "agent_steps"'))).toBe(true)
    expect(fake.calls.at(-1)?.sql).toBe("ROLLBACK")
    expect(fake.steps.size).toBe(0)
    expect(fake.items.size).toBe(0)
    expect(fake.events).toEqual(before.events)
    expect(fake.outboxes).toEqual(before.outboxes)
    expect(fake.state.root).toEqual(original)
    expect(fake.state.turn.status).toBe("in_progress")
  })

  it("requires a private descriptor and real guard before opening the transaction", async () => {
    const { fake, candidate, options } = await prepareApprovedCommit()
    await expect(commitTurnTerminal(fake.pool, candidate, undefined, options)).rejects.toThrow("reviewed Fill finalization guard")
    await expect(commitTurnTerminal(fake.pool, candidate, async () => ({ ok: true }), { approvedFillResumeStep: {} as never }))
      .rejects.toThrow("approved Fill terminal Step")
    expect(fake.calls).toEqual([])
  })
})

describe("atomic Turn terminal commit", () => {
  it("appends the private Objective receipt after the terminal chain and emits it once across replay", async () => {
    const fake = makePool([], { intent: { kind: "objective_task_graph_execution", version: 1 } }, { executionMode: "canonical_task_graph" })
    const terminalId = "turn:" + owner.turnId + ":event:turn-completed"
    const privateId = "turn:" + owner.turnId + ":event:objective-verified-shortlist"
    buildObjectiveShortlistMock.mockImplementationOnce(async client => {
      expect(client).toBe(fake.client)
      expect(fake.state.root.status).toBe("completed")
      expect(fake.calls.some(call => call.sql.includes('FROM "agent_steps" AS step'))).toBe(true)
      return { authority: { source: { graphItemId: taskGraphItemId(owner.taskId) } }, proof: "fixture" }
    })
    const guard = vi.fn(async () => ({ ok: true as const }))
    const first = await commitTurnTerminal(fake.pool, input, guard)
    const replay = await commitTurnTerminal(fake.pool, input, guard)
    expect(replay).toEqual(first)
    expect(first.events.map(event => event.type)).toEqual(["item.started", "item.completed", "turn.completed"])
    expect(fake.events.get(privateId)).toMatchObject({ type: "agent.plan.objective_verified_shortlist", causationId: terminalId, itemId: input.finalItemId })
    expect(fake.outboxes.get("agent-event:" + privateId)).toBeDefined()
    expect(buildObjectiveShortlistMock).toHaveBeenCalledOnce()
  })

  it("rolls back terminal completion when the private Objective proof cannot be read", async () => {
    const fake = makePool([], { intent: { kind: "objective_task_graph_execution", version: 1 } }, { executionMode: "canonical_task_graph" })
    const failure = new Error("fixture proof query failure")
    buildObjectiveShortlistMock.mockRejectedValueOnce(failure)
    await expect(commitTurnTerminal(fake.pool, input, async () => ({ ok: true }))).rejects.toBe(failure)
    expect(fake.calls.some(call => call.sql === "ROLLBACK")).toBe(true)
    expect(fake.calls.some(call => call.sql === "COMMIT")).toBe(false)
  })

  it("commits the exact shortlist and v3 maintenance once in the same terminal transaction", async () => {
    const fake = makePool([], { intent: { kind: "objective_task_graph_execution", version: 1 } },
      { executionMode: "canonical_task_graph", linkedGraph: true, locatorColumns: true })
    terminalMaintenanceRunMock.mockReset().mockResolvedValueOnce({ status: "maintained", projection: "exact" })
      .mockResolvedValueOnce({ status: "invalidated", reason: "coverage_unavailable", generation: "12" })
    buildObjectiveShortlistMock.mockImplementationOnce(async client => {
      expect(client).toBe(fake.client)
      expect(fake.state.root.status).toBe("completed")
      expect(fake.state.turn.terminalWitnessXid8).toBe(terminalXid8)
      expect([...fake.events.values()].some(event => event.type === ROOT_TASK_HISTORY_CHRONOLOGY_WITNESS_EVENT_TYPE)).toBe(true)
      return { authority: { source: { graphItemId: terminalGraphId } }, proof: "fixture" }
    })
    const guard = vi.fn(async () => ({ ok: true as const }))
    const first = await commitTurnTerminal(fake.pool, input, guard, explicitBuildOptIn)
    expect(await commitTurnTerminal(fake.pool, input, guard, explicitBuildOptIn)).toEqual(first)
    const privateId = `turn:${owner.turnId}:event:objective-verified-shortlist`
    expect(fake.events.get(privateId)).toMatchObject({ type: "agent.plan.objective_verified_shortlist",
      causationId: `turn:${owner.turnId}:event:turn-completed`, itemId: input.finalItemId })
    expect(fake.outboxes.get(`agent-event:${privateId}`)).toBeDefined()
    expect(terminalMaintenanceRunMock).toHaveBeenCalledTimes(2)
    expect(terminalBuildRefreshStageMock).toHaveBeenCalledOnce()
    expect(buildObjectiveShortlistMock).toHaveBeenCalledOnce()
    expect(terminalMaintenanceRunMock.mock.invocationCallOrder[1]!).toBeLessThan(terminalBuildRefreshStageMock.mock.invocationCallOrder[0]!)
    expect(terminalBuildRefreshStageMock.mock.invocationCallOrder[0]!).toBeLessThan(buildObjectiveShortlistMock.mock.invocationCallOrder[0]!)
    expect(fake.calls.filter(call => call.sql === "COMMIT")).toHaveLength(2)
  })

  it.each(["maintenance", "shortlist"] as const)("rolls back both terminal effects when %s fails", async failurePoint => {
    const fake = makePool([], { intent: { kind: "objective_task_graph_execution", version: 1 } },
      { executionMode: "canonical_task_graph", linkedGraph: true, locatorColumns: true })
    const failure = new Error(`fixture ${failurePoint} failed`)
    if (failurePoint === "maintenance") terminalMaintenanceRunMock.mockRejectedValueOnce(failure)
    else buildObjectiveShortlistMock.mockRejectedValueOnce(failure)
    await expect(commitTurnTerminal(fake.pool, input, async () => ({ ok: true }), explicitBuildOptIn)).rejects.toBe(failure)
    expect(fake.calls.some(call => call.sql === "ROLLBACK")).toBe(true)
    expect(fake.calls.some(call => call.sql === "COMMIT")).toBe(false)
    if (failurePoint === "maintenance") expect(buildObjectiveShortlistMock).not.toHaveBeenCalled()
    else expect(terminalBuildRefreshStageMock).toHaveBeenCalledOnce()
  })

  it("projects and verifies a completion receipt without locator columns on default write and opted-in replay", async () => {
    const fake = makePool([], undefined, { linkedGraph: true })
    await commitTurnTerminal(fake.pool, input)
    const terminalId = [...fake.events.values()].find(event => event.type === "turn.completed")?.id
    await commitTurnTerminal(fake.pool, input, undefined, dualWriteOptIn)
    expect(fake.calls.some(touchesTerminalLocator)).toBe(false)
    expect(eligibleCandidateWriteMock).not.toHaveBeenCalled()
    expect(terminalMaintenancePrepareMock).not.toHaveBeenCalled()

    expect(terminalId).toBeDefined()
    expect(updateRootObjectiveHistoryProjectionMock).toHaveBeenNthCalledWith(1, fake.client, {
      userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.rootTaskId,
    }, { terminalEventId: terminalId })
    expect(updateRootObjectiveHistoryProjectionMock).toHaveBeenNthCalledWith(2, fake.client, {
      userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.rootTaskId,
    }, { terminalEventId: terminalId })
    const receipt = fake.calls.find(call => call.sql.includes('FROM "agent_steps" AS step'))
    expect(receipt?.sql).toContain('item."id"=$5')
    expect(receipt?.sql).toContain('completed."id"=$6')
    expect(receipt?.values?.slice(3, 6)).toEqual([input.stepId, input.finalItemId,
      `turn:${owner.turnId}:event:final-completed:${input.finalItemId}:1`])
    expect(fake.calls.filter(call => call.sql.includes('INSERT INTO "agent_events"'))).toHaveLength(4)
  })

  it("seals the new owned witness at full xid8 precision and keeps a matching replay read-only for the locator", async () => {
    const fake = makePool([], undefined, { linkedGraph: true, locatorColumns: true })
    const result = await commitTurnTerminal(fake.pool, input, undefined, locatorOptIn)
    expect(result).toMatchObject({ status: "completed", finalItemId: input.finalItemId })
    const [itemStarted, itemCompleted, terminal] = result.events
    expect(itemStarted?.type).toBe("item.started")
    expect(itemCompleted?.type).toBe("item.completed")
    expect(terminal?.type).toBe("turn.completed")

    const witness = [...fake.events.values()].find(event => event.type === ROOT_TASK_HISTORY_CHRONOLOGY_WITNESS_EVENT_TYPE)
    expect(witness?.payload).toMatchObject({ boundary: "root_terminal", boundaryEventId: terminal?.id, xid8: terminalXid8 })
    expect(fake.state.turn).toMatchObject({
      terminalEventId: terminal?.id, terminalWitnessEventId: witness?.id, terminalWitnessXid8: terminalXid8,
    })
    const graphIndex = fake.calls.findIndex(({ sql }) => sql.startsWith('SELECT graph."id"'))
    const turnCAS = fake.client.query.mock.invocationCallOrder[fake.calls.findIndex(({ sql }) => sql.includes(`UPDATE "agent_turns" SET "status" = 'completed'`))]
    expect(fake.calls[graphIndex]?.values).toEqual([owner.turnId, owner.sessionId, owner.userId, owner.rootTaskId, "completed", terminalGraphId])
    const projection = updateRootObjectiveHistoryProjectionMock.mock.invocationCallOrder[0]!
    expect(turnCAS).toBeLessThan(projection)
    expect(projection).toBeLessThan(fake.client.query.mock.invocationCallOrder[graphIndex]!)
    const witnessOutbox = fake.calls.findIndex(({ sql, values }) => sql.startsWith('SELECT "id","topic","aggregateId","idempotencyKey","payload" FROM "agent_outbox"')
      && values?.[0] === `agent-event:${witness?.id}`)
    expect(witnessOutbox).toBeGreaterThan(graphIndex)
    const locatorWrite = fake.calls.findIndex(({ sql }) => sql.startsWith('UPDATE "agent_turns" SET "terminalEventId"'))
    expect(locatorWrite).toBeGreaterThan(witnessOutbox)
    expect(fake.calls[locatorWrite]?.values).toEqual([owner.turnId, owner.sessionId, owner.userId, owner.rootTaskId, "completed", terminal?.id, witness?.id, terminalXid8])
    expect(fake.calls.at(-1)?.sql).toBe("COMMIT")
    expect(fake.pool.connect).toHaveBeenCalledTimes(1)

    const replayStart = fake.calls.length
    await expect(commitTurnTerminal(fake.pool, input, undefined, locatorOptIn)).resolves.toEqual(result)
    const replay = fake.calls.slice(replayStart)
    expect(replay.some(({ sql, values }) => sql.includes('FROM "agent_events"') && sql.includes("FOR SHARE") && values?.[1] === witness?.id)).toBe(true)
    expect(replay.some(touchesTerminalLocator)).toBe(false)
    expect(replay.some(({ sql }) => sql.startsWith('INSERT INTO "agent_events"'))).toBe(false)
  })

  it("prepares private maintenance before row locks and runs it after the witness and locator", async () => {
    const fake = makePool([], undefined, { linkedGraph: true, locatorColumns: true })
    await expect(commitTurnTerminal(fake.pool, input, undefined, terminalMaintenanceOptIn)).resolves.toMatchObject({ status: "completed" })

    expect(terminalMaintenancePrepareMock).toHaveBeenCalledOnce()
    const [client, capturedOwner, chronologyLock] = terminalMaintenancePrepareMock.mock.calls[0] as unknown[]
    expect(client).toBe(fake.client)
    expect(capturedOwner).toEqual({ userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.rootTaskId })
    expect(chronologyLock).toMatchObject({ userId: owner.userId, xid8: terminalXid8 })
    const sessionLock = fake.calls.findIndex(({ sql }) => sql.includes('FROM "agent_sessions"') && sql.includes("FOR UPDATE"))
    expect(terminalMaintenancePrepareMock.mock.invocationCallOrder[0]).toBeLessThan(fake.client.query.mock.invocationCallOrder[sessionLock]!)

    const witness = [...fake.events.values()].find(event => event.type === ROOT_TASK_HISTORY_CHRONOLOGY_WITNESS_EVENT_TYPE)
    expect(witness).toBeDefined()
    const locatorWrite = fake.calls.findIndex(({ sql }) => sql.startsWith('UPDATE "agent_turns" SET "terminalEventId"'))
    const witnessWrite = fake.calls.findIndex(({ sql, values }) => sql.startsWith('INSERT INTO "agent_events"') && values?.[0] === witness?.id)
    expect(witnessWrite).toBeGreaterThan(-1)
    expect(locatorWrite).toBeGreaterThan(witnessWrite)
    expect(terminalMaintenanceRunMock).toHaveBeenCalledOnce()
    expect(terminalMaintenanceRunMock.mock.invocationCallOrder[0]).toBeGreaterThan(fake.client.query.mock.invocationCallOrder[locatorWrite]!)
    expect(eligibleCandidateWriteMock).not.toHaveBeenCalled()
    expect(fake.calls.at(-1)?.sql).toBe("COMMIT")
  })

  it("enables the v3 build refresh only through the fresh successful terminal commit", async () => {
    const fake = makePool([], undefined, { linkedGraph: true, locatorColumns: true })
    terminalMaintenanceRunMock.mockReset().mockResolvedValueOnce({ status: "maintained", projection: "exact" })
      .mockResolvedValueOnce({ status: "invalidated", reason: "coverage_unavailable", generation: "12" })
    await expect(commitTurnTerminal(fake.pool, input, undefined, explicitBuildOptIn)).resolves.toMatchObject({ status: "completed" })
    expect(terminalHistoryPrepareCallMock).toHaveBeenCalledOnce()
    expect(terminalHistoryPrepareCallMock.mock.calls[0]?.[3]).toBe(explicitBuildOptIn)
    expect(terminalHistoryPrepareCallMock.mock.calls[0]?.[4]).toBe(true)
    expect(terminalBuildRefreshPrepareMock).toHaveBeenCalledOnce()
    expect(terminalBuildRefreshPrepareMock.mock.calls[0]?.[0]).toBe(fake.client)
    expect(terminalBuildRefreshStageMock).toHaveBeenCalledOnce()
    expect(terminalBuildRefreshStageMock.mock.calls[0]?.[4]).toEqual({ status: "invalidated", reason: "coverage_unavailable", generation: "12" })
    expect(terminalBuildRefreshStageMock.mock.invocationCallOrder[0]).toBeGreaterThan(terminalMaintenanceRunMock.mock.invocationCallOrder[1]!)
  })

  it("rolls back a fresh completion when the generation refresh intent cannot be confirmed", async () => {
    const fake = makePool([], undefined, { linkedGraph: true, locatorColumns: true })
    const failure = new Error("refresh intent readback failed")
    terminalMaintenanceRunMock.mockReset().mockResolvedValueOnce({ status: "maintained", projection: "exact" })
      .mockResolvedValueOnce({ status: "invalidated", reason: "coverage_unavailable", generation: "12" })
    terminalBuildRefreshStageMock.mockRejectedValueOnce(failure)
    await expect(commitTurnTerminal(fake.pool, input, undefined, explicitBuildOptIn)).rejects.toBe(failure)
    expect(fake.calls.some(({ sql }) => sql === "ROLLBACK")).toBe(true)
    expect(fake.calls.some(({ sql }) => sql === "COMMIT")).toBe(false)
  })

  it("maintains a new raw witness even when no linked graph locator was written", async () => {
    const fake = makePool([], undefined, { locatorColumns: true })
    await expect(commitTurnTerminal(fake.pool, input, undefined, terminalMaintenanceOptIn)).resolves.toMatchObject({ status: "completed" })
    const witness = [...fake.events.values()].find(event => event.type === ROOT_TASK_HISTORY_CHRONOLOGY_WITNESS_EVENT_TYPE)
    expect(witness).toBeDefined()
    expect(fake.calls.some(({ sql }) => sql.startsWith('UPDATE "agent_turns" SET "terminalEventId"'))).toBe(false)
    expect(terminalMaintenanceRunMock).toHaveBeenCalledOnce()
    const witnessWrite = fake.calls.findIndex(({ sql, values }) => sql.startsWith('INSERT INTO "agent_events"') && values?.[0] === witness?.id)
    expect(terminalMaintenanceRunMock.mock.invocationCallOrder[0]).toBeGreaterThan(fake.client.query.mock.invocationCallOrder[witnessWrite]!)
  })

  it("does not maintain receipt replays and rolls back if first-commit maintenance fails", async () => {
    const replayFake = makePool([], undefined, { linkedGraph: true, locatorColumns: true })
    await commitTurnTerminal(replayFake.pool, input, undefined, terminalMaintenanceOptIn)
    terminalMaintenanceRunMock.mockClear()
    await commitTurnTerminal(replayFake.pool, input, undefined, terminalMaintenanceOptIn)
    expect(terminalMaintenancePrepareMock).toHaveBeenCalledTimes(2)
    expect(terminalMaintenanceRunMock).not.toHaveBeenCalled()
    expect(replayFake.calls.slice(-1)[0]?.sql).toBe("COMMIT")

    const failure = new Error("terminal maintenance failed")
    terminalMaintenanceRunMock.mockRejectedValueOnce(failure)
    const failed = makePool([], undefined, { linkedGraph: true, locatorColumns: true })
    await expect(commitTurnTerminal(failed.pool, input, undefined, terminalMaintenanceOptIn)).rejects.toBe(failure)
    expect(failed.calls.some(({ sql }) => sql === "ROLLBACK")).toBe(true)
    expect(failed.calls.some(({ sql }) => sql === "COMMIT")).toBe(false)
  })

  it("commits successfully with its normal witness when an opted-in Root lacks a linked graph", async () => {
    const fake = makePool()
    await expect(commitTurnTerminal(fake.pool, input, undefined, locatorOptIn)).resolves.toMatchObject({ status: "completed" })
    expect(fake.calls.filter(({ sql }) => sql.startsWith('SELECT graph."id"'))).toHaveLength(1)
    expect(fake.calls.some(({ sql }) => sql.includes("terminalWitnessXid8"))).toBe(false)
    expect([...fake.events.values()].find(event => event.type === ROOT_TASK_HISTORY_CHRONOLOGY_WITNESS_EVENT_TYPE)?.payload)
      .toMatchObject({ boundary: "root_terminal", xid8: terminalXid8 })
    expect(fake.calls.at(-1)?.sql).toBe("COMMIT")
  })

  it("rolls back the surrounding successful terminal transaction on a locator write conflict", async () => {
    const fake = makePool([], undefined, { linkedGraph: true, locatorColumns: true, failLocatorWrite: true })
    await expect(commitTurnTerminal(fake.pool, input, undefined, locatorOptIn)).rejects.toMatchObject({ code: "persistence_conflict" })
    expect(fake.calls.some(({ sql }) => sql.startsWith('UPDATE "agent_turns" SET "terminalEventId"'))).toBe(true)
    expect(fake.calls.filter(({ sql }) => ["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)).map(({ sql }) => sql)).toEqual(["BEGIN", "ROLLBACK"])
    expect(fake.client.release).toHaveBeenCalledTimes(1)
  })

  it("rolls back terminal receipts and locator when the opted-in candidate is incompatible", async () => {
    eligibleCandidateWriteMock.mockResolvedValueOnce({ status: "incompatible", reason: "locator_mismatch" })
    const fake = makePool([], undefined, { linkedGraph: true, locatorColumns: true })
    await expect(commitTurnTerminal(fake.pool, input, undefined, dualWriteOptIn))
      .rejects.toMatchObject({ code: "persistence_conflict" })

    const candidateOrder = eligibleCandidateWriteMock.mock.invocationCallOrder[0]!
    const requiredBeforeCandidate = [
      fake.calls.findIndex(({ sql }) => sql.includes('UPDATE "sub_agent_tasks" SET "status" = \'completed\'')),
      fake.calls.findIndex(({ sql }) => sql.includes('UPDATE "agent_turns" SET "status" = \'completed\'')),
      fake.calls.findIndex(({ sql }) => sql.includes("INSERT INTO \"agent_events\"")),
      fake.calls.findIndex(({ sql }) => sql.startsWith('INSERT INTO "agent_outbox"')),
      fake.calls.findIndex(({ sql }) => sql.startsWith('UPDATE "agent_turns" SET "terminalEventId"')),
    ]
    const witness = [...fake.events.values()].find(event => event.type === ROOT_TASK_HISTORY_CHRONOLOGY_WITNESS_EVENT_TYPE)
    const witnessOutboxCheck = fake.calls.findIndex(({ sql, values }) => sql.startsWith('SELECT "id","topic","aggregateId","idempotencyKey","payload" FROM "agent_outbox"')
      && values?.[0] === `agent-event:${String(witness?.id)}`)
    expect(requiredBeforeCandidate.every(index => index >= 0)).toBe(true)
    expect(requiredBeforeCandidate.every(index => fake.client.query.mock.invocationCallOrder[index]! < candidateOrder)).toBe(true)
    expect(witness).toMatchObject({ type: ROOT_TASK_HISTORY_CHRONOLOGY_WITNESS_EVENT_TYPE })
    expect(witnessOutboxCheck).toBeGreaterThan(-1)
    expect(fake.client.query.mock.invocationCallOrder[witnessOutboxCheck]!).toBeLessThan(candidateOrder)
    expect(eligibleCandidateWriteMock.mock.calls[0]?.[0]).toBe(fake.client)
    expect(eligibleCandidateWriteMock.mock.calls[0]?.[1]).toEqual({
      userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.rootTaskId,
    })
    expect(eligibleCandidateWriteMock.mock.calls[0]?.[2]).toMatchObject({ userId: owner.userId, xid8: terminalXid8 })
    expect(fake.calls.filter(({ sql }) => ["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)).map(({ sql }) => sql))
      .toEqual(["BEGIN", "ROLLBACK"])
    expect(fake.client.release).toHaveBeenCalledOnce()
  })

  it("rolls back Root and Turn completion when the terminal receipt cannot be projected", async () => {
    updateRootObjectiveHistoryProjectionMock.mockResolvedValueOnce(false)
    const fake = makePool()

    await expect(commitTurnTerminal(fake.pool, input)).rejects.toThrow(/terminal objective history/)
    expect(fake.calls.some(call => call.sql === "ROLLBACK")).toBe(true)
    expect(fake.calls.some(call => call.sql === "COMMIT")).toBe(false)
  })

  it("blocks native planning Root completion while steering remains unresolved", async () => {
    const fake = makePool([], undefined, { planningRoot: true })
    terminalSteeringReadMock.mockResolvedValueOnce({ unresolvedInputs: [{ id: "steer-1" }] })
    await expect(commitTurnTerminal(fake.pool, input)).rejects.toThrow("steering_reconciliation_pending")
    expect(terminalSteeringReadMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      userId: owner.userId, sessionId: owner.sessionId, turnId: owner.turnId, rootTaskId: owner.taskId, parentTaskId: owner.taskId,
      turnLeaseOwner: owner.ownerId, turnLeaseVersion: owner.leaseVersion, parentLeaseOwner: owner.ownerId, parentAttemptCount: 1,
    }), expect.any(Object))
    expect(fake.state.turn.status).toBe("in_progress")
    expect(fake.state.root.status).toBe("running")
    expect(fake.items.size).toBe(0)
    expect(fake.events.size).toBe(0)
    expect(fake.outboxes.size).toBe(0)
  })

  it("uses terminal steering admission for an exact paused planning Fill Root", async () => {
    const fake = makePool([], undefined, { planningRoot: true, sessionStatus: "waiting_for_user", applicationTaskRows: 1, executionMode: "canonical_task_graph" })
    await expect(commitTurnTerminal(fake.pool, input)).resolves.toMatchObject({ status: "completed", finalItemId: input.finalItemId })
    const [client, terminalScope, admission] = terminalSteeringReadMock.mock.calls[0] ?? []
    expect(terminalSteeringReadMock).toHaveBeenCalledOnce()
    expect(terminalScope).toMatchObject({ sessionId: owner.sessionId, userId: owner.userId, turnId: owner.turnId, rootTaskId: owner.rootTaskId })
    expect(admission).toEqual(expect.any(Object))
    await expect(sessionTerminalAdmissionKindFor(admission as never, client as never, terminalScope as never))
      .rejects.toThrow("session_terminal_admission_mismatch")
    expect(fake.state).toMatchObject({ turn: { status: "completed" }, root: { status: "completed" } })
  })

  it("completes the Turn and promotes only the oldest pending session follow-up atomically", async () => {
    vi.stubEnv("AGENT_ROOT_MAX_OUTPUT_TOKENS", "80")
    const fake = makePool([
      { id: "later", sessionId: owner.sessionId, userId: owner.userId, turnId: owner.turnId, acceptedSequence: 8 },
      { id: "first", sessionId: owner.sessionId, userId: owner.userId, turnId: "older-turn", acceptedSequence: 4, clientMessageId: "message-first", content: [{ type: "text", text: "First request" }] },
      { id: "cancelled", sessionId: owner.sessionId, userId: owner.userId, turnId: owner.turnId, acceptedSequence: 1, cancelledAt: now },
      { id: "unattached", sessionId: owner.sessionId, userId: owner.userId, turnId: owner.turnId, targetTurnId: null, acceptedSequence: 2 },
    ])
    const guard = vi.fn(async () => ({ ok: true as const }))

    const first = await commitTurnTerminal(fake.pool, input, guard)
    const replay = await commitTurnTerminal(fake.pool, input, guard)
    expect(first).toMatchObject({ status: "completed", finalItemId: input.finalItemId })
    expect(replay).toMatchObject({ status: "completed", finalItemId: input.finalItemId })
    expect(guard).toHaveBeenCalledTimes(1)

    const lockOrder = [
      fake.calls.findIndex(({ sql }) => sql.includes('FROM "agent_sessions"') && sql.includes("FOR UPDATE")),
      fake.calls.findIndex(({ sql }) => sql.includes('FROM "agent_turns" AS turn') && sql.includes("FOR UPDATE")),
      fake.calls.findIndex(({ sql }) => sql.includes('FROM "sub_agent_tasks"') && sql.includes("FOR UPDATE")),
      fake.calls.findIndex(({ sql }) => sql.includes('FROM "agent_inputs"') && sql.includes("FOR UPDATE")),
    ]
    expect(lockOrder.every(index => index >= 0)).toBe(true)
    expect(lockOrder).toEqual([...lockOrder].sort((a, b) => a - b))
    const selection = fake.calls.find(({ sql }) => sql.includes('FROM "agent_inputs"') && sql.includes("LIMIT 1 FOR UPDATE"))
    expect(selection?.sql).toContain('"sessionId" = $1 AND "userId" = $2 AND "targetTurnId" IS NOT NULL')
    expect(selection?.sql).toContain('ORDER BY "acceptedSequence" ASC, "id" ASC LIMIT 1 FOR UPDATE')
    expect(selection?.sql).toContain('"delivery" = \'follow_up\'')
    expect(selection?.sql).toContain('"status" IN (\'accepted\', \'queued\')')
    expect(selection?.sql).toContain('"consumedByStepId" IS NULL AND "consumedAt" IS NULL AND "cancelledAt" IS NULL')
    expect(selection?.values).toEqual([owner.sessionId, owner.userId])
    const successor = [...fake.successors.values()][0]
    const successorId = String(successor?.id)
    const successorInsert = fake.calls.find(({ sql }) => sql.includes('INSERT INTO "agent_turns"'))
    expect(fake.successors.size).toBe(1)
    expect(successorInsert?.sql).toContain('"updatedAt"')
    expect(successorInsert?.values?.[5]).toBe(JSON.stringify({ limits: { maxOutputTokens: 80 } }))
    expect(successorInsert?.values?.[6]).toBe(input.now)
    expect(successor?.budgetSnapshot).toEqual({ limits: { maxOutputTokens: 80 } })
    expect(successor?.updatedAt).toEqual(input.now)
    expect(successor?.updatedAt).toBeInstanceOf(Date)
    expect(successor).toMatchObject({ status: "queued", sessionId: owner.sessionId, userId: owner.userId, source: "user", input: { goal: "First request", clientMessageId: "message-first" } })
    expect(successor?.input).not.toHaveProperty("intent")
    expect(fake.followUps.find(row => row.id === "first")).toMatchObject({ targetTurnId: successorId, status: "accepted", consumedByStepId: null })
    expect(fake.followUps.find(row => row.id === "later")).toMatchObject({ targetTurnId: owner.turnId, status: "accepted", consumedByStepId: null })
    expect(fake.outboxes.get(`turn-dispatch:${successorId}`)).toMatchObject({ topic: "agent.turn.dispatch", aggregateId: owner.sessionId, payload: { turnId: successorId, sessionId: owner.sessionId, ownerId: `web:${successorId}` } })
    expect([...fake.outboxes.values()].filter(row => row.topic === "agent.turn.dispatch")).toHaveLength(1)
    expect(fake.items.size).toBe(1)
    expect(fake.events.size).toBe(4)
    expect(fake.state.turn.status).toBe("completed")
    expect(fake.state.root.status).toBe("completed")
    expect(fake.calls.filter(({ sql }) => sql.includes('INSERT INTO "agent_turns"'))).toHaveLength(1)
    expect(fake.calls.filter(({ sql }) => sql.includes('UPDATE "agent_inputs"'))).toHaveLength(1)
    expect(fake.calls.some(({ sql }) => /(?:UPDATE|DELETE) "(?:agent_items|agent_events)"/.test(sql))).toBe(false)
  })

  it("rejects an invalid Worker setting before any terminal or successor writes when a follow-up will execute", async () => {
    vi.stubEnv("AGENT_ROOT_MAX_OUTPUT_TOKENS", "80.5")
    const fake = makePool([{ id: "follow-up", sessionId: owner.sessionId, userId: owner.userId, turnId: owner.turnId }])

    await expect(commitTurnTerminal(fake.pool, input))
      .rejects.toMatchObject({ code: "root_output_token_budget_configuration_invalid" })

    expect(fake.calls.some(({ sql }) => sql === "ROLLBACK")).toBe(true)
    expect(fake.calls.some(({ sql }) => sql === "COMMIT")).toBe(false)
    expect(fake.calls.some(({ sql }) => /INSERT INTO "agent_(items|events|outbox|turns)"|UPDATE "(sub_agent_tasks|agent_turns)"/.test(sql))).toBe(false)
    expect(fake.successors.size).toBe(0)
    expect(fake.followUps[0]?.targetTurnId).toBe(owner.turnId)
  })

  it("does not consult the optional Worker setting when no successor Turn is being created", async () => {
    vi.stubEnv("AGENT_ROOT_MAX_OUTPUT_TOKENS", "invalid")
    const fake = makePool()

    await expect(commitTurnTerminal(fake.pool, input)).resolves.toMatchObject({ status: "completed" })
    expect(fake.calls.some(({ sql }) => /INSERT INTO "agent_turns"/.test(sql))).toBe(false)
  })

  it("terminalizes an exact uncertain Fill Turn after its derived Session wait and preserves queued follow-up replay", async () => {
    const fake = makePool([{ id: "accepted-follow-up", sessionId: owner.sessionId, userId: owner.userId, turnId: owner.turnId }], undefined, {
      sessionStatus: "waiting_for_user", applicationTaskRows: 1, executionMode: "canonical_task_graph",
    })

    const first = await commitTurnTerminal(fake.pool, input)
    const eventCount = fake.events.size
    const replay = await commitTurnTerminal(fake.pool, input)

    expect(first).toMatchObject({ status: "completed", finalItemId: input.finalItemId })
    expect(replay).toEqual(first)
    expect(fake.state).toMatchObject({ turn: { status: "completed" }, root: { status: "completed" } })
    expect(fake.successors.size).toBe(1)
    expect([...fake.successors.values()][0]).toMatchObject({ status: "queued", sessionId: owner.sessionId, userId: owner.userId })
    expect(fake.followUps[0]?.targetTurnId).not.toBe(owner.turnId)
    expect([...fake.outboxes.values()].filter(row => row.topic === "agent.turn.dispatch")).toHaveLength(1)
    expect(fake.events.size).toBe(eventCount)
    expect(fake.calls.some(({ sql }) => /UPDATE "agent_sessions" SET "status"/.test(sql))).toBe(false)
  })

  it("admits an exact null-mode Fill only with its same-Root canonical filler and durable wait", async () => {
    const fake = makePool([], undefined, {
      sessionStatus: "waiting_for_user", applicationTaskRows: 1, applicationFillerRows: 1, executionMode: null,
    })

    await expect(commitTurnTerminal(fake.pool, input)).resolves.toMatchObject({ status: "completed", finalItemId: input.finalItemId })
    const admission = fake.calls.find(call => call.sql.includes('JOIN "application_tasks" AS fill_task'))
    expect(admission?.sql).toContain('filler."turnId" = fill_task."fillTurnId"')
    expect(admission?.sql).toContain('filler."rootTaskId" = $4 AND filler."parentTaskId" = $4')
    expect(admission?.sql).toContain('filler."role" = \'application_filler\'')
    expect(admission?.values).toEqual([owner.sessionId, owner.userId, owner.turnId, owner.rootTaskId])
  })

  it.each([
    ["unbound wait", { sessionStatus: "waiting_for_user" }],
    ["wrong source", { sessionStatus: "waiting_for_user", applicationTaskRows: 1, source: "automation" }],
    ["legacy execution", { sessionStatus: "waiting_for_user", applicationTaskRows: 1, executionMode: "legacy_pipeline_adapter" }],
    ["missing canonical filler", { sessionStatus: "waiting_for_user", applicationTaskRows: 1, applicationFillerRows: 0, executionMode: null }],
    ["ambiguous canonical fillers", { sessionStatus: "waiting_for_user", applicationTaskRows: 1, applicationFillerRows: 2, executionMode: null }],
    ["approval wait", { sessionStatus: "waiting_for_approval", applicationTaskRows: 1 }],
    ["explicit pause", { sessionStatus: "waiting_for_user", applicationTaskRows: 1, pause: true }],
  ] as const)("does not terminalize a Fill Turn for %s", async (_case, options) => {
    const fake = makePool([], undefined, options)
    await expect(commitTurnTerminal(fake.pool, input)).rejects.toBeInstanceOf(SessionPauseRequestedError)
    expect(fake.items.size).toBe(0)
    expect(fake.events.size).toBe(0)
    expect(fake.outboxes.size).toBe(0)
    expect(fake.state).toMatchObject({ turn: { status: "in_progress" }, root: { status: "running" } })
    expect(fake.calls.some(({ sql }) => sql === "ROLLBACK")).toBe(true)
  })

  it.each(["aborted", "archived"] as const)("does not terminalize an %s Session", async sessionStatus => {
    const fake = makePool([], undefined, { sessionStatus, applicationTaskRows: 1, executionMode: "canonical_task_graph" })
    await expect(commitTurnTerminal(fake.pool, input)).rejects.toMatchObject({ name: "TurnEnginePersistenceConflict" })
    expect(fake.items.size).toBe(0)
    expect(fake.events.size).toBe(0)
    expect(fake.outboxes.size).toBe(0)
  })

  it("does not let a matching uncertain application wait bypass an interrupted Root", async () => {
    const fake = makePool([], undefined, { sessionStatus: "waiting_for_user", applicationTaskRows: 1, executionMode: "canonical_task_graph", rootInterrupted: true })
    await expect(commitTurnTerminal(fake.pool, input)).rejects.toMatchObject({ name: "TurnEnginePersistenceConflict" })
    expect(fake.items.size).toBe(0)
    expect(fake.events.size).toBe(0)
    expect(fake.outboxes.size).toBe(0)
  })

  it("does not let a matching uncertain application wait bypass an expired Turn lease", async () => {
    const fake = makePool([], undefined, { sessionStatus: "waiting_for_user", applicationTaskRows: 1, executionMode: "canonical_task_graph", leaseActive: false })
    await expect(commitTurnTerminal(fake.pool, input)).rejects.toMatchObject({ name: "TurnEnginePersistenceConflict" })
    expect(fake.items.size).toBe(0)
    expect(fake.events.size).toBe(0)
    expect(fake.outboxes.size).toBe(0)
  })

  it("retains the exact server discovery intent on an atomically promoted follow-up Turn", async () => {
    const fake = makePool([{
      id: "discovery-follow-up", sessionId: owner.sessionId, userId: owner.userId, turnId: owner.turnId,
      content: [{ type: "text", text: "Continue discovery" }],
    }], { goal: "Discover jobs", intent: { kind: "interactive_discovery_shortlist", version: 1 } })

    await commitTurnTerminal(fake.pool, input)

    expect([...fake.successors.values()][0]?.input).toMatchObject({
      goal: "Continue discovery", clientMessageId: "client-discovery-follow-up",
      intent: { kind: "interactive_discovery_shortlist", version: 1 },
    })
  })

  it("commits the final item, event outboxes, root Task and Turn as one idempotent receipt", async () => {
    const fake = makePool()

    const first = await commitTurnTerminal(fake.pool, input)
    const second = await commitTurnTerminal(fake.pool, input)

    expect(first).toMatchObject({ status: "completed", finalItemId: input.finalItemId })
    expect(second).toMatchObject({ status: "completed", finalItemId: input.finalItemId })
    expect(fake.items.size).toBe(1)
    expect(fake.events.size).toBe(4) // the three terminal events plus the private chronology witness
    expect(fake.outboxes.size).toBe(4)
    expect(fake.state.turn).toMatchObject({ status: "completed", finalResponse: input.response })
    expect(fake.state.root).toMatchObject({ status: "completed", leaseOwner: null, result: { finalItemId: input.finalItemId, stepCount: 2, toolCallCount: 1 } })
    expect(fake.calls.filter(({ sql }) => sql.includes('INSERT INTO "agent_events"'))).toHaveLength(4)
    expect(fake.calls.filter(({ sql }) => sql.includes('UPDATE "agent_turns"'))).toHaveLength(1)
    expect(fake.calls.filter(({ sql }) => sql.includes('UPDATE "sub_agent_tasks"'))).toHaveLength(1)
    expect(fake.calls.filter(({ sql }) => sql.startsWith("BEGIN"))).toEqual([{ sql: "BEGIN" }, { sql: "BEGIN" }])
    const rootUpdate = fake.calls.find(({ sql }) => sql.includes('UPDATE "sub_agent_tasks"'))?.sql ?? ""
    const turnUpdate = fake.calls.find(({ sql }) => sql.includes('UPDATE "agent_turns"'))?.sql ?? ""
    expect(rootUpdate).not.toMatch(/clock_timestamp|interruptRequestedAt/)
    expect(turnUpdate).toContain('AND "leaseExpiresAt" > $5')
    expect(turnUpdate).not.toContain("clock_timestamp")
  })

  it("persists the same source manifest on the final item, completion event, and event outbox", async () => {
    const fake = makePool()
    const manifest = { schemaVersion: "agent-harness.v2.task-graph-sources.v1", graphRevision: 3,
      sources: [{ sourceKey: `src_${"a".repeat(43)}`, nodeIndex: 0, role: "scout", taskStatus: "completed", resultState: "valid", roleResultStatus: "completed" }] }
    const boundInput = { ...input, finalContent: { ...input.finalContent, taskGraphSources: manifest } }

    await commitTurnTerminal(fake.pool, boundInput)

    const item = fake.items.get(input.finalItemId)!
    const completed = [...fake.events.values()].find(event => event.type === "item.completed")!
    const eventOutbox = [...fake.outboxes.values()].find(row => (row.payload as Row).eventId === completed.id)!
    expect((item.content as Row).taskGraphSources).toEqual(manifest)
    expect((completed.payload as Row).content).toEqual(item.content)
    expect(((eventOutbox.payload as Row).payload as Row).content).toEqual(item.content)
  })

  it("does not promote malformed or unknown server intent fields", async () => {
    for (const intent of [
      { kind: "interactive_discovery_shortlist", version: 2 },
      { kind: "interactive_discovery_shortlist", version: 1, userControlled: true },
    ]) {
      const fake = makePool([{
        id: "follow-up", sessionId: owner.sessionId, userId: owner.userId, turnId: owner.turnId,
        content: [{ type: "text", text: "Continue" }],
      }], { goal: "Discover jobs", intent })

      await commitTurnTerminal(fake.pool, input)

      expect([...fake.successors.values()][0]?.input).not.toHaveProperty("intent")
    }
  })

  it("commits the validated discovery shortlist in the root receipt and accepts only identical replay", async () => {
    const fake = makePool()
    const shortlist: RepositoryJsonValue = {
      schemaVersion: 1,
      status: "completed",
      items: [{ jobId: "job-1", score: 8.5, evidenceIds: ["read:job:job-1"] }],
      failures: [],
    }
    const discoveryInput = { ...input, interactiveDiscoveryShortlist: shortlist }

    await expect(commitTurnTerminal(fake.pool, discoveryInput)).resolves.toMatchObject({ status: "completed", finalItemId: input.finalItemId })
    await expect(commitTurnTerminal(fake.pool, discoveryInput)).resolves.toMatchObject({ status: "completed", finalItemId: input.finalItemId })

    expect(fake.state.root.result).toEqual({
      status: "completed", stepCount: 2, toolCallCount: 1, finalItemId: input.finalItemId, waitId: null,
      structuredResult: { interactiveDiscoveryShortlist: shortlist },
    })
    expect(fake.calls.filter(({ sql }) => sql.includes('UPDATE "sub_agent_tasks"'))).toHaveLength(1)
    const changedShortlist: RepositoryJsonValue = {
      schemaVersion: 1,
      status: "completed",
      items: [{ jobId: "job-1", score: 9, evidenceIds: ["read:job:job-1"] }],
      failures: [],
    }
    await expect(commitTurnTerminal(fake.pool, {
      ...discoveryInput,
      interactiveDiscoveryShortlist: changedShortlist,
    })).rejects.toMatchObject({ name: "TurnEnginePersistenceConflict" })
  })

  it("keeps the private graph binding out of receipts and requires exact summary replay", async () => {
    const fake = makePool()
    const binding = { graphRevision: 1, summary: reduceTaskGraphFinalSummary({ graphRevision: 1, nodes: [] }) }
    const final = { schemaVersion: "agent-harness.v2.final", response: "Final answer", summary: formatTaskGraphFinalSummary(binding.summary) }
    const boundInput = { ...input, response: JSON.stringify(final), finalContent: { text: final.response, final }, [TASK_GRAPH_FINAL_SUMMARY_BINDING]: binding }
    const guard = vi.fn(async (_client: pg.PoolClient, terminal: Parameters<TurnEngineTerminalGuard>[1]) => {
      expect(terminal[TASK_GRAPH_FINAL_SUMMARY_BINDING]).toBe(binding)
      return { ok: true as const }
    })

    await expect(commitTurnTerminal(fake.pool, boundInput, guard)).resolves.toMatchObject({ status: "completed" })
    await expect(commitTurnTerminal(fake.pool, boundInput, guard)).resolves.toMatchObject({ status: "completed" })
    expect(guard).toHaveBeenCalledOnce()
    expect(fake.state.turn.finalResponse).toBe(boundInput.response)
    expect(JSON.stringify(fake.state.root.result)).not.toContain("task_graph_final_summary_binding")

    const changedFinal = { ...final, summary: "Task-reported results: discovered jobs: 1 (complete)." }
    await expect(commitTurnTerminal(fake.pool, {
      ...boundInput, response: JSON.stringify(changedFinal), finalContent: { text: changedFinal.response, final: changedFinal },
    }, guard)).rejects.toMatchObject({ name: "TurnEnginePersistenceConflict" })
    expect(guard).toHaveBeenCalledOnce()
  })

  it("atomically records the grounded bound reply and its matching final-step receipt once", async () => {
    const fake = makePool()
    const task: GraphTaskRow = { id: "child-1", role: "scout", taskType: "research", status: "completed", failureReason: null,
      result: { status: "completed" } }
    const taskGraphSnapshot: TaskGraphSnapshot = {
      schemaVersion: TASK_GRAPH_SNAPSHOT_VERSION, rootSuccessCriteria: ["Identify a source-backed role."],
      nodes: [{ taskId: task.id, key: "research", templateId: "scout", goal: "Find a relevant role", successCriteria: ["Report a source-backed role."], dependsOn: [], depth: 0 }],
    }
    const loaded: LoadedGraph = {
      rootTaskId: owner.rootTaskId, item: { id: taskGraphItemId(owner.rootTaskId), revision: 1, content: {}, createdAt: new Date(0) },
      snapshot: taskGraphSnapshot,
      state: taskGraphState(taskGraphSnapshot, 1, new Map([[task.id, { status: task.status, failureReason: task.failureReason }]]), []),
      tasks: new Map([[task.id, task]]),
    }
    const binding = buildTaskGraphFinalSummaryBinding(loaded)
    if (!binding) throw new Error("Expected a current TaskGraph final-summary binding")
    const rawModelCandidate = "All requested jobs were prepared and every application was submitted."
    const groundedResponse = buildGroundedTaskGraphFinalResponse(binding)
    const completionGate = vi.fn(async () => ({ ok: true as const, [TASK_GRAPH_FINAL_SUMMARY_BINDING]: binding }))
    const finalizationGuard = vi.fn(async (_client: pg.PoolClient, terminal: Parameters<TurnEngineTerminalGuard>[1]) => {
      expect(terminal[TASK_GRAPH_FINAL_SUMMARY_BINDING]).toBe(binding)
      const finalContent = terminal.finalContent as { text: string; final: { response: string; summary: string } }
      const serialized = JSON.parse(terminal.response) as { response: string; summary: string }
      expect(finalContent.text).toBe(groundedResponse)
      expect(finalContent.final.response).toBe(groundedResponse)
      expect(serialized.response).toBe(groundedResponse)
      expect(serialized.summary).toBe(formatTaskGraphFinalSummary(binding.summary))
      expect(terminal.response).not.toContain(rawModelCandidate)
      return { ok: true as const }
    })
    const recordFinalResponse = vi.fn(async (candidate: Parameters<NonNullable<TurnExecutionOptions["store"]["recordFinalResponse"]>>[0]) => {
      if (!candidate.terminal) return undefined
      if (candidate.identity.kind !== "turn") throw new Error("Expected a root Turn owner")
      return commitTurnTerminal(fake.pool, { ...candidate.terminal, owner: candidate.identity, response: candidate.response, now: candidate.now }, finalizationGuard)
    })
    const snapshot = { system: [], profile: [], steerHistory: [], businessRefs: [{ id: "job-1", kind: "job" as const, ownerId: owner.userId }], toolObservations: [] }
    const options = {
      identity: owner, goal: "Find and prepare suitable roles", snapshot, completionGate, tools: [],
      store: { updateStep: vi.fn(async () => undefined), recordFinalResponse }, idFactory: (value: string) => value,
    } as unknown as TurnExecutionOptions
    const onStepClosed = vi.fn()
    const outcome = await completeTurnCandidate({
      options, writer: { append: vi.fn(async () => ({ id: "step-completed-event" })) } as unknown as TurnExecutionEventWriter,
      step: { id: input.stepId, ordinal: 1 },
      output: { text: rawModelCandidate, reasoningSummary: "", toolCalls: [], provider: "fixture", model: "fixture-model",
        finishReason: "stop", usage: null, continuation: null },
      finalResponseText: rawModelCandidate, snapshot, stepCount: 2, toolCallCount: 1,
      usage: { inputTokens: 12, outputTokens: 4, estimatedCostUsd: 0.001 },
      signal: new AbortController().signal, now: () => now, onStepClosed,
    })

    expect(outcome).toMatchObject({ kind: "completed" })
    expect(completionGate).toHaveBeenCalledOnce()
    expect(recordFinalResponse).toHaveBeenCalledOnce()
    expect(finalizationGuard).toHaveBeenCalledOnce()
    expect(onStepClosed).toHaveBeenCalledOnce()
    const recorded = recordFinalResponse.mock.calls[0]?.[0]
    if (!recorded?.terminal) throw new Error("Expected the grounded final response to be recorded atomically")
    const finalText = JSON.parse(recorded.response) as { response: string; summary: string }
    expect(outcome.kind === "completed" && outcome.result.finalText).toBe(finalText.response)
    expect(finalText.response).toBe(groundedResponse)
    expect(finalText.response).not.toBe(rawModelCandidate)
    expect(fake.state.turn.finalResponse).toBe(recorded.response)
    expect(fake.state.turn.status).toBe("completed")
    expect(fake.state.root.status).toBe("completed")
    expect(fake.items.get(recorded.terminal.finalItemId)?.content).toEqual(recorded.terminal.finalContent)
    const completedItemEvent = [...fake.events.values()].find(event => event.type === "item.completed" && event.itemId === recorded.terminal?.finalItemId)
    expect((completedItemEvent?.payload as Row | undefined)?.content).toEqual(recorded.terminal.finalContent)
    const stepReceipt = fake.calls.find(call => call.sql.includes('FROM "agent_steps" AS step'))
    expect(stepReceipt?.values?.slice(3, 6)).toEqual([input.stepId, recorded.terminal.finalItemId,
      `turn:${owner.turnId}:event:final-completed:${recorded.terminal.finalItemId}:1`])
  })

  it.each([
    { lane: "ordinary", options: undefined },
    { lane: "reviewed Fill", options: { reviewedFillSourceFence: true } as const },
  ])("validates $lane before terminal writes and replays only the exact committed response after source changes", async ({ options }) => {
    const fake = makePool()
    let sourceCurrent = true
    const guard = vi.fn(async (client: pg.PoolClient) => {
      fake.calls.push({ sql: "GUARD" })
      expect(client).toBe(fake.client)
      return sourceCurrent ? { ok: true as const } : {
        ok: false as const,
        blocker: "selected_job_draft_review_required",
        feedback: "Complete and review the selected job's latest cover-letter draft before finishing.",
      }
    })

    const completed = await commitTurnTerminal(fake.pool, input, guard, options)
    expect(completed.status).toBe("completed")
    expect(guard).toHaveBeenCalledTimes(1)
    sourceCurrent = false

    await expect(commitTurnTerminal(fake.pool, input, guard, options)).resolves.toEqual(completed)
    await expect(commitTurnTerminal(fake.pool, { ...input, finalContent: { text: "different" } }, guard, options))
      .rejects.toThrow("final item")
    expect(guard).toHaveBeenCalledTimes(1)
    expect(fake.items.size).toBe(1)
    expect(fake.events.size).toBe(4)
    expect(fake.outboxes.size).toBe(4)
    const guardIndex = fake.calls.findIndex(({ sql }) => sql === "GUARD")
    const itemIndex = fake.calls.findIndex(({ sql }) => sql.includes('INSERT INTO "agent_items"'))
    expect(guardIndex).toBeLessThan(itemIndex)
    expect(fake.calls.filter(({ sql }) => sql.includes("AS lock_acquired"))).toHaveLength(options ? 3 : 0)
  })

  it("rejects the reviewed source-fence option without a finalization guard before opening a transaction", async () => {
    const fake = makePool()
    await expect(commitTurnTerminal(fake.pool, input, undefined, { reviewedFillSourceFence: true }))
      .rejects.toThrow("reviewed Fill finalization guard")
    expect(fake.pool.connect).not.toHaveBeenCalled()
  })

  it("rolls back a blocked finalization before creating any terminal record", async () => {
    const fake = makePool()
    const guard = vi.fn(async () => ({
      ok: false as const,
      blocker: "selected_job_draft_review_required",
      feedback: "Complete and review the selected job's latest cover-letter draft before finishing.",
    }))

    await expect(commitTurnTerminal(fake.pool, input, guard)).rejects.toMatchObject({ name: "TurnEnginePersistenceConflict" })

    expect(guard).toHaveBeenCalledTimes(1)
    expect(fake.calls[0]?.sql).toBe("BEGIN ISOLATION LEVEL READ COMMITTED")
    expect(fake.calls.some(({ sql }) => /INSERT INTO "agent_(items|events|outbox)"|UPDATE "(sub_agent_tasks|agent_turns)"/.test(sql))).toBe(false)
    expect(fake.items.size).toBe(0)
    expect(fake.events.size).toBe(0)
    expect(fake.outboxes.size).toBe(0)
    expect(fake.calls.some(({ sql }) => sql === "ROLLBACK")).toBe(true)
  })

  it("rolls back when the canonical terminal guard cannot rebind a graph summary", async () => {
    const fake = makePool()
    const binding = { graphRevision: 1, summary: reduceTaskGraphFinalSummary({ graphRevision: 1, nodes: [] }) }
    const final = { schemaVersion: "agent-harness.v2.final", response: "Final answer", summary: formatTaskGraphFinalSummary(binding.summary) }
    const boundInput = {
      ...input, response: JSON.stringify(final), finalContent: { text: final.response, final },
      [TASK_GRAPH_FINAL_SUMMARY_BINDING]: binding,
    }
    const checkRootGraph = vi.fn(async () => ({ ok: true as const }))
    const guard = createCanonicalTurnTerminalGuard({
      enabled: true,
      nativeVerification: { checkTerminal: vi.fn(async () => ({ nativeVerificationPassed: true })) },
      checkRootGraph,
    })
    if (!guard) throw new Error("terminal guard was not enabled")

    await expect(commitTurnTerminal(fake.pool, boundInput, guard)).rejects.toMatchObject({
      name: "TaskGraphVerificationRecovery", blocker: "task_graph_verification_unverified",
    })

    expect(checkRootGraph).toHaveBeenCalledOnce()
    expect(fake.calls[0]?.sql).toBe("BEGIN ISOLATION LEVEL READ COMMITTED")
    expect(fake.calls.some(({ sql }) => /INSERT INTO "agent_(items|events|outbox)"|UPDATE "(sub_agent_tasks|agent_turns)"/.test(sql))).toBe(false)
    expect(fake.items.size).toBe(0)
    expect(fake.events.size).toBe(0)
    expect(fake.outboxes.size).toBe(0)
    expect(fake.state.root).toMatchObject({ status: "running", result: null })
    expect(fake.state.turn).toMatchObject({ status: "in_progress", finalResponse: null })
    expect(fake.calls.some(({ sql }) => sql === "ROLLBACK")).toBe(true)
    expect(fake.calls.some(({ sql }) => sql === "COMMIT")).toBe(false)
  })

  it("does not terminalize a Turn after durable pause admission is denied", async () => {
    const fake = makePool([], undefined, { pause: true })

    await expect(commitTurnTerminal(fake.pool, input)).rejects.toBeInstanceOf(SessionPauseRequestedError)
    expect(fake.calls.some(({ sql }) => /INSERT INTO "agent_(items|events|outbox)"|UPDATE "(sub_agent_tasks|agent_turns)"/.test(sql))).toBe(false)
    expect(fake.calls.some(({ sql }) => sql === "ROLLBACK")).toBe(true)
    expect(fake.state.turn.status).toBe("in_progress")
    expect(fake.state.root.status).toBe("running")
  })

  it("surfaces a TaskGraph race denial as a same-Turn recovery receipt", async () => {
    const fake = makePool()
    const feedback = "TaskGraph required evidence is missing, invalid, failed, or unresolved; node and criterion fields are 1-based ordinals in the current TaskGraph. Replan or repair affected criteria before completing. issue=verification_report nodeOrdinal=2 criterionOrdinal=1 status=unverified reasonCode=canonical_evidence_missing"
    const decision = { ok: false as const, blocker: "task_graph_verification_unverified", feedback }
    Object.defineProperty(decision, TASK_GRAPH_RECOVERY_REVISION, { value: 41 })
    const guard = vi.fn(async () => decision)
    let recoveryError: unknown
    try { await commitTurnTerminal(fake.pool, input, guard) } catch (error: unknown) { recoveryError = error }
    expect(recoveryError).toMatchObject({
      name: "TaskGraphVerificationRecovery", blocker: "task_graph_verification_unverified", feedback,
    })
    expect(recoveryError && typeof recoveryError === "object" ? Reflect.get(recoveryError, "recoveryFeedback") : undefined)
      .toBe(tagTaskGraphRepairRecovery(feedback, 41))
    expect(JSON.stringify(recoveryError)).not.toContain("task-graph-repair-recovery.v1:")
    expect(JSON.stringify(recoveryError)).not.toContain("graphRevision")
    expect(fake.calls.some(({ sql }) => /INSERT INTO "agent_(items|events|outbox)"|UPDATE "(sub_agent_tasks|agent_turns)"/.test(sql))).toBe(false)
    expect(fake.items.size).toBe(0)
    expect(fake.events.size).toBe(0)
    expect(fake.outboxes.size).toBe(0)
    expect(fake.calls.some(({ sql }) => sql === "ROLLBACK")).toBe(true)
  })

  it("carries the gate revision through atomic race recovery without changing rejection evidence", async () => {
    const fake = makePool()
    const feedback = "TaskGraph required evidence is missing, invalid, failed, or unresolved; node and criterion fields are 1-based ordinals in the current TaskGraph. Replan or repair affected criteria before completing. issue=verification_report nodeOrdinal=2 criterionOrdinal=1 status=unverified reasonCode=canonical_evidence_missing"
    const decision = { ok: false as const, blocker: "task_graph_verification_unverified", feedback }
    Object.defineProperty(decision, TASK_GRAPH_RECOVERY_REVISION, { value: 41, enumerable: true })
    const guard = vi.fn(async () => decision)
    const snapshot = applyCompletionRecovery({ system: [], profile: [], steerHistory: [], businessRefs: [{ id: "evidence-1", kind: "artifact" as const, ownerId: owner.userId }], toolObservations: [] },
      "older-step", tagTaskGraphRepairRecovery(feedback, 17))
    const options = {
      identity: owner, goal: "complete the task", snapshot,
      store: {
        updateStep: vi.fn(async () => undefined),
        recordFinalResponse: vi.fn(async (candidate: Parameters<NonNullable<TurnExecutionOptions["store"]["recordFinalResponse"]>>[0]) => {
          if (!candidate.terminal) return undefined
          if (candidate.identity.kind !== "turn") throw new Error("Expected a root Turn owner")
          return commitTurnTerminal(fake.pool, { ...candidate.terminal, owner: candidate.identity, response: candidate.response, now: candidate.now }, guard)
        }),
      },
      idFactory: (value: string) => value,
    } as unknown as TurnExecutionOptions
    const appended: Array<{ type: string; payload: unknown }> = []
    const writer = { append: vi.fn(async (type: string, _stepId: string, _itemId: string | null, payload: unknown) => { appended.push({ type, payload }) }) }

    const outcome = await completeTurnCandidate({
      options, writer: writer as unknown as TurnExecutionEventWriter, step: { id: input.stepId, ordinal: 1 },
      output: { text: "candidate answer", reasoningSummary: "", toolCalls: [], provider: "fixture", model: "fixture-model", finishReason: "stop", usage: null, continuation: null },
      finalResponseText: "candidate answer",
      snapshot,
      stepCount: 2, toolCallCount: 1, usage: { inputTokens: 12, outputTokens: 4, estimatedCostUsd: 0.001 },
      signal: new AbortController().signal, now: () => now, onStepClosed: vi.fn(),
    })

    const rejected = appended.find(event => event.type === "final.rejected")
    expect(rejected?.payload).toEqual({ code: "business_precondition_failed", blocker: "task_graph_verification_unverified", feedback, taskId: owner.taskId })
    expect(JSON.stringify(rejected)).not.toContain("task-graph-repair-recovery.v1:")
    expect(JSON.stringify(rejected)).not.toContain("graphRevision")
    expect(outcome).toEqual({ kind: "replan", feedback: tagTaskGraphRepairRecovery(feedback, 41) })
    if (outcome.kind !== "replan") throw new Error("Expected atomic TaskGraph recovery to replan")
    const refreshed = applyCompletionRecovery(snapshot, "step-after-race", outcome.feedback)
    expect(refreshed.system).toEqual([expect.objectContaining({ id: "completion-recovery:task-graph:41" })])
    expect(refreshed.system[0]?.content).toContain("graph revision 41")
    expect(guard).toHaveBeenCalledOnce()
    expect(fake.items.size).toBe(0)
    expect(fake.events.size).toBe(0)
    expect(fake.outboxes.size).toBe(0)
    expect(fake.calls.some(({ sql }) => /INSERT INTO "agent_(items|events|outbox)"|UPDATE "(sub_agent_tasks|agent_turns)"/.test(sql))).toBe(false)
    expect(fake.calls.some(({ sql }) => sql === "ROLLBACK")).toBe(true)
  })

  it("does not let another user's session follow-up gate or cross the owner fence", async () => {
    const otherSession = makePool([{ id: "foreign-input", sessionId: "session-other", userId: "user-other", turnId: "turn-other" }])
    await expect(commitTurnTerminal(otherSession.pool, input)).resolves.toMatchObject({ status: "completed", finalItemId: input.finalItemId })

    const wrongOwner = makePool()
    await expect(commitTurnTerminal(wrongOwner.pool, { ...input, owner: { ...owner, userId: "user-other" } }, undefined, locatorOptIn))
      .rejects.toMatchObject({ name: "TurnEnginePersistenceConflict" })
    expect(wrongOwner.calls.some(touchesTerminalLocator)).toBe(false)
    expect(wrongOwner.calls.some(({ sql }) => /INSERT INTO "agent_(items|events|outbox)"|UPDATE "(sub_agent_tasks|agent_turns)"/.test(sql))).toBe(false)
  })
})
