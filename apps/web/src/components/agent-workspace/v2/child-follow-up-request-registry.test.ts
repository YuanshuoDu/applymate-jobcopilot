import { webcrypto } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'

import { ChildFollowUpRequestRegistry, type ChildFollowUpRequestScope } from './child-follow-up-request-registry'

const scope: ChildFollowUpRequestScope = { sessionId: 'session-a', turnId: 'turn-a', taskId: 'task-a', attemptCount: 2 }

class TestStorage {
  readonly values = new Map<string, string>()
  failRead = false
  failWrite = false
  failRemove = false
  getItem(key: string): string | null { if (this.failRead) throw new Error('read blocked'); return this.values.get(key) ?? null }
  setItem(key: string, value: string): void { if (this.failWrite) throw new Error('write blocked'); this.values.set(key, value) }
  removeItem(key: string): void { if (this.failRemove) throw new Error('remove blocked'); this.values.delete(key) }
}

function registry(storage: TestStorage | null = new TestStorage(), crypto: Crypto | null = webcrypto as unknown as Crypto): ChildFollowUpRequestRegistry {
  return new ChildFollowUpRequestRegistry({ getStorage: () => storage, getCrypto: () => crypto })
}

function requestId(seed: number): string { return `00000000-0000-4000-8000-${seed.toString(16).padStart(12, '0')}` }

describe('ChildFollowUpRequestRegistry', () => {
  it('reuses the exact pending ID after attach view remount and same-tab reload without storing the body', async () => {
    const storage = new TestStorage()
    const first = await registry(storage).prepare(scope, '  Continue the exact task.  ')
    expect(first.kind).toBe('ready')
    if (first.kind !== 'ready') return
    expect(first.persistence).toBe('tab')
    const raw = [...storage.values.values()][0]!
    expect(raw).not.toContain('Continue the exact task.')
    expect(raw).toContain('sha256:')

    const reopened = await registry(storage).prepare(scope, 'Continue the exact task.')
    expect(reopened).toEqual({ kind: 'ready', clientMessageId: first.clientMessageId, persistence: 'tab', reused: true })
  })

  it('keeps normalized text and all session, turn, task, and attempt dimensions in the lookup scope', async () => {
    const storage = new TestStorage()
    const first = await registry(storage).prepare(scope, 'Same body')
    const changedText = await registry(storage).prepare(scope, 'Different body')
    expect(changedText).toEqual({ kind: 'confirm_new', reason: 'different_pending' })
    const changedScope = [
      { ...scope, sessionId: 'session-b' }, { ...scope, turnId: 'turn-b' },
      { ...scope, taskId: 'task-b' }, { ...scope, attemptCount: 3 },
    ]
    for (const candidate of changedScope) {
      const next = await registry(storage).prepare(candidate, 'Same body')
      expect(next.kind).toBe('ready')
      if (first.kind === 'ready' && next.kind === 'ready') expect(next.clientMessageId).not.toBe(first.clientMessageId)
    }
  })

  it('requires an explicit new-send choice for a changed message and reports the possible duplicate', async () => {
    const storage = new TestStorage()
    const instance = registry(storage)
    const first = await instance.prepare(scope, 'First message')
    const blocked = await instance.prepare(scope, 'Second message')
    const newMessage = await instance.prepare(scope, 'Second message', true)
    expect(blocked).toEqual({ kind: 'confirm_new', reason: 'different_pending' })
    expect(first.kind).toBe('ready')
    expect(newMessage.kind).toBe('ready')
    if (first.kind === 'ready' && newMessage.kind === 'ready') expect(newMessage.clientMessageId).not.toBe(first.clientMessageId)
  })

  it('clears only after UI confirmation and permits a later intentional same-text request', async () => {
    const storage = new TestStorage()
    const instance = registry(storage)
    const first = await instance.reserveForSend(scope, 'Repeat intentionally')
    expect(first.kind).toBe('ready')
    if (first.kind !== 'ready') return
    expect(instance.confirm(scope, first.clientMessageId, true)).toEqual({ pendingCleared: true, persistence: 'tab' })
    instance.finish(scope, first.clientMessageId)
    expect(storage.values.size).toBe(0)
    const repeated = await instance.prepare(scope, 'Repeat intentionally')
    expect(repeated.kind).toBe('ready')
    if (repeated.kind === 'ready') expect(repeated.clientMessageId).not.toBe(first.clientMessageId)
  })

  it('keeps uncertain requests retryable and never lets an old response clear a newer request', async () => {
    const storage = new TestStorage()
    const instance = registry(storage)
    const first = await instance.reserveForSend(scope, 'Uncertain request')
    expect(first.kind).toBe('ready')
    if (first.kind !== 'ready') return
    expect(await instance.prepare(scope, 'Uncertain request', true)).toEqual({ kind: 'blocked', reason: 'in_flight' })
    instance.finish(scope, first.clientMessageId)
    const second = await instance.prepare(scope, 'Uncertain request', true)
    expect(second.kind).toBe('ready')
    if (second.kind !== 'ready') return
    expect(instance.confirm(scope, first.clientMessageId, true)).toEqual({ pendingCleared: false, persistence: 'memory' })
    expect(await registry(storage).prepare(scope, 'Uncertain request')).toEqual({
      kind: 'ready', clientMessageId: second.clientMessageId, persistence: 'tab', reused: true,
    })
  })

  it('reserves one same-scope ID across a delayed fingerprint and the prepare-to-send boundary', async () => {
    const controls: { started: () => void; release: () => void } = { started: () => {}, release: () => {} }
    const startedPromise = new Promise<void>(resolve => { controls.started = resolve })
    const digestGate = new Promise<void>(resolve => { controls.release = resolve })
    const delayedSubtle = Object.create(webcrypto.subtle) as SubtleCrypto
    delayedSubtle.digest = async (algorithm, data) => {
      controls.started()
      await digestGate
      return webcrypto.subtle.digest(algorithm, data)
    }
    const guardedCrypto = { subtle: delayedSubtle, randomUUID: () => requestId(8), getRandomValues: webcrypto.getRandomValues.bind(webcrypto) } as unknown as Crypto
    const instance = registry(new TestStorage(), guardedCrypto)
    const firstPromise = instance.reserveForSend(scope, 'Racing message')
    await startedPromise
    expect(await instance.reserveForSend(scope, 'Racing message', true)).toEqual({ kind: 'blocked', reason: 'in_flight' })
    controls.release()
    const first = await firstPromise
    expect(first.kind).toBe('ready')
    if (first.kind !== 'ready') return
    expect(await instance.reserveForSend(scope, 'Racing message', true)).toEqual({ kind: 'blocked', reason: 'in_flight' })
    instance.finish(scope, first.clientMessageId)
    const next = await instance.reserveForSend(scope, 'Racing message')
    expect(next).toEqual({ kind: 'ready', clientMessageId: first.clientMessageId, persistence: 'tab', reused: true })
  })

  it('does not silently invent a key when storage is unavailable, then supports page-memory retry only', async () => {
    const storageFree = registry(null)
    expect(await storageFree.prepare(scope, 'One time')).toEqual({ kind: 'confirm_new', reason: 'unavailable' })
    const created = await storageFree.prepare(scope, 'One time', true)
    expect(created.kind).toBe('ready')
    if (created.kind !== 'ready') return
    expect(created.persistence).toBe('memory')
    expect(await storageFree.prepare(scope, 'One time')).toEqual({
      kind: 'ready', clientMessageId: created.clientMessageId, persistence: 'memory', reused: true,
    })
  })

  it('clears plaintext from accepted memory when crypto hashing is unavailable', async () => {
    const storage = new TestStorage()
    const cryptoWithoutDigest = {
      randomUUID: () => webcrypto.randomUUID(),
      getRandomValues: (bytes: Uint8Array) => webcrypto.getRandomValues(bytes),
    } as unknown as Crypto
    const instance = registry(storage, cryptoWithoutDigest)
    const text = 'Private follow-up content'
    const prepared = await instance.prepare(scope, text, true)
    expect(prepared).toMatchObject({ kind: 'ready', persistence: 'memory' })
    if (prepared.kind !== 'ready') return

    expect(instance.confirm(scope, prepared.clientMessageId, true)).toEqual({ pendingCleared: true, persistence: 'memory' })
    const memory = (instance as unknown as { memory: Map<string, { state: string; clientMessageId: string | null; normalizedText: string | null }> }).memory
    const acceptedEntry = [...memory.values()].find(entry => entry.clientMessageId === prepared.clientMessageId)
    expect(acceptedEntry?.state).toBe('accepted')
    expect(acceptedEntry?.normalizedText === null).toBe(true)
  })
  it('uses a visible confirmation when sessionStorage read fails and keeps write failures memory-only', async () => {
    const brokenRead = new TestStorage()
    brokenRead.failRead = true
    const unreadable = registry(brokenRead)
    expect(await unreadable.prepare(scope, 'Message')).toEqual({ kind: 'confirm_new', reason: 'unavailable' })
    expect((await unreadable.prepare(scope, 'Message', true)).kind).toBe('ready')

    const brokenWrite = new TestStorage()
    brokenWrite.failWrite = true
    const memoryOnly = registry(brokenWrite)
    expect(await memoryOnly.prepare(scope, 'Message')).toEqual({ kind: 'confirm_new', reason: 'unavailable' })
    expect(await memoryOnly.prepare(scope, 'Message')).toEqual({ kind: 'confirm_new', reason: 'unavailable' })
    const first = await memoryOnly.prepare(scope, 'Message', true)
    expect(first.kind).toBe('ready')
    if (first.kind === 'ready') {
      expect(first.persistence).toBe('memory')
      expect((await memoryOnly.prepare(scope, 'Message')).kind).toBe('ready')
    }
  })

  it('does not clear pending state before the accepted status reaches a UI commit', async () => {
    const storage = new TestStorage()
    const instance = registry(storage)
    const pending = await instance.prepare(scope, 'Close before render')
    expect(pending.kind).toBe('ready')
    if (pending.kind !== 'ready') return
    expect(instance.confirm(scope, pending.clientMessageId, false)).toEqual({ pendingCleared: false, persistence: 'tab' })
    const reopened = await registry(storage).prepare(scope, 'Close before render')
    expect(reopened).toEqual({ kind: 'ready', clientMessageId: pending.clientMessageId, persistence: 'tab', reused: true })
  })

  it('keeps the original retry key when clearing after a committed ACK fails', async () => {
    const storage = new TestStorage()
    const instance = registry(storage)
    const pending = await instance.prepare(scope, 'Ack was committed')
    expect(pending.kind).toBe('ready')
    if (pending.kind !== 'ready') return
    storage.failRemove = true
    expect(instance.confirm(scope, pending.clientMessageId, true)).toEqual({ pendingCleared: false, persistence: 'memory' })
    const afterReload = await registry(storage).prepare(scope, 'Ack was committed')
    expect(afterReload).toEqual({ kind: 'ready', clientMessageId: pending.clientMessageId, persistence: 'tab', reused: true })
    const samePageNewIntent = await instance.prepare(scope, 'Ack was committed')
    expect(samePageNewIntent.kind).toBe('ready')
    if (samePageNewIntent.kind === 'ready') expect(samePageNewIntent.clientMessageId).not.toBe(pending.clientMessageId)
  })

  it('requires an explicit choice for malformed stored state and never treats it as an absent key', async () => {
    const storage = new TestStorage()
    const key = 'applymate:child-follow-up:v1:["session-a","turn-a","task-a",2]'
    storage.values.set(key, JSON.stringify({ version: 99, state: 'pending', text: 'DO NOT STORE' }))
    const instance = registry(storage)
    expect(await instance.prepare(scope, 'Message')).toEqual({ kind: 'confirm_new', reason: 'malformed' })
    const explicit = await instance.prepare(scope, 'Message', true)
    expect(explicit.kind).toBe('ready')
    expect([...storage.values.values()].join('')).not.toContain('DO NOT STORE')

    storage.values.set(key, JSON.stringify({ version: 1, state: 'pending', ...scope, fingerprint: `sha256:${'a'.repeat(64)}`, clientMessageId: 'not-a-uuid' }))
    const invalidId = await registry(storage).prepare(scope, 'Other message')
    expect(invalidId).toEqual({ kind: 'confirm_new', reason: 'malformed' })
  })

  it('fails closed when cryptographic request ID generation is unavailable', async () => {
    const noRandom = { subtle: webcrypto.subtle } as Crypto
    expect(await registry(new TestStorage(), noRandom).prepare(scope, 'Message', true)).toEqual({ kind: 'blocked', reason: 'secure_id_unavailable' })
  })

  it('uses secure random bytes when randomUUID is unavailable', async () => {
    const ids = [requestId(1), requestId(2)]
    const randomBytes = { subtle: webcrypto.subtle, randomUUID: undefined, getRandomValues: vi.fn((bytes: Uint8Array) => {
      const value = ids.shift() ?? requestId(3)
      const parts = value.replaceAll('-', '').match(/../g) ?? []
      parts.forEach((part, index) => { bytes[index] = Number.parseInt(part, 16) })
      return bytes
    }) } as unknown as Crypto
    const result = await registry(new TestStorage(), randomBytes).prepare(scope, 'Message')
    expect(result.kind).toBe('ready')
    if (result.kind === 'ready') expect(result.clientMessageId).toBe(requestId(1))
  })
})
