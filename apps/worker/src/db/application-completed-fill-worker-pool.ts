import { randomBytes } from "node:crypto"
import { Pool, type PoolClient } from "pg"

export type CompletedFillWorkerPoolPreflight =
  | { status: "disabled" }
  | { status: "unavailable"; reason: "configuration_unavailable" | "isolation_not_proven" | "runtime_capability_not_ready" }

export interface CompletedFillWorkerPoolPreflightOptions {
  enabled: boolean
  /** Must be supplied by the composition owner; this module cannot authenticate its provenance as a Web pool. */
  referencePool?: Pick<Pool, "connect">
  workerURL?: string
}

interface IdentityRow {
  database_name: unknown
  login_name: unknown
  current_role_name: unknown
  backend_pid: unknown
  can_login: unknown
  is_superuser: unknown
  bypasses_rls: unknown
}

interface RoleRelationRow {
  left_member: unknown
  left_inherits: unknown
  right_member: unknown
  right_inherits: unknown
}

interface CapabilityRow {
  capability_member: unknown
  capability_usage: unknown
  direct_table_privilege: unknown
  direct_column_privilege: unknown
  private_functions_available: unknown
}

interface Identity {
  database: string
  login: string
  role: string
  backendPid: number
}

interface CheckedClient {
  client: PoolClient
  transactionOpen: boolean
  discard: boolean
  heldKeys: Set<string>
}

function identityQuery(client: PoolClient): Promise<Identity> {
  return client.query<IdentityRow>(`SELECT current_database() AS database_name,
      session_user::text AS login_name, current_user::text AS current_role_name,
      pg_backend_pid() AS backend_pid, role.rolcanlogin AS can_login,
      role.rolsuper AS is_superuser, role.rolbypassrls AS bypasses_rls
    FROM pg_catalog.pg_roles AS role
    WHERE role.rolname = session_user AND role.rolname = current_user`)
    .then(({ rows, rowCount }) => {
      const row = rows[0]
      if (rowCount !== 1 || rows.length !== 1 || typeof row.database_name !== "string" || !row.database_name
        || typeof row.login_name !== "string" || !row.login_name || typeof row.current_role_name !== "string"
        || row.current_role_name !== row.login_name || !Number.isSafeInteger(row.backend_pid) || Number(row.backend_pid) < 1
        || row.can_login !== true || row.is_superuser !== false || row.bypasses_rls !== false) {
        throw new Error("pool_identity_unavailable")
      }
      return { database: row.database_name, login: row.login_name, role: row.current_role_name, backendPid: Number(row.backend_pid) }
    })
}

async function assertNoCrossRoleInheritance(client: PoolClient, reference: Identity, worker: Identity): Promise<void> {
  const result = await client.query<RoleRelationRow>(`SELECT
      pg_catalog.pg_has_role($1::name, $2::name, 'MEMBER') AS left_member,
      pg_catalog.pg_has_role($1::name, $2::name, 'USAGE') AS left_inherits,
      pg_catalog.pg_has_role($2::name, $1::name, 'MEMBER') AS right_member,
      pg_catalog.pg_has_role($2::name, $1::name, 'USAGE') AS right_inherits`, [reference.role, worker.role])
  const row = result.rows[0]
  if (result.rowCount !== 1 || result.rows.length !== 1
    || row.left_member !== false || row.left_inherits !== false
    || row.right_member !== false || row.right_inherits !== false) throw new Error("pool_roles_not_isolated")
}

async function assertCapabilityBoundary(state: CheckedClient, worker: boolean): Promise<void> {
  const result = await state.client.query<CapabilityRow>(`WITH required(signature) AS (VALUES
      ('public.completed_fill_execution_claim_v1(text,integer,text,text,text,text,text,text,text,text,text,text,text,text,text)'),
      ('public.completed_fill_execution_unknown_v1(text,integer,text,text,text,text,text,text,text,text,text,text,text,text,text)'),
      ('public.completed_fill_execution_stop_v1(text,integer,text,text,text,text,text,text,text,text,text,text,text,text,text,text,boolean)'),
      ('public.completed_fill_execution_transition_v1(text,integer,text,text,text,text,text,text,text,text,text,text,text,text,text,text,text)'),
      ('public.completed_fill_execution_recovery_v1(text,integer,text,text,text,text,text,text,text,text,text,text,text)'),
      ('public.completed_fill_execution_granted_v1(text,integer,text,text,text,text,text,text,text,text,text,text,text,text,text,text)'),
      ('public.completed_fill_execution_stage_v1(text,integer,text,text,text,text,text,text,text,text,text,text,text,text)'),
      ('public.completed_fill_execution_publish_v1(text,integer,text,text,text,text,text,text,text,text,text,text,text,text)'),
      ('public.completed_fill_execution_dispatch_state_v1(text,integer,text,text,text,text,text,text,text,text,text,text,text,text,text,text)'),
      ('public.completed_fill_execution_private_source_page_v1(text,integer)'),
      ('public.completed_fill_execution_private_source_lock_v1(text,text)'),
      ('public.completed_fill_execution_publish_v2(text,integer,text,text,text,text,text,text,text,text,text,text,text,text,text,text)')
    ), resolved AS (SELECT pg_catalog.to_regprocedure(signature) AS fn FROM required)
    SELECT pg_catalog.pg_has_role(session_user, 'applymate_completed_fill_capability', 'MEMBER') AS capability_member,
      pg_catalog.pg_has_role(session_user, 'applymate_completed_fill_capability', 'USAGE') AS capability_usage,
      pg_catalog.has_table_privilege(session_user, 'public.submission_execution', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
        OR pg_catalog.has_table_privilege(session_user, 'public.submission_execution_outbox', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS direct_table_privilege,
      pg_catalog.has_any_column_privilege(session_user, 'public.submission_execution', 'SELECT,INSERT,UPDATE,REFERENCES')
        OR pg_catalog.has_any_column_privilege(session_user, 'public.submission_execution_outbox', 'SELECT,INSERT,UPDATE,REFERENCES') AS direct_column_privilege,
      (SELECT count(*) = 12 AND pg_catalog.bool_and(fn IS NOT NULL AND pg_catalog.has_function_privilege(session_user, fn, 'EXECUTE'))
        FROM resolved) AS private_functions_available`)
  const row = result.rows[0]
  if (result.rowCount !== 1 || result.rows.length !== 1
    || row.capability_member !== worker || row.capability_usage !== worker
    || row.direct_table_privilege !== false || row.direct_column_privilege !== false
    || row.private_functions_available !== worker) throw new Error("pool_capability_not_isolated")
}

function randomLockKey(except?: string): string {
  let value = ""
  do {
    value = String(randomBytes(8).readBigUInt64BE(0) & 0x7fff_ffff_ffff_ffffn)
  } while (value === "0" || value === except)
  return value
}

async function begin(state: CheckedClient): Promise<void> {
  const result = await state.client.query("BEGIN READ ONLY")
  if (result.command !== "BEGIN") { state.discard = true; throw new Error("pool_transaction_unconfirmed") }
  state.transactionOpen = true
}

async function finish(state: CheckedClient, command: "COMMIT" | "ROLLBACK"): Promise<void> {
  const result = await state.client.query(command)
  if (result.command !== command) { state.discard = true; throw new Error("pool_transaction_unconfirmed") }
  state.transactionOpen = false
  state.heldKeys.clear()
}

async function tryTransactionLock(state: CheckedClient, key: string): Promise<boolean> {
  const result = await state.client.query<{ acquired: unknown }>("SELECT pg_try_advisory_xact_lock($1::bigint) AS acquired", [key])
  const acquired = result.rows[0]?.acquired
  if (result.rowCount !== 1 || result.rows.length !== 1 || typeof acquired !== "boolean") {
    state.discard = true
    throw new Error("pool_lock_observation_unavailable")
  }
  if (acquired) state.heldKeys.add(key)
  return acquired
}

async function proveCrossConnectionLock(owner: CheckedClient, observer: CheckedClient, key: string): Promise<boolean> {
  if (!(await tryTransactionLock(owner, key))) return false
  if (await tryTransactionLock(observer, key)) return false
  await finish(owner, "COMMIT")
  if (!(await tryTransactionLock(observer, key))) return false
  await finish(observer, "COMMIT")
  return true
}

function samePrincipal(before: Identity, after: Identity): boolean {
  return before.database === after.database && before.login === after.login && before.role === after.role
}

function isolated(first: Identity, second: Identity): boolean {
  return first.database === second.database && first.login !== second.login && first.role !== second.role
    && first.backendPid !== second.backendPid
}

/** Proves only a disposable pool precondition. This deliberately never returns an operational pool. */
export async function preflightCompletedFillWorkerPoolIsolation(options: CompletedFillWorkerPoolPreflightOptions): Promise<CompletedFillWorkerPoolPreflight> {
  if (options.enabled !== true) return { status: "disabled" }
  if (!options.referencePool || typeof options.workerURL !== "string" || !/^postgres(?:ql)?:\/\//i.test(options.workerURL)) {
    return { status: "unavailable", reason: "configuration_unavailable" }
  }

  let workerPool: Pool | undefined
  const states: CheckedClient[] = []
  let proofPassed = false
  let failed = false
  let cleanupFailed = false
  try {
    workerPool = new Pool({ connectionString: options.workerURL, max: 1, connectionTimeoutMillis: 2_000 })
    states.push({ client: await options.referencePool.connect(), transactionOpen: false, discard: false, heldKeys: new Set() })
    states.push({ client: await workerPool.connect(), transactionOpen: false, discard: false, heldKeys: new Set() })
    const [reference, worker] = states
    await begin(reference); await begin(worker)
    const firstReference = await identityQuery(reference.client)
    const firstWorker = await identityQuery(worker.client)
    if (!isolated(firstReference, firstWorker)) return { status: "unavailable", reason: "isolation_not_proven" }
    await assertNoCrossRoleInheritance(reference.client, firstReference, firstWorker)
    await assertCapabilityBoundary(reference, false)
    await assertCapabilityBoundary(worker, true)
    const keyOne = randomLockKey()
    if (!(await proveCrossConnectionLock(reference, worker, keyOne))) return { status: "unavailable", reason: "isolation_not_proven" }

    await begin(reference); await begin(worker)
    const [nextReference, nextWorker] = await Promise.all([identityQuery(reference.client), identityQuery(worker.client)])
    if (!samePrincipal(firstReference, nextReference) || !samePrincipal(firstWorker, nextWorker)
      || !isolated(nextReference, nextWorker)) return { status: "unavailable", reason: "isolation_not_proven" }
    await assertNoCrossRoleInheritance(reference.client, nextReference, nextWorker)
    proofPassed = await proveCrossConnectionLock(worker, reference, randomLockKey(keyOne))
  } catch {
    failed = true
    for (const state of states) state.discard = true
  } finally {
    for (const state of [...states].reverse()) {
      if (state.transactionOpen) {
        try { await finish(state, "ROLLBACK") } catch { state.discard = true; cleanupFailed = true }
      }
      try { state.client.release(state.discard || undefined) } catch {
        cleanupFailed = true
        try { state.client.release(true) } catch { /* The owning pool is still closed below when possible. */ }
      }
    }
    try { await workerPool?.end() } catch { cleanupFailed = true }
  }

  if (failed || cleanupFailed || !proofPassed) return { status: "unavailable", reason: "isolation_not_proven" }
  return { status: "unavailable", reason: "runtime_capability_not_ready" }
}
