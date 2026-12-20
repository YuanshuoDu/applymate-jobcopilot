import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ transaction: vi.fn(), query: vi.fn() }))
vi.mock('@/lib/db', () => ({ db: { $transaction: mocks.transaction } }))
import { AuditMaterialBusyError, lockApplicationAuditMaterials, withApplicationAuditLock } from './application-audit-transaction'

const scope = { userId: 'user_1', jobId: 'job_1' }

function rawQueryText(value: unknown): string {
  if (Array.isArray(value)) return value.filter((part): part is string => typeof part === 'string').join('?')
  if (!value || typeof value !== 'object') return ''
  const record = value as Record<string, unknown>
  if (Array.isArray(record.strings)) return record.strings.filter((part): part is string => typeof part === 'string').join('?')
  return typeof record.sql === 'string' ? record.sql : ''
}

function rawQueryValues(args: unknown[]): unknown[] {
  const templateValues = args.slice(1)
  if (templateValues.length > 0) return templateValues
  const first = args[0]
  if (!first || typeof first !== 'object' || Array.isArray(first)) return []
  const values = (first as Record<string, unknown>).values
  return Array.isArray(values) ? values : []
}

describe('application audit transaction', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mocks.transaction.mockImplementation((callback: (tx: unknown) => unknown) => callback({ $queryRaw: mocks.query }))
  })

  it('runs a decision after locking the owned job without opting into the source fence', async () => {
    mocks.query.mockResolvedValueOnce([{ id: 'job_1' }])
    const decision = vi.fn().mockResolvedValue('locked')
    await expect(withApplicationAuditLock(scope, decision)).resolves.toBe('locked')
    expect(mocks.query).toHaveBeenCalledTimes(1)
    expect(rawQueryText(mocks.query.mock.calls[0]?.[0])).toContain('FOR UPDATE')
    expect(rawQueryText(mocks.query.mock.calls[0]?.[0])).not.toContain('pg_advisory_xact_lock')
    expect(rawQueryValues(mocks.query.mock.calls[0] ?? [])).toEqual(['job_1', 'user_1'])
    expect(decision).toHaveBeenCalledTimes(1)
  })

  it('takes the source fence before the owned Job lock when requested', async () => {
    mocks.query
      .mockResolvedValueOnce([{ transaction_id: '31', lock_acquired: '' }])
      .mockResolvedValueOnce([{ transaction_id: '31' }])
      .mockResolvedValueOnce([{ id: 'job_1' }])
    const decision = vi.fn().mockResolvedValue('locked')
    await expect(withApplicationAuditLock(scope, decision, { sourceMaterialFence: true })).resolves.toBe('locked')
    expect(mocks.query).toHaveBeenCalledTimes(3)
    expect(rawQueryText(mocks.query.mock.calls[0]?.[0])).toContain('pg_advisory_xact_lock')
    expect(rawQueryText(mocks.query.mock.calls[1]?.[0])).toContain('pg_current_xact_id')
    expect(rawQueryText(mocks.query.mock.calls[2]?.[0])).toContain('FOR UPDATE')
    expect(rawQueryValues(mocks.query.mock.calls[2] ?? [])).toEqual(['job_1', 'user_1'])
    expect(decision).toHaveBeenCalledTimes(1)
  })

  it('does not run a decision for an absent or foreign job', async () => {
    mocks.query.mockResolvedValueOnce([])
    const decision = vi.fn()
    await expect(withApplicationAuditLock(scope, decision)).resolves.toBeNull()
    expect(mocks.query).toHaveBeenCalledTimes(1)
    expect(decision).not.toHaveBeenCalled()
  })

  it('locks the owned resume before the job-scoped letter and stops on a missing row', async () => {
    mocks.query.mockResolvedValueOnce([{ id: 'resume_1' }]).mockResolvedValueOnce([{ id: 'letter_1' }])
    const tx = { $queryRaw: mocks.query } as never
    await expect(lockApplicationAuditMaterials(tx, scope, 'resume_1', 'letter_1')).resolves.toBe(true)
    expect(rawQueryValues(mocks.query.mock.calls[0] ?? [])).toEqual(['resume_1', 'user_1'])
    expect(rawQueryValues(mocks.query.mock.calls[1] ?? [])).toEqual(['letter_1', 'user_1', 'job_1'])
    expect(rawQueryText(mocks.query.mock.calls[0]?.[0])).toContain('FOR UPDATE NOWAIT')
    expect(rawQueryText(mocks.query.mock.calls[1]?.[0])).toContain('FOR UPDATE NOWAIT')
    mocks.query.mockReset().mockResolvedValueOnce([])
    await expect(lockApplicationAuditMaterials(tx, scope, 'resume_1', 'letter_1')).resolves.toBe(false)
    expect(mocks.query).toHaveBeenCalledTimes(1)
  })

  it('maps only the database lock-not-available SQLSTATE after transaction failure', async () => {
    mocks.transaction.mockRejectedValueOnce({ code: 'P2010', meta: { code: '55P03' } })
    await expect(withApplicationAuditLock(scope, vi.fn())).rejects.toBeInstanceOf(AuditMaterialBusyError)
    const other = { code: 'P2010', meta: { code: '23505' } }
    mocks.transaction.mockRejectedValueOnce(other)
    await expect(withApplicationAuditLock(scope, vi.fn())).rejects.toBe(other)
  })
})
