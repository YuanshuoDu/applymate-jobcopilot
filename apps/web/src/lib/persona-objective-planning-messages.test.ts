import { describe, expect, it } from 'vitest'
import type { Lang } from '@/lib/i18n'
import { isObjectivePlanningFactEnabled, personaObjectivePlanningMessage } from './persona-objective-planning-messages'

const languages: Lang[] = ['en', 'de', 'fr', 'es', 'nl', 'zh']

describe('objective planning consent messages', () => {
  it('explains provider processing, Session retention, future-only revocation, and no action authority in all languages', () => {
    const disclosures = languages.map(lang => personaObjectivePlanningMessage(lang, 'disclosure'))
    for (const disclosure of disclosures) {
      expect(disclosure.length).toBeGreaterThan(100)
      expect(disclosure).not.toContain('{')
    }
    expect(disclosures[0]).toContain('AI model provider')
    expect(disclosures[0]).toContain('stored in your Objective Session')
    expect(disclosures[0]).toContain('Revoking affects future Sessions only')
    expect(disclosures[0]).toContain('does not authorize')
    expect(disclosures[1]).toContain('KI-Modellanbieter')
    expect(disclosures[1]).toContain('nur für zukünftige Sessions')
    expect(disclosures[2]).toContain('fournisseur de votre modèle d’IA')
    expect(disclosures[2]).toContain('sessions futures')
    expect(disclosures[3]).toContain('proveedor de tu modelo de IA')
    expect(disclosures[3]).toContain('sesiones futuras')
    expect(disclosures[4]).toContain('AI-modelprovider')
    expect(disclosures[4]).toContain('toekomstige Sessions')
    expect(disclosures[5]).toContain('AI 模型提供方')
    expect(disclosures[5]).toContain('只影响未来的 Session')
  })

  it('recognizes only the independent objective_planning purpose', () => {
    expect(isObjectivePlanningFactEnabled(['form_fill', 'discovery'])).toBe(false)
    expect(isObjectivePlanningFactEnabled(['objective_planning'])).toBe(true)
    expect(personaObjectivePlanningMessage('zh', 'title')).toBe('目标规划偏好')
  })
})
