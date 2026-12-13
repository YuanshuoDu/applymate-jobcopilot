import { describe, expect, it } from 'vitest'

import { rootBudgetWaitStatusCopy, type RootBudgetWaitStatus } from './root-budget-wait-status-copy'

const statuses: readonly RootBudgetWaitStatus[] = ['waiting', 'ready', 'timed_out', 'scope_conflict', 'interrupted', 'closed']

describe('root budget wait status copy', () => {
  it('explains each distinct server outcome in English and Chinese', () => {
    for (const language of ['en', 'zh']) {
      const copy = rootBudgetWaitStatusCopy(language)
      for (const status of statuses) {
        expect(copy.status[status]).toBeTruthy()
        expect(copy.message[status]).toBeTruthy()
      }
      expect(copy.paused).toBeTruthy()
      expect(copy.progress(1, 3)).toBeTruthy()
    }
  })

  it('does not describe readiness, timeout, or scope change as overall success', () => {
    const english = rootBudgetWaitStatusCopy('en')
    const chinese = rootBudgetWaitStatusCopy('zh')
    expect(english.message.ready).toContain('overall goal is complete')
    expect(english.message.timed_out).toContain('does not mean it completed')
    expect(english.message.scope_conflict).toContain('reassess')
    expect(chinese.message.ready).toContain('整体目标已经完成')
    expect(chinese.message.timed_out).toContain('超时不代表任务已完成')
    expect(chinese.message.scope_conflict).toContain('重新评估计划')
  })

  it('explains that pause preserves the wait and requires resume', () => {
    expect(rootBudgetWaitStatusCopy('en').paused).toContain('Resume the session')
    expect(rootBudgetWaitStatusCopy('zh').paused).toContain('恢复会话')
  })

  it('falls back to English for unsupported language values', () => {
    expect(rootBudgetWaitStatusCopy('de')).toBe(rootBudgetWaitStatusCopy('en'))
  })
})
