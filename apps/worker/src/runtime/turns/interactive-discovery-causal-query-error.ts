const MISSING = Symbol("missing")
const UNSAFE = Symbol("unsafe")

export type InteractiveDiscoveryCausalQueryFailureCategory =
  | "database_undefined_column" | "database_undefined_relation" | "database_undefined_function" | "database_type_mismatch"
  | "database_syntax" | "database_constraint" | "database_authorization" | "database_transaction"
  | "database_connection" | "database_resource" | "database_cancelled" | "database_other" | "database_client"
  | "driver_closed" | "driver_connection" | "driver_timeout" | "driver_aborted" | "other"

function safeOwnData(value: unknown, key: string): unknown | typeof MISSING | typeof UNSAFE {
  if (!value || (typeof value !== "object" && typeof value !== "function")) return MISSING
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (!descriptor) return MISSING
    return Object.hasOwn(descriptor, "value") ? descriptor.value : UNSAFE
  } catch { return UNSAFE }
}

function safeName(error: unknown): string | null | typeof UNSAFE {
  let current = error
  for (let depth = 0; current && depth < 5; depth += 1) {
    const value = safeOwnData(current, "name")
    if (value === UNSAFE) return UNSAFE
    if (value !== MISSING) return typeof value === "string" && value.length <= 64 ? value : UNSAFE
    try { current = Object.getPrototypeOf(current) } catch { return UNSAFE }
  }
  return null
}

function sqlStateCategory(code: string, name: string): InteractiveDiscoveryCausalQueryFailureCategory | null {
  if (/^P\d{4}$/.test(code) && (name === "PrismaClientKnownRequestError" || name === "PrismaClientInitializationError")) return "database_client"
  if (!/^[0-9A-Z]{5}$/.test(code)) return null
  if (code === "42703") return "database_undefined_column"
  if (code === "42P01") return "database_undefined_relation"
  if (code === "42883") return "database_undefined_function"
  if (code === "42804") return "database_type_mismatch"
  if (code === "42601") return "database_syntax"
  if (code === "42501") return "database_authorization"
  if (code.startsWith("23")) return "database_constraint"
  if (code.startsWith("28")) return "database_authorization"
  if (code.startsWith("25") || code.startsWith("40")) return "database_transaction"
  if (code.startsWith("08")) return "database_connection"
  if (code.startsWith("53")) return "database_resource"
  if (code.startsWith("57")) return "database_cancelled"
  return "database_other"
}

function classifyOne(error: unknown): InteractiveDiscoveryCausalQueryFailureCategory | null {
  const name = safeName(error)
  const code = safeOwnData(error, "code")
  const message = safeOwnData(error, "message")
  if (name === UNSAFE || code === UNSAFE || message === UNSAFE) return "other"
  const safeErrorName = name ?? ""
  if (typeof code === "string") {
    if (!code || code.length > 32) return "other"
    const sql = sqlStateCategory(code, safeErrorName)
    if (sql) return sql
    if (code === "ETIMEDOUT") return "driver_timeout"
    if (["ECONNRESET", "ECONNREFUSED", "EPIPE", "EAI_AGAIN", "ECONNABORTED", "ENOTFOUND"].includes(code)) return "driver_connection"
    if (code === "ABORT_ERR") return "driver_aborted"
    return "other"
  }
  if (safeErrorName === "AbortError") return "driver_aborted"
  if (safeErrorName === "TimeoutError") return "driver_timeout"
  if (safeErrorName === "ConnectionError") return "driver_connection"
  if (safeErrorName === "DatabaseError" || safeErrorName === "PostgresError") return "database_other"
  if (typeof message !== "string" || message.length > 256) return message === MISSING ? null : "other"
  if (message === "Connection terminated unexpectedly" || message === "Client has already been released") return "driver_closed"
  if (message === "Connection terminated due to connection timeout" || message === "timeout exceeded when trying to connect"
    || message === "Query read timeout") return "driver_timeout"
  return null
}

/** Projects one bounded error/cause layer to fixed categories; never returns input text. */
export function classifyInteractiveDiscoveryCausalQueryFailure(error: unknown): InteractiveDiscoveryCausalQueryFailureCategory {
  const direct = classifyOne(error)
  if (direct !== null) return direct
  const cause = safeOwnData(error, "cause")
  if (cause === MISSING) return "other"
  if (cause === UNSAFE || !cause || (typeof cause !== "object" && typeof cause !== "function") || cause === error) return "other"
  const nestedCause = safeOwnData(cause, "cause")
  if (nestedCause !== MISSING && nestedCause !== undefined && nestedCause !== null) return "other"
  return classifyOne(cause) ?? "other"
}
