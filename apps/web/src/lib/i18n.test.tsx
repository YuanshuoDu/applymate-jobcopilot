import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { I18nProvider, LANGUAGES, TRANSLATION_KEYS, hasTranslation, translate, useI18n } from './i18n'

function TranslationProbe() {
  const { t } = useI18n()
  return <span>{t('settings.ai.saved')}</span>
}

describe('AI settings translations', () => {
  it('localizes no-progress follow-up cancellation in every supported language', () => {
    const expected: Record<string, string> = {
      en: 'The run has ended. This follow-up will not be processed further.',
      de: 'Der Lauf ist beendet. Diese Nachfrage wird nicht weiter bearbeitet.',
      fr: 'L’exécution est terminée. Ce message de suivi ne sera pas traité davantage.',
      es: 'La ejecución ha terminado. Este mensaje de seguimiento no se procesará más.',
      nl: 'De uitvoering is beëindigd. Dit vervolgbericht wordt niet verder verwerkt.',
      zh: '本次运行已结束，这条追加指令不会继续处理。',
    }
    for (const { value: language } of LANGUAGES) {
      expect(hasTranslation(language, 'agent.followUpCancelled')).toBe(true)
      expect(translate(language, 'agent.followUpCancelled')).toBe(expected[language])
    }
  })

  it('localizes manual application recording guidance and statuses in every supported language', () => {
    const keys = [
      'agent.applyNow',
      'agent.manualRecordGuidance',
      'agent.manualRecordAction',
      'agent.manualRecordPending',
      'agent.manualRecordUnknown',
      'agent.manualRecordReported',
    ]

    for (const { value: language } of LANGUAGES) {
      for (const key of keys) {
        expect(hasTranslation(language, key), `${language}:${key}`).toBe(true)
        expect(translate(language, key), `${language}:${key}`).not.toBe(key)
      }
    }
    expect(translate('en', 'agent.manualRecordGuidance')).toContain('only opens the employer page')
    expect(translate('zh', 'agent.manualRecordGuidance')).toContain('只会打开雇主页面')
    expect(hasTranslation('en', 'agent.confirmDelivery')).toBe(false)
  })

  it('renders a user-facing saved-key placeholder instead of the translation key', () => {
    const html = renderToStaticMarkup(
      <I18nProvider>
        <TranslationProbe />
      </I18nProvider>,
    )

    expect(html).toContain('Saved - paste a new value to replace it')
    expect(html).not.toContain('settings.ai.saved')
  })

  it('localizes the settings keys and connections entry in every supported language', () => {
    const expected = ['Keys & connections', 'Schlüssel und Verbindungen', 'Clés et connexions', 'Claves y conexiones', 'Sleutels en verbindingen', '密钥与连接']
    expect(LANGUAGES.map(({ value }) => translate(value, 'settings.keysConnections'))).toEqual(expected)
  })
  it('keeps English and Chinese UI translations separate', () => {
    expect(translate('en', 'nav.dashboard')).toBe('Dashboard')
    expect(translate('zh', 'nav.dashboard')).toBe('仪表板')
    expect(translate('en', 'nav.dashboard')).not.toBe(translate('zh', 'nav.dashboard'))
  })

  it('uses consistent application and discovery navigation labels in English and Chinese', () => {
    expect(translate('zh', 'nav.jobs')).toBe(translate('zh', 'jobs.title'))
    expect(translate('zh', 'nav.jobs')).toBe('申请管理')
    expect(translate('zh', 'nav.search')).toBe('发现职位')
    expect(translate('en', 'nav.jobs')).toBe('Applications')
    expect(translate('en', 'nav.search')).toBe('Discover')
  })

  it('provides both language values for the primary user surfaces', () => {
    const keys = [
      'dashboard.momentum.title',
      'jobs.title',
      'gmail.title',
      'auth.login.welcomeBack',
      'auth.register.createAccount',
      'common.match',
    ]

    for (const key of keys) {
      expect(translate('en', key), key).not.toBe(key)
      expect(translate('zh', key), key).not.toBe(key)
      expect(translate('en', key), key).not.toBe(translate('zh', key))
    }
  })

  it('keeps every English UI key translated in Chinese', () => {
    for (const key of TRANSLATION_KEYS) {
      expect(hasTranslation('en', key), key).toBe(true)
      expect(hasTranslation('zh', key), key).toBe(true)
      expect(translate('en', key), key).not.toBe(key)
      expect(translate('zh', key), key).not.toBe(key)
    }
  })

  it('keeps registered English translations free of Chinese characters', () => {
    for (const key of TRANSLATION_KEYS) {
      expect(translate('en', key), key).not.toMatch(/[\u3400-\u9fff]/)
    }
  })

  it('registers the cognitive agenda labels in English and Chinese', () => {
    const keys = [
      'agent.cognitiveAgenda.title', 'agent.cognitiveAgenda.brain', 'agent.cognitiveAgenda.nextAction', 'agent.cognitiveAgenda.blockedBy',
      'agent.cognitiveAgenda.goalRevision', 'agent.cognitiveAgenda.planRevision', 'agent.cognitiveAgenda.action.replan',
      'agent.cognitiveAgenda.action.applyFreshSteering', 'agent.cognitiveAgenda.action.resolvePendingInput', 'agent.cognitiveAgenda.action.awaitApproval',
      'agent.cognitiveAgenda.action.awaitChildren', 'agent.cognitiveAgenda.action.continuePlan', 'agent.cognitiveAgenda.action.verifyCompletion',
      'agent.cognitiveAgenda.action.continueTurn', 'agent.cognitiveAgenda.blocker.replanRequired', 'agent.cognitiveAgenda.blocker.freshSteering',
      'agent.cognitiveAgenda.blocker.pendingInput', 'agent.cognitiveAgenda.blocker.approval', 'agent.cognitiveAgenda.blocker.childWait',
      'agent.cognitiveAgenda.blocker.unresolvedFailure', 'agent.cognitiveAgenda.blocker.completionVerification', 'agent.cognitiveAgenda.signal.pendingInputs',
      'agent.cognitiveAgenda.signal.approvals', 'agent.cognitiveAgenda.signal.activeWaits', 'agent.cognitiveAgenda.signal.unresolved',
      'agent.cognitiveAgenda.signal.completionVerification', 'agent.cognitiveAgenda.signal.steeringActive', 'agent.cognitiveAgenda.signal.steeringNewlyObserved',
      'agent.cognitiveAgenda.scopedTitle', 'agent.cognitiveAgenda.root', 'agent.cognitiveAgenda.current', 'agent.cognitiveAgenda.child', 'agent.cognitiveAgenda.task',
    ]

    for (const key of keys) {
      expect(hasTranslation('en', key), key).toBe(true)
      expect(hasTranslation('zh', key), key).toBe(true)
      expect(translate('en', key), key).not.toBe(key)
      expect(translate('zh', key), key).not.toBe(key)
    }
    expect(translate('en', 'agent.cognitiveAgenda.brain')).not.toMatch(/[\u3400-\u9fff]/)
    expect(translate('zh', 'agent.cognitiveAgenda.brain')).toMatch(/[\u3400-\u9fff]/)
  })

  it('does not leak an English fallback into the Chinese UI', () => {
    expect(translate('zh', 'missing.ui.key')).toBe('出现了问题')
  })

  it('keeps language-picker names in the active UI language', () => {
    for (const language of LANGUAGES) {
      const key = `lang.${language.value}`
      expect(translate('en', key), key).not.toMatch(/[\u3400-\u9fff]/)
      expect(translate('zh', key), key).not.toBe(key)
      expect(translate('zh', key), key).toMatch(/[\u3400-\u9fff]/)
    }
  })

})
