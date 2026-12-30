import { describe, expect, it } from 'vitest'
import type { Lang } from '@/lib/i18n'
import { isObjectivePlanningFactEnabled, personaObjectivePlanningInstructionMessage, personaObjectivePlanningMessage } from './persona-objective-planning-messages'

const languages: Lang[] = ['en', 'de', 'fr', 'es', 'nl', 'zh']

describe('objective planning consent messages', () => {
  it('explains provider processing, Session retention, future-only revocation, and no action authority in all languages', () => {
    const disclosures = languages.map(lang => personaObjectivePlanningMessage(lang, 'disclosure'))
    for (const disclosure of disclosures) {
      expect(disclosure.length).toBeGreaterThan(100)
      expect(disclosure).not.toContain('{')
    }
    expect(disclosures[0]).toContain('AI model provider')
    expect(disclosures[0]).toContain('stored in an Objective Session')
    expect(disclosures[0]).toContain('first eligible Objective planning step')
    expect(disclosures[0]).toContain('An existing Session with no snapshot yet')
    expect(disclosures[0]).toContain('keeps the same snapshot')
    expect(disclosures[0]).toContain('cannot remove data already stored')
    expect(disclosures[0]).toContain('does not authorize')
    expect(disclosures[1]).toContain('KI-Modellanbieter')
    expect(disclosures[1]).toContain('erste geeignete Objective-Planungsschritt')
    expect(disclosures[1]).toContain('bestehende Session ohne Snapshot')
    expect(disclosures[1]).toContain('bleibt der Snapshot dieser Session unverändert')
    expect(disclosures[1]).toContain('kann keine Daten aus bestehenden Sessions')
    expect(disclosures[2]).toContain('fournisseur de modèle d’IA que vous avez configuré')
    expect(disclosures[2]).toContain('première étape admissible de planification d’objectif')
    expect(disclosures[2]).toContain('session existante sans instantané')
    expect(disclosures[2]).toContain('reste inchangé pour cette session')
    expect(disclosures[2]).toContain('ne peut pas supprimer les données')
    expect(disclosures[3]).toContain('proveedor del modelo de IA que hayas configurado')
    expect(disclosures[3]).toContain('primer paso de planificación de objetivos que cumple los requisitos')
    expect(disclosures[3]).toContain('aún no tiene instantánea')
    expect(disclosures[3]).toContain('conserva la misma instantánea')
    expect(disclosures[3]).toContain('no puede eliminar datos')
    expect(disclosures[4]).toContain('AI-modelprovider')
    expect(disclosures[4]).toContain('eerste geschikte Objective-planningsstap')
    expect(disclosures[4]).toContain('bestaande Session zonder snapshot')
    expect(disclosures[4]).toContain('blijft dezelfde snapshot voor die Session behouden')
    expect(disclosures[4]).toContain('kan gegevens in bestaande Sessions')
    expect(disclosures[5]).toContain('AI 模型提供方')
    expect(disclosures[5]).toContain('首个符合条件的目标规划步骤运行时')
    expect(disclosures[5]).toContain('尚未生成快照的现有 Session')
    expect(disclosures[5]).toContain('继续使用原快照')
    expect(disclosures[5]).toContain('无法收回已存入现有 Session')
  })

  it('recognizes only the independent objective_planning purpose', () => {
    expect(isObjectivePlanningFactEnabled(['form_fill', 'discovery'])).toBe(false)
    expect(isObjectivePlanningFactEnabled(['objective_planning'])).toBe(true)
    expect(personaObjectivePlanningMessage('zh', 'title')).toBe('目标规划偏好')
  })

  it('describes enabled consent as applying at the next snapshot capture in all languages', () => {
    const enabled = languages.map(lang => personaObjectivePlanningMessage(lang, 'enabled'))
    expect(enabled[0]).toContain('next Objective planning snapshot')
    expect(enabled[1]).toContain('nächsten Erfassung eines Objective-Planungssnapshots')
    expect(enabled[2]).toContain('prochaine création d’un instantané de planification d’objectif')
    expect(enabled[3]).toContain('próxima instantánea de planificación de objetivos')
    expect(enabled[4]).toContain('volgende Objective-planningssnapshot')
    expect(enabled[5]).toContain('下次创建目标规划快照时使用')
  })

  it.each(languages)('explains capacity recovery without automatic retry in %s', lang => {
    const capacity = personaObjectivePlanningMessage(lang, 'capacityExceeded')
    expect(capacity.length).toBeGreaterThan(30)
    expect(capacity).not.toContain('{')
  })

  it.each(languages)('explains explicit user confirmation, advisory use and future-only revocation in %s', lang => {
    const disclosure = personaObjectivePlanningInstructionMessage(lang, 'instructionDisclosure')
    expect(disclosure.length).toBeGreaterThan(150)
    expect(personaObjectivePlanningInstructionMessage(lang, 'sourceMessage').length).toBeGreaterThan(4)
    expect(personaObjectivePlanningInstructionMessage(lang, 'instructionText').length).toBeGreaterThan(8)
    expect(personaObjectivePlanningInstructionMessage(lang, 'saveConfirmation').length).toBeGreaterThan(20)
    expect(personaObjectivePlanningInstructionMessage(lang, 'confirmSave').length).toBeGreaterThan(4)
    expect(personaObjectivePlanningInstructionMessage(lang, 'instructionRevoked').length).toBeGreaterThan(8)
    expect(personaObjectivePlanningInstructionMessage(lang, 'instructionInactive').length).toBeGreaterThan(8)
  })

  it.each(languages)('explains capacity recovery without automatic retry in %s', lang => {
    const capacity = personaObjectivePlanningInstructionMessage(lang, 'instructionCapacityExceeded')
    expect(capacity.length).toBeGreaterThan(30)
    expect(capacity).not.toContain('{')
  })

  it.each(languages)('labels task mailbox follow-ups distinctly in %s', lang => {
    expect(personaObjectivePlanningInstructionMessage(lang, 'sourceMailbox').length).toBeGreaterThan(4)
    expect(personaObjectivePlanningInstructionMessage(lang, 'sourceAttempt').length).toBeGreaterThan(1)
  })

  it('distinguishes the original user message from the confirmed editable instruction', () => {
    expect(personaObjectivePlanningInstructionMessage('en', 'sourceMessage')).toContain('you wrote')
    expect(personaObjectivePlanningInstructionMessage('en', 'savedFrom')).toBe('Original message')
    expect(personaObjectivePlanningInstructionMessage('en', 'savedText')).toBe('Confirmed instruction')
    expect(personaObjectivePlanningInstructionMessage('zh', 'sourceMessage')).toContain('原始消息')
    expect(personaObjectivePlanningInstructionMessage('zh', 'savedText')).toContain('已确认')
  })
})
