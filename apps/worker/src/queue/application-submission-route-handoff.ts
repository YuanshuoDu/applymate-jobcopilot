export type ApplicationSubmissionRouteHandoffResult = "route_work_settled" | "aborted_before_route_work"

export type ApplicationSubmissionRouteHandoff = Readonly<{
  observe(work: Promise<void>): void
  wait(signal: AbortSignal): Promise<ApplicationSubmissionRouteHandoffResult>
}>

type StartedRouteWork = Readonly<{ work: Promise<void> }>

export function createApplicationSubmissionRouteHandoff(): ApplicationSubmissionRouteHandoff {
  let routeWork: Promise<void> | null = null
  let resolveStarted!: (started: StartedRouteWork) => void
  let waitPromise: Promise<ApplicationSubmissionRouteHandoffResult> | null = null
  const started = new Promise<StartedRouteWork>(resolve => { resolveStarted = resolve })

  const observe = (work: Promise<void>): void => {
    if (routeWork) return
    routeWork = work
    resolveStarted({ work })
  }

  const wait = (signal: AbortSignal): Promise<ApplicationSubmissionRouteHandoffResult> => {
    if (waitPromise) return waitPromise
    waitPromise = waitForRouteWork(signal)
    return waitPromise
  }

  async function waitForRouteWork(signal: AbortSignal): Promise<ApplicationSubmissionRouteHandoffResult> {
    if (routeWork) {
      await routeWork
      return "route_work_settled"
    }
    if (signal.aborted) return "aborted_before_route_work"

    let onAbort: (() => void) | null = null
    const interrupted = new Promise<null>(resolve => {
      onAbort = () => resolve(null)
      signal.addEventListener("abort", onAbort, { once: true })
    })
    try {
      const observed = await Promise.race([started, interrupted])
      if (!observed) return "aborted_before_route_work"
      await observed.work
      return "route_work_settled"
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort)
    }
  }

  return { observe, wait }
}
