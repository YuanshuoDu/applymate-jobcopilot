export function createOwnerBuildReplaySourceReadBarrier(marker) {
  let gate = Promise.resolve(false), release = () => undefined, armed = false, waiting = false
  return {
    arm() {
      if (armed || waiting) return false
      gate = new Promise(resolve => { release = resolve }); armed = true
      marker("OWNER_BUILD_REPLAY_SOURCE_READ_ARMED")
      return true
    },
    release() { if (!waiting) return false; release(true); return true },
    async wait() {
      if (!armed) return false
      armed = false; waiting = true
      marker("OWNER_BUILD_REPLAY_SOURCE_READ_HELD")
      const resumed = await gate
      waiting = false
      return resumed === true
    },
    close() { release(false) },
  }
}
