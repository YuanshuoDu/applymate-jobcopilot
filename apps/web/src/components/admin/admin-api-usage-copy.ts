import type { Lang } from '@/lib/i18n'

export type AdminApiUsageCopy = {
  loading: string
  unavailable: string
  invalidResponse: string
  knownTotal: (value: string) => string
  knownCost: (value: string) => string
  incompleteCalls: (count: number) => string
  allMetered: string
  remainingUnavailable: string
}

const messages: Record<Lang, Omit<AdminApiUsageCopy, 'knownTotal' | 'knownCost' | 'incompleteCalls'>> = {
  en: { loading: 'Loading usage…', unavailable: 'Usage accounting is unavailable.', invalidResponse: 'The usage response could not be verified.', allMetered: 'All calls fully metered.', remainingUnavailable: 'Remaining quota is unavailable while usage is incomplete.' },
  zh: { loading: '正在加载用量…', unavailable: '用量核算暂不可用。', invalidResponse: '无法验证用量响应。', allMetered: '所有调用均已完整计量。', remainingUnavailable: '用量未完整时无法计算剩余额度。' },
  de: { loading: 'Nutzung wird geladen…', unavailable: 'Die Nutzungsabrechnung ist nicht verfügbar.', invalidResponse: 'Die Nutzungsantwort konnte nicht geprüft werden.', allMetered: 'Alle Aufrufe sind vollständig erfasst.', remainingUnavailable: 'Bei unvollständiger Erfassung ist das Restkontingent nicht verfügbar.' },
  fr: { loading: 'Chargement de l’utilisation…', unavailable: 'Le suivi d’utilisation est indisponible.', invalidResponse: 'La réponse d’utilisation n’a pas pu être vérifiée.', allMetered: 'Tous les appels sont entièrement mesurés.', remainingUnavailable: 'Le quota restant est indisponible tant que l’usage est incomplet.' },
  es: { loading: 'Cargando uso…', unavailable: 'El cálculo del uso no está disponible.', invalidResponse: 'No se pudo verificar la respuesta de uso.', allMetered: 'Todas las llamadas están medidas por completo.', remainingUnavailable: 'El cupo restante no está disponible mientras el uso sea incompleto.' },
  nl: { loading: 'Gebruik laden…', unavailable: 'Gebruiksberekening is niet beschikbaar.', invalidResponse: 'Het gebruiksantwoord kon niet worden gecontroleerd.', allMetered: 'Alle aanroepen zijn volledig gemeten.', remainingUnavailable: 'Resterend quotum is niet beschikbaar zolang gebruik onvolledig is.' },
}

export function adminApiUsageCopy(lang: Lang): AdminApiUsageCopy {
  const base = messages[lang]
  const labels: Record<Lang, { total: string; cost: string; incomplete: (count: number) => string }> = {
    en: { total: 'Known total', cost: 'Known cost', incomplete: count => `${count} calls not fully metered` },
    zh: { total: '已知合计', cost: '已知成本', incomplete: count => `${count} 次调用未完整计量` },
    de: { total: 'Bekannte Summe', cost: 'Bekannte Kosten', incomplete: count => `${count} Aufrufe nicht vollständig erfasst` },
    fr: { total: 'Total connu', cost: 'Coût connu', incomplete: count => `${count} appels partiellement mesurés` },
    es: { total: 'Total conocido', cost: 'Coste conocido', incomplete: count => `${count} llamadas sin medición completa` },
    nl: { total: 'Bekend totaal', cost: 'Bekende kosten', incomplete: count => `${count} aanroepen niet volledig gemeten` },
  }
  return { ...base, knownTotal: value => `${labels[lang].total}: ${value}`, knownCost: value => `${labels[lang].cost}: ${value}`,
    incompleteCalls: count => count === 0 ? base.allMetered : labels[lang].incomplete(count) }
}
