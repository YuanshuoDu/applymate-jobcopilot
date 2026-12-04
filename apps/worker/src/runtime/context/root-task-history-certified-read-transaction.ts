import type pg from "pg"

type LaneResult = Readonly<{ status: "exact" }> | Readonly<{ status: "unavailable" }>
const UNAVAILABLE = Object.freeze({ status: "unavailable" as const })
const active = new WeakSet<pg.PoolClient>()
let nextSavepoint = 0

class CertifiedReadReentry extends Error {
  constructor() { super("root_task_history_certified_transaction_uncertain") }
}
function uncertain(): Error { return new Error("root_task_history_certified_transaction_uncertain") }

/** Runs only the private certified lane; the caller retains its transaction and preexisting locks. */
export async function withCertifiedRootTaskHistoryReadTransaction<T extends LaneResult>(
  client: pg.PoolClient, operation: () => Promise<T>,
): Promise<T | typeof UNAVAILABLE> {
  if (active.has(client)) throw new CertifiedReadReentry()
  active.add(client)
  const name = `root_history_certified_read_${++nextSavepoint}`
  let opened = false, timeout: string | undefined
  try {
    const prior = await client.query<{ value: string }>(`SELECT current_setting('lock_timeout') AS "value"`)
    timeout = prior.rows.length === 1 ? prior.rows[0]?.value : undefined
    if (typeof timeout !== "string" || !timeout) throw uncertain()
    const savepoint = await client.query(`SAVEPOINT ${name}`)
    opened = true
    if (savepoint.command !== "SAVEPOINT") throw uncertain()
    const set = await client.query<{ value: string }>(`SELECT set_config('lock_timeout', $1, true) AS "value"`, ["1ms"])
    if (set.rows.length !== 1 || set.rows[0]?.value !== "1ms") throw uncertain()
    let result: T | typeof UNAVAILABLE
    try { result = await operation() } catch (error: unknown) {
      if (error instanceof CertifiedReadReentry) throw error
      result = UNAVAILABLE
    }
    if (result.status !== "exact") {
      if ((await client.query(`ROLLBACK TO SAVEPOINT ${name}`)).command !== "ROLLBACK") throw uncertain()
    } else {
      const restored = await client.query<{ value: string }>(`SELECT set_config('lock_timeout', $1, true) AS "value"`, [timeout])
      if (restored.rows.length !== 1 || restored.rows[0]?.value !== timeout) throw uncertain()
    }
    if ((await client.query(`RELEASE SAVEPOINT ${name}`)).command !== "RELEASE") throw uncertain()
    opened = false
    const observed = await client.query<{ value: string }>(`SELECT current_setting('lock_timeout') AS "value"`)
    if (observed.rows.length !== 1 || observed.rows[0]?.value !== timeout) throw uncertain()
    return result
  } catch (error: unknown) {
    if (!opened || !timeout) throw uncertain()
    try {
      if ((await client.query(`ROLLBACK TO SAVEPOINT ${name}`)).command !== "ROLLBACK"
        || (await client.query(`RELEASE SAVEPOINT ${name}`)).command !== "RELEASE") throw uncertain()
      const observed = await client.query<{ value: string }>(`SELECT current_setting('lock_timeout') AS "value"`)
      if (observed.rows.length !== 1 || observed.rows[0]?.value !== timeout) throw uncertain()
    } catch { throw uncertain() }
    if (error instanceof CertifiedReadReentry) throw uncertain()
    return UNAVAILABLE
  } finally { active.delete(client) }
}
