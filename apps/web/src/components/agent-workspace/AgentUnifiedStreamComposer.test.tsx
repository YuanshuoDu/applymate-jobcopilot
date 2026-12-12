import { readFileSync } from 'node:fs'
import React from 'react'
import { renderToString } from 'react-dom/server'
import { SessionProvider } from 'next-auth/react'
import { ToastProvider } from '@/components/ui'
import {
  canStartOrdinaryChat,
  isObjectiveDraftPending,
  isOrdinaryComposerInputLocked,
  objectiveContextFormReducer,
  shouldReleaseInputAfterSessionSelection,
  type AgentObjectiveContextFormState,
} from './AgentObjectiveContextForm'
import { canShowObjectiveContextEntry } from './AgentUnifiedStreamComposer'
import { AgentUnifiedStream } from './AgentUnifiedStream'
import { AgentTurnComposerProvider, type TurnComposerController } from './agent-turn-commands'
import type { TimelineSteeringMarkerPayload } from './v2/timeline-steering-markers'
import type { AgentTimelineSnapshot } from './v2/use-agent-timeline'
import type { AgentUnifiedStreamProps } from './AgentUnifiedStream.types'

import { describe, expect, it, vi } from 'vitest'

vi.mock('./AgentUnifiedStreamHeader', () => ({ AgentUnifiedStreamHeader: () => null }))
vi.mock('./AgentLiveStreamBody', () => ({ AgentLiveStreamBody: () => null }))

const source = readFileSync(new URL('./AgentUnifiedStreamComposer.tsx', import.meta.url), 'utf8')
const streamSource = readFileSync(new URL('./AgentUnifiedStream.tsx', import.meta.url), 'utf8')
const formSource = readFileSync(new URL('./AgentObjectiveContextForm.tsx', import.meta.url), 'utf8')
const taskModeSource = readFileSync(new URL('./agent-composer-task-mode.ts', import.meta.url), 'utf8')
const countrySource = readFileSync(new URL('./AgentTaskSponsorshipCountry.tsx', import.meta.url), 'utf8')

const emptyFormState: AgentObjectiveContextFormState = {
  objective: '', context: '', sponsorshipTargetCountryCode: '', open: false, pending: false, accepted: false, error: null,
}

describe('Agent unified stream composer', () => {
  it('forwards only current non-restoring Session markers through the provider to the rendered message', () => {
    const appliedSteeringMarkers = [{
        schemaVersion: 'agent-harness.steering-marker.v1', kind: 'applied', status: 'applied',
        sessionId: 'session_1', turnId: 'turn_1', taskId: 'root_1', stepId: 'step_1', inputId: 'input_1',
        idempotencyKey: 'steering-marker:session_1:turn_1:input_1', obligationId: 'steering:input_1',
        goalRevision: 2, planRevision: 3, acceptedSequence: '12',
      }] satisfies TimelineSteeringMarkerPayload[]
    const controller: TurnComposerController = {
      sessionId: 'session_1', activeTurn: { id: 'turn_1', status: 'in_progress', revision: 2 },
      sessionStatus: 'running', delivery: 'steer', setDelivery: () => {}, chatInput: '', setChatInput: () => {}, sending: false,
      messages: [{ clientMessageId: 'client_1', text: 'Add Berlin', delivery: 'steer', status: 'accepted', inputId: 'input_1', turnId: 'turn_1' }],
      appliedSteeringMarkers, commandError: null, send: () => {}, interrupt: () => {}, interrupting: false,
    }
    const render = (selectedSessionId: string, timelineSessionId: string, restoring: boolean) => {
      const timeline: AgentTimelineSnapshot = {
        sessionId: timelineSessionId, items: [], lastEventId: null, lifecycleRevision: 0, cognitiveAgenda: null,
        cognitiveAgendas: [], approvalLedger: {
          sessionId: timelineSessionId, approvals: [], pending: [], pendingActions: [], currentPending: null, pendingCount: 0,
        }, steeringMarkers: {
          observed: [], applied: appliedSteeringMarkers, active: [], observedCount: 0,
          appliedCount: appliedSteeringMarkers.length, activeCount: 0,
        }, connection: 'connected', restoring, error: null,
      }
      const props: AgentUnifiedStreamProps = {
        log: [], running: false, summary: null, applyQueue: [], waitingQuestion: null,
        savedCount: 0, pendingCount: 0, autonomousMode: false, resetVersion: 0,
        resumeSessionId: selectedSessionId, timeline,
        onAnswerQuestion: () => {}, onAnswerOrchestrator: () => {}, onApplied: () => {}, onSessionRecorded: () => {},
      }
      return renderToString(
        <ToastProvider>
          <SessionProvider session={null}>
            <AgentTurnComposerProvider value={controller}>
              <AgentUnifiedStream {...props} />
            </AgentTurnComposerProvider>
          </SessionProvider>
        </ToastProvider>,
      )
    }

    const currentSessionHtml = render('session_1', 'session_1', false)
    expect(currentSessionHtml).toContain('Applied to plan · revision 3')
    expect(currentSessionHtml).toContain('Accepted')
    expect(render('session_2', 'session_2', false)).not.toContain('steer-applied-plan-status')
    expect(render('session_1', 'session_1', true)).not.toContain('steer-applied-plan-status')
  })

  it('uses the active V2 turn composer and creates a session for a new draft', () => {
    expect(source).toContain('turnComposer.send(outgoing)')
    expect(source).toContain("fetch('/api/agent/sessions'")
    expect(source).toContain("sendAgentTurnMessage(recordedSessionId, outgoing, 'steer'")
    expect(source).not.toContain('streamAgentChat')
  })

  it('blocks ordinary chat admission until an objective draft is accepted or discarded', () => {
    const open = objectiveContextFormReducer(emptyFormState, { type: 'open' })
    const failed = objectiveContextFormReducer(open, {
      type: 'failed', error: { message: 'Request outcome unknown', conflict: false },
    })
    const accepted = objectiveContextFormReducer(open, { type: 'accepted' })
    const discarded = objectiveContextFormReducer(open, { type: 'discard' })

    expect(isObjectiveDraftPending(open)).toBe(true)
    expect(canStartOrdinaryChat(isObjectiveDraftPending(open))).toBe(false)
    expect(isObjectiveDraftPending(failed)).toBe(true)
    expect(canStartOrdinaryChat(isObjectiveDraftPending(failed))).toBe(false)
    expect(isObjectiveDraftPending(accepted)).toBe(false)
    expect(canStartOrdinaryChat(isObjectiveDraftPending(accepted))).toBe(true)
    expect(isObjectiveDraftPending(discarded)).toBe(false)
    expect(canStartOrdinaryChat(isObjectiveDraftPending(discarded))).toBe(true)
    expect(source).toContain('onDraftPendingChange={pending => { objectiveDraftPendingRef.current = pending; setObjectiveDraftPending(pending) }}')
    expect(formSource).toContain("onDraftPendingChange?.(isObjectiveDraftPending(nextState))")

    const sendStart = source.indexOf('async function sendChat')
    const guardAt = source.indexOf('if (objectiveContextEntryAvailable && !canStartOrdinaryChat(objectiveDraftPendingRef.current))', sendStart)
    const sessionCreationAt = source.indexOf("fetch('/api/agent/sessions'", sendStart)
    expect(sendStart).toBeGreaterThanOrEqual(0)
    expect(guardAt).toBeGreaterThan(sendStart)
    expect(sessionCreationAt).toBeGreaterThan(guardAt)
    expect(source).toContain("Your regular draft and attachments will stay here.")
  })

  it('keeps an objective draft parked across selected Sessions while active chat stays usable', () => {
    let open = objectiveContextFormReducer(emptyFormState, { type: 'open' })
    open = objectiveContextFormReducer(open, { type: 'edit-objective', value: 'Finish the application audit' })
    open = objectiveContextFormReducer(open, { type: 'edit-context', value: 'Keep this exact background.' })
    const failed = objectiveContextFormReducer(open, {
      type: 'failed', error: { message: 'Request outcome unknown', conflict: false },
    })
    expect(failed).toMatchObject({
      open: true,
      accepted: false,
      objective: 'Finish the application audit',
      context: 'Keep this exact background.',
    })
    expect(isObjectiveDraftPending(failed)).toBe(true)

    expect(source).toContain('const objectiveContextEntryAvailable = canShowObjectiveContextEntry(Boolean(resumeSessionId), timelineRestoring, Boolean(turnComposer), liveBlocks.length, waitingForAnswer)')
    expect(source).toContain('<AgentObjectiveContextEntry')
    expect(source).toContain('available={objectiveContextEntryAvailable}')
    expect(formSource).toContain('if (!available) return null')
    expect(formSource.indexOf('useReducer(objectiveContextFormReducer')).toBeLessThan(formSource.indexOf('if (!available) return null'))
    expect(source).toContain('if (objectiveContextEntryAvailable && !canStartOrdinaryChat(objectiveDraftPendingRef.current))')

    const sendStart = source.indexOf('async function sendChat')
    const activeTurnSendAt = source.indexOf('turnComposer.send(outgoing)', sendStart)
    const pendingGuardAt = source.indexOf('if (objectiveContextEntryAvailable && !canStartOrdinaryChat', sendStart)
    expect(activeTurnSendAt).toBeGreaterThan(sendStart)
    expect(pendingGuardAt).toBeGreaterThan(activeTurnSendAt)
  })

  it('hides the objective entry for selected Sessions and while a Session is restoring', () => {
    expect(canShowObjectiveContextEntry(true, false, false, 0, false)).toBe(false)
    expect(canShowObjectiveContextEntry(false, true, false, 0, false)).toBe(false)
    expect(canShowObjectiveContextEntry(false, false, false, 0, false)).toBe(true)
    expect(source).toContain('canShowObjectiveContextEntry(Boolean(resumeSessionId), timelineRestoring, Boolean(turnComposer), liveBlocks.length, waitingForAnswer)')
    expect(streamSource).toContain('resumeSessionId={resumeSessionId}')
    expect(streamSource).toContain('timelineRestoring={timeline.restoring}')
  })

  it('passes selected Session Turn readiness into the Task availability gate', () => {
    expect(source).toContain("turnStateReadiness: resumeSessionId ? turnComposer?.turnStateReadiness ?? 'loading' : 'ready'")
    expect(source).toContain('resolveComposerTaskAvailability({')
  })

  it('scopes the Task country control to ready recovery, available Task mode, and the selected Session', () => {
    expect(source).toContain('snapshot: taskRecovery.snapshot')
    expect(source).toContain('selectedSessionId: resumeSessionId ?? null')
    expect(source).toContain("composerMode === 'task' && taskAvailability.kind === 'available' && taskRecovery.canStartTask")
    expect(source).toContain('{taskCountry.enabled && <AgentTaskSponsorshipCountry')
    expect(source).toContain('sponsorshipTargetCountryCode: taskCountry.countryCode || undefined')
    expect(source).toContain('onTaskCountryReset: taskCountry.clear')
    expect(countrySource).toContain('input.snapshot.kind === \'ready\' ? input.snapshot.accountScope : null')
    expect(countrySource).not.toContain('localStorage')
    expect(countrySource).not.toContain('data-account-scope')
  })

  it('rejects attachment changes while the accepted task switches Sessions', () => {
    expect(source).toContain('addSelectedComposerFiles({')
    expect(taskModeSource).toContain('if (options.sessionStartLocked || options.refuseSendDuringSessionSwitch()) {')
    expect(source).toContain('onRemoveAttachedFile={id => { if (!objectiveSessionSwitchPendingRef.current) setAttachedFiles(current => current.filter(file => file.id !== id)) }}')
    const lockSetAt = taskModeSource.indexOf('pendingRef.current = true')
    const fileGuardAt = taskModeSource.indexOf('if (options.sessionStartLocked || options.refuseSendDuringSessionSwitch())')
    const removeGuardAt = source.indexOf('onRemoveAttachedFile={id => { if (!objectiveSessionSwitchPendingRef.current)')
    expect(lockSetAt).toBeGreaterThanOrEqual(0)
    expect(fileGuardAt).toBeGreaterThanOrEqual(0)
    expect(removeGuardAt).toBeGreaterThanOrEqual(0)
  })

  it('locks ordinary input while objective start is in flight and through the Session switch', () => {
    expect(isOrdinaryComposerInputLocked(false, false)).toBe(false)
    expect(isOrdinaryComposerInputLocked(true, false)).toBe(true)
    expect(isOrdinaryComposerInputLocked(false, true)).toBe(true)
    expect(isOrdinaryComposerInputLocked(true, true)).toBe(true)
    expect(taskModeSource).toContain('inputRef.current.disabled = isOrdinaryComposerInputLocked(')
    expect(source).toContain('onBusyChange={setObjectiveStartBusy}')
    expect(taskModeSource).toContain('fallbackRef.current = setTimeout(release, 5_000)')
    expect(taskModeSource).toContain('window.requestAnimationFrame(release)')
    expect(source).toContain('onChatInputChange={value => {')
    expect(source).toContain('if (isOrdinaryComposerInputLocked(objectiveStartInFlightRef.current, objectiveSessionSwitchPendingRef.current)) return')
    expect(source).toContain('if (isOrdinaryComposerInputLocked(objectiveStartInFlightRef.current, objectiveSessionSwitchPendingRef.current)) {')

    const sendStart = source.indexOf('async function sendChat')
    const switchGuardAt = source.indexOf('if (refuseSendDuringSessionSwitch()) return', sendStart)
    const activeTurnSendAt = source.indexOf('turnComposer.send(outgoing)', sendStart)
    const sessionCreationAt = source.indexOf("fetch('/api/agent/sessions'", sendStart)
    expect(switchGuardAt).toBeGreaterThan(sendStart)
    expect(switchGuardAt).toBeLessThan(activeTurnSendAt)
    expect(switchGuardAt).toBeLessThan(sessionCreationAt)
    expect(source).toContain("toast.info('Task is switching', 'Wait for the new task to finish opening before sending more context.')")

    const guardedControllerAt = source.indexOf('const turnComposerForAgentComposer = turnComposer ? {')
    const guardedControllerSendAt = source.indexOf('if (refuseSendDuringSessionSwitch()) return', guardedControllerAt)
    const guardedActiveTurnSendAt = source.indexOf('turnComposer.send(text)', guardedControllerAt)
    expect(guardedControllerAt).toBeGreaterThanOrEqual(0)
    expect(guardedControllerSendAt).toBeLessThan(guardedActiveTurnSendAt)
    expect(source).toContain('<AgentTurnComposerProvider value={turnComposerForAgentComposer}>')

    expect(shouldReleaseInputAfterSessionSelection(true, false, true)).toBe(true)
    expect(shouldReleaseInputAfterSessionSelection(true, true, true)).toBe(false)
    expect(shouldReleaseInputAfterSessionSelection(false, false, true)).toBe(false)
    expect(shouldReleaseInputAfterSessionSelection(true, false, false)).toBe(false)
    const commitGuardAt = taskModeSource.indexOf('if (!shouldReleaseAfterCommit) return')
    const unlockFrameAt = taskModeSource.indexOf('window.requestAnimationFrame(release)')
    expect(commitGuardAt).toBeGreaterThanOrEqual(0)
    expect(unlockFrameAt).toBeGreaterThan(commitGuardAt)
    expect(source).toContain('waitForSessionSwitch={waitForObjectiveSessionSwitch}')
    expect(source).toContain('onSessionRecorded={onSessionRecorded}')
    const waitAt = formSource.indexOf('waitForSessionSwitch()')
    const recordAt = formSource.indexOf("onSessionRecorded(sessionId, objective, 'Task · Accepted')")
    expect(waitAt).toBeGreaterThanOrEqual(0)
    expect(recordAt).toBeGreaterThan(waitAt)
  })

  it('preserves job, resume, file, and quick-thinking composer context', () => {
    expect(source).toContain('jobComposerContext(job)')
    expect(source).toContain('resumeComposerContext(resume)')
    expect(source).toContain('attachmentComposerContext(attachedFiles)')
    expect(source).toContain("t('agent.quickThinkingPrompt')")
  })

  it('offers objective and background only for a fresh composer without touching ordinary context', () => {
    expect(source).toContain('canShowObjectiveContextEntry(Boolean(resumeSessionId), timelineRestoring, Boolean(turnComposer), liveBlocks.length, waitingForAnswer)')
    expect(source).toContain('<AgentObjectiveContextEntry')
    expect(source).toContain('startLockRef={sessionStartLockRef}')
    expect(source).toContain('turnComposer.send(outgoing)')
    expect(source).toContain('attachmentComposerContext(attachedFiles)')
    const formStart = source.indexOf('<AgentObjectiveContextEntry')
    const composerStart = source.indexOf('<AgentComposer', formStart)
    expect(source.slice(formStart, composerStart)).not.toContain('setAttachedFiles')
  })

  it('keeps the legacy objective entry while routing explicit Task submissions through durable recovery', () => {
    expect(source).toContain('<AgentObjectiveContextEntry')
    expect(source).toContain('useAgentTaskRecovery({')
    expect(source).toContain('startRecoverableTask: taskRecovery.startTask')
    expect(source).toContain('consumeAcceptedAttempt: taskRecovery.consumeAccepted')
    expect(source).toContain('{taskRecovery.notices}')
    expect(source).not.toContain('AgentObjectiveStartCoordinator')
    expect(source).toContain('composerMode={composerMode}')
    expect(source).toContain('onStartTask={startTask}')
    expect(source).toContain('submitComposerTask({')
    expect(taskModeSource).toContain('options.consumeAcceptedAttempt(outcome)')
    expect(taskModeSource).toContain("'Task · Accepted'")
    expect(taskModeSource).toContain('if (target.kind === \'new-session\') options.waitForSessionSwitch()')
    expect(taskModeSource).toContain('options.selectedSessionRef.current !== selectedSessionAtStart')
    expect(source).toContain("if (objectiveContextEntryAvailable && !canStartOrdinaryChat(objectiveDraftPendingRef.current))")
  })
})
