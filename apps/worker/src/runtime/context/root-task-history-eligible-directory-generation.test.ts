import { describe, expect, it } from "vitest"
import {
  compareRootTaskHistoryEligibleCursors,
  isRootTaskHistoryEligibleCursor,
  isRootTaskHistoryEligibleSourceGeneration,
  rootTaskHistoryEligibleCursorOf,
} from "./root-task-history-eligible-directory-generation.js"

describe("eligible directory generation contract", () => {
  it("accepts canonical positive int64 decimal strings without Number conversion", () => {
    expect(isRootTaskHistoryEligibleSourceGeneration("1")).toBe(true)
    expect(isRootTaskHistoryEligibleSourceGeneration("9007199254740993")).toBe(true)
    expect(isRootTaskHistoryEligibleSourceGeneration("9223372036854775807")).toBe(true)
    for (const value of ["0", "01", "+1", "-1", "9223372036854775808", 1, null]) {
      expect(isRootTaskHistoryEligibleSourceGeneration(value)).toBe(false)
    }
  })

  it("binds every cursor to exactly one generation and preserves XID8 plus C-order ties", () => {
    const candidate = { sourceGeneration: "2", userId: "u", sessionId: "s", turnId: "t-\u{10000}", rootTaskId: "r",
      terminalEventId: "e", witnessEventId: "w", xid8: "18446744073709551614" }
    const cursor = rootTaskHistoryEligibleCursorOf(candidate)
    expect(cursor.sourceGeneration).toBe("2")
    expect(isRootTaskHistoryEligibleCursor(cursor, 18446744073709551615n, "2")).toBe(true)
    expect(isRootTaskHistoryEligibleCursor(cursor, 18446744073709551615n, "1")).toBe(false)
    expect(isRootTaskHistoryEligibleCursor({ ...cursor, sourceGeneration: "02" }, 18446744073709551615n, "02")).toBe(false)
    expect(compareRootTaskHistoryEligibleCursors(cursor, { ...cursor, turnId: "t-\ue000" })).toBeGreaterThan(0)
  })
})
