import { OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, schemaVersion } from "@jobcopilot/agent-protocol"
import { projectCompletedAnswerEvidence, projectFinalAnswerText, redactFinalAnswerText } from "@/lib/agent/session/final-answer-evidence-projection"
import { projectFinalSummary } from "@/lib/agent/session/final-summary-projection"
import { projectFinalAnswerTaskGraphSourceContent } from "@/lib/agent/session/final-task-graph-source-detail"
import { projectLegacySubAgentTask } from "@/lib/agent/session/subagent-task-compat"
import { redactTaskGraphTimelineContent } from "@/lib/task-graph-repair-display"
import { publicToolCallIdOrNull, publicToolItemId } from "@/lib/agent/session/public-tool-identity"
import { toIso, type CursorRow } from "./query-helpers"
import { projectTaskEvidencePreview } from "./task-evidence-preview"
import { parseSelectedJobBatchTurnIdentity, projectSelectedJobId } from "@/lib/agent/session/selected-job-batch-turn-identity"
const SENSITIVE_KEY = /(api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|cookie|password|secret|private[_-]?key|credential|token|answer|(?:full[_-]?)?resume(?:[_-]?(text|content|data))?|cv(?:[_-]?(text|content|data))?|raw[_-]?(content|text))/i
function redactString(value: string): string { return redactFinalAnswerText(value) }
function redactValue(value: unknown, key: string | null = null, depth = 0): unknown {
  if (key && SENSITIVE_KEY.test(key)) return "[REDACTED]"
  if (typeof value === "string") return redactString(value)
  if (value === null || typeof value === "number" || typeof value === "boolean") return value
  if (depth >= 6) return "[REDACTED]"
  if (Array.isArray(value)) return value.map((entry) => redactValue(entry, null, depth + 1))
  if (typeof value !== "object") return "[REDACTED]"
  return Object.fromEntries(Object.entries(value).map(([entryKey, entryValue]) => [entryKey, redactValue(entryValue, entryKey, depth + 1)]))
}
function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
}
function displayText(value: unknown): string {
  const row = record(value)
  if (typeof row.text === "string") return redactString(row.text)
  if (typeof row.body === "string") return redactString(row.body)
  return ""
}
function displayParts(value: unknown): unknown[] {
  const parts = record(value).parts
  if (!Array.isArray(parts)) return []
  return parts.reduce<unknown[]>((result, part) => {
    const item = record(part)
    if (item.type === "text" && typeof item.text === "string") {
      result.push({ type: "text", text: redactString(item.text) })
    } else if (item.type === "attachment_ref") {
      result.push({
        type: "attachment_ref",
        mediaType: typeof item.mediaType === "string" ? redactString(item.mediaType) : "application/octet-stream",
        ...(typeof item.filename === "string" ? { filename: redactString(item.filename) } : {}),
      })
    }
    return result
  }, [])
}
export interface ItemQueryRow extends CursorRow {
  sessionId: string
  turnId: string
  stepId: string | null
  taskId: string | null
  type: string
  status: string
  phase: string | null
  revision: number
  content: unknown
  startedAt: Date | null
  completedAt: Date | null
  updatedAt: Date
}
export function itemDto(row: ItemQueryRow) {
  const raw = record(row.content)
  let content: unknown
  if (row.type === "user_message") content = { parts: displayParts(row.content) }
  else if (row.type === "agent_message") {
    const summary = projectFinalSummary(row.type, row.phase, row.status, row.content)
    const answerEvidence = projectCompletedAnswerEvidence(row.content, row.phase, row.status)
    const answerText = projectFinalAnswerText(row.content, { answerEvidence }) ?? displayText(row.content)
    content = projectFinalAnswerTaskGraphSourceContent(row.id, row.phase, row.status, answerText, summary, answerEvidence, raw)
  }
  else if (row.type === "approval_request") content = {
    waitKind: "approval",
    approvalId: typeof raw.approvalId === "string" ? raw.approvalId : null,
    toolCallId: publicToolCallIdOrNull(row.sessionId, row.turnId, raw.toolCallId),
    action: typeof raw.action === "string" ? redactString(raw.action) : null,
    title: typeof raw.title === "string" ? redactString(raw.title) : "Approval required",
    body: typeof raw.body === "string" ? redactString(raw.body) : "",
    impact: raw.impact === undefined || raw.impact === null ? null : redactValue(raw.impact),
    expiresAt: typeof raw.expiresAt === "string" ? raw.expiresAt : null,
    decision: typeof raw.decision === "string" ? raw.decision : null,
    pending: row.status === "started",
  }
  else if (row.type === "question") content = {
    waitKind: "question",
    questionId: typeof raw.questionId === "string" ? raw.questionId : null,
    toolCallId: publicToolCallIdOrNull(row.sessionId, row.turnId, raw.toolCallId),
    stage: typeof raw.stage === "string" ? redactString(raw.stage) : null,
    question: typeof raw.question === "string" ? redactString(raw.question) : "",
    options: redactValue(raw.options),
    answerAvailable: raw.answerAvailable === true || row.status === "completed",
    pending: row.status === "started",
  }
  else if (row.type === "tool_call") content = {
    toolCallId: publicToolCallIdOrNull(row.sessionId, row.turnId, raw.toolCallId),
    toolName: typeof raw.toolName === "string" ? raw.toolName : null,
    inputAvailable: true,
  }
  else if (row.type === "tool_result") content = {
    toolCallId: publicToolCallIdOrNull(row.sessionId, row.turnId, raw.toolCallId),
    errorCode: typeof raw.errorCode === "string" ? raw.errorCode : null,
    outputAvailable: true,
  }
  else content = redactTaskGraphTimelineContent(row.type, row.content, redactValue)
  return {
    schemaVersion,
    id: row.type === "tool_call" || row.type === "tool_result"
      ? publicToolItemId(row.sessionId, row.turnId, row.id)
      : row.id,
    sessionId: row.sessionId,
    turnId: row.turnId,
    stepId: row.stepId,
    taskId: row.taskId,
    type: row.type,
    status: row.status,
    phase: row.phase,
    revision: row.revision,
    content,
    startedAt: toIso(row.startedAt),
    completedAt: toIso(row.completedAt),
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
  }
}
export interface TurnQueryRow extends CursorRow {
  id: string
  sessionId: string
  source: string
  executionMode?: string | null
  status: string
  revision: number
  input: unknown
  createdAt: Date
  updatedAt: Date
  completedAt: Date | null
  steps: Array<{ id: string }>
  items: Array<{ id: string }>
}

function sourceRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  try {
    const proto = Object.getPrototypeOf(value), descriptors = Object.getOwnPropertyDescriptors(value)
    return (proto === Object.prototype || proto === null) && Reflect.ownKeys(value).every(key => typeof key === "string" && descriptors[key]?.enumerable && "value" in descriptors[key]!) ? value as Record<string, unknown> : null
  } catch { return null }
}

function reviewedSource(value: unknown): boolean {
  const input = sourceRecord(value), selected = sourceRecord(input?.selectedJobPreparation), intent = sourceRecord(input?.intent)
  const identity = (v: unknown) => boundedIdentifier(v) && !/[\u0000-\u001f\u007f]/.test(v)
  return !!input && !!selected && Object.keys(selected).join(",") === "jobId" && identity(selected.jobId) && identity(input.clientMessageId)
    && typeof input.goal === "string" && Array.isArray(input.content) && (Object.keys(input).sort().join(",") === "clientMessageId,content,goal,selectedJobPreparation"
      || Object.keys(input).sort().join(",") === "clientMessageId,content,goal,intent,selectedJobPreparation" && !!intent && Object.keys(intent).sort().join(",") === "kind,version" && intent.kind === OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT.kind && intent.version === OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT.version)
}
export function turnDto(row: TurnQueryRow) {
  const input = record(row.input)
  const selectedJobId = projectSelectedJobId(input.selectedJobPreparation)
  const selectedJobBatchPreparation = row.source === "user" && row.executionMode === "canonical_task_graph"
    && parseSelectedJobBatchTurnIdentity(row.input) ? true : undefined
  return {
    schemaVersion,
    id: row.id,
    sessionId: row.sessionId,
    source: row.source,
    goal: typeof input.goal === "string" ? redactString(input.goal) : "Process agent task",
    ...(selectedJobId ? { selectedJobId } : {}), ...(selectedJobBatchPreparation ? { selectedJobBatchPreparation } : {}),
    ...(row.source === "user" && row.status === "completed" && row.executionMode === "canonical_task_graph" && reviewedSource(row.input) ? { reviewedApplicationSource: true as const } : {}),
    status: row.status,
    revision: row.revision,
    activeStepId: row.steps[0]?.id ?? null,
    finalItemId: row.items[0]?.id ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    completedAt: toIso(row.completedAt),
  }
}
export interface TaskQueryRow extends CursorRow {
  id: string
  sessionId: string
  turnId: string | null
  rootTaskId: string | null
  parentTaskId: string | null
  path: string
  role: string
  taskType: string
  status: string
  goal: string
  confidence: number | null
  attemptCount?: number | null
  failureReason: string | null
  result: unknown | null
  createdAt: Date
  updatedAt: Date
}
export interface SafeArtifactRef {
  readonly artifactId: string
  readonly version: number
  readonly contentHash: string
  readonly sourceDigest: string
}
function projectArtifactRef(value: unknown, role: string, taskType: string, status: string): SafeArtifactRef | null {
  if (status !== "completed"
    || (role === "writer" && taskType !== "cover_letter_draft")
    || (role === "reviewer" && taskType !== "cover_letter_review")
    || (role !== "writer" && role !== "reviewer")) return null
  const result = record(value)
  // Current child results persist a completed-result envelope whose role-specific
  // receipt lives under structuredResult. Keep accepting the earlier flat shape
  // for sessions written before that envelope was introduced.
  const structured = record(result.structuredResult)
  if (Object.hasOwn(result, "structuredResult")) {
    if (result.status !== "completed" || structured.role !== role || structured.status !== "completed") return null
  } else if (result.status !== undefined && result.status !== "completed") return null
  const ref = record(structured.artifactRef ?? result.artifactRef)
  if (Object.keys(ref).sort().join(",") !== "artifactId,contentHash,sourceDigest,version"
    || !boundedIdentifier(ref.artifactId) || !Number.isSafeInteger(ref.version) || Number(ref.version) < 1
    || !isDigest(ref.contentHash) || !isDigest(ref.sourceDigest)) return null
  return { artifactId: ref.artifactId, version: Number(ref.version), contentHash: ref.contentHash, sourceDigest: ref.sourceDigest }
}
function boundedIdentifier(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && value.trim() === value
}
function isDigest(value: unknown): value is string {
  return typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value)
}
export function taskDto(row: TaskQueryRow) {
  const legacy = projectLegacySubAgentTask(row)
  const evidencePreview = projectTaskEvidencePreview(row)
  const artifactRef = projectArtifactRef(row.result, row.role, row.taskType, row.status)
  return {
    schemaVersion,
    id: row.id,
    sessionId: row.sessionId,
    turnId: row.turnId,
    rootTaskId: row.rootTaskId,
    parentTaskId: row.parentTaskId,
    path: row.path,
    role: row.role,
    taskType: row.taskType,
    status: legacy.status,
    goal: redactString(row.goal),
    confidence: row.confidence, attemptCount: Number.isSafeInteger(row.attemptCount) && Number(row.attemptCount) > 0 ? Number(row.attemptCount) : null,
    failureReason: row.failureReason ? redactString(row.failureReason) : null,
    hasResult: row.result !== null,
    ...(artifactRef ? { artifactRef } : {}),
    ...(evidencePreview ? { structuredEvidencePreview: evidencePreview } : {}),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }
}
