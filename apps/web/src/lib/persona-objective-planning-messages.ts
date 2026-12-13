import type { Lang } from '@/lib/i18n'

export type PersonaObjectivePlanningMessageKey = 'title' | 'disclosure' | 'useFact' | 'enabled' | 'disabled' | 'loading' | 'empty' | 'loadFailed' | 'saveFailed' | 'stale'

const messages: Record<Lang, Record<PersonaObjectivePlanningMessageKey, string>> = {
  en: {
    title: 'Objective planning preferences',
    disclosure: 'Selected confirmed facts may be sent to your configured AI model provider and stored in an Objective Session and its event history. The Session snapshot is captured when its first eligible Objective planning step runs, using your consent at that time. An existing Session with no snapshot yet uses your then-current consent. Once captured, that Session keeps the same snapshot. Revoking affects only snapshots captured later and cannot remove data already stored in existing Sessions or provider records. This does not authorize applications, submissions, or other agent actions.',
    useFact: 'Use this fact for objective planning', enabled: 'Included when the next Objective planning snapshot is captured', disabled: 'Not shared for objective planning',
    loading: 'Loading current confirmed facts…', empty: 'No current confirmed facts are available to select.',
    loadFailed: 'Could not load objective planning preferences.', saveFailed: 'Could not update objective planning consent. No change was applied.',
    stale: 'This fact changed or is no longer current. Your choice was not applied; the list was refreshed.',
  },
  de: {
    title: 'Einstellungen für die Zielplanung',
    disclosure: 'Ausgewählte bestätigte Fakten können an deinen konfigurierten KI-Modellanbieter gesendet und in einer Objective-Session sowie deren Ereignisverlauf gespeichert werden. Der Session-Snapshot wird erstellt, wenn der erste geeignete Objective-Planungsschritt ausgeführt wird, und verwendet deine Zustimmung zu diesem Zeitpunkt. Eine bestehende Session ohne Snapshot verwendet dann deine aktuelle Zustimmung. Nach der Erstellung bleibt der Snapshot dieser Session unverändert. Ein Widerruf wirkt nur auf später erstellte Snapshots und kann keine Daten aus bestehenden Sessions oder Anbieteraufzeichnungen entfernen. Dies erlaubt keine Bewerbungen, Einreichungen oder sonstigen Agentenaktionen.',
    useFact: 'Diesen Fakt für die Zielplanung verwenden', enabled: 'Wird bei der nächsten Erfassung eines Objective-Planungssnapshots verwendet', disabled: 'Nicht für die Zielplanung freigegeben',
    loading: 'Aktuelle bestätigte Fakten werden geladen…', empty: 'Keine aktuellen bestätigten Fakten zur Auswahl vorhanden.',
    loadFailed: 'Einstellungen für die Zielplanung konnten nicht geladen werden.', saveFailed: 'Die Freigabe für die Zielplanung konnte nicht geändert werden. Es wurde nichts übernommen.',
    stale: 'Dieser Fakt wurde geändert oder ist nicht mehr aktuell. Deine Auswahl wurde nicht übernommen; die Liste wurde aktualisiert.',
  },
  fr: {
    title: 'Préférences de planification d’objectif',
    disclosure: 'Les faits confirmés sélectionnés peuvent être envoyés au fournisseur de modèle d’IA que vous avez configuré et enregistrés dans une session Objective et son historique d’événements. L’instantané de la session est créé lors de la première étape admissible de planification d’objectif, selon votre autorisation à ce moment-là. Une session existante sans instantané utilise donc votre autorisation actuelle lorsque cette étape s’exécute. Une fois créé, l’instantané reste inchangé pour cette session. Le retrait ne concerne que les instantanés créés ensuite et ne peut pas supprimer les données déjà enregistrées dans les sessions existantes ou chez le fournisseur. Cela n’autorise aucune candidature, soumission ou autre action de l’agent.',
    useFact: 'Utiliser ce fait pour la planification d’objectif', enabled: 'Utilisé lors de la prochaine création d’un instantané de planification d’objectif', disabled: 'Non partagé pour la planification d’objectif',
    loading: 'Chargement des faits confirmés actuels…', empty: 'Aucun fait confirmé et actuel à sélectionner.',
    loadFailed: 'Impossible de charger les préférences de planification d’objectif.', saveFailed: 'Impossible de modifier le consentement. Aucun changement n’a été appliqué.',
    stale: 'Ce fait a changé ou n’est plus actuel. Votre choix n’a pas été appliqué ; la liste a été actualisée.',
  },
  es: {
    title: 'Preferencias de planificación de objetivos',
    disclosure: 'Los datos confirmados seleccionados pueden enviarse al proveedor del modelo de IA que hayas configurado y guardarse en una sesión Objective y su historial de eventos. La instantánea de la sesión se crea cuando se ejecuta su primer paso de planificación de objetivos que cumple los requisitos, usando tu consentimiento de ese momento. Una sesión existente que aún no tiene instantánea usa tu consentimiento vigente cuando se ejecuta ese paso. Una vez creada, esa sesión conserva la misma instantánea. Revocar solo afecta a las instantáneas creadas después y no puede eliminar datos ya guardados en sesiones existentes ni en los registros del proveedor. Esto no autoriza solicitudes, envíos ni otras acciones del agente.',
    useFact: 'Usar este dato para planificar objetivos', enabled: 'Se incluirá cuando se capture la próxima instantánea de planificación de objetivos', disabled: 'No se comparte para la planificación de objetivos',
    loading: 'Cargando datos confirmados actuales…', empty: 'No hay datos confirmados y actuales para seleccionar.',
    loadFailed: 'No se pudieron cargar las preferencias de planificación de objetivos.', saveFailed: 'No se pudo cambiar el consentimiento. No se aplicó ningún cambio.',
    stale: 'Este dato cambió o ya no está vigente. No se aplicó tu elección; se actualizó la lista.',
  },
  nl: {
    title: 'Voorkeuren voor doelplanning',
    disclosure: 'Geselecteerde bevestigde feiten kunnen naar je ingestelde AI-modelprovider worden gestuurd en in een Objective-Session en de gebeurtenisgeschiedenis worden opgeslagen. De Session-snapshot wordt vastgelegd wanneer de eerste geschikte Objective-planningsstap wordt uitgevoerd, op basis van je toestemming op dat moment. Een bestaande Session zonder snapshot gebruikt dan je actuele toestemming. Na vastlegging blijft dezelfde snapshot voor die Session behouden. Intrekken geldt alleen voor later vastgelegde snapshots en kan gegevens in bestaande Sessions of providerregistraties niet verwijderen. Dit geeft geen toestemming voor sollicitaties, verzendingen of andere agentacties.',
    useFact: 'Dit feit gebruiken voor doelplanning', enabled: 'Wordt gebruikt wanneer de volgende Objective-planningssnapshot wordt vastgelegd', disabled: 'Niet gedeeld voor doelplanning',
    loading: 'Actuele bevestigde feiten laden…', empty: 'Er zijn geen actuele bevestigde feiten om te kiezen.',
    loadFailed: 'Voorkeuren voor doelplanning konden niet worden geladen.', saveFailed: 'Toestemming voor doelplanning kon niet worden aangepast. Er is niets gewijzigd.',
    stale: 'Dit feit is gewijzigd of niet meer actueel. Je keuze is niet toegepast; de lijst is vernieuwd.',
  },
  zh: {
    title: '目标规划偏好',
    disclosure: '所选的已确认事实可能会发送给你配置的 AI 模型提供方，并存储在 Objective Session 及其事件记录中。系统会在该 Session 首个符合条件的目标规划步骤运行时，按当时的授权状态创建 Session 快照。尚未生成快照的现有 Session 也会按该步骤运行时的当前授权状态取用事实。快照生成后，该 Session 会继续使用原快照。撤销只影响之后创建的快照，无法收回已存入现有 Session 或已发送给提供方的数据。这不会授权职位申请、提交或其他 Agent 操作。',
    useFact: '将此事实用于目标规划', enabled: '将在下次创建目标规划快照时使用', disabled: '不共享给目标规划',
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
