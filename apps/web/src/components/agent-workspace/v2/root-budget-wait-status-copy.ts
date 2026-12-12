export type RootBudgetWaitStatus = 'waiting' | 'ready' | 'timed_out' | 'scope_conflict' | 'interrupted' | 'closed'

export interface RootBudgetWaitStatusCopy {
  readonly heading: string
  readonly status: Readonly<Record<RootBudgetWaitStatus, string>>
  readonly message: Readonly<Record<RootBudgetWaitStatus, string>>
  readonly paused: string
  readonly deadline: string
  readonly progress: (ended: number, total: number) => string
}

const ENGLISH: RootBudgetWaitStatusCopy = {
  heading: 'Child task wait',
  status: {
    waiting: 'Waiting for child work', ready: 'Child work ended', timed_out: 'Wait timed out',
    scope_conflict: 'Task scope changed', interrupted: 'Wait interrupted', closed: 'Wait closed',
  },
  message: {
    waiting: 'The Root will review the results when every target subtree has ended.',
    ready: 'Every target subtree has ended. The Root will evaluate the results next; this does not mean your overall goal is complete.',
    timed_out: 'The wait deadline passed. Some target work may remain; timeout does not mean it completed. The Root will review the available results.',
    scope_conflict: 'The target scope changed. The Root will reassess the plan; this wait is not treated as ready.',
    interrupted: 'This wait ended and will not continue automatically. Start a new run if you want to continue.',
    closed: 'This wait is closed and will not continue automatically. Start a new run if you want to continue.',
  },
  paused: 'This wait is preserved while the session is paused. Resume the session to continue waiting or process its saved outcome.',
  deadline: 'Wait deadline',
  progress: (ended, total) => `${ended} of ${total} child task trees have ended.`,
}

const CHINESE: RootBudgetWaitStatusCopy = {
  heading: '子任务等待',
  status: {
    waiting: '等待子任务', ready: '子任务已结束', timed_out: '等待已超时',
    scope_conflict: '任务范围已变化', interrupted: '等待已中断', closed: '等待已关闭',
  },
  message: {
    waiting: '所有目标子任务树结束后，Root 会评估结果并继续。',
    ready: '所有目标子任务树均已结束。Root 接下来会评估结果；这不代表整体目标已经完成。',
    timed_out: '等待期限已到，部分目标任务可能仍未结束；超时不代表任务已完成。Root 会评估目前可用的结果。',
    scope_conflict: '目标范围发生变化。Root 需要重新评估计划；本次等待不会被当作已就绪。',
    interrupted: '本次等待已结束，不会自动继续。如需继续，请开始新的运行。',
    closed: '本次等待已关闭，不会自动继续。如需继续，请开始新的运行。',
  },
  paused: '会话暂停期间，此等待状态会保留。恢复会话后，系统才会继续等待或处理已保存的结果。',
  deadline: '等待截止时间',
  progress: (ended, total) => `${total} 个子任务树中有 ${ended} 个已结束。`,
}

export function rootBudgetWaitStatusCopy(lang: string): RootBudgetWaitStatusCopy {
  return lang === 'zh' ? CHINESE : ENGLISH
}
