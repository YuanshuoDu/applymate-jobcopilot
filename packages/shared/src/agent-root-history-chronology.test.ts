import { describe, expect, it } from "vitest"
import { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION, ROOT_TASK_HISTORY_CHRONOLOGY_LOCK_NAMESPACE } from "./agent-root-history-chronology"

describe("shared Root history chronology constants", () => {
  it("preserves the cross-service advisory-lock key and semantics version", () => {
    expect(ROOT_TASK_HISTORY_CHRONOLOGY_LOCK_NAMESPACE).toBe("applymate:root-task-history-chronology:")
    expect(OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION).toBe(2)
  })
})
