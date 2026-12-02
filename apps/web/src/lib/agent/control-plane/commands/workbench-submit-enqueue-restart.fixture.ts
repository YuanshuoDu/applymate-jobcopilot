import { AsyncLocalStorage } from "node:async_hooks"
import { chmod } from "node:fs/promises"
import { request, createServer, type IncomingMessage } from "node:http"
import { Readable } from "node:stream"

export const WORKBENCH_SUBMIT_RECOVERY_PATH = "/__applymate_internal/workbench-submit-enqueue-recovery"
export const WORKBENCH_SUBMIT_RECOVERY_READY = "WORKBENCH_SUBMIT_RECOVERY_PUBLISHER_READY"
export const WORKBENCH_SUBMIT_RECOVERY_SCAN = "WORKBENCH_SUBMIT_RECOVERY_OWNER_SCAN_COMMITTED"
export const WORKBENCH_SUBMIT_RECOVERY_SCAN_EMPTY = "WORKBENCH_SUBMIT_RECOVERY_OWNER_SCAN_EMPTY"

type Phase = "approval" | "recovery"
type Hooks = {
  actionPath: string
  approve(request: Request): Promise<Response>
  receive(request: Request): Promise<Response>
  observeCommit(phase: Phase): Promise<void>
}

const approvalCut = new Error("workbench_submit_recovery_approval_socket_cut")

function exactEnqueue(value: unknown): boolean {
  return typeof value === "object" && value !== null && Object.keys(value).length === 1
    && (value as Record<string, unknown>).status === "enqueued"
}

export function createWorkbenchSubmitEnqueueRestartWitness(hooks: Hooks) {
  const postCommit = new AsyncLocalStorage<() => Promise<never>>()
  let approvals = 0, deliveries = 0
  let browserAckDropped = false, publisherAckDropped = false

  return {
    activeApproval(): boolean { return postCommit.getStore() !== undefined },
    async approvalCommitted(): Promise<never> {
      const current = postCommit.getStore()
      if (!current) throw new Error("workbench_submit_recovery_approval_boundary_missing")
      return current()
    },
    snapshot() { return { approvals, deliveries, browserAckDropped, publisherAckDropped } },
    async dispatch(path: string, incoming: Request, cut: () => Promise<void>): Promise<Response | undefined> {
      if (incoming.method !== "POST") return new Response(null, { status: 405 })
      if (path === hooks.actionPath) {
        if (++approvals !== 1) return new Response(null, { status: 409 })
        const response = await postCommit.run(async () => {
          if (browserAckDropped) throw new Error("workbench_submit_recovery_duplicate_decision")
          await hooks.observeCommit("approval")
          await cut()
          browserAckDropped = true
          // The route must unwind from the approval resolver before it can call foreground enqueue.
          throw approvalCut
        }, () => hooks.approve(incoming)).catch(error => {
          if (error === approvalCut) return undefined
          throw error
        })
        if (!browserAckDropped) throw new Error("workbench_submit_recovery_approval_checkpoint_missing")
        return response
      }
      if (path !== WORKBENCH_SUBMIT_RECOVERY_PATH) return new Response(null, { status: 404 })
      if (++deliveries !== 1 || !browserAckDropped) return new Response(null, { status: 409 })
      const response = await hooks.receive(incoming)
      if (response.status !== 200 || !exactEnqueue(await response.json().catch(() => null))) {
        throw new Error("workbench_submit_recovery_receiver_commit_unconfirmed")
      }
      await hooks.observeCommit("recovery")
      await cut()
      publisherAckDropped = true
      return undefined
    },
  }
}

function toWebRequest(incoming: IncomingMessage, path: string): Request {
  const headers = new Headers()
  for (const [name, value] of Object.entries(incoming.headers)) {
    if (typeof value === "string") headers.set(name, value)
    else value?.forEach(part => headers.append(name, part))
  }
  return new Request("http://localhost" + path, { method: incoming.method, headers,
    body: Readable.toWeb(incoming) as ReadableStream<Uint8Array>, duplex: "half" } as RequestInit)
}

export async function openWorkbenchSubmitEnqueueRestartSocket(socketPath: string, witness: ReturnType<typeof createWorkbenchSubmitEnqueueRestartWitness>) {
  const active = new Set<Promise<void>>()
  let failure: "workbench_submit_recovery_checkpoint_failed" | undefined
  const server = createServer((incoming, outgoing) => {
    const path = incoming.url
    if (!path || !path.startsWith("/") || incoming.method !== "POST") { outgoing.writeHead(404).end(); return }
    const work = (async () => {
      const response = await witness.dispatch(path, toWebRequest(incoming, path), async () => {
        const socket = outgoing.socket
        if (!socket || socket.destroyed || outgoing.headersSent) throw new Error("workbench_submit_recovery_socket_unavailable")
        await new Promise<void>(closed => {
          socket.once("close", closed)
          socket.destroy()
        })
      })
      if (response && !outgoing.destroyed) {
        const body = await response.text()
        outgoing.writeHead(response.status, { "content-type": "application/json" }).end(body)
      }
    })().catch(() => {
      failure = "workbench_submit_recovery_checkpoint_failed"
      if (!outgoing.destroyed) outgoing.writeHead(500).end()
    })
    active.add(work)
    void work.finally(() => active.delete(work))
  })
  await new Promise<void>((ready, reject) => {
    server.once("error", () => reject(new Error("workbench_submit_recovery_socket_listen_failed")))
    server.listen(socketPath, ready)
  })
  try { await chmod(socketPath, 0o600) }
  catch {
    server.close()
    throw new Error("workbench_submit_recovery_socket_mode_unconfirmed")
  }
  return {
    check() { if (failure) throw new Error(failure) },
    async join() { await Promise.all(active); if (failure) throw new Error(failure) },
    async close() {
      server.closeAllConnections()
      await new Promise<void>((done, reject) =>
        server.close(error => error ? reject(new Error("workbench_submit_recovery_socket_close_failed")) : done()))
      await Promise.all(active)
    },
  }
}

export function postWorkbenchApprovalExpectingCut(input: { socketPath: string; path: string; bearer: string; body: unknown }): Promise<void> {
  const body = JSON.stringify(input.body)
  return new Promise<void>((done, reject) => {
    const outgoing = request({ socketPath: input.socketPath, path: input.path, method: "POST", agent: false,
      headers: { authorization: "Bearer " + input.bearer, "content-type": "application/json", "content-length": Buffer.byteLength(body) } })
    outgoing.once("response", response => { response.resume(); reject(new Error("workbench_submit_recovery_approval_was_acknowledged")) })
    outgoing.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNRESET") done()
      else reject(new Error("workbench_submit_recovery_approval_transport_failed"))
    })
    outgoing.setTimeout(30_000, () => outgoing.destroy(new Error("workbench_submit_recovery_approval_deadline")))
    outgoing.end(body)
  })
}