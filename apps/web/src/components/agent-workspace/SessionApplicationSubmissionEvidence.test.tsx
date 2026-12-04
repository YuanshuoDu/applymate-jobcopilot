import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { SessionApplicationSubmissionEvidence, SessionApplicationTaskEvidence, parseSessionSubmissionEvidence } from './SessionApplicationSubmissionEvidence'

const language = vi.hoisted(() => ({ value: 'en' }))
vi.mock('@/lib/i18n', () => ({ useI18n: () => ({ lang: language.value }) }))

const submitted = { visible: true, availability: 'available', workerReport: 'submitted', localRecord: 'recorded', employerReceipt: 'unverified' }

describe('SessionApplicationSubmissionEvidence', () => {
  it('shows a reviewed-delivery status even when no submission evidence exists', () => {
    language.value = 'en'
    const task = { status: 'waiting_for_user', checkpoint: 'materials_ready' }
    const html = renderToStaticMarkup(<SessionApplicationTaskEvidence task={task} reviewedStatus="pending" metaStyle={{}} />)
    expect(html).toContain('Approved. Waiting to start form fill.')
    expect(html).not.toContain('System recorded a submission')
    expect(html).not.toContain('Model usage is awaiting reconciliation')
  })

  it('uses the existing closed English and Chinese copy, with an unverified employer receipt', () => {
    language.value = 'en'
    const en = renderToStaticMarkup(<SessionApplicationSubmissionEvidence value={submitted} />)
    expect(en).toContain('System recorded a submission')
    expect(en).toContain('Not verified')
    language.value = 'zh'
    const zh = renderToStaticMarkup(<SessionApplicationSubmissionEvidence value={submitted} />)
    expect(zh).toContain('系统已记录提交')
    expect(zh).toContain('未核实')
  })

  it('does not infer a submission from absent, invisible, inconsistent, or extra fields', () => {
    language.value = 'en'
    expect(renderToStaticMarkup(<SessionApplicationSubmissionEvidence value={undefined} />)).toBe('')
    expect(renderToStaticMarkup(<SessionApplicationSubmissionEvidence value={{ ...submitted, visible: false }} />)).toBe('')
    for (const value of [{ ...submitted, availability: 'unavailable' }, { ...submitted, employerReceipt: 'confirmed' },
      { ...submitted, attemptId: 'PRIVATE' }, { visible: true }, 'submitted']) {
      const html = renderToStaticMarkup(<SessionApplicationSubmissionEvidence value={value} />)
      expect(html).toContain('Unknown')
      expect(html).not.toContain('System recorded a submission')
      expect(html).not.toContain('PRIVATE')
    }
    expect(parseSessionSubmissionEvidence({ ...submitted, workerReport: 'unknown' })?.localRecord).toBe('unknown')
  })

  it('shows unavailable without claiming a submission', () => {
    language.value = 'en'
    const html = renderToStaticMarkup(<SessionApplicationSubmissionEvidence value={{ visible: true, availability: 'unavailable',
      workerReport: 'unknown', localRecord: 'unknown', employerReceipt: 'unverified' }} />)
    expect(html).toContain('Detailed submission evidence is unavailable.')
    expect(html).toContain('Unknown')
    expect(html).not.toContain('System recorded a submission')
  })

  it('shows a localized unknown for an unsupported raw submission claim', () => {
    language.value = 'zh'
    const html = renderToStaticMarkup(<SessionApplicationSubmissionEvidence value={undefined} submissionClaim />)
    expect(html).toContain('未知')
    expect(html).not.toContain('系统已记录提交')
    language.value = 'en'
  })

  it('displays verified accounting pending separately from submission and the employer receipt', () => {
    language.value = 'en'
    const en = renderToStaticMarkup(<SessionApplicationSubmissionEvidence value={submitted} accountingStatus="pending" />)
    expect(en).toContain('System recorded a submission')
    expect(en).toContain('Not verified')
    expect(en).toContain('The model step was interrupted. Model usage is awaiting reconciliation.')
    language.value = 'zh'
    const zh = renderToStaticMarkup(<SessionApplicationSubmissionEvidence value={submitted} accountingStatus="pending" />)
    expect(zh).toContain('系统已记录提交')
    expect(zh).toContain('雇主收件')
    expect(zh).toContain('模型步骤已中断，用量待核对。')
    language.value = 'en'
  })

  it('does not infer accounting pending from missing or inconsistent inputs', () => {
    for (const [value, accountingStatus] of [[submitted, undefined], [submitted, 'unknown'], [submitted, { status: 'pending' }],
      [undefined, 'pending'], [{ ...submitted, availability: 'unavailable' }, 'pending'],
      [{ ...submitted, workerReport: 'unknown', localRecord: 'unknown' }, 'pending']]) {
      const html = renderToStaticMarkup(<SessionApplicationSubmissionEvidence value={value} accountingStatus={accountingStatus} submissionClaim />)
      expect(html).not.toContain('Model usage is awaiting reconciliation')
    }
  })
})
