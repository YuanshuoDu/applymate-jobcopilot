import { createHmac, randomBytes, randomUUID } from "node:crypto"
import { Pool, type PoolClient } from "pg"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { createOrphanEffectAuthorityFixture, type OrphanEffectAuthorityFixture } from "./turn-orphan-model-effect-authority.pg.fixture.js"
import { createCanonicalEffectAuthorityFixture } from "./turn-orphan-model-effect-canonical.pg.fixture.js"
import { seedCanonicalEffectRuntime, prepareCanonicalEffectAgenda } from "./turn-orphan-model-effect-runtime.pg.fixture.js"
import { assertCanonicalRuntimeRole, installCanonicalRuntimeRole } from "./turn-orphan-model-effect-runtime-role.pg.fixture.js"
import { createPgTurnEngineStore } from "./turn-engine-store.js"
import { prepareOrphanModelStartAuthority } from "./turn-orphan-model-start-authority.js"
import { appendWithOrphanModelEffect, closeOrphanModelEffectForStep, prepareOrphanModelEffectWriter } from "./turn-orphan-model-effect-close.js"
import { orphanModelStartWitnessLocator, verifyOrphanModelStartWitness, type OrphanModelStartFacts } from "./turn-orphan-model-start-binding.js"
import type { TurnEnginePool, TurnEngineQueryClient } from "./turn-engine-owner-sql.js"

const FIXED_URL = "postgresql://postgres:postgres@127.0.0.1:5432/applymate_agent_brain_ci"

/** This prototype may create cluster roles: never fall back to a general database URL. */
function disposableDatabaseUrl(): string | null {
  const value = process.env.AGENT_RUNTIME_PG_TEST_URL
  const requested = value !== undefined || process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== undefined
    || process.env.AGENT_RUNTIME_PG_TEST_REQUIRED !== undefined
  if (!value) {
    if (requested) throw new Error("effect authority requires the fixed disposable PostgreSQL service")
    return null
  }
  if (value !== FIXED_URL || process.env.DATABASE_URL !== FIXED_URL
    || process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true" || process.env.AGENT_RUNTIME_PG_TEST_REQUIRED !== "true") {
    throw new Error("effect authority requires the fixed disposable PostgreSQL service")
  }
  return value
}

const databaseUrl = disposableDatabaseUrl()
const describeWithPostgres = databaseUrl ? describe : describe.skip
const token = randomBytes(32).toString("hex")
const suffix = randomUUID().replaceAll("-", "").slice(0, 20)
let pool: Pool
let fixture: OrphanEffectAuthorityFixture

async function asRole<T>(role: string, operation: (client: PoolClient) => Promise<T>, userId?: string): Promise<T> {
  const client = await pool.connect()
  let committing = false, destroy = false
  try {
    await client.query("BEGIN")
    await client.query(`SET LOCAL ROLE ${role}`)
    if (userId) await client.query("SELECT set_config('app.user_id', $1, true)", [userId])
    const result = await operation(client)
    committing = true
    const committed = await client.query("COMMIT")
    if (committed.command !== "COMMIT") throw new Error("effect_authority_commit_unconfirmed")
    committing = false
    return result
  } catch (error: unknown) {
    if (committing) destroy = true
    await client.query("ROLLBACK").catch(() => { destroy = true })
    throw error
  } finally { client.release(destroy) }
}

function code(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : undefined
}

type Identity = Readonly<{ user: string; session: string; turn: string; root: string; step: string; start: string; leaseOwner: string; leaseVersion: number; leaseStartedAt: Date; proof: string }>
function identity(): Identity {
  const key = randomUUID()
  const scope = { user: `user-${key}`, session: `session-${key}`, turn: `turn-${key}`, root: `root-${key}`,
    step: `step-${key}`, start: `start-${key}`, leaseOwner: `worker-${key}`, leaseVersion: 4, leaseStartedAt: new Date("2020-01-01T00:00:00.000Z") }
  const proof = createHmac("sha256", token).update(JSON.stringify([scope.user, scope.session, scope.turn, scope.root, scope.step,
    scope.start, scope.leaseOwner, scope.leaseVersion, scope.leaseStartedAt.toISOString()])).digest("hex")
  return { ...scope, proof }
}
function scopeValues(value: Identity): readonly unknown[] {
  return [value.user, value.session, value.turn, value.root, value.step, value.leaseOwner, value.leaseVersion, value.leaseStartedAt]
}
function operationValues(value: Identity, proof = value.proof): readonly unknown[] {
  return [proof, value.user, value.step, value.start, value.leaseOwner, value.leaseVersion, value.leaseStartedAt]
}
async function seed(value: Identity, expired = false, includeOrigin = true, liveForMs = 5 * 60_000): Promise<Date> {
  const expiryOffsetMs = expired ? -60_000 : liveForMs
  const result = await pool.query<{ expiry: Date }>(`INSERT INTO ${fixture.live}
    (user_id, session_id, turn_id, root_id, step_id, lease_owner, lease_version, lease_started_at, root_attempt, lease_expires_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,1,date_trunc('milliseconds', clock_timestamp()) + ($9::bigint * interval '1 millisecond'))
    RETURNING lease_expires_at AS expiry`, [...scopeValues(value), expiryOffsetMs])
  if (includeOrigin) await pool.query(`INSERT INTO ${fixture.origin}
    (start_id, user_id, session_id, turn_id, root_id, step_id, root_attempt, lease_owner, lease_version, lease_started_at, proof_token)
    VALUES ($1,$2,$3,$4,$5,$6,1,$7,$8,$9,$10)`,
  [value.start, value.user, value.session, value.turn, value.root, value.step, value.leaseOwner, value.leaseVersion, value.leaseStartedAt, value.proof])
  return result.rows[0]!.expiry
}
async function register(value: Identity, expiry: Date, proof = value.proof): Promise<boolean> {
  return asRole(fixture.workerRole, async client => {
    const result = await client.query<{ result: boolean }>(`SELECT ${fixture.register}($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS result`,
      [proof, value.user, value.session, value.turn, value.root, value.step, value.start, value.leaseOwner, value.leaseVersion, value.leaseStartedAt, expiry])
    return result.rows[0]?.result === true
  })
}
async function transition(client: PoolClient, fn: string, value: Identity, proof = value.proof): Promise<boolean> {
  const result = await client.query<{ result: boolean }>(`SELECT ${fn}($1,$2,$3,$4,$5,$6,$7) AS result`, [...operationValues(value, proof)])
  return result.rows[0]?.result === true
}
async function state(value: Identity): Promise<string | undefined> {
  const result = await pool.query<{ state: string }>(`SELECT state FROM ${fixture.table} WHERE user_id = $1 AND step_id = $2`, [value.user, value.step])
  return result.rows[0]?.state
}
async function waitForExactBlocker(blocker: number, waiting: number): Promise<void> {
  const deadline = Date.now() + 8_000
  while (Date.now() < deadline) {
    const result = await pool.query<{ blocked: boolean }>(`SELECT $1::int = ANY(pg_blocking_pids($2::int)) AS blocked`, [blocker, waiting])
    if (result.rows[0]?.blocked === true) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error("effect_authority_expected_lock_wait_unobserved")
}
async function waitForDatabaseClockAtOrAfter(expiry: Date): Promise<void> {
  const deadline = Date.now() + 8_000
  while (Date.now() < deadline) {
    const result = await pool.query<{ crossed: boolean }>(
      'SELECT clock_timestamp() >= $1::timestamptz AS crossed', [expiry])
    if (result.rows[0]?.crossed === true) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error("effect_authority_database_clock_deadline_unobserved")
}
async function beginWorker(client: PoolClient): Promise<number> {
  await client.query("BEGIN")
  await client.query(`SET LOCAL ROLE ${fixture.workerRole}`)
  const result = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
  return result.rows[0]!.pid
}
async function expire(value: Identity): Promise<void> {
  await pool.query(`UPDATE ${fixture.live} SET lease_expires_at = clock_timestamp() - interval '1 second', claim_owner = 'recovery',
    claim_version = lease_version + 2
    WHERE user_id = $1 AND step_id = $2`, [value.user, value.step])
}
async function race(value: Identity, first: string, second: string): Promise<{ first: boolean; second: boolean }> {
  const owner = await pool.connect(), contender = await pool.connect()
  let pending: Promise<{ value?: boolean; error?: unknown }> | undefined
  try {
    const ownerPid = await beginWorker(owner), contenderPid = await beginWorker(contender)
    const won = await transition(owner, first, value)
    pending = transition(contender, second, value).then(value => ({ value }), error => ({ error }))
    await waitForExactBlocker(ownerPid, contenderPid)
    const committed = await owner.query("COMMIT")
    if (committed.command !== "COMMIT") throw new Error("effect_authority_winner_commit_unconfirmed")
    const lost = await pending
    if (lost.error) throw lost.error
    await contender.query("ROLLBACK")
    return { first: won, second: lost.value === true }
  } finally {
    await owner.query("ROLLBACK").catch(() => undefined)
    if (pending) await pending.catch(() => undefined)
    await contender.query("ROLLBACK").catch(() => undefined)
    owner.release(); contender.release()
  }
}

describeWithPostgres("disposable orphan model effect authority prototype", () => {
  beforeAll(async () => {
    pool = new Pool({ connectionString: databaseUrl!, max: 6 })
    const client = await pool.connect()
    let ready = false
    try { fixture = await createOrphanEffectAuthorityFixture(client, suffix, token); ready = true }
    finally { client.release(!ready) }
  })
  afterAll(async () => {
    try { if (fixture) { const client = await pool.connect(); try { await fixture.dispose(client) } finally { client.release() } } }
    finally { await pool?.end() }
  })

  it("keeps proof DML private and exposes transitions only to the fixture Worker role", async () => {
    for (const role of [fixture.webRole, fixture.workerRole]) {
      for (const table of [fixture.table, fixture.origin, fixture.events, fixture.start]) {
        for (const statement of [
          `INSERT INTO ${table} DEFAULT VALUES`,
          `UPDATE ${table} SET ${table === fixture.table ? "state = 'eligible'" : "start_id = start_id"}`,
          `DELETE FROM ${table}`,
          `TRUNCATE ${table}`,
        ]) {
          let failure: string | undefined
          try { await asRole(role, client => client.query(statement)) } catch (error: unknown) { failure = code(error) }
          expect(failure, "authority direct write must be denied").toBe("42501")
        }
      }
    }
    const value = identity(), expiry = await seed(value)
    let denied: string | undefined
    try { await asRole(fixture.webRole, client => client.query(`SELECT ${fixture.register}($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [value.proof, value.user, value.session, value.turn, value.root, value.step, value.start, value.leaseOwner, value.leaseVersion, value.leaseStartedAt, expiry])) }
    catch (error: unknown) { denied = code(error) }
    expect(denied, "web must not execute Worker registration").toBe("42501")
    for (const role of [fixture.webRole, fixture.workerRole]) {
      let cleanupDenied: string | undefined
      try { await asRole(role, client => client.query(`SELECT ${fixture.cleanupProof}($1,$2,$3)`, [token, value.user, value.step])) }
      catch (error: unknown) { cleanupDenied = code(error) }
      expect(cleanupDenied, "only the fixture owner may clean retained proof").toBe("42501")
      for (const [sql, values] of [
        [`SELECT ${fixture.schema}."token_ok"($1)`, [token]],
        [`SELECT ${fixture.schema}."mark_impl"($1,$2,$3,$4,$5,$6,$7,$8)`,
          [value.user, value.step, value.start, value.leaseOwner, value.leaseVersion, value.leaseStartedAt, true, value.proof]],
      ] as const) {
        let internalDenied: string | undefined
        try { await asRole(role, client => client.query(sql, [...values])) } catch (error: unknown) { internalDenied = code(error) }
        expect(internalDenied, "internal helper must not be callable by application roles").toBe("42501")
      }
    }
    expect(await register(value, expiry)).toBe(true)
  })

  it("uses isolated non-login owners and fixed-path functions without PUBLIC execute", async () => {
    const schema = fixture.schema.slice(1, -1), owner = fixture.ownerRole.slice(1, -1)
    const web = fixture.webRole.slice(1, -1), worker = fixture.workerRole.slice(1, -1)
    const roles = await pool.query<{ rolname: string; rolcanlogin: boolean; rolsuper: boolean; rolbypassrls: boolean }>(
      `SELECT rolname, rolcanlogin, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = ANY($1::text[])`, [[owner, web, worker]])
    expect(roles.rows).toHaveLength(3)
    expect(roles.rows.every(row => !row.rolcanlogin && !row.rolsuper && !row.rolbypassrls)).toBe(true)
    const access = await pool.query<{ webOwner: boolean; workerOwner: boolean; webWorker: boolean; workerWeb: boolean; webCreate: boolean; workerCreate: boolean }>(
      `SELECT pg_has_role($1,$3,'MEMBER') AS "webOwner", pg_has_role($2,$3,'MEMBER') AS "workerOwner",
        pg_has_role($1,$2,'MEMBER') AS "webWorker", pg_has_role($2,$1,'MEMBER') AS "workerWeb", has_schema_privilege($1,$4,'CREATE') AS "webCreate",
        has_schema_privilege($2,$4,'CREATE') AS "workerCreate"`, [web, worker, owner, schema])
    expect(access.rows[0]).toEqual({ webOwner: false, workerOwner: false, webWorker: false, workerWeb: false, webCreate: false, workerCreate: false })
    const functions = await pool.query<{ name: string; owner: string; definer: boolean; settings: string[] | null; publicExecute: boolean }>(
      `SELECT p.proname AS name, r.rolname AS owner, p.prosecdef AS definer, p.proconfig AS settings,
        EXISTS (SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) AS acl
          WHERE acl.grantee=0 AND acl.privilege_type='EXECUTE') AS "publicExecute"
       FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_roles r ON r.oid=p.proowner
       WHERE n.nspname=$1 AND p.proname=ANY($2::text[])`,
    [schema, ["register", "effect", "reclaim", "cleanup_proof", "token_ok", "mark_impl", "guard_write"]])
    expect(functions.rows).toHaveLength(7)
    expect(functions.rows.every(row => row.owner === owner && row.definer && !row.publicExecute
      && row.settings?.some(value => new RegExp(`^search_path=pg_catalog,\\s*"?${schema}"?$`).test(value)))).toBe(true)
  })

  it("rejects replay, stale identities, cross-owner and unavailable evidence", async () => {
    const value = identity(), expiry = await seed(value)
    for (const changed of [{ ...value, user: "wrong-user" }, { ...value, session: "wrong-session" },
      { ...value, turn: "wrong-turn" }, { ...value, root: "wrong-root" }, { ...value, leaseOwner: "wrong-worker" },
      { ...value, leaseVersion: value.leaseVersion + 1 }, { ...value, leaseStartedAt: new Date("2021-01-01T00:00:00.000Z") }]) {
      let refusal: string | undefined
      try { await register(changed, expiry) } catch (error: unknown) { refusal = code(error) }
      expect(refusal, "wrong origin must be rejected before registration").toBe("P0001")
    }
    expect(await state(value)).toBeUndefined()
    expect(await register(value, expiry)).toBe(true)
    let replayDenied: string | undefined
    try { await register(value, expiry) } catch (error: unknown) { replayDenied = code(error) }
    expect(replayDenied, "a model-start replay cannot create eligibility").toBe("P0001")
    for (const changed of [{ ...value, user: "other-user" }, { ...value, step: "other-step" },
      { ...value, start: "other-start" }, { ...value, leaseOwner: "other-worker" }, { ...value, leaseVersion: value.leaseVersion + 1 },
      { ...value, leaseStartedAt: new Date("2021-01-01T00:00:00.000Z") }]) {
      expect(await asRole(fixture.workerRole, client => transition(client, fixture.effect, changed))).toBe(false)
    }
    expect(await asRole(fixture.workerRole, client => transition(client, fixture.effect, value, "0".repeat(64)))).toBe(false)
    expect(await state(value)).toBe("eligible")
    const stale = identity(), expired = await seed(stale, true)
    let expiredDenied: string | undefined
    try { await register(stale, expired) } catch (error: unknown) { expiredDenied = code(error) }
    expect(expiredDenied, "an expired origin is never eligible").toBe("P0001")
    expect(await state(stale)).toBeUndefined()
  })

  it("does not register an already existing start without a prior proof", async () => {
    const value = identity(), expiry = await seed(value)
    await pool.query(`INSERT INTO ${fixture.events}
      (start_id, user_id, session_id, turn_id, root_id, step_id, root_attempt, lease_owner, lease_version, lease_started_at)
      VALUES ($1,$2,$3,$4,$5,$6,1,$7,$8,$9)`,
    [value.start, value.user, value.session, value.turn, value.root, value.step, value.leaseOwner, value.leaseVersion, value.leaseStartedAt])
    let denied: string | undefined
    try { await register(value, expiry) } catch (error: unknown) { denied = code(error) }
    expect(denied, "an already persisted start cannot gain a new proof").toBe("P0001")
    expect(await state(value)).toBeUndefined()
  })

  it("rejects a forged or unknown synthetic signed origin", async () => {
    const unknown = identity(), expiry = await seed(unknown, false, false)
    let denied: string | undefined
    try { await register(unknown, expiry) } catch (error: unknown) { denied = code(error) }
    expect(denied, "a live lease alone cannot create a signed origin").toBe("P0001")
    expect(await state(unknown)).toBeUndefined()
    const valid = identity(), validExpiry = await seed(valid)
    let forged: string | undefined
    try { await register({ ...valid, start: "forged-start" }, validExpiry) } catch (error: unknown) { forged = code(error) }
    expect(forged, "origin must bind the exact model start").toBe("P0001")
    expect(await state(valid)).toBeUndefined()
    expect(await register(valid, validExpiry)).toBe(true)
  })

  it("does not reuse one owner's synthetic signed token for another origin", async () => {
    const first = identity(), second = identity(), firstExpiry = await seed(first), secondExpiry = await seed(second)
    let denied: string | undefined
    try { await register(second, secondExpiry, first.proof) } catch (error: unknown) { denied = code(error) }
    expect(denied, "a different origin token cannot register this owner").toBe("P0001")
    expect(await state(second)).toBeUndefined()
    expect(await register(first, firstExpiry)).toBe(true)
    expect(await register(second, secondExpiry)).toBe(true)
    expect(await asRole(fixture.workerRole, client => transition(client, fixture.effect, second, first.proof))).toBe(false)
    expect(await state(second)).toBe("eligible")
  })

  it("retains the used origin across source deletion and privileged proof cleanup", async () => {
    const value = identity(), expiry = await seed(value)
    expect(await register(value, expiry)).toBe(true)
    await pool.query(`DELETE FROM ${fixture.live} WHERE user_id=$1 AND step_id=$2`, [value.user, value.step])
    await pool.query(`DELETE FROM ${fixture.events} WHERE start_id=$1`, [value.start])
    expect(await state(value)).toBe("eligible")
    expect(await asRole(fixture.workerRole, client => transition(client, fixture.effect, value))).toBe(false)
    await pool.query(`SELECT ${fixture.cleanupProof}($1,$2,$3)`, [token, value.user, value.step])
    expect(await state(value)).toBeUndefined()
    const retained = await pool.query<{ count: number }>(`SELECT count(*)::int AS count FROM ${fixture.start} WHERE start_id=$1`, [value.start])
    expect(retained.rows[0]?.count).toBe(1)
    const newExpiry = await seed(value, false, false)
    let replayDenied: string | undefined
    try { await register(value, newExpiry) } catch (error: unknown) { replayDenied = code(error) }
    expect(replayDenied, "cleanup must retain the origin tombstone").toBe("P0001")
    expect(await state(value)).toBeUndefined()
  })

  it("refuses both transitions if the exact original event is missing", async () => {
    const value = identity(), expiry = await seed(value)
    expect(await register(value, expiry)).toBe(true)
    await pool.query(`DELETE FROM ${fixture.events} WHERE start_id=$1`, [value.start])
    expect(await asRole(fixture.workerRole, client => transition(client, fixture.effect, value))).toBe(false)
    let outputWritten = false
    try {
      await asRole(fixture.workerRole, client => client.query(`INSERT INTO ${fixture.output}
        (user_id, step_id, start_id, lease_owner, lease_version, lease_started_at, body) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [value.user, value.step, value.start, value.leaseOwner, value.leaseVersion, value.leaseStartedAt, "synthetic"]), value.user)
      outputWritten = true
    } catch { /* Missing original event cannot authorize fixture output. */ }
    expect(outputWritten).toBe(false)
    await expire(value)
    expect(await asRole(fixture.workerRole, client => transition(client, fixture.reclaim, value))).toBe(false)
    expect(await state(value)).toBe("eligible")
  })

  it("rejects scope drift and Stop without changing retained eligibility", async () => {
    const value = identity(), expiry = await seed(value)
    expect(await register(value, expiry)).toBe(true)
    for (const [column, original] of [["session_id", value.session], ["turn_id", value.turn], ["root_id", value.root]] as const) {
      await pool.query(`UPDATE ${fixture.live} SET ${column}=$1 WHERE user_id=$2 AND step_id=$3`, ["foreign", value.user, value.step])
      expect(await asRole(fixture.workerRole, client => transition(client, fixture.effect, value))).toBe(false)
      await pool.query(`UPDATE ${fixture.live} SET ${column}=$1 WHERE user_id=$2 AND step_id=$3`, [original, value.user, value.step])
    }
    await pool.query(`UPDATE ${fixture.live} SET stop_requested=true WHERE user_id=$1 AND step_id=$2`, [value.user, value.step])
    expect(await asRole(fixture.workerRole, client => transition(client, fixture.effect, value))).toBe(false)
    await expire(value)
    expect(await asRole(fixture.workerRole, client => transition(client, fixture.reclaim, value))).toBe(false)
    expect(await state(value)).toBe("eligible")
  })

  it("refuses missing or non-next synthetic claim generations", async () => {
    const value = identity(), expiry = await seed(value)
    expect(await register(value, expiry)).toBe(true)
    await expire(value)
    await pool.query(`UPDATE ${fixture.live} SET claim_owner=NULL WHERE user_id=$1 AND step_id=$2`, [value.user, value.step])
    expect(await asRole(fixture.workerRole, client => transition(client, fixture.reclaim, value))).toBe(false)
    await pool.query(`UPDATE ${fixture.live} SET claim_owner='recovery', claim_version=lease_version+1 WHERE user_id=$1 AND step_id=$2`,
      [value.user, value.step])
    expect(await asRole(fixture.workerRole, client => transition(client, fixture.reclaim, value))).toBe(false)
    await pool.query(`UPDATE ${fixture.live} SET claim_version=lease_version+2 WHERE user_id=$1 AND step_id=$2`, [value.user, value.step])
    expect(await asRole(fixture.workerRole, client => transition(client, fixture.reclaim, value))).toBe(true)
    expect(await state(value)).toBe("reclaimed")
  })

  it("rejects a different tenant in the fixture RLS context", async () => {
    const value = identity(), expiry = await seed(value)
    expect(await register(value, expiry)).toBe(true)
    let denied: string | undefined
    try { await asRole(fixture.webRole, client => client.query(`INSERT INTO ${fixture.output}
      (user_id, step_id, start_id, lease_owner, lease_version, lease_started_at, body) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [value.user, value.step, value.start, value.leaseOwner, value.leaseVersion, value.leaseStartedAt, "synthetic"]), "other-user") }
    catch (error: unknown) { denied = code(error) }
    expect(denied).toBe("42501")
    expect(await state(value)).toBe("eligible")
  })

  it("does not mistake a caller-set tenant GUC for authenticated database identity", async () => {
    const value = identity(), expiry = await seed(value)
    expect(await register(value, expiry)).toBe(true)
    // This synthetic Web role can set any GUC; its write closes recovery rather than proving owner identity.
    await asRole(fixture.webRole, client => client.query(`INSERT INTO ${fixture.output}
      (user_id, step_id, start_id, lease_owner, lease_version, lease_started_at, body) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [value.user, value.step, value.start, value.leaseOwner, value.leaseVersion, value.leaseStartedAt, "synthetic"]), value.user)
    expect(await state(value)).toBe("effect_seen")
  })

  it("does not let a direct fixture output bypass the terminal transition", async () => {
    const value = identity(), expiry = await seed(value)
    expect(await register(value, expiry)).toBe(true)
    await asRole(fixture.workerRole, client => client.query(`INSERT INTO ${fixture.output}
      (user_id, step_id, start_id, lease_owner, lease_version, lease_started_at, body) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [value.user, value.step, value.start, value.leaseOwner, value.leaseVersion, value.leaseStartedAt, "synthetic"]), value.user)
    expect(await state(value)).toBe("effect_seen")
    await expire(value)
    expect(await asRole(fixture.workerRole, client => transition(client, fixture.reclaim, value))).toBe(false)
  })

  it("marks an existing fixture Step effect before permitting ordinary mutations", async () => {
    const value = identity(), expiry = await seed(value)
    await asRole(fixture.webRole, client => client.query(`INSERT INTO ${fixture.step}
      (user_id, step_id, start_id, lease_owner, lease_version, lease_started_at, body) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [value.user, value.step, value.start, value.leaseOwner, value.leaseVersion, value.leaseStartedAt, "initial"]), value.user)
    expect(await register(value, expiry)).toBe(true)
    await asRole(fixture.webRole, client => client.query(`UPDATE ${fixture.step} SET body = 'changed' WHERE user_id=$1 AND step_id=$2`,
      [value.user, value.step]), value.user)
    expect(await state(value)).toBe("effect_seen")
    await asRole(fixture.webRole, client => client.query(`DELETE FROM ${fixture.step} WHERE user_id=$1 AND step_id=$2`,
      [value.user, value.step]), value.user)
    expect(await state(value)).toBe("effect_seen")
    for (const role of [fixture.webRole, fixture.workerRole]) {
      for (const table of [fixture.step, fixture.output]) {
        let denied: string | undefined
        try { await asRole(role, client => client.query(`TRUNCATE ${table}`), value.user) }
        catch (error: unknown) { denied = code(error) }
        expect(denied, "fixture tables cannot be truncated around row triggers").toBe("42501")
      }
    }
  })

  it("commits effect first and refuses a concurrent reclaim", async () => {
    const value = identity(), expiry = await seed(value)
    expect(await register(value, expiry)).toBe(true)
    expect(await race(value, fixture.effect, fixture.reclaim)).toEqual({ first: true, second: false })
    expect(await state(value)).toBe("effect_seen")
    await expire(value)
    expect(await asRole(fixture.workerRole, client => transition(client, fixture.reclaim, value))).toBe(false)
  }, 15_000)

  it("commits reclaim first and refuses concurrent effect and direct output", async () => {
    const value = identity(), expiry = await seed(value)
    expect(await register(value, expiry)).toBe(true)
    await expire(value)
    expect(await race(value, fixture.reclaim, fixture.effect)).toEqual({ first: true, second: false })
    expect(await state(value)).toBe("reclaimed")
    // Even a forged future expiry cannot reset the retained terminal decision.
    await pool.query(`UPDATE ${fixture.live} SET lease_expires_at = clock_timestamp() + interval '5 minutes'
      WHERE user_id = $1 AND step_id = $2`, [value.user, value.step])
    let inserted = false
    try {
      await asRole(fixture.workerRole, client => client.query(`INSERT INTO ${fixture.output}
        (user_id, step_id, start_id, lease_owner, lease_version, lease_started_at, body) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [value.user, value.step, value.start, value.leaseOwner, value.leaseVersion, value.leaseStartedAt, "synthetic"]), value.user)
      inserted = true
    } catch { /* The fixture trigger must stop the write. */ }
    expect(inserted).toBe(false)
    const output = await pool.query<{ count: number }>(`SELECT count(*)::int AS count FROM ${fixture.output} WHERE user_id=$1 AND step_id=$2`, [value.user, value.step])
    expect(output.rows[0]?.count).toBe(0)
  }, 15_000)

  it("rechecks the database clock after waiting for the actual lease lock", async () => {
    const value = identity(), expiry = await seed(value, false, true, 3_000)
    expect(await register(value, expiry)).toBe(true)
    const owner = await pool.connect(), contender = await pool.connect()
    let pending: Promise<{ value?: boolean; error?: unknown }> | undefined
    try {
      await owner.query("BEGIN")
      const locked = await owner.query<{ unchanged: boolean }>(`SELECT lease_expires_at = $3::timestamptz AS unchanged
        FROM ${fixture.live} WHERE user_id = $1 AND step_id = $2 FOR UPDATE`, [value.user, value.step, expiry])
      expect(locked.rows).toHaveLength(1)
      expect(locked.rows[0]?.unchanged).toBe(true)
      const ownerPid = (await owner.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid
      const contenderPid = await beginWorker(contender)
      const start = await contender.query<{ transactionStartedBeforeExpiry: boolean; clockBeforeExpiry: boolean }>(
        `SELECT transaction_timestamp() < $1::timestamptz AS "transactionStartedBeforeExpiry",
          clock_timestamp() < $1::timestamptz AS "clockBeforeExpiry"`, [expiry])
      expect(start.rows[0]).toEqual({ transactionStartedBeforeExpiry: true, clockBeforeExpiry: true })
      pending = transition(contender, fixture.effect, value).then(value => ({ value }), error => ({ error }))
      await waitForExactBlocker(ownerPid, contenderPid)
      await waitForDatabaseClockAtOrAfter(expiry)
      await waitForExactBlocker(ownerPid, contenderPid)
      const committed = await owner.query("COMMIT")
      if (committed.command !== "COMMIT") throw new Error("effect_authority_expiry_commit_unconfirmed")
      const result = await pending
      if (result.error) throw result.error
      expect(result.value).toBe(false)
      await contender.query("ROLLBACK")
      expect(await state(value)).toBe("eligible")
    } finally {
      await owner.query("ROLLBACK").catch(() => undefined)
      if (pending) await pending.catch(() => undefined)
      await contender.query("ROLLBACK").catch(() => undefined)
      owner.release(); contender.release()
    }
  }, 15_000)
})


describeWithPostgres("disposable canonical model effect authority role controls", () => {
  const canonicalSuffix = randomUUID().replaceAll("-", "").slice(0, 20)
  const prefix = `oefc-${canonicalSuffix}-`
  const scope = { userId: `${prefix}user`, sessionId: `${prefix}session`, turnId: `${prefix}turn`,
    rootTaskId: `${prefix}root`, secret: randomBytes(32).toString("hex") }
  const started = new Date("2026-01-01T00:00:00.000Z")
  const step = `${prefix}step`, start = `${prefix}start`, owner = `${prefix}worker`
  const compact = Buffer.from(JSON.stringify(["applymate.orphan-model-start-binding.v1", scope.userId, scope.sessionId,
    scope.turnId, scope.rootTaskId, 1, step, start, owner, 1, started.toISOString()]), "utf8")
  let canonicalPool: Pool
  let canonical: Awaited<ReturnType<typeof createCanonicalEffectAuthorityFixture>>

  async function asCanonicalRole<T>(role: string, operation: (client: PoolClient) => Promise<T>, userId = scope.userId): Promise<T> {
    const client = await canonicalPool.connect()
    let committing = false, discard = false
    try {
      await client.query("BEGIN")
      await client.query(`SET LOCAL ROLE "${role}"`)
      await client.query("SELECT set_config('app.user_id', $1, true)", [userId])
      const value = await operation(client)
      committing = true
      const result = await client.query("COMMIT")
      if (result.command !== "COMMIT") throw new Error("canonical_effect_commit_unconfirmed")
      committing = false
      return value
    } catch (error: unknown) {
      if (committing) discard = true
      await client.query("ROLLBACK").catch(() => { discard = true })
      throw error
    } finally { client.release(discard) }
  }
  const callValues = () => [scope.userId, scope.sessionId, scope.turnId, scope.rootTaskId, step, start, owner, 1, started, compact]
  const call = (name: "register" | "close" | "validate") => `SELECT "${canonical.schema}"."${name}"($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS admitted`

  beforeAll(async () => {
    canonicalPool = new Pool({ connectionString: databaseUrl!, max: 4 })
    const client = await canonicalPool.connect()
    let ready = false
    try { canonical = await createCanonicalEffectAuthorityFixture(client, canonicalSuffix, scope); ready = true }
    finally { client.release(!ready) }
  })
  afterAll(async () => {
    try {
      if (canonical) {
        const client = await canonicalPool.connect()
        let completed = false
        try { await canonical.dispose(client); completed = true } finally { client.release(!completed) }
      }
    } finally { await canonicalPool?.end() }
  })

  it("keeps all private authority rows inaccessible to both restricted roles", async () => {
    const roles = await canonicalPool.query<{ rolcanlogin: boolean; rolsuper: boolean; rolbypassrls: boolean; rolinherit: boolean }>(
      `SELECT rolcanlogin, rolsuper, rolbypassrls, rolinherit FROM pg_roles WHERE rolname = ANY($1::text[])`,
      [[canonical.ownerRole, canonical.workerRole, canonical.webRole]])
    expect(roles.rows).toHaveLength(3)
    expect(roles.rows.every(role => !role.rolcanlogin && !role.rolsuper && !role.rolbypassrls && !role.rolinherit)).toBe(true)
    for (const role of [canonical.workerRole, canonical.webRole]) {
      for (const table of ["proof", "witness", "outbox_witness", "config", "secret"]) {
        for (const operation of [`SELECT * FROM "${canonical.schema}"."${table}"`,
          `INSERT INTO "${canonical.schema}"."${table}" DEFAULT VALUES`,
          `UPDATE "${canonical.schema}"."${table}" SET ${table === "secret" ? "secret" : table === "witness" || table === "outbox_witness" ? "xid" : table === "config" ? "user_id" : "state"} = NULL`,
          `DELETE FROM "${canonical.schema}"."${table}"`]) {
          let failure: unknown
          try { await asCanonicalRole(role, client => client.query(operation)) } catch (error: unknown) { failure = error }
          expect(code(failure)).toBe("42501")
        }
      }
    }
  })

  it("isolates role membership, schema creation, and fixed-path definer ownership", async () => {
    const access = await canonicalPool.query<{ webOwner: boolean; workerOwner: boolean; webWorker: boolean; workerWeb: boolean; webCreate: boolean; workerCreate: boolean }>(
      `SELECT pg_has_role($1,$3,'MEMBER') AS "webOwner", pg_has_role($2,$3,'MEMBER') AS "workerOwner",
        pg_has_role($1,$2,'MEMBER') AS "webWorker", pg_has_role($2,$1,'MEMBER') AS "workerWeb",
        has_schema_privilege($1,$4,'CREATE') AS "webCreate", has_schema_privilege($2,$4,'CREATE') AS "workerCreate"`,
      [canonical.webRole, canonical.workerRole, canonical.ownerRole, canonical.schema])
    expect(access.rows[0]).toEqual({ webOwner: false, workerOwner: false, webWorker: false,
      workerWeb: false, webCreate: false, workerCreate: false })
    const functions = await canonicalPool.query<{ owner: string; definer: boolean; settings: string[] | null; publicExecute: boolean }>(
      `SELECT r.rolname AS owner, p.prosecdef AS definer, p.proconfig AS settings,
        EXISTS (SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) AS acl
          WHERE acl.grantee=0 AND acl.privilege_type='EXECUTE') AS "publicExecute"
       FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_roles r ON r.oid=p.proowner
       WHERE n.nspname=$1 AND p.proname=ANY($2::text[])`, [canonical.schema, ["register", "close"]])
    expect(functions.rows).toHaveLength(2)
    expect(functions.rows.every(row => row.owner === canonical.ownerRole && row.definer && !row.publicExecute
      && row.settings?.some(value => new RegExp(`^search_path=pg_catalog,\\s*"?${canonical.schema}"?$`).test(value)))).toBe(true)
  })

  it("denies restricted roles update or delete on canonical start evidence", async () => {
    for (const role of [canonical.workerRole, canonical.webRole]) {
      for (const table of ["agent_events", "agent_outbox"]) {
        for (const statement of [`UPDATE public."${table}" SET "id" = "id" WHERE FALSE`,
          `DELETE FROM public."${table}" WHERE FALSE`]) {
          let failure: unknown
          try { await asCanonicalRole(role, client => client.query(statement)) } catch (error: unknown) { failure = error }
          expect(code(failure)).toBe("42501")
        }
      }
    }
  })

  it("denies the Web role the transition functions", async () => {
    for (const name of ["register", "close"] as const) {
      let failure: unknown
      try { await asCanonicalRole(canonical.webRole, client => client.query(call(name), callValues())) }
      catch (error: unknown) { failure = error }
      expect(code(failure)).toBe("42501")
    }
  })

  it("keeps the internal validation function private", async () => {
    for (const role of [canonical.workerRole, canonical.webRole]) {
      let failure: unknown
      try { await asCanonicalRole(role, client => client.query(call("validate"), callValues())) }
      catch (error: unknown) { failure = error }
      expect(code(failure)).toBe("42501")
    }
  })

  it("rejects missing canonical rows and foreign tenant without creating authority", async () => {
    for (const name of ["register", "close"] as const) {
      const missing = await asCanonicalRole(canonical.workerRole, client => client.query<{ admitted: boolean }>(call(name), callValues()))
      expect(missing.rows[0]?.admitted).toBe(false)
      const foreign = await asCanonicalRole(canonical.workerRole,
        client => client.query<{ admitted: boolean }>(call(name), callValues()), `${prefix}foreign-user`)
      expect(foreign.rows[0]?.admitted).toBe(false)
      const tampered = [...callValues()]
      tampered[9] = Buffer.from(JSON.stringify(["applymate.orphan-model-start-binding.v1", scope.userId, scope.sessionId,
        scope.turnId, scope.rootTaskId, 1, `${prefix}other-step`, start, owner, 1, started.toISOString()]), "utf8")
      const mismatch = await asCanonicalRole(canonical.workerRole, client => client.query<{ admitted: boolean }>(call(name), tampered))
      expect(mismatch.rows[0]?.admitted).toBe(false)
    }
    const rows = await canonicalPool.query<{ count: string }>(`SELECT count(*)::text AS count FROM "${canonical.schema}"."proof"`)
    expect(rows.rows[0]?.count).toBe("0")
  })

  it("closes a real canonical Store model start only after the restricted transaction COMMIT", async () => {
    vi.stubEnv("AGENT_WORKER_SECRET", scope.secret)
    const poolOptions = { connectionString: databaseUrl!, max: 2, connectionTimeoutMillis: 8_000,
      statement_timeout: 8_000, query_timeout: 8_000 }
    const driver = new Pool(poolOptions), observationPool = new Pool(poolOptions)
    const bounded = async <T>(pending: Promise<T>, stage: string): Promise<T> => {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        return await Promise.race([pending, new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`canonical_effect_${stage}_timeout`)), 8_000)
        })])
      } finally { if (timer) clearTimeout(timer) }
    }
    const tracked = new WeakSet<object>()
    let armCommit = false, resolved = false
    let releaseCommit!: () => void, signalCommit!: () => void
    const holdCommit = new Promise<void>(resolve => { releaseCommit = resolve })
    const observedCommit = new Promise<void>(resolve => { signalCommit = resolve })
    let closeTask: Promise<void> | undefined
    let seeded = false, failed = false
    let primaryFailure: unknown
    let runtimeRole: Awaited<ReturnType<typeof installCanonicalRuntimeRole>> | undefined
    const restrictedPool: TurnEnginePool = { connect: async () => {
      const client = await driver.connect()
      try { await client.query(`SET ROLE "${canonical.workerRole}"`) }
      catch (error: unknown) { client.release(true); throw error }
      const proxy = {
        query: async (sql: string, values?: unknown[]) => {
          const result = await client.query(sql, values)
          if (sql === "COMMIT" && armCommit) {
            armCommit = false
            signalCommit()
            await holdCommit
          }
          return result
        },
        release: (error?: Error | boolean) => client.release(error),
      } as unknown as PoolClient
      tracked.add(proxy)
      return proxy
    } }
    async function asScopedWorker<T>(userId: string, operation: (client: TurnEngineQueryClient) => Promise<T>): Promise<T> {
      const client = await restrictedPool.connect()
      let failed = false, discard = false
      try {
        await client.query("BEGIN")
        await client.query("SELECT set_config('app.user_id',$1,true)", [userId])
        return await operation(client)
      } catch (error: unknown) {
        failed = true
        throw error
      } finally {
        try {
          const result = await client.query("ROLLBACK")
          if (result.command !== "ROLLBACK") throw new Error("canonical_effect_probe_rollback_unconfirmed")
        } catch (error: unknown) {
          discard = true
          if (!failed) throw error
        } finally { client.release(discard ? new Error("canonical_effect_probe_rollback_unconfirmed") : undefined) }
      }
    }
    let startFacts: OrphanModelStartFacts | undefined
    let startXid: string | undefined, closeXid: string | undefined
    const transition = async (client: TurnEngineQueryClient, facts: OrphanModelStartFacts, name: "register" | "close") => {
      expect(tracked.has(client)).toBe(true)
      await assertCanonicalRuntimeRole(client, { workerRole: canonical.workerRole, ownerRole: canonical.ownerRole,
        userId: scope.userId, sessionId: scope.sessionId, turnId: scope.turnId, rootTaskId: scope.rootTaskId })
      const tx = await client.query<{ xid: string; userId: string; currentUser: string }>(
        `SELECT pg_current_xact_id()::text AS xid, current_setting('app.user_id',true) AS "userId", current_user AS "currentUser"`)
      expect(tx.rows).toHaveLength(1)
      expect(tx.rows[0]?.userId).toBe(scope.userId)
      expect(tx.rows[0]?.currentUser).toBe(canonical.workerRole)
      const bytes = Buffer.from(JSON.stringify([facts.schemaVersion, facts.userId, facts.sessionId, facts.turnId,
        facts.rootTaskId, facts.rootAttempt, facts.stepId, facts.modelStartedEventId, facts.leaseOwnerId, facts.leaseVersion, facts.leaseStartedAt]), "utf8")
      const result = await client.query<{ admitted: boolean }>(call(name), [facts.userId, facts.sessionId, facts.turnId, facts.rootTaskId,
        facts.stepId, facts.modelStartedEventId, facts.leaseOwnerId, facts.leaseVersion, new Date(facts.leaseStartedAt), bytes])
      if (name === "register") { startFacts = facts; startXid = tx.rows[0]?.xid }
      else { closeXid = tx.rows[0]?.xid; if (result.rows[0]?.admitted === true) armCommit = true }
      return result.rows[0]?.admitted === true
    }
    try {
      const seedClient = await observationPool.connect()
      let seedComplete = false
      let runtime: Awaited<ReturnType<typeof seedCanonicalEffectRuntime>>
      try { seeded = true; runtime = await seedCanonicalEffectRuntime(seedClient, scope); seedComplete = true }
      finally { seedClient.release(!seedComplete) }
      const roleClient = await observationPool.connect()
      let installed = false
      try {
        runtimeRole = await installCanonicalRuntimeRole(roleClient, { workerRole: canonical.workerRole,
          ownerRole: canonical.ownerRole, userId: scope.userId, sessionId: scope.sessionId,
          turnId: scope.turnId, rootTaskId: scope.rootTaskId })
        installed = true
      } finally { roleClient.release(!installed) }
      const authority = prepareOrphanModelStartAuthority(restrictedPool,
        (client, facts) => transition(client, facts, "register"), (client, facts) => transition(client, facts, "close"))
      const store = createPgTurnEngineStore(restrictedPool, undefined, { orphanModelStartAuthority: authority })
      const agenda = await prepareCanonicalEffectAgenda(store, restrictedPool, runtime)
      if (!agenda.step.ordinaryAgenda) throw new Error("canonical_effect_missing_ordinary_agenda")
      const modelStartId = `${runtime.stepId}:model-start`
      const writer = {}
      prepareOrphanModelEffectWriter(writer, store, runtime.owner)
      const admitted = await appendWithOrphanModelEffect(writer, "model.started", runtime.stepId, () => store.appendEvent({
        owner: runtime.owner, id: modelStartId, type: "model.started", itemId: null, correlationId: runtime.stepId,
        causationId: agenda.agendaEventId, idempotencyKey: `turn:${scope.turnId}:event:model-started:${runtime.stepId}`,
        payload: { ...runtime.profile, taskId: scope.rootTaskId },
      }, agenda.step.ordinaryAgenda))
      expect(admitted.id).toBe(modelStartId)
      if (!startFacts || !startXid) throw new Error("canonical_effect_start_not_registered")
      const facts: OrphanModelStartFacts = startFacts
      const locator = orphanModelStartWitnessLocator(facts, scope.secret)
      if (!locator) throw new Error("canonical_effect_start_locator_missing")
      const event = await observationPool.query(`SELECT 1 FROM "agent_events" WHERE "id"=$1 AND "sessionId"=$2 AND "turnId"=$3
        AND "taskId"=$4 AND "type"='model.started' AND "actor"='orchestrator' AND "correlationId"=$5`,
      [modelStartId, scope.sessionId, scope.turnId, scope.rootTaskId, runtime.stepId])
      expect(event.rows).toHaveLength(1)
      const witness = await observationPool.query<{ id: string; topic: string; aggregateId: string; idempotencyKey: string; payload: unknown }>(
        `SELECT "id","topic","aggregateId","idempotencyKey","payload" FROM "agent_outbox" WHERE "id"=$1`, [locator.id])
      expect(witness.rows).toHaveLength(1)
      expect(verifyOrphanModelStartWitness(witness.rows[0], facts, scope.secret)).toBe(true)
      const proof = await observationPool.query<{ state: string; eventXid: string; outboxXid: string }>(
        `SELECT p.state, e.xid AS "eventXid", o.xid AS "outboxXid" FROM "${canonical.schema}"."proof" p
         JOIN "${canonical.schema}"."witness" e ON e.event_id=p.start_id
         JOIN "${canonical.schema}"."outbox_witness" o ON o.outbox_id=$3
         WHERE p.user_id=$1 AND p.step_id=$2`, [scope.userId, runtime.stepId, locator.id])
      expect(proof.rows).toHaveLength(1)
      expect(proof.rows[0]?.state).toBe("eligible")
      expect(proof.rows[0]?.eventXid).toBe(startXid)
      expect(proof.rows[0]?.outboxXid).toBe(startXid)
      for (const [table, id] of [["agent_events", modelStartId], ["agent_outbox", locator.id]] as const) {
        const read = (userId: string) => asScopedWorker(userId, client => client.query(`SELECT "id" FROM "${table}" WHERE "id"=$1`, [id]))
        expect((await read(scope.userId)).rows).toHaveLength(1)
        expect((await read(`${prefix}other-user`)).rows).toHaveLength(0)
        let failure: unknown
        try { await asScopedWorker(scope.userId, client => client.query(`UPDATE "${table}" SET "id"="id" WHERE "id"=$1`, [id])) }
        catch (error: unknown) { failure = error }
        expect(code(failure)).toBe("42501")
      }
      const exactArgs = [facts.userId, facts.sessionId, facts.turnId, facts.rootTaskId, facts.stepId, facts.modelStartedEventId,
        facts.leaseOwnerId, facts.leaseVersion, new Date(facts.leaseStartedAt), Buffer.from(JSON.stringify([
          facts.schemaVersion, facts.userId, facts.sessionId, facts.turnId, facts.rootTaskId, facts.rootAttempt, facts.stepId,
          facts.modelStartedEventId, facts.leaseOwnerId, facts.leaseVersion, facts.leaseStartedAt]), "utf8")]
      const foreign = await asScopedWorker(`${prefix}other-user`, client => client.query<{ admitted: boolean }>(call("close"), exactArgs))
      expect(foreign.rows[0]?.admitted).toBe(false)
      const originalPayload = witness.rows[0]!.payload
      await observationPool.query(`UPDATE "agent_outbox" SET "payload"=jsonb_set("payload",'{mac}',to_jsonb(CASE WHEN "payload"->>'mac'=repeat('0',64) THEN repeat('1',64) ELSE repeat('0',64) END),false) WHERE "id"=$1`, [locator.id])
      try {
        const forged = await asScopedWorker(scope.userId, client => client.query<{ admitted: boolean }>(call("close"), exactArgs))
        expect(forged.rows[0]?.admitted).toBe(false)
      } finally {
        await observationPool.query(`UPDATE "agent_outbox" SET "payload"=$2::jsonb WHERE "id"=$1`, [locator.id, JSON.stringify(originalPayload)])
      }
      closeTask = closeOrphanModelEffectForStep(writer, runtime.stepId).then(() => { resolved = true })
      await bounded(Promise.race([observedCommit, closeTask.then(() => { throw new Error("canonical_effect_close_not_held") })]), "commit_marker")
      expect(resolved).toBe(false)
      expect(closeXid).toBeTruthy()
      expect(closeXid).not.toBe(startXid)
      const closed = await observationPool.query<{ state: string }>(
        `SELECT state FROM "${canonical.schema}"."proof" WHERE user_id=$1 AND step_id=$2`, [scope.userId, runtime.stepId])
      expect(closed.rows[0]?.state).toBe("effect_seen")
      releaseCommit()
      await bounded(closeTask, "close_join")
      expect(resolved).toBe(true)
      await expect(closeOrphanModelEffectForStep(writer, runtime.stepId)).rejects.toThrow("orphan_model_effect_unavailable")
    } catch (error: unknown) {
      failed = true
      primaryFailure = error
      throw error
    } finally {
      releaseCommit()
      let cleanupFailure: unknown, cleanupFailed = false
      const cleanup = async (stage: string, operation: () => Promise<unknown>) => {
        try { await bounded(operation(), stage) } catch (error: unknown) { if (!cleanupFailed) cleanupFailure = error; cleanupFailed = true }
      }
      if (closeTask) await cleanup("close_cleanup", () => closeTask!)
      await cleanup("pool_cleanup", () => driver.end())
      if (runtimeRole) await cleanup("role_cleanup", async () => {
        const client = await observationPool.connect()
        let disposed = false
        try { await runtimeRole!.dispose(client); disposed = true } finally { client.release(!disposed) }
      })
      if (seeded) {
        await cleanup("outbox_cleanup", () => observationPool.query({ text: `DELETE FROM "agent_outbox" WHERE "aggregateId"=$1`, values: [scope.sessionId] }))
        await cleanup("session_cleanup", () => observationPool.query({ text: `DELETE FROM "agent_sessions" WHERE "id"=$1 AND "userId"=$2`, values: [scope.sessionId, scope.userId] }))
        await cleanup("user_cleanup", () => observationPool.query({ text: `DELETE FROM "User" WHERE "id"=$1`, values: [scope.userId] }))
      }
      await cleanup("observation_pool_cleanup", () => observationPool.end())
      vi.unstubAllEnvs()
      if (cleanupFailed && failed) throw new AggregateError([primaryFailure, cleanupFailure], "canonical_effect_test_and_cleanup_failed")
      if (cleanupFailed) throw cleanupFailure
    }
  }, 15_000)
})
