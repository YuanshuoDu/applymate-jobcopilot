export type CompletedFillNativeHandle = Readonly<{
  request: unknown
  attemptToken: string
  continue(signal?: AbortSignal): Promise<Readonly<{ status: "started"; attemptToken: string }>>
  close(): Promise<string>
}>
export type CompletedFillNativeTransport = Readonly<{
  prepareHeld(request: unknown, attemptToken: string, route: unknown): Promise<CompletedFillNativeHandle | null>
  observeReceipt(signal?: AbortSignal): Promise<Readonly<{ status: "received"; attemptToken: string }> | undefined>
}>
export type CompletedFillControl = Readonly<{ accept(line: string): Promise<void>; close(): Promise<void> }>
export function createNativeCompletedFillTransport(page: unknown, intent: unknown, token: string): CompletedFillNativeTransport | null
export function createCompletedFillControl(input: unknown): Promise<CompletedFillControl>
