export type CompletedFillBarrierOrder = "stop-first" | "grant-first"
export type CompletedFillBarrierPhase = "armed_before_grant" | "ack_before_release"
export type CompletedFillAck = Readonly<{ status: "started"; attemptToken: string }>
export type CompletedFillBarrierTransport = Readonly<{
  request: unknown
  attemptToken: string
  continue(signal?: AbortSignal): Promise<CompletedFillAck>
  close(): Promise<"closed" | "uncertain">
}>
export type CompletedFillStopBarriers = Readonly<{
  phase: CompletedFillBarrierPhase
  afterArmed(signal?: AbortSignal): Promise<void> | undefined
  decorateTransport(value: unknown): CompletedFillBarrierTransport
  waitForPhase(phase: CompletedFillBarrierPhase): Promise<CompletedFillBarrierPhase>
  release(phase: CompletedFillBarrierPhase): boolean
  close(): Promise<"closed" | "uncertain">
}>
export function createCompletedFillStopBarriers(order: CompletedFillBarrierOrder): CompletedFillStopBarriers
