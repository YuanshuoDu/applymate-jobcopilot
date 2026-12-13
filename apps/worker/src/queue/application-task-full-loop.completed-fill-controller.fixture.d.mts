export type CompletedFillController = Readonly<{
  start(): "started"
  waitForPhase(phase: "armed_before_grant" | "ack_before_release"): Promise<"armed_before_grant" | "ack_before_release">
  release(phase: "armed_before_grant" | "ack_before_release"): boolean
  waitForSettlement(): Promise<"completed" | "unavailable">
  shutdown(): Promise<"closed" | "uncertain">
}>
export function createCompletedFillController(input: unknown): Promise<CompletedFillController>
