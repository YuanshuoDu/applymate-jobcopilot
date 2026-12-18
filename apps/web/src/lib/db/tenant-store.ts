import type { Prisma } from '@prisma/client'
import { createTenantContextProof, type TenantDatabaseIdentity } from './tenant-context-proof'

const USER_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/
const ROLE_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/

type TenantStore = {
  userId: string
  inTransaction: boolean
  authenticatedAuthVersion: number | null
}

type TenantStorage = {
  getStore(): TenantStore | undefined
  enterWith(store: TenantStore): void
  run<T>(store: TenantStore, callback: () => T): T
}

function createTenantStorage(): TenantStorage | null {
  if (typeof window !== 'undefined') return null
  try {
    // Keep the Node-only module out of the browser dependency graph. This file
    // is also imported by shared model configuration used in client pages.
    const nodeRequire = eval('require') as (moduleName: string) => { AsyncLocalStorage: unknown }
    const AsyncLocalStorageConstructor = nodeRequire('node:async_hooks').AsyncLocalStorage as new <T>() => TenantStorage
    return new AsyncLocalStorageConstructor<TenantStore>()
  } catch {
    return null
  }
}

const storage = createTenantStorage()
let browserFallbackUserId: string | null = null

export function validateTenantUserId(userId: string) {
  if (!USER_ID_PATTERN.test(userId)) throw new Error('Invalid tenant user id')
}

export function currentTenantUserId() {
  return storage?.getStore()?.userId ?? browserFallbackUserId
}

export function isTenantContextAuthenticated(userId: string) {
  const current = storage?.getStore()
  return current?.userId === userId && Number.isSafeInteger(current.authenticatedAuthVersion)
    && (current.authenticatedAuthVersion ?? -1) >= 0
}

export function currentTenantAuthVersion(userId: string) {
  const current = storage?.getStore()
  return current?.userId === userId && isTenantContextAuthenticated(userId)
    ? current.authenticatedAuthVersion
    : null
}

export function activateTenantContext(userId: string) {
  validateTenantUserId(userId)
  if (storage) storage.enterWith({ userId, inTransaction: false, authenticatedAuthVersion: null })
  else browserFallbackUserId = userId
}

export function markTenantContextAuthenticated(userId: string, authVersion: number) {
  validateTenantUserId(userId)
  if (!Number.isSafeInteger(authVersion) || authVersion < 0) return
  const current = storage?.getStore()
  if (current?.userId === userId) current.authenticatedAuthVersion = authVersion
}

export function runWithTenantContext<T>(userId: string, callback: () => T): T {
  validateTenantUserId(userId)
  if (!storage) throw new Error('Tenant request context is unavailable')
  const parent = storage.getStore()
  const authenticatedAuthVersion = parent?.userId === userId ? parent.authenticatedAuthVersion : null
  return storage.run({ userId, inTransaction: false, authenticatedAuthVersion }, callback)
}

export function runTenantTransaction<T>(userId: string, callback: () => Promise<T>) {
  validateTenantUserId(userId)
  if (storage) {
    const parent = storage.getStore()
    const authenticatedAuthVersion = parent?.userId === userId ? parent.authenticatedAuthVersion : null
    return storage.run({ userId, inTransaction: true, authenticatedAuthVersion }, callback)
  }
  return callback()
}

export function tenantRlsEnabled() {
  return process.env.RLS_RUNTIME_MODE === 'on' && Boolean(process.env.RLS_CANDIDATE_ROLE?.trim())
}

function quotedCandidateRole() {
  const role = process.env.RLS_CANDIDATE_ROLE?.trim() ?? ''
  if (!ROLE_PATTERN.test(role)) throw new Error('Invalid RLS_CANDIDATE_ROLE')
  return `"${role}"`
}

export async function configureTenantTransaction(tx: Prisma.TransactionClient, userId: string) {
  validateTenantUserId(userId)
  await tx.$executeRaw`SELECT set_config('app.user_id', ${userId}, true)`
  if (!tenantRlsEnabled()) return
  await tx.$executeRawUnsafe(`SET LOCAL ROLE ${quotedCandidateRole()}`)
  let proof: { payload: string; signature: string } | null = null
  if (isTenantContextAuthenticated(userId)) {
    const identities = await tx.$queryRaw<Array<{
      backend_pid: number
      transaction_id: string
      database_name: string
      session_user: string
      active_role: string
    }>>`
      SELECT pg_backend_pid() AS backend_pid, txid_current()::text AS transaction_id,
        current_database()::text AS database_name,
        session_user::text AS session_user, current_setting('role', true) AS active_role
    `
    if (identities.length === 1 && identities[0]) {
      const identity: TenantDatabaseIdentity = {
        backendPid: identities[0].backend_pid,
        transactionId: identities[0].transaction_id,
        databaseName: identities[0].database_name,
        sessionUser: identities[0].session_user,
        activeRole: identities[0].active_role,
      }
      const authVersion = currentTenantAuthVersion(userId)
      if (authVersion !== null) proof = await createTenantContextProof(userId, authVersion, identity)
    }
  }
  await tx.$executeRaw`SELECT set_config('app.tenant_context_proof', ${proof?.payload ?? ''}, true)`
  await tx.$executeRaw`SELECT set_config('app.tenant_context_signature', ${proof?.signature ?? ''}, true)`
}
