import { describe, expect, it } from "vitest"
import { classifyInteractiveDiscoveryCausalQueryFailure } from "./interactive-discovery-causal-query-error.js"

describe("interactive discovery causal query error projection", () => {
  it.each([
    ["42703", "PostgresError", "database_undefined_column"],
    ["42P01", "PostgresError", "database_undefined_relation"],
    ["42883", "PostgresError", "database_undefined_function"],
    ["42804", "PostgresError", "database_type_mismatch"],
    ["42601", "PostgresError", "database_syntax"],
    ["23505", "PostgresError", "database_constraint"],
    ["42501", "PostgresError", "database_authorization"],
    ["40P01", "PostgresError", "database_transaction"],
    ["08006", "PostgresError", "database_connection"],
    ["53000", "PostgresError", "database_resource"],
    ["57014", "PostgresError", "database_cancelled"],
    ["P2025", "PrismaClientKnownRequestError", "database_client"],
    ["ETIMEDOUT", "Error", "driver_timeout"],
    ["ECONNRESET", "Error", "driver_connection"],
    ["ABORT_ERR", "Error", "driver_aborted"],
  ] as const)("maps SQLSTATE or driver code %s without echoing it", (code, name, expected) => {
    const error = Object.assign(new Error("private message"), { name, code })
    expect(classifyInteractiveDiscoveryCausalQueryFailure(error)).toBe(expected)
  })

  it.each([
    ["Connection terminated unexpectedly", "driver_closed"],
    ["Client has already been released", "driver_closed"],
    ["Connection terminated due to connection timeout", "driver_timeout"],
    ["timeout exceeded when trying to connect", "driver_timeout"],
    ["Query read timeout", "driver_timeout"],
  ] as const)("maps only exact driver signature %s", (message, expected) => {
    expect(classifyInteractiveDiscoveryCausalQueryFailure(new Error(message))).toBe(expected)
    expect(classifyInteractiveDiscoveryCausalQueryFailure(new Error(`${message}; private detail`))).toBe("other")
  })

  it("checks one cause layer and closes malformed, cyclic, accessor, and oversized inputs", () => {
    const caused = Object.assign(new Error("outer"), { cause: Object.assign(new Error("inner"), { code: "42804" }) })
    const getter = new Error("private")
    Object.defineProperty(getter, "code", { get() { throw new Error("private getter") } })
    const cyclic = new Error("private")
    Object.defineProperty(cyclic, "cause", { value: cyclic })
    const oversized = Object.assign(new Error("private"), { code: "x".repeat(33) })
    const twoLayers = Object.assign(new Error("outer"), { cause: Object.assign(new Error("inner"), {
      cause: Object.assign(new Error(), { code: "42804" }),
    }) })
    expect(classifyInteractiveDiscoveryCausalQueryFailure(caused)).toBe("database_type_mismatch")
    expect(classifyInteractiveDiscoveryCausalQueryFailure(getter)).toBe("other")
    expect(classifyInteractiveDiscoveryCausalQueryFailure(cyclic)).toBe("other")
    expect(classifyInteractiveDiscoveryCausalQueryFailure(oversized)).toBe("other")
    expect(classifyInteractiveDiscoveryCausalQueryFailure(twoLayers)).toBe("other")
  })
})
