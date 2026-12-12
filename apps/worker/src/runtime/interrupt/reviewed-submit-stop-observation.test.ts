import type { Pool } from "pg"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  classifyReviewedSubmitStopState,
  emitReviewedSubmitStopObservation,
  emitReviewedSubmitStopReceiptCommitted,
  inspectApplicationSubmissionStop,
} from "./reviewed-submit-stop-observation.js"

vi.mock("../../db/reviewed-application-submit-request-fence.js", () => ({ readSubmissionTurnState: vi.fn() }))

import { readSubmissionTurnState } from "../../db/reviewed-application-submit-request-fence.js"

const scope = { userId: "user", sessionId: "session", turnId: "turn", fillTurnId: "turn", applicationTaskId: "task",
  jobId: "job", approvalId: "approval", constraintHash: "a".repeat(64), workerTaskId: "worker", executionId: "execution" }

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks() })

describe("reviewed submit Stop observation", () => {
  it("keeps ordinary terminal state conservative and distinguishes completed Turns", () => {
    expect(classifyReviewedSubmitStopState({ sessionStatus: "running", turnStatus: "completed", interrupted: false })).toBe("turn_completed")
    expect(classifyReviewedSubmitStopState({ sessionStatus: "closed", turnStatus: "completed", interrupted: false })).toBe("conservative_abort")
    expect(classifyReviewedSubmitStopState({ sessionStatus: "running", turnStatus: "completed", interrupted: true })).toBe("conservative_abort")
    for (const sessionStatus of ["aborted", "archived", "closed", "completed", "failed", "cancelled"])
      expect(classifyReviewedSubmitStopState({ sessionStatus, turnStatus: "completed", interrupted: false })).toBe("conservative_abort")
    for (const state of [
      { sessionStatus: undefined, turnStatus: "in_progress", interrupted: false },
      { sessionStatus: "running", turnStatus: undefined, interrupted: false },
      { sessionStatus: "closed", turnStatus: "in_progress", interrupted: false },
      { sessionStatus: "running", turnStatus: "failed", interrupted: false },
      { sessionStatus: "running", turnStatus: "interrupted", interrupted: false },
      { sessionStatus: "running", turnStatus: "in_progress", interrupted: true },
    ]) expect(classifyReviewedSubmitStopState(state)).toBe("conservative_abort")
    expect(classifyReviewedSubmitStopState({ sessionStatus: "running", turnStatus: "in_progress", interrupted: false })).toBe("clear")
  })

  it("reads the exact scoped state in a committed owner transaction", async () => {
    vi.mocked(readSubmissionTurnState).mockResolvedValueOnce({ sessionStatus: "running", turnStatus: "completed", interrupted: false })
    const query = vi.fn(async (_sql?: string) => ({ rows: [], rowCount: 0, command: "SELECT" }))
    const release = vi.fn()
    const client = { query, release }
    const pool = { connect: vi.fn(async () => client) } as unknown as Pool
    await expect(inspectApplicationSubmissionStop(pool, scope)).resolves.toBe("turn_completed")
    expect(readSubmissionTurnState).toHaveBeenCalledWith(client, scope)
    expect(query.mock.calls.map(([sql]) => sql)).toEqual([
      "BEGIN", "SELECT set_config($1, $2, true)", "COMMIT",
    ])
    expect(release).toHaveBeenCalledOnce()
  })

  it("emits fixed categories and reserves durable Stop for a committed receipt", () => {
    vi.stubEnv("CI", "true")
    vi.stubEnv("APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED", "true")
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true)
    emitReviewedSubmitStopObservation("conservative_abort")
    emitReviewedSubmitStopObservation("turn_completed")
    emitReviewedSubmitStopObservation("probe_unavailable")
    emitReviewedSubmitStopReceiptCommitted()
    expect(write.mock.calls.map(([line]) => line)).toEqual([
      "REVIEWED_SUBMIT_STOP_PROBE conservative_abort\n",
      "REVIEWED_SUBMIT_STOP_PROBE turn_completed\n",
      "REVIEWED_SUBMIT_STOP_PROBE probe_unavailable\n",
      "REVIEWED_SUBMIT_STOP_PROBE durable_stop\n",
    ])
  })
})
