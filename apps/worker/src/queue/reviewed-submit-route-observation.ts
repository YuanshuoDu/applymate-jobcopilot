export function emitReviewedSubmitRouteStage(requestStarted: boolean, fenceUnavailable: boolean, candidateSeen: boolean, armed: boolean): void {
  if (process.env.CI !== "true" || process.env.APPLICATION_TASK_FULL_LOOP_EGRESS_ISOLATED !== "true") return;
  const stage = requestStarted ? "request_started"
    : fenceUnavailable ? "fence_unavailable"
      : candidateSeen ? "candidate_without_marker"
        : armed ? "armed_no_candidate" : "not_armed";
  try { process.stdout.write(`REVIEWED_SUBMIT_ROUTE_STAGE ${stage}\n`); } catch { /* Diagnostics cannot change submit behavior. */ }
}
