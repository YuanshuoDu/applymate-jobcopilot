import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { ScheduledSourceChangeRecoveryNotice } from './ScheduledSourceChangeRecoveryNotice'

const mocks = vi.hoisted(() => ({ lang: 'en' as 'en' | 'de' | 'fr' | 'es' | 'nl' | 'zh' }))
vi.mock('@/lib/i18n', () => ({ useI18n: () => ({ lang: mocks.lang }) }))

describe('scheduled source-change recovery notice', () => {
  it('explains the next step while waiting and after the Turn stops', () => {
    mocks.lang = 'en'
    const waiting = renderToStaticMarkup(<ScheduledSourceChangeRecoveryNotice
      reason="scheduled_pipeline_source_changed" turnStatus="waiting_for_dependency" />)
    const stopped = renderToStaticMarkup(<ScheduledSourceChangeRecoveryNotice
      reason="scheduled_pipeline_source_changed" turnStatus={undefined} />)

    expect(waiting).toContain('Stop this run')
    expect(waiting).toContain('Run Now')
    expect(waiting).toContain('current settings')
    expect(waiting).not.toMatch(/<button|<a\b|<form/)
    expect(stopped).not.toContain('Stop this run')
    expect(stopped).toContain('Run Now')
    expect(stopped).toContain('current settings')
    expect(stopped).not.toMatch(/<button|<a\b|<form/)
  })

  it('localizes the fixed guidance in every supported language', () => {
    const expected = new Map([
      ['en', 'source material changed'], ['de', 'Quelldaten geändert'], ['fr', 'données source ont changé'],
      ['es', 'datos de origen'], ['nl', 'bronmateriaal is gewijzigd'], ['zh', '来源材料已变更'],
    ] as const)
    for (const [lang, phrase] of expected) {
      mocks.lang = lang
      const markup = renderToStaticMarkup(<ScheduledSourceChangeRecoveryNotice
        reason="scheduled_pipeline_source_changed" turnStatus={undefined} />)
      expect(markup).toContain(phrase)
      expect(markup).toContain('role="status"')
      expect(markup).not.toContain('scheduled_pipeline_source_changed')
    }
  })

  it('uses natural waiting and stopped guidance in Chinese', () => {
    mocks.lang = 'zh'
    const waiting = renderToStaticMarkup(<ScheduledSourceChangeRecoveryNotice
      reason="scheduled_pipeline_source_changed" turnStatus="waiting_for_dependency" />)
    const stopped = renderToStaticMarkup(<ScheduledSourceChangeRecoveryNotice
      reason="scheduled_pipeline_source_changed" turnStatus={undefined} />)

    expect(waiting).toContain('来源材料已变更，本次定时任务无法继续。请先停止任务，再选择“立即运行”。系统会使用当前自动化设置，启动一次新的手动运行。')
    expect(stopped).toContain('来源材料已变更，本次定时任务已停止。选择“立即运行”后，系统会使用当前自动化设置，启动一次新的手动运行。')
  })

  it('hides unknown reasons and stale notices beside a newer active Turn', () => {
    mocks.lang = 'en'
    expect(renderToStaticMarkup(<ScheduledSourceChangeRecoveryNotice reason={null} turnStatus="waiting_for_dependency" />)).toBe('')
    expect(renderToStaticMarkup(<ScheduledSourceChangeRecoveryNotice
      reason="scheduled_pipeline_source_changed" turnStatus="in_progress" />)).toBe('')
  })
})
