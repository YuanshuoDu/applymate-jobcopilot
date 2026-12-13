import type { Lang } from '@/lib/i18n'

export type PersonaObjectivePlanningMessageKey = 'title' | 'disclosure' | 'useFact' | 'enabled' | 'disabled' | 'loading' | 'empty' | 'loadFailed' | 'saveFailed' | 'stale'

const messages: Record<Lang, Record<PersonaObjectivePlanningMessageKey, string>> = {
  en: {
    title: 'Objective planning preferences',
    disclosure: 'Selected confirmed facts may be sent to your configured AI model provider and stored in your Objective Session and its event history. This preference applies only when a new Session is created. Revoking affects future Sessions only and does not remove data from existing Sessions or provider records. It does not authorize applications, submissions, or other agent actions.',
    useFact: 'Use this fact for objective planning', enabled: 'Included in future Objective Sessions', disabled: 'Not shared for objective planning',
    loading: 'Loading current confirmed facts…', empty: 'No current confirmed facts are available to select.',
    loadFailed: 'Could not load objective planning preferences.', saveFailed: 'Could not update objective planning consent. No change was applied.',
    stale: 'This fact changed or is no longer current. Your choice was not applied; the list was refreshed.',
  },
  de: {
    title: 'Einstellungen für die Zielplanung',
    disclosure: 'Ausgewählte bestätigte Fakten können an deinen konfigurierten KI-Modellanbieter gesendet und in deiner Objective-Session sowie ihrem Ereignisverlauf gespeichert werden. Diese Einstellung gilt nur, wenn eine neue Session erstellt wird. Ein Widerruf gilt nur für zukünftige Sessions und entfernt keine Daten aus bestehenden Sessions oder Anbieteraufzeichnungen. Er erlaubt keine Bewerbungen, Einreichungen oder sonstigen Aktionen des Agenten.',
    useFact: 'Diesen Fakt für die Zielplanung verwenden', enabled: 'In zukünftigen Objective-Sessions enthalten', disabled: 'Nicht für die Zielplanung freigegeben',
    loading: 'Aktuelle bestätigte Fakten werden geladen…', empty: 'Keine aktuellen bestätigten Fakten zur Auswahl vorhanden.',
    loadFailed: 'Einstellungen für die Zielplanung konnten nicht geladen werden.', saveFailed: 'Die Freigabe für die Zielplanung konnte nicht geändert werden. Es wurde nichts übernommen.',
    stale: 'Dieser Fakt wurde geändert oder ist nicht mehr aktuell. Deine Auswahl wurde nicht übernommen; die Liste wurde aktualisiert.',
  },
  fr: {
    title: 'Préférences de planification d’objectif',
    disclosure: 'Les faits confirmés sélectionnés peuvent être envoyés au fournisseur de votre modèle d’IA configuré et enregistrés dans votre session Objective et son historique d’événements. Cette préférence s’applique uniquement à la création d’une nouvelle session. Le retrait concerne uniquement les sessions futures et ne supprime pas les données des sessions existantes ni des dossiers du fournisseur. Il n’autorise aucune candidature, soumission ou autre action de l’agent.',
    useFact: 'Utiliser ce fait pour la planification d’objectif', enabled: 'Inclus dans les futures sessions Objective', disabled: 'Non partagé pour la planification d’objectif',
    loading: 'Chargement des faits confirmés actuels…', empty: 'Aucun fait confirmé et actuel à sélectionner.',
    loadFailed: 'Impossible de charger les préférences de planification d’objectif.', saveFailed: 'Impossible de modifier le consentement. Aucun changement n’a été appliqué.',
    stale: 'Ce fait a changé ou n’est plus actuel. Votre choix n’a pas été appliqué ; la liste a été actualisée.',
  },
  es: {
    title: 'Preferencias de planificación de objetivos',
    disclosure: 'Los datos confirmados seleccionados pueden enviarse al proveedor de tu modelo de IA configurado y guardarse en tu sesión Objective y su historial de eventos. Esta preferencia solo se aplica al crear una sesión nueva. Revocar solo afecta a sesiones futuras y no elimina datos de sesiones existentes ni de los registros del proveedor. No autoriza solicitudes, envíos ni otras acciones del agente.',
    useFact: 'Usar este dato para planificar objetivos', enabled: 'Incluido en futuras sesiones Objective', disabled: 'No se comparte para la planificación de objetivos',
    loading: 'Cargando datos confirmados actuales…', empty: 'No hay datos confirmados y actuales para seleccionar.',
    loadFailed: 'No se pudieron cargar las preferencias de planificación de objetivos.', saveFailed: 'No se pudo cambiar el consentimiento. No se aplicó ningún cambio.',
    stale: 'Este dato cambió o ya no está vigente. No se aplicó tu elección; se actualizó la lista.',
  },
  nl: {
    title: 'Voorkeuren voor doelplanning',
    disclosure: 'Geselecteerde bevestigde feiten kunnen naar je ingestelde AI-modelprovider worden gestuurd en in je Objective-Session en de gebeurtenisgeschiedenis worden opgeslagen. Deze voorkeur geldt alleen wanneer een nieuwe Session wordt aangemaakt. Intrekken geldt alleen voor toekomstige Sessions en verwijdert geen gegevens uit bestaande Sessions of providerregistraties. Het geeft geen toestemming voor sollicitaties, verzendingen of andere agentacties.',
    useFact: 'Dit feit gebruiken voor doelplanning', enabled: 'Opgenomen in toekomstige Objective-Sessions', disabled: 'Niet gedeeld voor doelplanning',
    loading: 'Actuele bevestigde feiten laden…', empty: 'Er zijn geen actuele bevestigde feiten om te kiezen.',
    loadFailed: 'Voorkeuren voor doelplanning konden niet worden geladen.', saveFailed: 'Toestemming voor doelplanning kon niet worden aangepast. Er is niets gewijzigd.',
    stale: 'Dit feit is gewijzigd of niet meer actueel. Je keuze is niet toegepast; de lijst is vernieuwd.',
  },
  zh: {
    title: '目标规划偏好',
    disclosure: '所选的已确认事实可能会发送给你配置的 AI 模型提供方，并存储在你的 Objective Session 及其事件记录中。此偏好仅在创建新 Session 时生效。撤销只影响未来的 Session，不会删除现有 Session 或提供方记录中的数据，也不会授权职位申请、提交或其他 Agent 操作。',
    useFact: '将此事实用于目标规划', enabled: '用于未来的 Objective Session', disabled: '不共享给目标规划',
    loading: '正在加载当前已确认的事实…', empty: '没有可选择的当前已确认事实。',
    loadFailed: '无法加载目标规划偏好。', saveFailed: '无法更新目标规划授权，未应用任何更改。',
    stale: '此事实已更改或不再有效。你的选择未应用；列表已刷新。',
  },
}

export function personaObjectivePlanningMessage(lang: Lang, key: PersonaObjectivePlanningMessageKey): string {
  return messages[lang][key]
}

export function isObjectivePlanningFactEnabled(allowedUses: readonly string[]): boolean {
  return allowedUses.includes('objective_planning')
}
