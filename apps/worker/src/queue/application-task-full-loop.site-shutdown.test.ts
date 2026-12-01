import { EventEmitter } from "node:events"
import { describe, expect, it, vi } from "vitest"

type ShutdownResult = { ok: true } | { ok: false; code: string }
type ShutdownServer = {
  close(callback: (error?: unknown) => void): void
  closeAllConnections?: () => void
}
type SiteShutdownModule = {
  closeSiteFixtureResources(input: {
    servers: ShutdownServer[]
    heldResponses: Array<{ destroy(): void }>
    socketSets: Array<Set<{ destroy(): void }>>
    socketPaths: string[]
    unlinkPath: (path: string) => Promise<void>
    timeoutMs?: number
  }): Promise<ShutdownResult>
  waitForSiteFixtureShutdown(
    input: {
      setEncoding(encoding: string): void
      on(event: "data", listener: (chunk: unknown) => void): unknown
      off(event: "data", listener: (chunk: unknown) => void): unknown
      pause(): void
    },
    onCommand: (line: string) => void,
    shutdown: () => Promise<ShutdownResult>,
    onFailure: (code: string) => void,
  ): Promise<ShutdownResult>
}

async function loadSiteShutdown(): Promise<SiteShutdownModule> {
  return vi.importActual<SiteShutdownModule>("./application-task-full-loop.site-shutdown.fixture.mjs")
}

describe("application full-loop site fixture shutdown", () => {
  it("stops servers before closing owned connections and unlinks only after callbacks", async () => {
    const { closeSiteFixtureResources } = await loadSiteShutdown()
    const calls: string[] = []
    const callbacks: Array<(error?: unknown) => void> = []
    const server = (name: string): ShutdownServer => ({
      close(callback) { calls.push("stop:" + name); callbacks.push(callback) },
      closeAllConnections() { calls.push("connections:" + name) },
    })
    const unlinkPath = vi.fn(async (path: string) => { calls.push("unlink:" + path) })
    const pending = closeSiteFixtureResources({
      servers: [server("proxy"), server("site"), server("receiver")],
      heldResponses: [{ destroy() { calls.push("held") } }],
      socketSets: [new Set([{ destroy() { calls.push("proxy_socket") } }]),
        new Set([{ destroy() { calls.push("site_socket") } }])],
      socketPaths: ["site.sock", "receiver.sock"], unlinkPath, timeoutMs: 200,
    })

    expect(calls.slice(0, 3)).toEqual(["stop:proxy", "stop:site", "stop:receiver"])
    expect(calls.indexOf("connections:proxy")).toBeGreaterThan(calls.indexOf("stop:receiver"))
    expect(calls.indexOf("held")).toBeGreaterThan(calls.indexOf("connections:receiver"))
    expect(unlinkPath).not.toHaveBeenCalled()
    callbacks.forEach(callback => callback())

    await expect(pending).resolves.toEqual({ ok: true })
    expect(calls.slice(-2)).toEqual(["unlink:site.sock", "unlink:receiver.sock"])
  })

  it("keeps socket paths and returns a fixed failure when a close callback fails", async () => {
    const { closeSiteFixtureResources } = await loadSiteShutdown()
    const unlinkPath = vi.fn(async () => undefined)
    const result = await closeSiteFixtureResources({
      servers: [{ close(callback) { callback(new Error("private close detail")) }, closeAllConnections() {} }],
      heldResponses: [], socketSets: [], socketPaths: ["site.sock"], unlinkPath,
    })
    expect(result).toEqual({ ok: false, code: "server_close" })
    expect(JSON.stringify(result)).not.toContain("private close detail")
    expect(unlinkPath).not.toHaveBeenCalled()
  })

  it("bounds a server close that never calls back and does not unlink", async () => {
    const { closeSiteFixtureResources } = await loadSiteShutdown()
    const unlinkPath = vi.fn(async () => undefined)
    const result = await closeSiteFixtureResources({
      servers: [{ close() {}, closeAllConnections() {} }],
      heldResponses: [], socketSets: [], socketPaths: ["site.sock"], unlinkPath, timeoutMs: 5,
    })
    expect(result).toEqual({ ok: false, code: "server_close_timeout" })
    expect(unlinkPath).not.toHaveBeenCalled()
  })

  it("removes its stdin listener at shutdown and waits for cleanup", async () => {
    const { waitForSiteFixtureShutdown } = await loadSiteShutdown()
    const input = Object.assign(new EventEmitter(), { setEncoding: vi.fn(), pause: vi.fn() })
    const commands: string[] = []
    const failures: string[] = []
    let finish: ((result: ShutdownResult) => void) | undefined
    const shutdown = vi.fn(() => new Promise<ShutdownResult>(resolve => { finish = resolve }))
    const pending = waitForSiteFixtureShutdown(
      input as unknown as Parameters<SiteShutdownModule["waitForSiteFixtureShutdown"]>[0],
      line => commands.push(line), shutdown, code => failures.push(code),
    )
    input.emit("data", "stats\nshutdown\nstats\n")
    await Promise.resolve()

    expect(commands).toEqual(["stats"])
    expect(input.listenerCount("data")).toBe(0)
    expect(input.pause).toHaveBeenCalledOnce()
    expect(shutdown).toHaveBeenCalledOnce()
    expect(failures).toEqual([])
    let settled = false
    void pending.then(() => { settled = true })
    await Promise.resolve()
    expect(settled).toBe(false)
    finish?.({ ok: true })
    await expect(pending).resolves.toEqual({ ok: true })
    input.emit("data", "stats\n")
    expect(commands).toEqual(["stats"])
  })

  it("reports only a fixed cleanup code and resolves non-success on failure", async () => {
    const { waitForSiteFixtureShutdown } = await loadSiteShutdown()
    const input = Object.assign(new EventEmitter(), { setEncoding: vi.fn(), pause: vi.fn() })
    const failures: string[] = []
    const pending = waitForSiteFixtureShutdown(
      input as unknown as Parameters<SiteShutdownModule["waitForSiteFixtureShutdown"]>[0],
      () => undefined, async () => ({ ok: false, code: "server_close" }), code => failures.push(code),
    )
    input.emit("data", "shutdown\n")
    await expect(pending).resolves.toEqual({ ok: false, code: "server_close" })
    expect(failures).toEqual(["server_close"])
  })
})
