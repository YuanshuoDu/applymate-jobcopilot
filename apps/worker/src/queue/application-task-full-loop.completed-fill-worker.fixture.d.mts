export type GuardedCompletedFillWorker = Readonly<{ worker: unknown; admission: unknown }>
export function createGuardedCompletedFillWorker(input: unknown): Promise<GuardedCompletedFillWorker>
