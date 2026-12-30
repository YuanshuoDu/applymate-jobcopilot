'use client'

import React from 'react'
import type { Lang } from '@/lib/i18n'
import { useI18n } from '@/lib/i18n'

type Fact = Readonly<{ key: string; label: string; category: string; source: string; value: string; updatedAt: string }>
type InstructionOrigin = Readonly<{ kind: 'legacy_unavailable' | 'unavailable' }>
  | Readonly<{ kind: 'verified'; sourceKind: 'agent_input' | 'task_mailbox'; sourceSession: 'current' | 'other'
      delivery: 'steer' | 'follow_up'; sourceText: string; sourceCreatedAt: string }>
type Instruction = Readonly<{ text: string; updatedAt: string; origin: InstructionOrigin }>
type Snapshot =
  | { kind: 'not_captured' }
  | { kind: 'captured'; capturedAt: string; facts: readonly Fact[]; instructions: readonly Instruction[] }
  | { kind: 'overflow'; reason: 'fact_limit' | 'byte_limit'; observedFactCount: number }
  | { kind: 'unavailable' }
type BoundState = { kind: 'idle' } | { kind: 'unloaded'; sessionId: string } | { kind: 'loading'; sessionId: string } | { kind: 'not_found'; sessionId: string }
  | (Snapshot & { sessionId: string })
type Ticket = Readonly<{ sessionId: string; generation: number }>

const messages: Record<Lang, Record<string, string>> = {
  en: { title: 'Saved planning context', loading: 'Checking this Session’s saved context…', notFound: 'This Session is not available.',
    notCaptured: 'No snapshot has been captured. The first eligible Objective planning step captures one using the consent in effect then. Consent changes can affect this Session until its snapshot is captured.',
    capturedAt: 'Snapshot captured', empty: 'This snapshot contains no confirmed Persona facts.', saved: 'These facts were saved as planning context. This does not show whether the model used them or whether they affected a decision.',
    revocation: 'Revocation affects only snapshots captured afterward. It cannot remove this Session’s snapshot or recall content already sent to a model provider.',
    category: 'Category', source: 'Source', updated: 'Fact recorded', overflowFact: 'No snapshot was saved because the confirmed fact limit was exceeded.', overflowBytes: 'No snapshot was saved because the snapshot size limit was exceeded.',
    unavailable: 'The saved context could not be verified. No facts are shown.', refresh: 'Refresh',
    factsHeading: 'Captured Persona facts', instructionsHeading: 'Captured planning instructions',
    instructionSaved: 'These instructions were captured after your explicit confirmation. They are advisory; this does not show whether the model used them or affected a decision.',
    originInputSteer: 'Accepted Session steer', originInputFollow: 'Accepted Session follow-up', originMailboxFollow: 'Task-targeted follow-up',
    originSession: 'This Session', originOtherSession: 'Another Session', originAcceptedAt: 'Source accepted', originPreview: 'Original message',
    originUnavailable: 'The source cannot be verified now; no source text is shown.', legacyOriginUnavailable: 'A verifiable source is unavailable in this response version.' },
  de: { title: 'Gespeicherter Planungskontext', loading: 'Gespeicherter Kontext dieser Session wird geprüft…', notFound: 'Diese Session ist nicht verfügbar.',
    notCaptured: 'Es wurde noch kein Snapshot erstellt. Der erste geeignete Objective-Planungsschritt erstellt ihn anhand der dann geltenden Zustimmung. Änderungen der Zustimmung können diese Session bis zur Erfassung beeinflussen.',
    capturedAt: 'Snapshot erstellt', empty: 'Dieser Snapshot enthält keine bestätigten Persona-Fakten.', saved: 'Diese Fakten wurden als Planungskontext gespeichert. Daraus geht nicht hervor, ob das Modell sie verwendet oder ob sie eine Entscheidung beeinflusst haben.',
    revocation: 'Ein Widerruf wirkt sich nur auf später erstellte Snapshots aus. Er kann diesen Session-Snapshot nicht entfernen und bereits an einen Modellanbieter gesendete Inhalte nicht zurückholen.',
    category: 'Kategorie', source: 'Quelle', updated: 'Fakt erfasst', overflowFact: 'Es wurde kein Snapshot gespeichert, weil die Höchstzahl bestätigter Fakten überschritten wurde.', overflowBytes: 'Es wurde kein Snapshot gespeichert, weil die Größenbegrenzung überschritten wurde.',
    unavailable: 'Der gespeicherte Kontext konnte nicht verifiziert werden. Es werden keine Fakten angezeigt.', refresh: 'Aktualisieren',
    factsHeading: 'Erfasste Persona-Fakten', instructionsHeading: 'Erfasste Planungsanweisungen',
    instructionSaved: 'Diese Anweisungen wurden nach deiner ausdrücklichen Bestätigung erfasst. Sie sind unverbindliche Hinweise; dies zeigt nicht, ob das Modell sie verwendet oder eine Entscheidung beeinflusst hat.',
    originInputSteer: 'Bestätigte Session-Steuerung', originInputFollow: 'Bestätigte Session-Nachricht', originMailboxFollow: 'Aufgabe betreffende Rückfrage',
    originSession: 'Diese Session', originOtherSession: 'Andere Session', originAcceptedAt: 'Quelle angenommen', originPreview: 'Ursprüngliche Nachricht',
    originUnavailable: 'Die Quelle kann derzeit nicht verifiziert werden; ihr Text wird nicht angezeigt.', legacyOriginUnavailable: 'Eine verifizierbare Quelle ist in dieser Antwortversion nicht verfügbar.' },
  fr: { title: 'Contexte de planification enregistré', loading: 'Vérification du contexte enregistré dans cette session…', notFound: 'Cette session n’est pas disponible.',
    notCaptured: 'Aucun instantané n’a encore été créé. La première étape admissible de planification d’objectif en crée un selon les autorisations en vigueur à ce moment-là. Les changements d’autorisation peuvent affecter cette session avant sa capture.',
    capturedAt: 'Instantané créé', empty: 'Cet instantané ne contient aucun fait Persona confirmé.', saved: 'Ces faits ont été enregistrés comme contexte de planification. Cela ne prouve pas que le modèle les a utilisés ni qu’ils ont influencé une décision.',
    revocation: 'Le retrait du consentement ne concerne que les instantanés créés ensuite. Il ne peut pas supprimer l’instantané de cette session ni rappeler le contenu déjà envoyé à un fournisseur de modèles.',
    category: 'Catégorie', source: 'Source', updated: 'Fait enregistré', overflowFact: 'Aucun instantané n’a été enregistré car la limite de faits confirmés a été dépassée.', overflowBytes: 'Aucun instantané n’a été enregistré car la limite de taille a été dépassée.',
    unavailable: 'Le contexte enregistré n’a pas pu être vérifié. Aucun fait n’est affiché.', refresh: 'Actualiser',
    factsHeading: 'Faits Persona capturés', instructionsHeading: 'Instructions de planification capturées',
    instructionSaved: 'Ces instructions ont été capturées après votre confirmation explicite. Elles restent consultatives ; cela ne prouve pas que le modèle les a utilisées ou qu’elles ont influencé une décision.',
    originInputSteer: 'Consigne de session acceptée', originInputFollow: 'Suivi de session accepté', originMailboxFollow: 'Suivi adressé à une tâche',
    originSession: 'Cette session', originOtherSession: 'Une autre session', originAcceptedAt: 'Source acceptée', originPreview: 'Message d’origine',
    originUnavailable: 'La source ne peut pas être vérifiée actuellement ; son texte n’est pas affiché.', legacyOriginUnavailable: 'Aucune source vérifiable n’est disponible dans cette version de réponse.' },
  es: { title: 'Contexto de planificación guardado', loading: 'Comprobando el contexto guardado de esta sesión…', notFound: 'Esta sesión no está disponible.',
    notCaptured: 'Aún no se ha capturado ninguna instantánea. El primer paso de planificación de objetivos que cumpla los requisitos la captura según el consentimiento vigente en ese momento. Los cambios de consentimiento pueden afectar a esta sesión hasta la captura.',
    capturedAt: 'Instantánea capturada', empty: 'Esta instantánea no contiene datos Persona confirmados.', saved: 'Estos datos se guardaron como contexto de planificación. Esto no demuestra que el modelo los usara ni que influyeran en una decisión.',
    revocation: 'La revocación solo afecta a las instantáneas capturadas después. No puede eliminar la instantánea de esta sesión ni retirar contenido ya enviado a un proveedor de modelos.',
    category: 'Categoría', source: 'Origen', updated: 'Dato registrado', overflowFact: 'No se guardó ninguna instantánea porque se superó el límite de datos confirmados.', overflowBytes: 'No se guardó ninguna instantánea porque se superó el límite de tamaño.',
    unavailable: 'No se pudo verificar el contexto guardado. No se muestran datos.', refresh: 'Actualizar',
    factsHeading: 'Datos Persona capturados', instructionsHeading: 'Instrucciones de planificación capturadas',
    instructionSaved: 'Estas instrucciones se capturaron tras tu confirmación explícita. Son orientativas; esto no demuestra que el modelo las usara ni que influyeran en una decisión.',
    originInputSteer: 'Indicación de sesión aceptada', originInputFollow: 'Seguimiento de sesión aceptado', originMailboxFollow: 'Seguimiento dirigido a una tarea',
    originSession: 'Esta sesión', originOtherSession: 'Otra sesión', originAcceptedAt: 'Fuente aceptada', originPreview: 'Mensaje original',
    originUnavailable: 'La fuente no se puede verificar ahora; no se muestra su texto.', legacyOriginUnavailable: 'No hay una fuente verificable disponible en esta versión de respuesta.' },
  nl: { title: 'Opgeslagen planningscontext', loading: 'Opgeslagen context van deze Session controleren…', notFound: 'Deze Session is niet beschikbaar.',
    notCaptured: 'Er is nog geen snapshot vastgelegd. De eerste geschikte Objective-planningsstap legt er een vast met de toestemming die dan geldt. Toestemmingswijzigingen kunnen deze Session beïnvloeden totdat de snapshot is vastgelegd.',
    capturedAt: 'Snapshot vastgelegd', empty: 'Deze snapshot bevat geen bevestigde Persona-feiten.', saved: 'Deze feiten zijn opgeslagen als planningscontext. Dit toont niet aan dat het model ze heeft gebruikt of dat ze een beslissing hebben beïnvloed.',
    revocation: 'Intrekken heeft alleen effect op snapshots die daarna worden vastgelegd. Het verwijdert deze Session-snapshot niet en kan inhoud die al naar een modelprovider is gestuurd niet terughalen.',
    category: 'Categorie', source: 'Bron', updated: 'Feit vastgelegd', overflowFact: 'Er is geen snapshot opgeslagen omdat de limiet voor bevestigde feiten is overschreden.', overflowBytes: 'Er is geen snapshot opgeslagen omdat de groottelimiet is overschreden.',
    unavailable: 'De opgeslagen context kon niet worden geverifieerd. Er worden geen feiten getoond.', refresh: 'Vernieuwen',
    factsHeading: 'Vastgelegde Persona-feiten', instructionsHeading: 'Vastgelegde planningsinstructies',
    instructionSaved: 'Deze instructies zijn na je uitdrukkelijke bevestiging vastgelegd. Ze zijn adviserend; dit laat niet zien of het model ze heeft gebruikt of een besluit hebben beïnvloed.',
    originInputSteer: 'Geaccepteerde Session-sturing', originInputFollow: 'Geaccepteerde Session-follow-up', originMailboxFollow: 'Taakgerichte follow-up',
    originSession: 'Deze Session', originOtherSession: 'Andere Session', originAcceptedAt: 'Bron geaccepteerd', originPreview: 'Oorspronkelijk bericht',
    originUnavailable: 'De bron kan nu niet worden geverifieerd; de tekst wordt niet getoond.', legacyOriginUnavailable: 'Er is geen verifieerbare bron beschikbaar in deze antwoordversie.' },
  zh: { title: '本 Session 保存的规划上下文', loading: '正在核验此 Session 保存的上下文…', notFound: '此 Session 不可用。',
    notCaptured: '尚未创建快照。首个符合条件的目标规划步骤会按当时生效的授权创建快照。在快照创建前，授权变化可能影响此 Session。',
    capturedAt: '快照创建时间', empty: '此快照未保存任何已确认的 Persona 事实。', saved: '这些事实已保存为规划上下文。这不代表模型实际使用了它们，也不证明它们影响了某项决定。',
    revocation: '撤销授权只影响此后创建的快照，无法删除此 Session 已保存的快照，也无法收回已发送给模型服务商的内容。',
    category: '类别', source: '来源', updated: '事实记录时间', overflowFact: '已确认事实数量超出上限，未保存快照。', overflowBytes: '快照内容超出大小上限，未保存快照。',
    unavailable: '无法核验已保存的上下文，因此不显示事实。', refresh: '刷新',
    factsHeading: '已捕获的 Persona 事实', instructionsHeading: '已捕获的规划指令',
    instructionSaved: '这些指令是在你明确确认后捕获的，仅供参考；这不代表模型使用过它们，也不证明它们影响了决策。',
    originInputSteer: '已接收的 Session 指示', originInputFollow: '已接收的 Session 追问', originMailboxFollow: '发给任务的追问',
    originSession: '此 Session', originOtherSession: '另一 Session', originAcceptedAt: '来源接收时间', originPreview: '原始消息',
    originUnavailable: '目前无法核验来源，因此不显示来源文本。', legacyOriginUnavailable: '此响应版本未提供可核验的来源信息。' },
}

function msg(lang: Lang, key: string): string { return messages[lang][key] ?? messages.en![key]! }
function record(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value) }
function exact(value: Record<string, unknown>, keys: readonly string[]): boolean { return Object.keys(value).sort().join(',') === [...keys].sort().join(',') }
function iso(value: unknown): value is string { return typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value }
function text(value: unknown): value is string { return typeof value === 'string' && value.trim().length > 0 }

export function parseSessionObjectivePersonaSnapshot(value: unknown): Snapshot | null {
  if (!record(value) || !exact(value, ['snapshot']) || !record(value.snapshot)) return null
  const snapshot = value.snapshot
  if (exact(snapshot, ['kind']) && snapshot.kind === 'not_captured') return { kind: 'not_captured' }
  if (exact(snapshot, ['kind']) && snapshot.kind === 'unavailable') return { kind: 'unavailable' }
  if (exact(snapshot, ['kind', 'reason', 'observedFactCount']) && snapshot.kind === 'overflow'
    && (snapshot.reason === 'fact_limit' || snapshot.reason === 'byte_limit')
    && Number.isSafeInteger(snapshot.observedFactCount) && Number(snapshot.observedFactCount) >= 0) {
    return { kind: 'overflow', reason: snapshot.reason, observedFactCount: Number(snapshot.observedFactCount) }
  }
  const hasInstructions = Object.prototype.hasOwnProperty.call(snapshot, 'instructions')
  const keys = hasInstructions ? ['kind', 'capturedAt', 'facts', 'instructions'] : ['kind', 'capturedAt', 'facts']
  if (snapshot.kind !== 'captured' || !iso(snapshot.capturedAt) || !Array.isArray(snapshot.facts) || snapshot.facts.length > 32
    || !exact(snapshot, keys) || (hasInstructions && (!Array.isArray(snapshot.instructions) || snapshot.instructions.length > 32))) return null
  const facts: Fact[] = []
  for (const candidate of snapshot.facts) {
    if (!record(candidate) || !exact(candidate, ['key', 'label', 'category', 'source', 'value', 'updatedAt'])
      || !text(candidate.key) || !text(candidate.label) || !text(candidate.category) || !text(candidate.source)
      || !text(candidate.value) || !iso(candidate.updatedAt)) return null
    facts.push({ key: candidate.key, label: candidate.label, category: candidate.category, source: candidate.source,
      value: candidate.value, updatedAt: candidate.updatedAt })
  }
  const legacyFacts = facts.filter(fact => fact.category === 'planning_instruction')
  if (hasInstructions && legacyFacts.length) return null
  const instructions: Instruction[] = legacyFacts.map(fact => ({ text: fact.value, updatedAt: fact.updatedAt, origin: { kind: 'legacy_unavailable' } }))
  const rawInstructions: unknown[] = hasInstructions && Array.isArray(snapshot.instructions) ? snapshot.instructions : []
  for (const candidate of rawInstructions) {
    if (!record(candidate) || !exact(candidate, ['text', 'updatedAt', 'origin']) || !text(candidate.text) || !iso(candidate.updatedAt)
      || !record(candidate.origin)) return null
    const origin = candidate.origin
    if (exact(origin, ['kind']) && (origin.kind === 'legacy_unavailable' || origin.kind === 'unavailable')) {
      instructions.push({ text: candidate.text, updatedAt: candidate.updatedAt, origin: { kind: origin.kind } })
      continue
    }
    if (!exact(origin, ['kind', 'sourceKind', 'sourceSession', 'delivery', 'sourceText', 'sourceCreatedAt']) || origin.kind !== 'verified'
      || (origin.sourceKind !== 'agent_input' && origin.sourceKind !== 'task_mailbox') || (origin.sourceSession !== 'current' && origin.sourceSession !== 'other')
      || (origin.delivery !== 'steer' && origin.delivery !== 'follow_up') || !text(origin.sourceText) || !iso(origin.sourceCreatedAt)) return null
    instructions.push({ text: candidate.text, updatedAt: candidate.updatedAt, origin: { kind: 'verified', sourceKind: origin.sourceKind,
      sourceSession: origin.sourceSession, delivery: origin.delivery, sourceText: origin.sourceText, sourceCreatedAt: origin.sourceCreatedAt } })
  }
  return { kind: 'captured', capturedAt: snapshot.capturedAt, facts: facts.filter(fact => fact.category !== 'planning_instruction'), instructions }
}

export function createSessionObjectivePersonaMemoryRequestFence() {
  let generation = 0, selectedSessionId: string | null = null
  return {
    begin(sessionId: string): Ticket { selectedSessionId = sessionId; return { sessionId, generation: ++generation } },
    isCurrent(ticket: Ticket, sessionId: string): boolean { return ticket.generation === generation && ticket.sessionId === sessionId && selectedSessionId === sessionId },
    cancel(ticket?: Ticket) { if (!ticket || ticket.generation === generation) { generation += 1; selectedSessionId = null } },
  }
}

export function sessionObjectivePersonaMemoryStateForSelection(state: BoundState, sessionId: string | null, open: boolean): BoundState {
  if (!sessionId) return { kind: 'idle' }
  if (state.kind !== 'idle' && state.sessionId === sessionId) return state
  return open ? { kind: 'loading', sessionId } : { kind: 'unloaded', sessionId }
}

function stamp(value: string, lang: Lang): string { return new Intl.DateTimeFormat(lang, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value)) }
function capturedAt(state: Extract<Snapshot, { kind: 'captured' }>, lang: Lang): React.ReactNode {
  return <p><strong>{msg(lang, 'capturedAt')}:</strong> <time dateTime={state.capturedAt}>{stamp(state.capturedAt, lang)}</time></p>
}
function renderInstructionOrigin(origin: InstructionOrigin, lang: Lang): React.ReactNode {
  if (origin.kind !== 'verified') return <small>{msg(lang, origin.kind === 'legacy_unavailable' ? 'legacyOriginUnavailable' : 'originUnavailable')}</small>
  const type = origin.sourceKind === 'task_mailbox' ? 'originMailboxFollow'
    : origin.delivery === 'steer' ? 'originInputSteer' : 'originInputFollow'
  return <div style={originStyle}><small>{msg(lang, type)} · {msg(lang, origin.sourceSession === 'current' ? 'originSession' : 'originOtherSession')}
    {' · '}{msg(lang, 'originAcceptedAt')}: {stamp(origin.sourceCreatedAt, lang)}</small>
    <div><strong>{msg(lang, 'originPreview')}:</strong> {origin.sourceText}</div></div>
}

export function SessionObjectivePersonaMemoryDisclosureView({ state, lang, open, onOpenChange, onRetry }: {
  state: BoundState; lang: Lang; open: boolean; onOpenChange: (open: boolean) => void; onRetry: () => void
}) {
  if (state.kind === 'idle') return null
  const status = state.kind === 'unloaded' ? null : state.kind === 'loading' ? msg(lang, 'loading') : state.kind === 'not_found' ? msg(lang, 'notFound')
    : state.kind === 'not_captured' ? msg(lang, 'notCaptured') : state.kind === 'captured' ? msg(lang, 'saved')
      : state.kind === 'overflow' ? msg(lang, state.reason === 'fact_limit' ? 'overflowFact' : 'overflowBytes') : msg(lang, 'unavailable')
  return <section data-session-objective-persona-memory="true" aria-live="polite" style={sectionStyle}>
    <details open={open} onToggle={event => onOpenChange(event.currentTarget.open)}>
      <summary style={summaryStyle}>{msg(lang, 'title')}</summary>
      {state.kind === 'unloaded' ? null : state.kind === 'captured' ? <div>
        {capturedAt(state, lang)}
        <p>{msg(lang, 'revocation')}</p>
        <h4>{msg(lang, 'factsHeading')}</h4>
        {state.facts.length === 0 ? <p>{msg(lang, 'empty')}</p> : <>
          <p>{msg(lang, 'saved')}</p>
          <ul>{state.facts.map((fact, index) => <li key={`${fact.key}:${index}`} style={factStyle}>
            <strong>{fact.label}</strong><div>{fact.value}</div>
            <small>{msg(lang, 'category')}: {fact.category} · {msg(lang, 'source')}: {fact.source} · {msg(lang, 'updated')}: {stamp(fact.updatedAt, lang)}</small>
          </li>)}</ul>
        </>}
        {state.instructions.length > 0 && <div><h4>{msg(lang, 'instructionsHeading')}</h4><p>{msg(lang, 'instructionSaved')}</p>
          <ul>{state.instructions.map((instruction, index) => <li key={`${instruction.updatedAt}:${index}`} style={factStyle}>
            <div>{instruction.text}</div><small>{msg(lang, 'updated')}: {stamp(instruction.updatedAt, lang)}</small>
            {renderInstructionOrigin(instruction.origin, lang)}
          </li>)}</ul>
        </div>}
      </div> : <p role={state.kind === 'unavailable' || state.kind === 'not_found' ? 'alert' : 'status'}>{status}</p>}
      {state.kind !== 'unloaded' && state.kind !== 'loading' && state.kind !== 'not_found' && <button type="button" onClick={onRetry}>{msg(lang, 'refresh')}</button>}
    </details>
  </section>
}

export function useSessionObjectivePersonaMemoryDisclosure(sessionId: string | null) {
  const fence = React.useMemo(() => createSessionObjectivePersonaMemoryRequestFence(), [])
  const [attempt, setAttempt] = React.useState(0)
  const [state, setState] = React.useState<BoundState>({ kind: 'idle' })
  const [openedSessionId, setOpenedSessionId] = React.useState<string | null>(null)
  const open = sessionId !== null && openedSessionId === sessionId
  React.useEffect(() => { setOpenedSessionId(null) }, [sessionId])
  React.useEffect(() => {
    if (!sessionId) { fence.cancel(); setState({ kind: 'idle' }); return }
    if (!open) { fence.cancel(); return }
    const ticket = fence.begin(sessionId)
    setState({ kind: 'loading', sessionId })
    void fetch(`/api/agent/sessions/${encodeURIComponent(sessionId)}/persona-memory?projection=v2`, { cache: 'no-store' }).then(async response => {
      if (!fence.isCurrent(ticket, sessionId)) return
      if (response.status === 404) { setState({ kind: 'not_found', sessionId }); return }
      if (!response.ok) { setState({ kind: 'unavailable', sessionId }); return }
      const parsed = parseSessionObjectivePersonaSnapshot(await response.json().catch(() => null))
      if (!fence.isCurrent(ticket, sessionId)) return
      setState(parsed ? { ...parsed, sessionId } : { kind: 'unavailable', sessionId })
    }).catch(() => { if (fence.isCurrent(ticket, sessionId)) setState({ kind: 'unavailable', sessionId }) })
    return () => fence.cancel(ticket)
  }, [sessionId, attempt, open, fence])
  return {
    state: sessionObjectivePersonaMemoryStateForSelection(state, sessionId, open),
    open,
    onOpenChange: (nextOpen: boolean) => setOpenedSessionId(nextOpen ? sessionId : null),
    onRetry: () => setAttempt(value => value + 1),
  }
}

export function SessionObjectivePersonaMemoryDisclosure({ sessionId }: { sessionId: string | null }) {
  const { lang } = useI18n()
  const disclosure = useSessionObjectivePersonaMemoryDisclosure(sessionId)
  return <SessionObjectivePersonaMemoryDisclosureView state={disclosure.state} lang={lang} open={disclosure.open}
    onOpenChange={disclosure.onOpenChange} onRetry={disclosure.onRetry} />
}

const sectionStyle: React.CSSProperties = { margin: '8px 10px', padding: 8, border: '1px solid var(--border)', borderRadius: 8, color: 'var(--text)', fontSize: 11 }
const summaryStyle: React.CSSProperties = { cursor: 'pointer', fontWeight: 700 }
const factStyle: React.CSSProperties = { margin: '7px 0', overflowWrap: 'anywhere' }
const originStyle: React.CSSProperties = { marginTop: 4, paddingLeft: 8, borderLeft: '2px solid var(--border)', overflowWrap: 'anywhere' }
