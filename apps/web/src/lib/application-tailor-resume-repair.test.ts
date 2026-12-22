import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApplicationAuditFinding } from '@/lib/types'

const mocks = vi.hoisted(() => ({ readAudit: vi.fn(), lockMaterials: vi.fn() }))

vi.mock('./application-audit-operation', async importOriginal => {
  const actual = await importOriginal<typeof import('./application-audit-operation')>()
  return { ...actual, readAuditOperation: mocks.readAudit }
})
vi.mock('./application-audit-transaction', () => ({ lockApplicationAuditMaterials: mocks.lockMaterials }))

import { auditJobBasisHash, auditMaterialBasisHash, type AuditMaterialLetter, type AuditMaterialResume,
  type AuditOperationRead } from './application-audit-operation'
import { cloneResumeRepairContent, guardedRepairBasis, parseResumeAfterValue, sameResumeSectionShape,
  sectionsForAuditRepair, stringifyResumeSection, TAILORABLE_RESUME_SECTIONS } from './application-tailor-resume-repair'

const operationId = '11111111-1111-4111-8111-111111111111'
const signature = 'a'.repeat(64)
const scope = { userId: 'user-1', jobId: 'job-1' }
type JobRow = { id: string; userId: string; role: string; company: string; description: string | null;
  finalResumeId: string | null; finalCoverLetterId: string | null }
type ResumeRow = AuditMaterialResume & { updatedAt: Date }
type LetterRow = AuditMaterialLetter & { userId: string; jobId: string; updatedAt: Date }
type FixtureState = { operation: AuditOperationRead; job: JobRow | null; resume: ResumeRow | null; letter: LetterRow | null; locked: boolean }
type Reader = { job: { findFirst: ReturnType<typeof vi.fn> }; resume: { findFirst: ReturnType<typeof vi.fn> };
  coverLetter: { findFirst: ReturnType<typeof vi.fn> } }

function fixture() {
  const job: JobRow = { id: scope.jobId, userId: scope.userId, role: 'Engineer', company: 'Acme',
    description: 'Build reliable systems.', finalResumeId: 'resume-1', finalCoverLetterId: 'letter-1' }
  const resume: ResumeRow = { id: 'resume-1', name: 'Tailored', content: { summary: 'Current summary' },
    templateId: null, templateOptions: null, updatedAt: new Date('2026-01-01T00:00:00.000Z') }
  const letter: LetterRow = { id: 'letter-1', userId: scope.userId, jobId: scope.jobId, content: 'Current letter',
    tone: 'professional', templateId: null, templateOptions: null, updatedAt: new Date('2026-01-02T00:00:00.000Z') }
  const state: FixtureState = { job, resume, letter, locked: true, operation: {
    kind: 'completed', operationId, jobBasisHash: auditJobBasisHash(job), materialBasisHash: auditMaterialBasisHash(resume, letter),
    audit: { resumeId: resume.id, coverLetterId: letter.id, resumeUpdatedAt: resume.updatedAt.toISOString(),
      coverLetterUpdatedAt: letter.updatedAt.toISOString(), receipt: { version: 1, signature },
      audit: { verdict: 'needs_review', summary: 'Review the tailored material.', matchScore: 80,
        findings: [], source: 'current_resume', auditedAt: '2026-01-03T00:00:00.000Z' } },
  } }
  const tx: Reader = {
    job: { findFirst: vi.fn(async () => state.job) },
    resume: { findFirst: vi.fn(async () => state.resume) },
    coverLetter: { findFirst: vi.fn(async () => state.letter) },
  }
  mocks.readAudit.mockImplementation(async () => state.operation)
  mocks.lockMaterials.mockImplementation(async () => state.locked)
  return { state, tx }
}

describe('application Tailor resume repair projection', () => {
  beforeEach(() => { mocks.readAudit.mockReset(); mocks.lockMaterials.mockReset() })

  it('loads the exact completed receipt and material basis under the scoped locks', async () => {
    const { state, tx } = fixture()
    await expect(guardedRepairBasis(tx as never, scope, 'resume-1', signature, operationId)).resolves.toEqual({
      operation: state.operation, job: state.job, resume: state.resume, letter: state.letter,
    })
    expect(mocks.readAudit).toHaveBeenCalledWith(tx, scope)
    expect(mocks.lockMaterials).toHaveBeenCalledWith(tx, scope, 'resume-1', 'letter-1')
    expect(tx.job.findFirst).toHaveBeenCalledWith({ where: { id: scope.jobId, userId: scope.userId } })
    expect(tx.resume.findFirst).toHaveBeenCalledWith({ where: { id: 'resume-1', userId: scope.userId } })
    expect(tx.coverLetter.findFirst).toHaveBeenCalledWith({ where: { id: 'letter-1', jobId: scope.jobId, userId: scope.userId } })
  })

  it.each(['pending status', 'operation ID', 'receipt signature', 'selected Resume ID', 'material lock'] as const)(
    'rejects an inexact receipt or lock: %s', async mismatch => {
      const { state, tx } = fixture()
      if (mismatch === 'pending status') state.operation = { kind: 'pending', operationId }
      if (state.operation.kind === 'completed') {
        if (mismatch === 'operation ID') state.operation = { ...state.operation, operationId: '22222222-2222-4222-8222-222222222222' }
        if (mismatch === 'receipt signature') state.operation = { ...state.operation,
          audit: { ...state.operation.audit, receipt: { version: 1, signature: 'b'.repeat(64) } } }
        if (mismatch === 'selected Resume ID') state.operation = { ...state.operation,
          audit: { ...state.operation.audit, resumeId: 'resume-other' } }
      }
      if (mismatch === 'material lock') state.locked = false
      await expect(guardedRepairBasis(tx as never, scope, 'resume-1', signature, operationId)).resolves.toBeNull()
      if (mismatch !== 'material lock' && mismatch !== 'pending status') expect(mocks.lockMaterials).not.toHaveBeenCalled()
    })

  it.each(['missing Job', 'missing Resume', 'missing CoverLetter', 'final Resume mismatch', 'final CoverLetter mismatch',
    'Resume time mismatch', 'CoverLetter time mismatch', 'Job basis mismatch', 'material basis mismatch'] as const)(
    'rejects stale or missing source material: %s', async mismatch => {
      const { state, tx } = fixture()
      if (mismatch === 'missing Job') state.job = null
      if (mismatch === 'missing Resume') state.resume = null
      if (mismatch === 'missing CoverLetter') state.letter = null
      if (mismatch === 'final Resume mismatch' && state.job) state.job.finalResumeId = 'resume-other'
      if (mismatch === 'final CoverLetter mismatch' && state.job) state.job.finalCoverLetterId = 'letter-other'
      if (mismatch === 'Resume time mismatch' && state.resume) state.resume.updatedAt = new Date('2026-01-04T00:00:00.000Z')
      if (mismatch === 'CoverLetter time mismatch' && state.letter) state.letter.updatedAt = new Date('2026-01-04T00:00:00.000Z')
      if (mismatch === 'Job basis mismatch' && state.job) state.job.company = 'Other employer'
      if (mismatch === 'material basis mismatch' && state.resume) state.resume.content = { summary: 'Changed summary' }
      await expect(guardedRepairBasis(tx as never, scope, 'resume-1', signature, operationId)).resolves.toBeNull()
    })

  it('selects only explicit or uniquely inferred affected sections', () => {
    const finding = (value: Partial<ApplicationAuditFinding>): ApplicationAuditFinding => ({ area: 'resume', severity: 'warning',
      title: '', evidence: '', action: '', ...value })
    expect(TAILORABLE_RESUME_SECTIONS).toEqual(['summary', 'skills', 'experience', 'education', 'projects', 'certifications'])
    expect(sectionsForAuditRepair([finding({ target: 'summary', title: 'Experience wording' })])).toEqual(['summary'])
    expect(sectionsForAuditRepair([finding({ title: 'Employment history', action: 'Correct the dates' })])).toEqual(['experience'])
    expect(sectionsForAuditRepair([finding({ title: 'Summary and role', action: 'Correct both' })])).toBeNull()
    expect(sectionsForAuditRepair([finding({ target: 'contact' })])).toBeNull()
    expect(sectionsForAuditRepair([finding({ severity: 'pass' }), finding({ area: 'job_match' })])).toBeNull()
  })

  it('preserves the existing JSON clone, formatting, parsing, and shape rules', () => {
    const original = { experience: [{ role: 'Engineer' }] }
    const cloned = cloneResumeRepairContent(original)
    expect(cloned).toEqual(original)
    expect(cloned).not.toBe(original)
    expect(stringifyResumeSection('summary')).toBe('summary')
    expect(stringifyResumeSection({ role: 'Engineer' })).toBe('{\n  "role": "Engineer"\n}')
    expect(parseResumeAfterValue('{"summary":"Updated"}')).toEqual({ summary: 'Updated' })
    expect(parseResumeAfterValue('plain text')).toBe('plain text')
    expect(sameResumeSectionShape([1], [])).toBe(true)
    expect(sameResumeSectionShape({ summary: 'a' }, { summary: 'b' })).toBe(true)
    expect(sameResumeSectionShape([1], {})).toBe(false)
    expect(sameResumeSectionShape('a', null)).toBe(false)
  })
})
