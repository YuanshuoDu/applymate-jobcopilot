export type CompletedFillTarget = Readonly<{
  applicationTaskId: string
  constraintHash: string
  fillTurnId: string
  jobId: string
  receiptId: string
  sessionId: string
  userId: string
  workerTaskId: string
  dispatchTopic: string
  submitPayload: Readonly<Record<string, unknown>>
}>
export function bindGuardedCompletedFillTarget(pool: unknown, identity: unknown): Promise<CompletedFillTarget | null>
