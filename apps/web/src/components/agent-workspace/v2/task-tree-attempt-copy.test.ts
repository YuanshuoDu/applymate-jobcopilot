import { describe, expect, it } from 'vitest'

import { LANGUAGES } from '@/lib/i18n'
import { taskAttemptLabel } from './task-tree-attempt-copy'

describe('taskAttemptLabel', () => {
  it('provides a fixed Task attempt label in every supported language', () => {
    expect(LANGUAGES.map(({ value }) => taskAttemptLabel(value))).toEqual([
      'Task attempt', 'Aufgabenversuch', 'Tentative de tâche', 'Intento de tarea', 'Taakpoging', '任务尝试',
    ])
  })
})
