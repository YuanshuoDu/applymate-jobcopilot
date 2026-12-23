function reportShutdown(marker) {
  return new Promise((resolve, reject) => {
    process.stdout.write(marker + "\n", error => error ? reject(error) : resolve())
  })
}

async function exitAfterParentClosesInput() {
  const parentClosedStdin = process.stdin.readableEnded ? Promise.resolve()
    : new Promise((resolve, reject) => {
      process.stdin.once("end", resolve)
      process.stdin.once("error", reject)
      process.stdin.resume()
    })
  // The parent closes stdin only after observing that all owned resources have drained.
  await Promise.all([reportShutdown("REVIEWED_PRE_INTENT_WORKER_DRAINED"), parentClosedStdin])
  process.exit(process.exitCode ?? 0)
}

export async function closeFullLoopFixtureWorker({
  quiescenceRequested, reviewedWakeups, closedReviewedWakeups, publisher, bootstrap,
  applyWorker, applyQueue, closeAllSlots, loadApplyResultsPool, pool, redis,
}) {
  try {
    if (closedReviewedWakeups) await closedReviewedWakeups
    else await (await reviewedWakeups)?.close()
    if (quiescenceRequested) await reportShutdown("REVIEWED_PRE_INTENT_WAKEUPS_CLOSED")
    await publisher.close()
    if (quiescenceRequested) await reportShutdown("REVIEWED_PRE_INTENT_SUBMIT_PUBLISHER_CLOSED")
    // The managed bootstrap also closes the reviewed handoff publisher, recovery scanners and consumers.
    await bootstrap?.close()
    await applyWorker.close()
    await applyQueue.close()
    if (quiescenceRequested) await reportShutdown("REVIEWED_PRE_INTENT_PRODUCERS_STOPPED")
    await closeAllSlots()
    const applyResultsPool = await loadApplyResultsPool()
    await applyResultsPool.end()
    await pool.end()
    await redis.closeSharedRedisConnections()
    if (quiescenceRequested) await exitAfterParentClosesInput()
  } catch (error) {
    if (!quiescenceRequested) throw error
    process.exit(1)
  }
}
