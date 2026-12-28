import { afterEach, describe, expect, it, vi } from "vitest"
import { SELECTED_JOB_BATCH_PREPARATION_INTENT, VERIFIED_SHORTLIST_SELECTION_SCHEMA } from "@jobcopilot/agent-protocol"
import { projectFinalAnswerContent } from "@/lib/agent/session/final-answer-evidence-projection"
import { canonicalTaskGraphSourceKey } from "@/lib/agent/session/final-task-graph-source-detail"
import { TASK_GRAPH_SOURCES_SCHEMA_VERSION } from "@/lib/agent/session/final-task-graph-source-manifest"
import { publicToolCallId, publicToolItemId } from "@/lib/agent/session/public-tool-identity"

import { itemDto, taskDto, turnDto } from "./query-dto"

const date = new Date("2026-08-31T00:00:00Z")

afterEach(() => vi.unstubAllEnvs())

describe("agent query DTO redaction", () => {
  it("projects a safe positive task attempt count without exposing lease metadata", () => {
    const row = {
      id: "child-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1", path: "/root/child",
      role: "researcher", taskType: "research", status: "running", goal: "Research roles", confidence: null, attemptCount: 2,
      failureReason: null, result: null, leaseOwner: "worker-secret", createdAt: date, updatedAt: date,
    }
    const dto = taskDto(row)
    expect(dto).toMatchObject({ id: "child-1", attemptCount: 2 })
    expect(dto).not.toHaveProperty("leaseOwner")
    expect(JSON.stringify(dto)).not.toContain("worker-secret")
    expect(taskDto({ ...row, attemptCount: 0 }).attemptCount).toBeNull()
  })

  it("projects only referenced, redacted Scout evidence from an exact completed result envelope", () => {
    const result = {
      status: "completed", stepCount: 2, toolCallCount: 1, finalItemId: "final-item",
      finalText: "RAW_FINAL_TEXT https://private.example/apply?email=a@example.test",
      structuredResult: {
        schemaVersion: "agent-harness.v2.subagent.result", role: "scout", status: "completed",
        summary: "Found 1 role for Steven Du. Contact: alex@example.test, +1 (415) 555-0133.",
        candidates: Array.from({ length: 6 }, (_, index) => {
          const jobId = `job-${index + 1}`
          return { jobId, source: "greenhouse", url: "https://private.example/apply?token=raw", evidenceIds: [`job-evidence-${index + 1}`, ...(index === 0 ? ["source-evidence"] : [])] }
        }),
        evidence: [
          { id: "job-evidence-1", kind: "job", ref: "job-1", source: "greenhouse" },
          { id: "source-evidence", kind: "source", ref: "jobs.search:run-1", source: "jobs.search" },
          ...Array.from({ length: 5 }, (_, index) => ({ id: `job-evidence-${index + 2}`, kind: "job", ref: `job-${index + 2}`, source: "greenhouse" })),
          { id: "unreferenced", kind: "source", ref: "unreferenced-secret", source: "private-source" },
        ],
      },
    }
    const dto = taskDto({
      id: "task-scout", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: null, path: "/root/scout",
      role: "scout", taskType: "scout", status: "completed", goal: "Find roles", confidence: null, failureReason: null,
      result, createdAt: date, updatedAt: date,
    })

    expect(dto.structuredEvidencePreview).toEqual({
      role: "scout", summary: "Scout completed: 6 candidates; 7 linked evidence items.", itemCount: 6,
      evidence: [
        { kind: "job", source: "greenhouse", reference: null },
        { kind: "source", source: "jobs.search", reference: null },
        { kind: "job", source: "greenhouse", reference: null },
        { kind: "job", source: "greenhouse", reference: null },
        { kind: "job", source: "greenhouse", reference: null },
      ],
    })
    expect(JSON.stringify(dto)).not.toContain("RAW_FINAL_TEXT")
    expect(JSON.stringify(dto)).not.toContain("private.example")
    expect(JSON.stringify(dto)).not.toContain("unreferenced-secret")
    expect(JSON.stringify(dto)).not.toContain("job-5")
    expect(JSON.stringify(dto)).not.toContain("job-6")
    expect(JSON.stringify(dto)).not.toContain("jobs.search:run-1")
    expect(JSON.stringify(dto)).not.toContain("alex@example.test")
    expect(JSON.stringify(dto)).not.toContain("415")
    expect(JSON.stringify(dto)).not.toContain("Steven Du")
  })

  it("validates the Analyst schema against the task role before projecting its finding evidence", () => {
    const dto = taskDto({
      id: "task-analyst", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: null, path: "/root/analyst",
      role: "analyst", taskType: "analyst", status: "completed", goal: "Score roles", confidence: null, failureReason: null,
      result: {
        status: "completed", stepCount: 2, toolCallCount: 1, finalItemId: "final-item", finalText: "PRIVATE_ANALYST_TEXT",
        structuredResult: {
          schemaVersion: "agent-harness.v2.subagent.result", role: "analyst", status: "partial", summary: "Scored one public job.",
          findings: [{ jobId: "job-42", score: 8, evidenceIds: ["job-evidence"] }],
          evidence: [{ id: "job-evidence", kind: "job", ref: "job-42", source: "greenhouse" }],
        },
      },
      createdAt: date, updatedAt: date,
    })
    expect(dto.structuredEvidencePreview).toEqual({
      role: "analyst", summary: "Analyst partially completed: 1 finding; 1 linked evidence item.", itemCount: 1,
      evidence: [{ kind: "job", source: "greenhouse", reference: null }],
    })
    expect(JSON.stringify(dto)).not.toContain("PRIVATE_ANALYST_TEXT")
  })

  it("fails closed for incomplete, wrong-role, malformed, and oversized structured results", () => {
    const valid = {
      status: "completed", stepCount: 1, toolCallCount: 0, finalItemId: null, finalText: "private",
      structuredResult: {
        schemaVersion: "agent-harness.v2.subagent.result", role: "scout", status: "completed", summary: "Safe summary",
        candidates: [{ jobId: "job-42", source: "greenhouse", url: null, evidenceIds: ["job-evidence"] }],
        evidence: [{ id: "job-evidence", kind: "job", ref: "job-42", source: "greenhouse" }],
      },
    }
    const row = (result: unknown, role = "scout", status = "completed") => taskDto({
      id: "task-scout", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: null, path: "/root/scout",
      role, taskType: "scout", status, goal: "Find roles", confidence: null, failureReason: null, result,
      createdAt: date, updatedAt: date,
    })

    expect(row(valid, "analyst")).not.toHaveProperty("structuredEvidencePreview")
    expect(row({ ...valid, status: "failed" })).not.toHaveProperty("structuredEvidencePreview")
    expect(row({ ...valid, extra: "lease metadata" })).not.toHaveProperty("structuredEvidencePreview")
    expect(row({ ...valid, structuredResult: { ...valid.structuredResult, schemaVersion: "unknown" } })).not.toHaveProperty("structuredEvidencePreview")
    expect(row({ ...valid, structuredResult: { ...valid.structuredResult, summary: "x".repeat(8_193) } })).not.toHaveProperty("structuredEvidencePreview")
    expect(row(valid, "scout", "running")).not.toHaveProperty("structuredEvidencePreview")
  })

  it("redacts sensitive item content while preserving display-safe milestones", () => {
    const dto = itemDto({
      id: "item_1", sessionId: "session_1", turnId: "turn_1", stepId: null, taskId: null,
      type: "artifact", status: "completed", phase: "commentary", revision: 1,
      content: { title: "Resume ready", body: "Bearer super-secret-token", data: { apiKey: "secret", resume: "full CV", resumeText: "full CV" } },
      startedAt: null, completedAt: date, createdAt: date, updatedAt: date,
    })
    expect(dto.content).toEqual({ title: "Resume ready", body: "Bearer [REDACTED]", data: { apiKey: "[REDACTED]", resume: "[REDACTED]", resumeText: "[REDACTED]" } })
  })

  it("normalizes task graph timeline content through the strict public snapshot projection", () => {
    const verification = {
      schemaVersion: "agent-harness.v2.task-graph-verification.v1", role: "scout",
      criteria: [{ id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 1 } }],
    }
    const graph = {
      schemaVersion: "agent-harness.v2.task-graph",
      nodes: [
        { key: "target", templateId: "scout", goal: "Find roles", successCriteria: ["Collect evidence"], dependsOn: [], depth: 1, taskId: "private-target-task", verification, verificationDisposition: "typed" },
        { key: "repair", templateId: "scout", goal: "Repair the evidence", successCriteria: ["Collect evidence"], dependsOn: ["target"], depth: 2, taskId: "private-repair-task", verification, verificationDisposition: "typed",
          repairOf: { graphRootTaskId: "private-root", nodeKey: "target", taskId: "private-target-task", criterionIds: ["candidate-count"] } },
      ],
    }
    const dto = itemDto({
      id: "graph_item", sessionId: "session_1", turnId: "turn_1", stepId: null, taskId: "private-root",
      type: "task_graph", status: "completed", phase: "commentary", revision: 4, content: graph,
      startedAt: null, completedAt: date, createdAt: date, updatedAt: date,
    })

    expect(dto.content).toEqual({
      schemaVersion: "agent-harness.v2.task-graph",
      nodes: [
        { key: "target", templateId: "scout", goal: "Find roles", successCriteria: ["Collect evidence"], dependsOn: [], depth: 1, taskId: "private-target-task" },
        { key: "repair", templateId: "scout", goal: "Repair the evidence", successCriteria: ["Collect evidence"], dependsOn: ["target"], depth: 2, taskId: "private-repair-task" },
      ],
    })
    for (const secret of ["repairOf", "graphRootTaskId", "verification", "verificationDisposition", "candidate-count", "taskGraphVerificationReport", "taskGraphRepairReceipt"]) {
      expect(JSON.stringify(dto.content)).not.toContain(secret)
    }
    expect(dto).toMatchObject({ id: "graph_item", sessionId: "session_1", turnId: "turn_1", taskId: "private-root", type: "task_graph", revision: 4 })

    const legacy = itemDto({
      id: "legacy_graph", sessionId: "session_1", turnId: "turn_1", stepId: null, taskId: "legacy-root",
      type: "task_graph", status: "completed", phase: "commentary", revision: 1,
      content: { schemaVersion: "agent-harness.v2.task-graph", nodes: [
        { key: "legacy", templateId: "scout", goal: "Find roles", successCriteria: ["Collect evidence"], dependsOn: [], depth: 1, taskId: "legacy-child" },
      ] },
      startedAt: null, completedAt: date, createdAt: date, updatedAt: date,
    })
    expect(legacy.content).toEqual({
      schemaVersion: "agent-harness.v2.task-graph",
      nodes: [{ key: "legacy", templateId: "scout", goal: "Find roles", successCriteria: ["Collect evidence"], dependsOn: [], depth: 1, taskId: "legacy-child" }],
    })
  })

  it("fails closed for malformed task graph metadata without returning raw content", () => {
    const dto = itemDto({
      id: "graph_bad", sessionId: "session_1", turnId: "turn_1", stepId: null, taskId: "root_1",
      type: "task_graph", status: "completed", phase: "commentary", revision: 4,
      content: {
        schemaVersion: "agent-harness.v2.task-graph",
        nodes: [{ key: "node", templateId: "scout", goal: "Find roles", successCriteria: ["Collect evidence"], dependsOn: [], depth: 1, taskId: "child_1",
          verificationDisposition: "typed", verification: { schemaVersion: "agent-harness.v2.task-graph-verification.v1", role: "scout", criteria: [{ id: "candidate-count", check: { kind: "candidate_count_gte", minimum: 1 } }] },
          taskGraphVerificationReport: { evidenceDigest: "PRIVATE_REPORT_DIGEST" }, taskGraphRepairReceipt: { evidenceDigest: "PRIVATE_RECEIPT_DIGEST" } }],
      },
      startedAt: null, completedAt: date, createdAt: date, updatedAt: date,
    })

    expect(dto.content).toBeNull()
    const serialized = JSON.stringify(dto)
    for (const secret of ["PRIVATE_REPORT_DIGEST", "PRIVATE_RECEIPT_DIGEST", "taskGraphVerificationReport", "taskGraphRepairReceipt"]) {
      expect(serialized).not.toContain(secret)
    }
  })

  it('projects a marked wave as only its bounded progress hint', () => {
    const source = (role: 'scout' | 'analyst', key: string, taskId: string, dependsOn: string[]) => ({
      key, taskId, templateId: role, goal: 'PRIVATE_SOURCE_GOAL', successCriteria: ['PRIVATE_SOURCE_CRITERION'], dependsOn,
      depth: role === 'scout' ? 1 : 2, verificationDisposition: 'typed',
      verification: { schemaVersion: 'agent-harness.v2.task-graph-verification.v1', role,
        criteria: [{ id: role === 'scout' ? 'candidate-count' : 'finding-count',
          check: { kind: role === 'scout' ? 'candidate_count_gte' : 'finding_count_gte', minimum: 1 } }] },
    })
    const snapshot = { schemaVersion: 'agent-harness.v2.task-graph', nodes: [
      source('scout', 'scout-key', 'scout-private-id', []), source('analyst', 'analyst-key', 'analyst-private-id', ['scout-key']),
      { key: 'writer-key', taskId: 'writer-private-id', templateId: 'cover_letter_writer', goal: 'PRIVATE_DRAFT', successCriteria: ['PRIVATE'], dependsOn: ['analyst-key'], depth: 3, verificationDisposition: 'specialized' },
      { key: 'reviewer-key', taskId: 'reviewer-private-id', templateId: 'cover_letter_reviewer', goal: 'PRIVATE_REVIEW', successCriteria: ['PRIVATE'], dependsOn: ['writer-key'], depth: 4, verificationDisposition: 'specialized' },
    ], objectiveTailor: { schemaVersion: 'agent-harness.v2.objective-tailor-graph.v1', sourceNodeCount: 2, slots: [
      { slotId: 'tailor-1', sourceAnalystNodeKey: 'analyst-key', writerNodeKey: 'writer-key', reviewerNodeKey: 'reviewer-key' },
    ] } }
    const dto = itemDto({ id: 'marked-graph', sessionId: 'session-1', turnId: 'turn-1', stepId: null, taskId: 'root-1', type: 'task_graph',
      status: 'streaming', phase: 'commentary', revision: 4, content: snapshot, startedAt: null, completedAt: null, createdAt: date, updatedAt: date })
    expect(dto.content).toEqual({ objectiveTailorProgressHint: {
      schemaVersion: 'agent-harness.v2.objective-tailor-progress-hint.v1', sourceNodeCount: 2, slotCount: 1,
    } })
    expect(JSON.stringify(dto)).not.toMatch(/PRIVATE_|scout-private-id|analyst-private-id|writer-private-id|reviewer-private-id|jobId|digest/)
  })

  it("projects only a bounded final agent summary beside redacted response text", () => {
    const row = {
      id: "item_final", sessionId: "session_1", turnId: "turn_1", stepId: "step_1", taskId: null,
      type: "agent_message", status: "completed", phase: "final_answer", revision: 2,
      content: { text: "Bearer response-token", final: {
        summary: "Verified facts. alex@example.test +353 871234567. Bearer summary-token; password=private-value", goal: "PRIVATE_GOAL", blocker: "PRIVATE_BLOCKER",
        next: "PRIVATE_NEXT", evidenceRefs: ["PRIVATE_EVIDENCE"], usage: { tokens: 9 },
      } },
      startedAt: null, completedAt: date, createdAt: date, updatedAt: date,
    }
    const dto = itemDto(row)
    expect(dto.content).toEqual({
      text: "Bearer [REDACTED]",
      summary: "Verified facts. [REDACTED_EMAIL] [REDACTED_PHONE]. Bearer [REDACTED]; password=[REDACTED]",
    })
    expect(JSON.stringify(dto)).not.toContain("PRIVATE_GOAL")
    expect(JSON.stringify(dto)).not.toContain("PRIVATE_BLOCKER")
    expect(JSON.stringify(dto)).not.toContain("PRIVATE_NEXT")
    expect(JSON.stringify(dto)).not.toContain("PRIVATE_EVIDENCE")
    expect(JSON.stringify(dto)).not.toContain("alex@example.test")
    expect(JSON.stringify(dto)).not.toContain("871234567")
    expect(JSON.stringify(dto)).not.toContain("private-value")
    expect(JSON.stringify(dto)).not.toContain("tokens\":9")
  })

  it("projects only a validated safe answer evidence manifest from a completed final item", () => {
    const text = "A match. [[source:S1]] Filtered [[source:S2]] Unknown [[source:E-private-key]] malformed [[source:S1]"
    const safeEvidence = {
      schemaVersion: 1,
      sources: [
        { key: "S1", kind: "job", label: "Engineer at Example Co", excerpt: "Dublin role. alex@example.test" },
        { key: "S2", kind: "job", label: "Private listing", excerpt: "https://private.example/job" },
      ],
    }
    const dto = itemDto({
      id: "item_final", sessionId: "session_1", turnId: "turn_1", stepId: "step_1", taskId: null,
      type: "agent_message", status: "completed", phase: "final_answer", revision: 2,
      content: {
        text,
        final: {
          response: text, summary: "Good fit.", answerEvidence: safeEvidence,
          evidenceRefs: ["PRIVATE_TOOL_CALL_ID"], usage: { tokens: 9 }, goal: "PRIVATE_GOAL",
        },
      },
      startedAt: null, completedAt: date, createdAt: date, updatedAt: date,
    })

    expect(dto.content).toEqual({
      text: "A match. [[source:S1]] Filtered  Unknown  malformed ", summary: "Good fit.",
      answerEvidence: {
        schemaVersion: 1,
        sources: [{ key: "S1", kind: "job", label: "Engineer at Example Co", excerpt: "Dublin role. [REDACTED_EMAIL]" }],
      },
    })
    expect(dto.content).toEqual(projectFinalAnswerContent({
      text,
      final: { response: text, summary: "Good fit.", answerEvidence: safeEvidence },
    }))
    expect(JSON.stringify(dto)).not.toMatch(/PRIVATE_TOOL_CALL_ID|PRIVATE_GOAL|private\.example|alex@example\.test/)
  })

  it("omits answer evidence for invalid manifests and non-final messages", () => {
    const base = {
      id: "item_final", sessionId: "session_1", turnId: "turn_1", stepId: "step_1", taskId: null,
      type: "agent_message", status: "completed", phase: "final_answer", revision: 2,
      content: { text: "Answer", final: { response: "Answer", answerEvidence: { schemaVersion: 1, sources: [{ key: "S1", kind: "job", label: "Job", excerpt: "Safe", sourceId: "PRIVATE_ID" }] } } },
      startedAt: null, completedAt: date, createdAt: date, updatedAt: date,
    }
    expect(itemDto(base).content).toEqual({ text: "Answer" })
    expect(itemDto({ ...base, phase: "commentary" }).content).toEqual({ text: "Answer" })
  })

  it("preserves only a canonical safe TaskGraph sibling on a completed final item", () => {
    const objectiveTailorFinalOutcomes = { schemaVersion: 'agent-harness.v2.objective-tailor-final-outcomes.v1', slots: [
      { ordinal: 1, status: 'ready' }, { ordinal: 2, status: 'needs_revision' },
    ] }
    const source = {
      sourceKey: canonicalTaskGraphSourceKey("item_final", 3, 0), nodeIndex: 0,
      role: "scout", taskStatus: "completed", resultState: "missing",
    }
    const manifest = { schemaVersion: TASK_GRAPH_SOURCES_SCHEMA_VERSION, graphRevision: 3, sources: [source] }
    const base = {
      id: "item_final", sessionId: "session_1", turnId: "turn_1", stepId: "step_1", taskId: null,
      type: "agent_message", status: "completed", phase: "final_answer", revision: 2,
      content: { text: "Answer stays intact.", final: { response: "Answer stays intact." }, taskGraphSources: manifest,
        objectiveTailorFinalOutcomes,
        privateFinalField: "PRIVATE_RAW_RESULT" },
      startedAt: null, completedAt: date, createdAt: date, updatedAt: date,
    }
    const projected = itemDto(base).content as Record<string, unknown>
    expect(projected).toEqual({ text: "Answer stays intact.", taskGraphSources: manifest, objectiveTailorFinalOutcomes })
    expect(JSON.stringify(projected)).not.toMatch(/taskId|graphItemId|sessionId|userId|jobId|artifactId|PRIVATE_RAW_RESULT/)
    expect(itemDto({ ...base, status: "running" }).content).toEqual({ text: "Answer stays intact." })
    expect(itemDto({ ...base, content: { ...base.content, objectiveTailorFinalOutcomes: { ...objectiveTailorFinalOutcomes, privateId: "PRIVATE" } } }).content)
      .toEqual({ text: "Answer stays intact.", taskGraphSources: manifest })
    expect(itemDto({ ...base, content: { ...base.content, taskGraphSources: { ...manifest, taskId: "PRIVATE_TASK" } } }).content)
      .toEqual({ text: "Answer stays intact.", objectiveTailorFinalOutcomes })
    expect(itemDto({ ...base, content: { ...base.content, taskGraphSources: { ...manifest, sources: [{ ...source, sourceKey: "src_" + "A".repeat(43) }] } } }).content)
      .toEqual({ text: "Answer stays intact.", objectiveTailorFinalOutcomes })
  })

  it("preserves legacy markers without an evidence field and strips markers when all evidence is rejected", () => {
    const legacyText = "Saved answer [[source:E-old-key]] and [[source:S9]]."
    const base = {
      id: "item_final", sessionId: "session_1", turnId: "turn_1", stepId: "step_1", taskId: null,
      type: "agent_message", status: "completed", phase: "final_answer", revision: 2,
      startedAt: null, completedAt: date, createdAt: date, updatedAt: date,
    }
    const legacy = itemDto({
      ...base, content: { text: legacyText, final: { response: legacyText, summary: "Old summary" } },
    })
    const rejectedText = "Keep prose [[source:S1]] and [[source:E-private-key]]."
    const rejected = itemDto({
      ...base,
      content: {
        text: rejectedText,
        final: {
          response: rejectedText,
          answerEvidence: {
            schemaVersion: 1, sources: [{ key: "S1", kind: "job", label: "Private", excerpt: "https://private.example/job" }],
          },
        },
      },
    })

    expect(legacy.content).toEqual({ text: legacyText, summary: "Old summary" })
    expect(rejected.content).toEqual({ text: "Keep prose  and ." })
    expect(JSON.stringify(rejected.content)).not.toContain("E-private-key")
  })

  it("leaves ordinary final answer prose unchanged by evidence projection", () => {
    const text = "Role job-123; contact alex@example.test; see https://jobs.example.test/opening"
    const dto = itemDto({
      id: "item_final", sessionId: "session_1", turnId: "turn_1", stepId: "step_1", taskId: null,
      type: "agent_message", status: "completed", phase: "final_answer", revision: 2,
      content: {
        text,
        final: {
          response: text,
          answerEvidence: { schemaVersion: 1, sources: [{ key: "S1", kind: "job", label: "Engineer role", excerpt: "Dublin role" }] },
        },
      },
      startedAt: null, completedAt: date, createdAt: date, updatedAt: date,
    })
    expect(dto.content).toMatchObject({ text })
  })

  it("shows safe discovery-memory overflow recovery text without private snapshot values", () => {
    const recovery = "Some saved discovery preferences exceed the memory limit. Narrow your preferences and start a new search."
    const dto = itemDto({
      id: "item_overflow", sessionId: "session_1", turnId: "turn_1", stepId: "step_1", taskId: null,
      type: "agent_message", status: "completed", phase: "final_answer", revision: 1,
      content: { text: recovery, final: {
        summary: recovery, goal: "PRIVATE_DISCOVERY_GOAL", blocker: "discovery_memory_overflow",
        next: "PRIVATE_DISCOVERY_NEXT", factValue: "PRIVATE_DISCOVERY_FACT_VALUE",
      } },
      startedAt: null, completedAt: date, createdAt: date, updatedAt: date,
    })

    expect(dto.content).toEqual({ text: recovery, summary: recovery })
    const serialized = JSON.stringify(dto)
    for (const secret of ["PRIVATE_DISCOVERY_GOAL", "PRIVATE_DISCOVERY_NEXT", "PRIVATE_DISCOVERY_FACT_VALUE", "discovery_memory_overflow"]) {
      expect(serialized).not.toContain(secret)
    }
  })

  it("omits summary for malformed, oversized, non-final, and non-message items", () => {
    const base = {
      id: "item_final", sessionId: "session_1", turnId: "turn_1", stepId: null, taskId: null,
      type: "agent_message", status: "completed", phase: "final_answer", revision: 1,
      content: { text: "unchanged response", final: { summary: "Valid summary" } },
      startedAt: null, completedAt: date, createdAt: date, updatedAt: date,
    }
    const invalidRows = [
      { ...base, phase: "commentary" },
      { ...base, status: "running" },
      { ...base, content: { ...base.content, final: { summary: 5 } } },
      { ...base, content: { ...base.content, final: { summary: "x".repeat(1_001) } } },
      { ...base, content: { text: "unchanged response", final: null, summary: "PRIVATE_FALLBACK" } },
      { ...base, type: "tool_call" },
    ]
    for (const row of invalidRows) {
      const dto = itemDto(row)
      expect(dto.content).not.toHaveProperty("summary")
      expect(JSON.stringify(dto)).not.toContain("PRIVATE_FALLBACK")
    }
  })

  it("projects only a strictly validated selected saved-job ID from Turn input", () => {
    const row = {
      id: "turn_1", sessionId: "session_1", source: "user", status: "completed", revision: 2,
      input: { goal: "Prepare a saved job", content: [{ type: "text", text: "private prompt" }], clientMessageId: "message_1" },
      steps: [{ id: "step_1" }], items: [{ id: "item_final" }],
      createdAt: date, updatedAt: date, completedAt: null,
    }
    const dto = turnDto({ ...row, input: { ...row.input, selectedJobPreparation: { jobId: "job_1" } } })
    expect(dto.selectedJobId).toBe("job_1")
    expect(dto).not.toHaveProperty("input")
    expect(JSON.stringify(dto)).not.toContain("private prompt")

    const invalidSelections: unknown[] = [
      null,
      "job_1",
      { jobId: " job_1 " },
      { jobId: "j".repeat(257) },
      { jobId: "job_1", company: "Private employer context" },
      { jobId: "job_1", answer: "private answer" },
    ]
    for (const selectedJobPreparation of invalidSelections) {
      const invalid = turnDto({ ...row, input: { ...row.input, selectedJobPreparation } })
      expect(invalid).not.toHaveProperty("selectedJobId")
      expect(JSON.stringify(invalid)).not.toContain("private employer context")
      expect(JSON.stringify(invalid)).not.toContain("private answer")
    }
  })

  it("projects only a literal marker for the exact user-owned canonical batch Turn", () => {
    const goal = "Prepare draft materials for the selected Jobs from the verified shortlist. Do not submit applications."
    const input = {
      clientMessageId: "message_1", goal, content: [{ type: "text", text: goal }],
      intent: SELECTED_JOB_BATCH_PREPARATION_INTENT,
      verifiedShortlistSelection: {
        schemaVersion: VERIFIED_SHORTLIST_SELECTION_SCHEMA,
        source: { sessionId: "private-source-session", sourceTurnId: "private-source-turn", rootTaskId: "private-root",
          graphItemId: "private-graph", graphRevision: 4 },
        selectedJobIds: ["private-job-1", "private-job-2"],
      },
    }
    const base = {
      id: "turn_1", sessionId: "session_1", source: "user", executionMode: "canonical_task_graph", status: "completed", revision: 2,
      input, steps: [{ id: "step_1" }], items: [{ id: "item_final" }],
      createdAt: date, updatedAt: date, completedAt: null,
    }
    const dto = turnDto(base)
    expect(dto.selectedJobBatchPreparation).toBe(true)
    expect(dto).not.toHaveProperty("verifiedShortlistSelection")
    for (const privateValue of ["private-source-session", "private-source-turn", "private-root", "private-graph", "private-job-1"]) {
      expect(JSON.stringify(dto)).not.toContain(privateValue)
    }

    const denied = [
      { ...base, source: "automation" },
      { ...base, executionMode: "legacy" },
      { ...base, input: { ...input, intent: { ...input.intent, extra: true } } },
      { ...base, input: { ...input, verifiedShortlistSelection: { ...input.verifiedShortlistSelection, extra: true } } },
    ]
    for (const row of denied) expect(turnDto(row)).not.toHaveProperty("selectedJobBatchPreparation")
  })

  it("projects only a server-verified unknown result marker on a completed failed Turn", () => {
    const row = {
      id: "turn_unknown", sessionId: "session_1", source: "user", status: "failed", revision: 3,
      input: { goal: "Objective" }, steps: [], items: [], createdAt: date, updatedAt: date, completedAt: date,
      providerResultUnknown: true,
    }
    const dto = turnDto(row)
    expect(dto.providerResultUnknown).toBe(true)
    expect(dto).not.toHaveProperty("errorCode")
    expect(dto).not.toHaveProperty("failureReason")

    for (const invalid of [
      { ...row, status: "in_progress" },
      { ...row, status: "completed" },
      { ...row, completedAt: null },
      { ...row, providerResultUnknown: false },
      { ...row, providerResultUnknown: "true" as unknown as boolean },
    ]) expect(turnDto(invalid)).not.toHaveProperty("providerResultUnknown")
  })

  it("does not expose turn input, task result, or tool arguments", () => {
    expect(turnDto({
      id: "turn_1", sessionId: "session_1", source: "user", status: "completed", revision: 2,
      input: { goal: "Find Dublin jobs", content: [{ type: "text", text: "private" }], retryLineage: {
        schemaVersion: "agent-harness.v2.retry-lineage.v1", predecessorTurnId: "private-source-turn",
        acceptedInputId: "private-accepted-input", acceptedSequence: "18",
      } },
      steps: [{ id: "step_1" }], items: [{ id: "item_final" }],
      createdAt: date, updatedAt: new Date("2026-08-31T00:01:00Z"), completedAt: null,
    })).not.toHaveProperty("input")
    expect(JSON.stringify(turnDto({
      id: "turn_1", sessionId: "session_1", source: "user", status: "completed", revision: 2,
      input: { goal: "Find Dublin jobs", content: [{ type: "text", text: "private" }], retryLineage: {
        schemaVersion: "agent-harness.v2.retry-lineage.v1", predecessorTurnId: "private-source-turn",
        acceptedInputId: "private-accepted-input", acceptedSequence: "18",
      } },
      steps: [{ id: "step_1" }], items: [{ id: "item_final" }],
      createdAt: date, updatedAt: new Date("2026-08-31T00:01:00Z"), completedAt: null,
    }))).not.toContain("private-source-turn")
    expect(taskDto({
      id: "task_1", sessionId: "session_1", turnId: "turn_1", rootTaskId: "task_1", parentTaskId: null, path: "/task_1",
      role: "scout", taskType: "jobs", status: "passed", goal: "Find jobs",
      confidence: 0.9, failureReason: null, result: { resumeText: "private" }, createdAt: date, updatedAt: date,
    })).toMatchObject({ hasResult: true, turnId: "turn_1", rootTaskId: "task_1", parentTaskId: null, path: "/task_1" })
    expect(taskDto({
      id: "task_child", sessionId: "session_1", turnId: "turn_1", rootTaskId: "task_1", parentTaskId: "task_1", path: "/task_1/task_child",
      role: "worker", taskType: "search", status: "running", goal: "Search jobs",
      confidence: null, failureReason: null, result: null, createdAt: date, updatedAt: date,
    })).toEqual(expect.objectContaining({ turnId: "turn_1", parentTaskId: "task_1" }))
    expect(taskDto({
      id: "task_cross", sessionId: "session_2", turnId: "turn_other", rootTaskId: "task_cross", parentTaskId: null, path: "/task_cross",
      role: "worker", taskType: "search", status: "queued", goal: "Other session", confidence: null,
      failureReason: null, result: null, createdAt: date, updatedAt: date,
    })).not.toHaveProperty("result")
    expect(itemDto({
      id: "tool_1", sessionId: "session_1", turnId: "turn_1", stepId: null, taskId: null, type: "tool_call", status: "completed", phase: "commentary", revision: 0,
      content: { toolCallId: "call_1", toolName: "jobs.search", input: { apiKey: "private" } }, startedAt: null, completedAt: null, createdAt: date, updatedAt: date,
    }).content).toEqual({ toolCallId: publicToolCallId("session_1", "turn_1", "call_1"), toolName: "jobs.search", inputAvailable: true })
  })

  it("projects the same opaque call identity across tool items while preserving actionable wait IDs", () => {
    vi.stubEnv("AUTH_SECRET", "query-dto-test-secret")
    const providerId = "+353 87 123 4567"
    const callId = "turn:turn_1:item:tool-call:" + providerId + ":attempt-1"
    const resultId = "turn:turn_1:item:tool-result:" + providerId + ":attempt-1"
    const call = itemDto({
      id: callId, sessionId: "session_1", turnId: "turn_1", stepId: "step_1", taskId: null,
      type: "tool_call", status: "completed", phase: null, revision: 1,
      content: { toolCallId: providerId, toolName: "agent.ask_user", input: { private: true } },
      startedAt: date, completedAt: date, createdAt: date, updatedAt: date,
    })
    const result = itemDto({
      id: resultId, sessionId: "session_1", turnId: "turn_1", stepId: "step_1", taskId: null,
      type: "tool_result", status: "completed", phase: null, revision: 1,
      content: { toolCallId: providerId, output: { private: true }, errorCode: null },
      startedAt: date, completedAt: date, createdAt: date, updatedAt: date,
    })
    const question = itemDto({
      id: "question-item", sessionId: "session_1", turnId: "turn_1", stepId: null, taskId: null,
      type: "question", status: "started", phase: "commentary", revision: 0,
      content: { questionId: "question_1", toolCallId: providerId, question: "Confirm?" },
      startedAt: date, completedAt: null, createdAt: date, updatedAt: date,
    })
    const approval = itemDto({
      id: "approval-item", sessionId: "session_1", turnId: "turn_1", stepId: null, taskId: null,
      type: "approval_request", status: "started", phase: "commentary", revision: 0,
      content: { approvalId: "approval_1", toolCallId: providerId, action: "submit_application" },
      startedAt: date, completedAt: null, createdAt: date, updatedAt: date,
    })

    const safeCallId = publicToolCallId("session_1", "turn_1", providerId)
    expect(call.id).toBe(publicToolItemId("session_1", "turn_1", callId))
    expect(result.id).toBe(publicToolItemId("session_1", "turn_1", resultId))
    expect(call.content).toMatchObject({ toolCallId: safeCallId, toolName: "agent.ask_user" })
    expect(result.content).toMatchObject({ toolCallId: safeCallId, outputAvailable: true })
    expect(question.content).toMatchObject({ questionId: "question_1", toolCallId: safeCallId })
    expect(approval.content).toMatchObject({ approvalId: "approval_1", toolCallId: safeCallId })
    expect(JSON.stringify([call, result, question, approval])).not.toContain(providerId)
    expect(itemDto({
      id: "ordinary-item", sessionId: "session_1", turnId: "turn_1", stepId: null, taskId: null,
      type: "agent_message", status: "completed", phase: "final_answer", revision: 1,
      content: { text: "Done" }, startedAt: date, completedAt: date, createdAt: date, updatedAt: date,
    }).id).toBe("ordinary-item")
  })

  it("projects only completed Writer and Reviewer artifact references from persisted results", () => {
    const ref = { artifactId: "draft-1", version: 2, contentHash: `sha256:${"a".repeat(64)}`, sourceDigest: `sha256:${"b".repeat(64)}` }
    const writerRow = {
      id: "writer-1", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1", path: "0",
      role: "writer", taskType: "cover_letter_draft", status: "completed", goal: "Prepare selected job", confidence: 1,
      failureReason: null, result: {
        status: "completed", stepCount: 2, toolCallCount: 1, finalItemId: "writer-final",
        finalText: "{\"schemaVersion\":\"agent-role-result.v1\",\"role\":\"writer\",\"status\":\"completed\"}",
        structuredResult: { schemaVersion: "agent-role-result.v1", role: "writer", status: "completed", artifactRef: ref },
        content: "PRIVATE_DRAFT_BODY",
      }, createdAt: date, updatedAt: date,
    }
    const dto = taskDto(writerRow)
    expect(dto.artifactRef).toEqual(ref)
    expect(JSON.stringify(dto)).not.toContain("PRIVATE_DRAFT_BODY")
    expect(taskDto({
      ...writerRow, id: "reviewer-1", role: "reviewer", taskType: "cover_letter_review",
      result: { ...writerRow.result, structuredResult: { ...writerRow.result.structuredResult, role: "reviewer" } },
    }).artifactRef).toEqual(ref)
    expect(taskDto({ ...writerRow, role: "analyst" })).not.toHaveProperty("artifactRef")
    expect(taskDto({ ...writerRow, taskType: "scout" })).not.toHaveProperty("artifactRef")
    expect(taskDto({ ...writerRow, role: "reviewer", taskType: "scout" })).not.toHaveProperty("artifactRef")
    expect(taskDto({ ...writerRow, status: "running" })).not.toHaveProperty("artifactRef")
    expect(taskDto({ ...writerRow, result: { ...writerRow.result, status: "failed" } })).not.toHaveProperty("artifactRef")
    expect(taskDto({
      ...writerRow,
      result: { ...writerRow.result, structuredResult: { ...writerRow.result.structuredResult, role: "reviewer" } },
    })).not.toHaveProperty("artifactRef")
    expect(taskDto({
      id: "legacy-writer", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1", path: "1",
      role: "writer", taskType: "cover_letter_draft", status: "completed", goal: "Prepare selected job", confidence: 1,
      failureReason: null, result: { artifactRef: ref, content: "PRIVATE_DRAFT_BODY" }, createdAt: date, updatedAt: date,
    }).artifactRef).toEqual(ref)
    expect(taskDto({
      id: "writer-2", sessionId: "session-1", turnId: "turn-1", rootTaskId: "root-1", parentTaskId: "root-1", path: "1",
      role: "writer", taskType: "cover_letter_draft", status: "completed", goal: "Prepare selected job", confidence: 1,
      failureReason: null, result: { artifactRef: { ...ref, userId: "foreign-user" } }, createdAt: date, updatedAt: date,
    })).not.toHaveProperty("artifactRef")
  })

  it("keeps user-visible text and attachment metadata but drops unknown parts", () => {
    expect(itemDto({
      id: "item_2", sessionId: "session_1", turnId: "turn_1", stepId: null, taskId: null, type: "user_message", status: "accepted", phase: "input", revision: 1,
      content: { parts: [
        { type: "text", text: "Bearer user-token" },
        { type: "attachment_ref", mediaType: "application/pdf", filename: "resume.pdf", attachmentId: "private-id" },
        { type: "tool_call", input: { password: "private" } },
      ] }, startedAt: null, completedAt: null, createdAt: date, updatedAt: date,
    }).content).toEqual({ parts: [
      { type: "text", text: "Bearer [REDACTED]" },
      { type: "attachment_ref", mediaType: "application/pdf", filename: "resume.pdf" },
    ] })
  })

  it("projects only the closed server-owned metadata for a task follow-up", () => {
    const row = {
      id: "follow-up-item", sessionId: "session_1", turnId: "turn_1", stepId: null, taskId: "child_1",
      type: "user_message", status: "completed", phase: "commentary", revision: 1,
      content: { clientMessageId: "client_1", parts: [{ type: "text", text: "Use Bearer user-token" }], source: "user",
        delivery: "follow_up", disposition: "queued_follow_up", targetAttemptCount: 2 },
      startedAt: date, completedAt: date, createdAt: date, updatedAt: date,
    }
    expect(itemDto(row).content).toEqual({ parts: [{ type: "text", text: "Use Bearer [REDACTED]" }],
      source: "user", delivery: "follow_up", disposition: "queued_follow_up", targetAttemptCount: 2 })
    expect(JSON.stringify(itemDto(row).content)).not.toContain("client_1")
  })

  it.each([
    ["root message", { taskId: null }],
    ["non-null step binding", { stepId: "step_1" }],
    ["missing client message ID", { content: { parts: [{ type: "text", text: "Follow up" }], source: "user", delivery: "follow_up", disposition: "queued_follow_up", targetAttemptCount: 2 } }],
    ["empty client message ID", { content: { clientMessageId: " ", parts: [{ type: "text", text: "Follow up" }], source: "user", delivery: "follow_up", disposition: "queued_follow_up", targetAttemptCount: 2 } }],
    ["wrong delivery", { content: { ...{ clientMessageId: "client_1", parts: [{ type: "text", text: "Follow up" }], source: "user", delivery: "steer", disposition: "queued_follow_up", targetAttemptCount: 2 } } }],
    ["invalid attempt", { content: { clientMessageId: "client_1", parts: [{ type: "text", text: "Follow up" }], source: "user", delivery: "follow_up", disposition: "queued_follow_up", targetAttemptCount: 0 } }],
    ["unknown stored field", { content: { clientMessageId: "client_1", parts: [{ type: "text", text: "Follow up" }], source: "user", delivery: "follow_up", disposition: "queued_follow_up", targetAttemptCount: 2, private: "secret" } }],
  ] as const)("does not disclose follow-up metadata for %s", (_label, override) => {
    const base = {
      id: "follow-up-item", sessionId: "session_1", turnId: "turn_1", stepId: null, taskId: "child_1",
      type: "user_message", status: "completed", phase: "commentary", revision: 1,
      content: { clientMessageId: "client_1", parts: [{ type: "text", text: "Follow up" }], source: "user",
        delivery: "follow_up", disposition: "queued_follow_up", targetAttemptCount: 2 },
      startedAt: date, completedAt: date, createdAt: date, updatedAt: date,
    }
    const dto = itemDto({ ...base, ...override })
    expect(dto.content).toEqual({ parts: [{ type: "text", text: "Follow up" }] })
  })

  it("projects refreshable waits without returning the private answer or receipt payload", () => {
    const dto = itemDto({
      id: "agent-wait:question:q1", sessionId: "session_1", turnId: "turn_1", stepId: null, taskId: null,
      type: "question", status: "completed", phase: "commentary", revision: 1,
      content: { waitKind: "question", questionId: "q1", toolCallId: "call_1", stage: "profile", question: "Work authorisation?", options: [{ value: "yes", label: "Yes" }], answer: "secret-answer", answerAvailable: true },
      startedAt: date, completedAt: date, createdAt: date, updatedAt: date,
    })
    expect(dto.content).toEqual({
      waitKind: "question", questionId: "q1", toolCallId: publicToolCallId("session_1", "turn_1", "call_1"), stage: "profile", question: "Work authorisation?",
      options: [{ value: "yes", label: "Yes" }], answerAvailable: true, pending: false,
    })
    expect(JSON.stringify(dto.content)).not.toContain("secret-answer")
  })
})
