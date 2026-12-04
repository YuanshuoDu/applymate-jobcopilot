'use client'

import React from 'react'
import { useI18n } from '@/lib/i18n'
import { applicationSubmissionEvidenceCopy } from '@/components/jobs/application-submission-evidence-copy'
import { unknownApplicationSubmissionEvidence, type ApplicationSubmissionEvidence } from '@/lib/agent/application-submission-evidence'

/** Treat malformed public data as unknown; never infer a receipt from task status. */
export function parseSessionSubmissionEvidence(value: unknown): ApplicationSubmissionEvidence | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'object' || Array.isArray(value)) return unknownApplicationSubmissionEvidence(true, 'unknown')
  const row = value as Record<string, unknown>
  const keys = ['visible', 'availability', 'workerReport', 'localRecord', 'employerReceipt']
  if (Object.keys(row).length !== keys.length || !keys.every(key => Object.prototype.hasOwnProperty.call(row, key))
    || typeof row.visible !== 'boolean' || (row.availability !== 'available' && row.availability !== 'unavailable' && row.availability !== 'unknown')
    || (row.workerReport !== 'submitted' && row.workerReport !== 'unknown') || (row.localRecord !== 'recorded' && row.localRecord !== 'unknown')
    || row.employerReceipt !== 'unverified' || (row.availability !== 'available' && (row.workerReport !== 'unknown' || row.localRecord !== 'unknown'))
    || (row.localRecord === 'recorded' && row.workerReport !== 'submitted')) return unknownApplicationSubmissionEvidence(true, 'unknown')
  if (!row.visible) return unknownApplicationSubmissionEvidence(false, 'unknown')
  return { visible: true, availability: row.availability as ApplicationSubmissionEvidence['availability'],
    workerReport: row.workerReport as ApplicationSubmissionEvidence['workerReport'],
    localRecord: row.localRecord as ApplicationSubmissionEvidence['localRecord'], employerReceipt: 'unverified' }
}

export function applicationTaskStatusLabel(status: string, checkpoint: string | null): string {
  return [status === 'submitted' ? null : status, checkpoint === 'submission_verified' ? null : checkpoint].filter(Boolean).join(' · ')
}

/** Reviewed delivery and submitted evidence are independent observations of this task. */
export function SessionApplicationTaskEvidence({ task, reviewedStatus, metaStyle }: {
  task: { status: string; checkpoint: string | null; submissionEvidence?: unknown; accountingStatus?: unknown }
  reviewedStatus: 'pending' | 'unavailable' | null
  metaStyle: React.CSSProperties
}) {
  const displayStatus = applicationTaskStatusLabel(task.status, task.checkpoint)
  return <>
    {displayStatus && <div style={metaStyle}>{displayStatus}</div>}
    {reviewedStatus && <div style={metaStyle}>{reviewedStatus === 'pending' ? 'Approved. Waiting to start form fill.' : 'Reviewed form fill is unavailable.'}</div>}
    <SessionApplicationSubmissionEvidence value={task.submissionEvidence} accountingStatus={task.accountingStatus}
      submissionClaim={task.status === 'submitted' || task.checkpoint === 'submission_verified'} />
  </>
}

export function SessionApplicationSubmissionEvidence({ value, accountingStatus, submissionClaim = false }: { value: unknown; accountingStatus?: unknown; submissionClaim?: boolean }) {
  const { lang } = useI18n()
  const parsed = parseSessionSubmissionEvidence(value)
  const evidence = submissionClaim && !parsed?.visible ? unknownApplicationSubmissionEvidence(true, 'unknown') : parsed
  const copy = evidence && applicationSubmissionEvidenceCopy(evidence, lang)
  if (!copy) return null
  return <div aria-label={copy.heading} style={{ fontSize: 11, lineHeight: 1.5 }}>
    <strong>{copy.heading}</strong>
    <dl style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', gap: '2px 8px', margin: '4px 0 0' }}>
      <dt>{copy.workerReportLabel}</dt><dd style={{ margin: 0 }}>{copy.workerReportValue}</dd>
      <dt>{copy.localRecordLabel}</dt><dd style={{ margin: 0 }}>{copy.localRecordValue}</dd>
      <dt>{copy.employerReceiptLabel}</dt><dd style={{ margin: 0 }}>{copy.employerReceiptValue}</dd>
    </dl>
    {copy.unavailableNotice && <p role="note">{copy.unavailableNotice}</p>}
    {accountingStatus === 'pending' && evidence?.availability === 'available' && evidence.workerReport === 'submitted'
      && <p role="note">{lang === 'zh' ? '模型步骤已中断，用量待核对。' : 'The model step was interrupted. Model usage is awaiting reconciliation.'}</p>}
  </div>
}
