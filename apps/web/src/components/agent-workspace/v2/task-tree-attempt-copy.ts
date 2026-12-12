import type { Lang } from '@/lib/i18n'

const LABELS: Readonly<Record<Lang, string>> = {
  en: 'Task attempt', de: 'Aufgabenversuch', fr: 'Tentative de tâche',
  es: 'Intento de tarea', nl: 'Taakpoging', zh: '任务尝试',
}

export function taskAttemptLabel(lang: Lang): string {
  return LABELS[lang]
}
