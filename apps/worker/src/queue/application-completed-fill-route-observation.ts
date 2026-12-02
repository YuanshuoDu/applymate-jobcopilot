import { matchesSubmissionRequest, type SubmissionRequestIntent } from "../flows/submission-intent.js"
import type { ReviewedGreenhouseSubmitForm } from "../flows/greenhouse-flow.js"

type Waiter = (accepted: boolean) => void
type Observation = { active: boolean; candidateAccepted: boolean; waiters: Set<Waiter> }
type RouteWaitState = {
  armedSubmissionIntent: SubmissionRequestIntent | null
  queueCatchStarted: boolean
  turnStopped: boolean
  submissionFenceUnavailable: boolean
  submissionCandidateSeen: boolean
  submissionRequestStarted: boolean
}
const observations = new WeakMap<object, Observation>()

export function createCompletedFillRouteObservation(state: object) {
  const observation: Observation = { active: false, candidateAccepted: false, waiters: new Set() }
  const waitForCandidate = (signal: AbortSignal, allowed: boolean): Promise<boolean> | null => {
    if (!observation.active) return null
    if (observation.candidateAccepted) return Promise.resolve(true)
    if (!allowed || signal.aborted) return null
    return new Promise(resolve => {
      const finish: Waiter = accepted => {
        signal.removeEventListener("abort", abort)
        observation.waiters.delete(finish)
        resolve(accepted)
      }
      const abort = () => finish(false)
      observation.waiters.add(finish)
      signal.addEventListener("abort", abort, { once: true })
        if (observation.candidateAccepted) finish(true)
      else if (signal.aborted) finish(false)
    })
  }
  const waitForArmedCandidate = (signal: AbortSignal, expected: SubmissionRequestIntent, active: SubmissionRequestIntent | null, blocked: boolean) => {
    const matches = active && matchesSubmissionRequest(expected, { url: () => active.url, method: () => active.method })
    return waitForCandidate(signal, Boolean(matches && !blocked))
  }
  return {
    activate() {
      observation.active = true
      observations.set(state, observation)
    },
    waitForCandidate,
    async finishFlow(signal: AbortSignal, expected: SubmissionRequestIntent, state: RouteWaitState, seal: (preserve?: boolean) => void, actionReturned: boolean) {
      const wait = actionReturned ? waitForArmedCandidate(signal, expected, state.armedSubmissionIntent,
        state.queueCatchStarted || state.turnStopped || state.submissionFenceUnavailable
          || state.submissionCandidateSeen || state.submissionRequestStarted) : null
      seal(wait !== null)
      if (wait) await wait
      seal()
    },
    close() {
      observation.active = false
      if (observations.get(state) === observation) observations.delete(state)
      for (const waiter of [...observation.waiters]) waiter(false)
    },
  }
}

export function hasCompletedFillRouteObservation(state: object): boolean {
  return observations.get(state)?.active === true
}

export function notifyCompletedFillRouteCandidate(state: object): boolean {
  const observation = observations.get(state)
  if (!observation?.active || observation.candidateAccepted) return false
  observation.candidateAccepted = true
  for (const waiter of [...observation.waiters]) waiter(true)
  return true
}

export function observeCompletedFillNativeSubmit(form: ReviewedGreenhouseSubmitForm, onSubmitted: () => void): ReviewedGreenhouseSubmitForm {
  return {
    ...form,
    async submit(...args) {
      const result = await form.submit(...args)
      if (result.outcome === "submitted") onSubmitted()
      return result
    },
  }
}
