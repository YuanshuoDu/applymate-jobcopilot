import { describe, expectTypeOf, it } from "vitest"
import type { TaskGraphCommandPort as PublicTaskGraphCommandPort } from "./task-graph-command-port.js"
import type { TaskGraphCommandPort, TaskGraphKeepReconciliationReceipt } from "./task-graph-command-port-contract.js"

describe("TaskGraph command port contract export", () => {
  it("preserves the command port barrel type and keep receipt", () => {
    expectTypeOf<PublicTaskGraphCommandPort>().toEqualTypeOf<TaskGraphCommandPort>()
    expectTypeOf<TaskGraphKeepReconciliationReceipt>().toEqualTypeOf<Readonly<{
      decision: "keep"
      revision: number
      reconciledInputCount: number
    }>>()
  })
})
