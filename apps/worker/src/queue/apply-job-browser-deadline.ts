export async function awaitApplyBrowserExecution(browserExecution: Promise<void>, timeoutMs: number): Promise<void> {
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      browserExecution,
      new Promise<never>((_, reject) => {
        deadlineTimer = setTimeout(() => reject(new Error("Apply timeout: exceeded 5 minutes")), timeoutMs);
      }),
    ]);
  } finally {
    if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
  }
}
