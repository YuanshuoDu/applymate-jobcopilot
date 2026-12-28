export interface ChildFollowUpRequestScope {
  readonly sessionId: string
  readonly turnId: string
  readonly taskId: string
  readonly attemptCount: number
}

export type ChildFollowUpPrepareResult =
  | { readonly kind: 'ready'; readonly clientMessageId: string; readonly persistence: 'tab' | 'memory'; readonly reused: boolean }
  | { readonly kind: 'confirm_new'; readonly reason: 'different_pending' | 'unavailable' | 'malformed' }
  | { readonly kind: 'blocked'; readonly reason: 'invalid_request' | 'secure_id_unavailable' | 'in_flight' | 'scope_changed' }

interface FollowUpStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}
interface StoredPending extends ChildFollowUpRequestScope {
  readonly version: 1
  readonly state: 'pending'
  readonly fingerprint: string
  readonly clientMessageId: string
}
type StoredEntry = StoredPending
interface MemoryEntry {
  readonly state: 'pending' | 'accepted'
  readonly fingerprint: string | null
  readonly normalizedText: string | null
  readonly clientMessageId: string | null
  readonly persistence: 'tab' | 'memory'
  readonly requiresExplicitSend: boolean
  readonly pendingCleared: boolean
}
interface RegistryEnvironment {
  readonly getStorage: () => FollowUpStorage | null
  readonly getCrypto: () => Crypto | null
}

const STORAGE_PREFIX = 'applymate:child-follow-up:v1:'
const registryEnvironment: RegistryEnvironment = {
  getStorage: () => {
    try { return typeof window === 'undefined' ? null : window.sessionStorage } catch { return null }
  },
  getCrypto: () => {
    try { return typeof globalThis.crypto === 'undefined' ? null : globalThis.crypto } catch { return null }
  },
}

export class ChildFollowUpRequestRegistry {
  private readonly memory = new Map<string, MemoryEntry>()
  private readonly inFlight = new Map<string, string>()
  private readonly preparing = new Set<string>()

  constructor(private readonly environment: RegistryEnvironment = registryEnvironment) {}

  async prepare(scope: ChildFollowUpRequestScope, text: string, sendAsNew = false, stillCurrent: () => boolean = () => true): Promise<ChildFollowUpPrepareResult> {
    return this.resolve(scope, text, sendAsNew, stillCurrent, false)
  }

  async reserveForSend(scope: ChildFollowUpRequestScope, text: string, sendAsNew = false, stillCurrent: () => boolean = () => true): Promise<ChildFollowUpPrepareResult> {
    return this.resolve(scope, text, sendAsNew, stillCurrent, true)
  }

  private async resolve(scope: ChildFollowUpRequestScope, text: string, sendAsNew: boolean, stillCurrent: () => boolean, reserve: boolean): Promise<ChildFollowUpPrepareResult> {
    const normalizedText = typeof text === 'string' ? text.trim() : ''
    if (!validScope(scope) || !normalizedText || normalizedText.length > 20_000) return { kind: 'blocked', reason: 'invalid_request' }
    const key = scopeKey(scope)
    if (this.inFlight.has(key) || this.preparing.has(key)) return { kind: 'blocked', reason: 'in_flight' }
    this.preparing.add(key)
    try { return await this.resolveReserved(scope, normalizedText, sendAsNew, stillCurrent, reserve, key) }
    finally { this.preparing.delete(key) }
  }

  private async resolveReserved(scope: ChildFollowUpRequestScope, normalizedText: string, sendAsNew: boolean,
    stillCurrent: () => boolean, reserve: boolean, key: string): Promise<ChildFollowUpPrepareResult> {
    const storage = safeStorage(this.environment)
    const stored = storage ? readStored(storage, key, scope) : { kind: 'unavailable' as const }
    const memoryEntry = this.memory.get(key)
    const fingerprint = await fingerprintFor(scope, normalizedText, this.environment)
    if (!stillCurrent()) return { kind: 'blocked', reason: 'scope_changed' }
    const prior = memoryEntry?.state === 'pending' ? memoryEntry : memoryEntry?.state === 'accepted'
      ? null : stored.kind === 'entry' ? memoryFromStored(stored.entry) : null
    const compared = prior ? compareText(prior, normalizedText, fingerprint) : null

    if (!sendAsNew) {
      if (stored.kind === 'malformed' && !memoryEntry) return { kind: 'confirm_new', reason: 'malformed' }
      if (stored.kind === 'unavailable' && !memoryEntry) return { kind: 'confirm_new', reason: 'unavailable' }
      if (prior) {
        if (compared === null) return { kind: 'confirm_new', reason: 'unavailable' }
        if (prior.requiresExplicitSend) return { kind: 'confirm_new', reason: 'unavailable' }
        if (!compared) return { kind: 'confirm_new', reason: 'different_pending' }
        if (!prior.clientMessageId) return { kind: 'confirm_new', reason: 'malformed' }
        this.memory.set(key, { ...prior, normalizedText: fingerprint ? null : normalizedText })
        return this.ready(key, prior.clientMessageId, prior.persistence, true, reserve)
      }
      if (!storage || !fingerprint) return { kind: 'confirm_new', reason: 'unavailable' }
    }

    const clientMessageId = secureRequestId(this.environment)
    if (!clientMessageId) return { kind: 'blocked', reason: 'secure_id_unavailable' }
    const canPersist = Boolean(storage && stored.kind !== 'unavailable' && fingerprint)
    if (!canPersist && storage) {
      try { storage.removeItem(key) } catch { /* The in-memory key remains usable only in this page. */ }
    }
    const pending: StoredPending | null = canPersist ? { ...scope, version: 1, state: 'pending', fingerprint: fingerprint!, clientMessageId } : null
    let persistence: 'tab' | 'memory' = 'memory'
    if (pending && storage) {
      try { storage.setItem(key, JSON.stringify(pending)); persistence = 'tab' } catch { persistence = 'memory' }
    }
    this.memory.set(key, { state: 'pending', fingerprint, normalizedText: fingerprint ? null : normalizedText, clientMessageId, persistence,
      requiresExplicitSend: persistence === 'memory' && !sendAsNew, pendingCleared: false })
    if (persistence === 'memory' && !sendAsNew) return { kind: 'confirm_new', reason: 'unavailable' }
    return this.ready(key, clientMessageId, persistence, false, reserve)
  }

  private ready(key: string, clientMessageId: string, persistence: 'tab' | 'memory', reused: boolean, reserve: boolean): ChildFollowUpPrepareResult {
    if (reserve) this.inFlight.set(key, clientMessageId)
    return { kind: 'ready', clientMessageId, persistence, reused }
  }

  finish(scope: ChildFollowUpRequestScope, clientMessageId: string): void {
    const key = scopeKey(scope)
    if (this.inFlight.get(key) === clientMessageId) this.inFlight.delete(key)
  }

  confirm(scope: ChildFollowUpRequestScope, clientMessageId: string, ackPresented: boolean): { readonly pendingCleared: boolean; readonly persistence: 'tab' | 'memory' } {
    if (!validScope(scope) || !clientMessageId) return { pendingCleared: false, persistence: 'memory' }
    const key = scopeKey(scope)
    const memoryEntry = this.memory.get(key)
    if (memoryEntry?.state === 'accepted' && memoryEntry.clientMessageId === clientMessageId) {
      return { pendingCleared: memoryEntry.pendingCleared, persistence: memoryEntry.persistence }
    }
    if (memoryEntry?.clientMessageId && memoryEntry.clientMessageId !== clientMessageId) return { pendingCleared: false, persistence: 'memory' }
    const storage = safeStorage(this.environment)
    const stored = storage ? readStored(storage, key, scope) : { kind: 'unavailable' as const }
    const entry = stored.kind === 'entry' && stored.entry.state === 'pending'
      && stored.entry.clientMessageId === clientMessageId ? stored.entry : null
    if (!entry && !memoryEntry?.clientMessageId) return { pendingCleared: false, persistence: 'memory' }
    if (!ackPresented) return { pendingCleared: false, persistence: entry ? 'tab' : memoryEntry?.persistence ?? 'memory' }
    if (storage && entry) {
      try {
        storage.removeItem(key)
        this.memory.set(key, { ...memoryFromStored(entry), state: 'accepted', clientMessageId, persistence: 'tab',
          requiresExplicitSend: false, pendingCleared: true })
        return { pendingCleared: true, persistence: 'tab' }
      } catch {
        this.memory.set(key, { ...memoryFromStored(entry), state: 'accepted', clientMessageId, requiresExplicitSend: false,
          persistence: 'memory', pendingCleared: false })
        return { pendingCleared: false, persistence: 'memory' }
      }
    }
    if (memoryEntry?.clientMessageId === clientMessageId) {
      const noStoredPending = stored.kind === 'empty' || (!storage && memoryEntry.persistence === 'memory')
      this.memory.set(key, { ...memoryEntry, state: 'accepted', clientMessageId, normalizedText: null, requiresExplicitSend: false,
        pendingCleared: noStoredPending })
      return { pendingCleared: noStoredPending, persistence: 'memory' }
    }
    return { pendingCleared: false, persistence: 'memory' }
  }
}

export const childFollowUpRequestRegistry = new ChildFollowUpRequestRegistry()

function safeStorage(environment: RegistryEnvironment): FollowUpStorage | null {
  try { return environment.getStorage() } catch { return null }
}
function scopeKey(scope: ChildFollowUpRequestScope): string {
  return `${STORAGE_PREFIX}${JSON.stringify([scope.sessionId, scope.turnId, scope.taskId, scope.attemptCount])}`
}
function validScope(scope: ChildFollowUpRequestScope): boolean {
  return Boolean(scope && [scope.sessionId, scope.turnId, scope.taskId].every(value => typeof value === 'string' && value.length > 0 && value.length <= 256)
    && Number.isSafeInteger(scope.attemptCount) && scope.attemptCount > 0)
}
function readStored(storage: FollowUpStorage, key: string, scope: ChildFollowUpRequestScope):
  | { readonly kind: 'empty' } | { readonly kind: 'entry'; readonly entry: StoredEntry } | { readonly kind: 'malformed' } | { readonly kind: 'unavailable' } {
  let raw: string | null
  try { raw = storage.getItem(key) } catch { return { kind: 'unavailable' } }
  if (raw === null) return { kind: 'empty' }
  try {
    const value = JSON.parse(raw) as unknown
    if (!validStoredEntry(value, scope)) return { kind: 'malformed' }
    return { kind: 'entry', entry: value }
  } catch { return { kind: 'malformed' } }
}
function validStoredEntry(value: unknown, scope: ChildFollowUpRequestScope): value is StoredEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  const common = ['version', 'state', 'sessionId', 'turnId', 'taskId', 'attemptCount', 'fingerprint']
  const expected = [...common, 'clientMessageId']
  if (Object.keys(row).length !== expected.length || Object.keys(row).some(key => !expected.includes(key))) return false
  if (row.version !== 1 || row.sessionId !== scope.sessionId || row.turnId !== scope.turnId || row.taskId !== scope.taskId
    || row.attemptCount !== scope.attemptCount || typeof row.fingerprint !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(row.fingerprint)) return false
  return row.state === 'pending' && typeof row.clientMessageId === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(row.clientMessageId)
}
function memoryFromStored(entry: StoredEntry): MemoryEntry {
  return { state: 'pending', fingerprint: entry.fingerprint, normalizedText: null,
    clientMessageId: entry.clientMessageId, persistence: 'tab', requiresExplicitSend: false, pendingCleared: false }
}
function compareText(entry: MemoryEntry, text: string, fingerprint: string | null): boolean | null {
  if (fingerprint && entry.fingerprint) return fingerprint === entry.fingerprint
  return entry.normalizedText === null ? null : entry.normalizedText === text
}
async function fingerprintFor(scope: ChildFollowUpRequestScope, text: string, environment: RegistryEnvironment): Promise<string | null> {
  let crypto: Crypto | null
  try { crypto = environment.getCrypto() } catch { return null }
  if (!crypto?.subtle || typeof TextEncoder === 'undefined') return null
  try {
    // This unsalted hash is only a comparison key and must be treated as potentially sensitive metadata.
    const bytes = new TextEncoder().encode(JSON.stringify([scope.sessionId, scope.turnId, scope.taskId, scope.attemptCount, text]))
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
    return `sha256:${Array.from(digest, value => value.toString(16).padStart(2, '0')).join('')}`
  } catch { return null }
}
function secureRequestId(environment: RegistryEnvironment): string | null {
  let crypto: Crypto | null
  try { crypto = environment.getCrypto() } catch { return null }
  if (!crypto) return null
  try {
    const generated = crypto.randomUUID?.()
    if (validRequestId(generated)) return generated
  } catch { /* Fall through to secure random bytes. */ }
  try {
    if (!crypto.getRandomValues) return null
    const bytes = crypto.getRandomValues(new Uint8Array(16))
    bytes[6] = (bytes[6]! & 0x0f) | 0x40
    bytes[8] = (bytes[8]! & 0x3f) | 0x80
    const hex = Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('')
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
  } catch { return null }
}
function validRequestId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
}
