import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Prisma } from '@prisma/client'

const mocks = vi.hoisted(() => ({
  acquireFence: vi.fn(),
  queryRaw: vi.fn(),
  resumeFindFirst: vi.fn(),
  jobFindFirst: vi.fn(),
  jobUpdateMany: vi.fn(),
}))

vi.mock('@/lib/agent/source-material-fence', () => ({ acquireSourceMaterialFence: mocks.acquireFence }))

import { confirmTailoredResumeSourceWrite } from './confirm-tailored-resume'

const payload = { jobId: 'job-1', resumeId: 'resume-1' }
function transactionClient() {
  return {
    $queryRaw: mocks.queryRaw,
    resume: { findFirst: mocks.resumeFindFirst },
    job: { findFirst: mocks.jobFindFirst, updateMany: mocks.jobUpdateMany },
  } as unknown as Prisma.TransactionClient
}

function openJob(overrides: Record<string, unknown> = {}) {
  return {
    id: 'job-1', company: 'Acme', role: 'Engineer', url: 'https://jobs.example/apply',
    status: 'interview', workflowState: 'draft', finalResumeId: null, ...overrides,
  }
}

describe('confirmTailoredResumeSourceWrite', () => {
  beforeEach(() => {
    mocks.acquireFence.mockReset().mockResolvedValue(undefined)
    mocks.queryRaw.mockReset().mockResolvedValue([{ id: 'job-1' }])
    mocks.resumeFindFirst.mockReset().mockResolvedValue({ id: 'resume-1', name: 'Tailored Resume' })
    mocks.jobFindFirst.mockReset().mockResolvedValue(openJob())
    mocks.jobUpdateMany.mockReset().mockResolvedValue({ count: 1 })
  })

  it('takes the source fence first and revalidates exact owner-bound material before a full status CAS', async () => {
    const order: string[] = []
    mocks.acquireFence.mockImplementation(async () => { order.push('source-fence') })
    mocks.resumeFindFirst.mockImplementation(async () => { order.push('resume-read'); return { id: 'resume-1', name: 'Tailored Resume' } })
    mocks.queryRaw.mockImplementation(async () => { order.push('job-row-lock'); return [{ id: 'job-1' }] })
    mocks.jobFindFirst.mockImplementation(async () => { order.push('job-read'); return openJob() })
    mocks.jobUpdateMany.mockImplementation(async () => { order.push('job-cas'); return { count: 1 } })

    const tx = transactionClient()
    const result = await confirmTailoredResumeSourceWrite(tx, 'owner-1', payload)

    expect(result).toMatchObject({ kind: 'ready', job: { id: 'job-1', status: 'interview' }, resume: { id: 'resume-1' } })
    expect(order).toEqual(['source-fence', 'resume-read', 'job-row-lock', 'job-read', 'job-cas'])
    expect(mocks.acquireFence).toHaveBeenCalledWith(tx, ['owner-1'])
    expect(mocks.resumeFindFirst).toHaveBeenCalledWith({
      where: { id: 'resume-1', userId: 'owner-1', targetJobId: 'job-1' }, select: { id: true, name: true },
    })
    const rowLock = mocks.queryRaw.mock.calls[0]?.[0] as { text?: string; values?: unknown[] }


    expect(rowLock.values).toEqual(['job-1', 'owner-1'])
    expect(mocks.jobFindFirst).toHaveBeenCalledWith({
      where: { id: 'job-1', userId: 'owner-1' },
      select: { id: true, company: true, role: true, url: true, status: true, workflowState: true, finalResumeId: true },
    })
    expect(mocks.jobUpdateMany).toHaveBeenCalledWith({
      where: { id: 'job-1', userId: 'owner-1', status: 'interview', workflowState: 'draft', finalResumeId: null },
      data: {
        finalResumeId: 'resume-1', status: 'saved', workflowState: 'ready_to_apply',
        analysisNote: '[Application ready] Open the employer form, use the ApplyMate extension to fill it, then review and submit it yourself.',
      },
    })
  })

  it('retains the exact no-URL analysis note', async () => {
    mocks.jobFindFirst.mockResolvedValue(openJob({ url: null }))
    await confirmTailoredResumeSourceWrite(transactionClient(), 'owner-1', payload)
    expect(mocks.jobUpdateMany.mock.calls[0]?.[0]).toMatchObject({
      data: { analysisNote: '[Application ready] Missing application URL.' },
    })
  })

  it('returns missing without writing when the exact Resume is unavailable', async () => {
    mocks.resumeFindFirst.mockResolvedValue(null)
    await expect(confirmTailoredResumeSourceWrite(transactionClient(), 'owner-1', payload)).resolves.toEqual({ kind: 'missing' })
    expect(mocks.queryRaw).not.toHaveBeenCalled()
    expect(mocks.jobFindFirst).not.toHaveBeenCalled()
    expect(mocks.jobUpdateMany).not.toHaveBeenCalled()
  })

  it('returns missing without reading a foreign or absent Job row', async () => {
    mocks.queryRaw.mockResolvedValue([])
    await expect(confirmTailoredResumeSourceWrite(transactionClient(), 'owner-1', payload)).resolves.toEqual({ kind: 'missing' })
    expect(mocks.jobFindFirst).not.toHaveBeenCalled()
    expect(mocks.jobUpdateMany).not.toHaveBeenCalled()
  })

  it('does not overwrite an already-applied Job', async () => {
    mocks.jobFindFirst.mockResolvedValue(openJob({ status: 'applied', workflowState: 'submitted' }))
    await expect(confirmTailoredResumeSourceWrite(transactionClient(), 'owner-1', payload)).resolves.toEqual({ kind: 'submitted' })
    expect(mocks.jobUpdateMany).not.toHaveBeenCalled()
  })

  it('fails closed on a status CAS miss', async () => {
    mocks.jobUpdateMany.mockResolvedValue({ count: 0 })
    await expect(confirmTailoredResumeSourceWrite(transactionClient(), 'owner-1', payload)).resolves.toEqual({ kind: 'changed' })
  })

  it('does not read or write source rows when fence acquisition fails', async () => {
    mocks.acquireFence.mockRejectedValue(new Error('fence unavailable'))
    await expect(confirmTailoredResumeSourceWrite(transactionClient(), 'owner-1', payload)).rejects.toThrow('fence unavailable')
    expect(mocks.resumeFindFirst).not.toHaveBeenCalled()
    expect(mocks.queryRaw).not.toHaveBeenCalled()
    expect(mocks.jobFindFirst).not.toHaveBeenCalled()
    expect(mocks.jobUpdateMany).not.toHaveBeenCalled()
  })
})