import { describe, expect, it } from "vitest"
import { prepareAgentListLifecycleOutput } from "./agent-list-output-redaction.js"
import { prepareLifecycleValue } from "./redaction.js"

const rootTaskId = "subagent-00000000-0000-4000-8000-000000000010"
const childTaskId = "subagent-00000000-0000-4000-8000-000000000011"
const grandchildTaskId = "subagent-00000000-0000-4000-8000-000000000012"
const identity = { turnId: "turn-1", taskId: rootTaskId, rootTaskId }

function task(taskId: string, parentTaskId: string | null, depth: number) {
  return {
    taskId, rootTaskId, parentTaskId, path: `root/${taskId}`, depth,
    role: "scout candidate@example.com", taskType: "scout 202-555-0199", status: "completed",
    attemptCount: 1, maxAttempts: 3, leaseExpiresAt: null, interruptRequestedAt: null,
    result: { summary: `Contact candidate@example.com at 202-555-0199; reference ${childTaskId}` },
    failureReason: "candidate@example.com",
  }
}

describe("prepareAgentListLifecycleOutput", () => {
  it("preserves generated IDs only in the validated structural fields", () => {
    const output = { tasks: [task(childTaskId, rootTaskId, 1), task(grandchildTaskId, childTaskId, 2)] }
    const prepared = prepareAgentListLifecycleOutput(output, identity)
    const safe = prepared.safe as { tasks: Array<Record<string, unknown>> }

    expect(safe.tasks.map(row => [row.taskId, row.rootTaskId, row.parentTaskId])).toEqual([
      [childTaskId, rootTaskId, rootTaskId], [grandchildTaskId, rootTaskId, childTaskId],
    ])
    expect(safe.tasks[0]).toMatchObject({
      role: "scout [REDACTED_EMAIL]", taskType: "scout [REDACTED_PHONE]",
      failureReason: "[REDACTED_EMAIL]",
    })
    expect(safe.tasks[0]?.result).toEqual(prepareLifecycleValue(output.tasks[0]?.result).safe)
    expect(safe.tasks[0]?.path).toEqual(prepareLifecycleValue(output.tasks[0]?.path).safe)
    expect(JSON.stringify(safe.tasks[0]?.result)).not.toContain("candidate@example.com")
    expect(JSON.stringify(safe.tasks[0]?.result)).not.toContain("202-555-0199")
    const omittedParent = prepareAgentListLifecycleOutput({ tasks: [task(grandchildTaskId, childTaskId, 2)] }, identity).safe
    expect(omittedParent).toMatchObject({ tasks: [{ taskId: grandchildTaskId, parentTaskId: childTaskId }] })
    expect(prepared.sizeBytes).toBe(Buffer.byteLength(prepared.encoded, "utf8"))
  })

  it("uses only generic redaction for malformed, foreign, duplicate, unknown, or over-limit listings", () => {
    const validRow = task(childTaskId, rootTaskId, 1)
    const overLimit = Array.from({ length: 51 }, (_, index) => task(
      `subagent-00000000-0000-4000-8000-${String(index + 100).padStart(12, "0")}`, rootTaskId, 1,
    ))
    const cases = [
      { tasks: [task("+353 87 123 4567", rootTaskId, 1)] },
      { tasks: [task(childTaskId, "+353 87 123 4567", 2)] },
      { tasks: [{ ...validRow, rootTaskId: "subagent-00000000-0000-4000-8000-000000000099" }] },
      { tasks: [validRow, { ...validRow }] },
      { tasks: [validRow], extra: "candidate@example.com" },
      { tasks: overLimit },
    ]

    for (const output of cases) {
      expect(prepareAgentListLifecycleOutput(output, identity).safe).toEqual(prepareLifecycleValue(output).safe)
    }
  })

  it("does not run schema checks or fall back to raw values for hostile object graphs", () => {
    const getter = Object.defineProperty({ tasks: [] }, "extra", {
      enumerable: true, get: () => { throw new Error("getter executed") },
    })
    const trap = () => { throw new Error("proxy trap executed") }
    const proxy = new Proxy({}, { ownKeys: trap, get: trap, getOwnPropertyDescriptor: trap })
    const cyclic: Record<string, unknown> = { tasks: [] }
    cyclic.self = cyclic

    for (const output of [getter, proxy, cyclic]) {
      expect(() => prepareAgentListLifecycleOutput(output, identity)).toThrow("agent_list_lifecycle_output_invalid")
    }
  })
})
