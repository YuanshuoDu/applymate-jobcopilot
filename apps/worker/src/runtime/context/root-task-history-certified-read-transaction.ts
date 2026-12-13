import type pg from "pg"
import { TurnEngineError } from "../turns/turn-engine-output.js"

type Queryable = Pick<pg.PoolClient, "query">
type LockTimeoutRead<T> = Readonly<{ status: "read"; value: T }> | Readonly<{ status: "lock_timeout" }>

const SAVEPOINT = "root_task_history_certified_source_lock"
const CERTIFIED_LOCK_TIMEOUT = "1ms"

function transactionFailure(): TurnEngineError {
  return new TurnEngineError("persistence_conflict", "Certified root history lock cleanup could not be verified.")
}

async function command(client: Queryable, sql: string, expected: string): Promise<void> {
  const result = await client.query(sql).catch(() => undefined)
  if (result?.command !== expected) throw transactionFailure()
}

async function readLockTimeout(client: Queryable): Promise<string | undefined> {
  const result = await client.query<{ lockTimeout: unknown }>(`SELECT current_setting('lock_timeout') AS "lockTimeout"`)
  const value = result.rows[0]?.lockTimeout
  return result.rows.length === 1 && typeof value === "string" && value.length > 0 ? value : undefined
}

async function setLockTimeout(client: Queryable, value: string): Promise<void> {
  const result = await client.query<{ lockTimeout: unknown }>(
    `SELECT set_config('lock_timeout', $1, true) AS "lockTimeout"`, [value])
  if (result.rows.length !== 1 || result.rows[0]?.lockTimeout !== value) throw transactionFailure()
}

async function recoverSavepoint(client: Queryable, previous?: string): Promise<void> {
  await command(client, `ROLLBACK TO SAVEPOINT ${SAVEPOINT}`, "ROLLBACK")
  if (previous !== undefined && await readLockTimeout(client) !== previous) throw transactionFailure()
  await command(client, `RELEASE SAVEPOINT ${SAVEPOINT}`, "RELEASE")
}

function isLockTimeout(error: unknown): boolean {
  return error !== null && typeof error === "object" && "code" in error && error.code === "55P03"
}

/** Bounds only lock acquisition while proving one certified source, then restores the caller's GUC. */
export async function withBoundCertifiedSourceLock<T>(client: Queryable, read: () => Promise<T>): Promise<LockTimeoutRead<T>> {
  await command(client, `SAVEPOINT ${SAVEPOINT}`, "SAVEPOINT")
  let previous: string | undefined
  let sourceReadStarted = false
  try {
    previous = await readLockTimeout(client)
    if (previous === undefined) throw transactionFailure()
    await setLockTimeout(client, CERTIFIED_LOCK_TIMEOUT)
    sourceReadStarted = true
    const value = await read()
    sourceReadStarted = false
    await setLockTimeout(client, previous)
    if (await readLockTimeout(client) !== previous) throw transactionFailure()
    await command(client, `RELEASE SAVEPOINT ${SAVEPOINT}`, "RELEASE")
    return { status: "read", value }
  } catch (error: unknown) {
    try { await recoverSavepoint(client, previous) } catch { throw transactionFailure() }
    if (sourceReadStarted && isLockTimeout(error)) return { status: "lock_timeout" }
    throw error
  }
}
