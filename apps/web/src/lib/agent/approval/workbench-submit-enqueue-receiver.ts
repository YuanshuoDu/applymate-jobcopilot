import { createHash, timingSafeEqual } from "node:crypto"

import { recoverWorkbenchSubmitEnqueueHandoff } from "../../auto-apply"
import { validateTenantUserId } from "../../db/tenant-store"
import type { WorkbenchSubmitEnqueueRecoveryResult } from "./workbench-submit-enqueue-recovery"

const WORKER_HEADER = "x-agent-worker-secret"
const MAX_REQUEST_BYTES = 1024
const JSON_MEDIA_TYPE = /^application\/json(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8"))?$/i
const HANDOFF_ID = /^application-submit-enqueue-handoff-[a-f0-9]{64}$/
const JSON_SPACE = String.raw`[\t\n\r ]*`
const JSON_STRING = String.raw`"(?:[^"\\]|\\[\s\S])*"`
const JSON_MEMBER = `${JSON_SPACE}${JSON_STRING}${JSON_SPACE}:${JSON_SPACE}${JSON_STRING}${JSON_SPACE}`
// Count members on the wire before JSON.parse can collapse duplicate names.
const NOMINATION_JSON = new RegExp(`^${JSON_SPACE}\\{${JSON_MEMBER},${JSON_MEMBER}\\}${JSON_SPACE}$`)
type Status = WorkbenchSubmitEnqueueRecoveryResult["status"]
const RECOVERY_STATUSES = {
  enqueued: true, acknowledged: true, unavailable: true, conflict: true,
  expired: true, stopped: true, ineligible: true, retryable: true,
} satisfies Record<Status, true>
type Nomination = { ownerId: string; handoffId: string }
type Body = { nomination: Nomination } | { error: 400 | 413 }

function parseNomination(text: string): Nomination | null {
  if (!NOMINATION_JSON.test(text)) return null
  const value = JSON.parse(text) as Record<string, unknown>
  if (!Object.hasOwn(value, "ownerId") || !Object.hasOwn(value, "handoffId")) return null
  const { ownerId, handoffId } = value
  if (typeof ownerId !== "string" || ownerId.trim() !== ownerId || typeof handoffId !== "string"
    || handoffId.trim() !== handoffId || !HANDOFF_ID.test(handoffId)) return null
  validateTenantUserId(ownerId)
  return { ownerId, handoffId }
}

async function readNomination(request: Request): Promise<Body> {
  const length = request.headers.get("content-length")
  if (length !== null && !/^\d+$/.test(length)) return { error: 400 }
  const expectedBytes = length === null ? null : Number(length)
  if (expectedBytes !== null && expectedBytes > MAX_REQUEST_BYTES) return { error: 413 }
  if (!request.body || request.bodyUsed || request.signal.aborted) return { error: 400 }

  let reader: ReadableStreamDefaultReader<Uint8Array>
  try { reader = request.body.getReader() }
  catch { return { error: 400 } }
  const cancel = () => { void reader.cancel().catch(() => undefined) }
  request.signal.addEventListener("abort", cancel, { once: true })
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
  let bytes = 0, text = "", finished = false
  try {
    while (!request.signal.aborted) {
      const { done, value } = await reader.read()
      if (done) {
        finished = true
        if (request.signal.aborted || (expectedBytes !== null && bytes !== expectedBytes)) return { error: 400 }
        const nomination = parseNomination(text + decoder.decode())
        return nomination ? { nomination } : { error: 400 }
      }
      bytes += value.byteLength
      if (bytes > MAX_REQUEST_BYTES) return { error: 413 }
      if (expectedBytes !== null && bytes > expectedBytes) return { error: 400 }
      text += decoder.decode(value, { stream: true })
    }
    return { error: 400 }
  } catch {
    return { error: 400 }
  } finally {
    request.signal.removeEventListener("abort", cancel)
    if (!finished) cancel()
    reader.releaseLock()
  }
}

function readStatus(value: unknown): Status | null {
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype
    || Reflect.ownKeys(value).length !== 1) return null
  const field = Object.getOwnPropertyDescriptor(value, "status")
  if (!field?.enumerable || !Object.hasOwn(field, "value") || typeof field.value !== "string"
    || !Object.hasOwn(RECOVERY_STATUSES, field.value)) return null
  return field.value as Status
}

function response(status: Status, code: number): Response {
  const headers = new Headers({ "cache-control": "no-store" })
  if (code === 405) headers.set("allow", "POST")
  return Response.json({ status }, { status: code, headers })
}

/** Constructs a dormant Worker receiver using an explicitly supplied credential. */
export function createWorkbenchSubmitEnqueueReceiver(config: { readonly secret: string }): (request: Request) => Promise<Response> {
  const secret = typeof config.secret === "string" ? config.secret.trim() : ""
  if (!secret || /[,\u0000-\u001f\u007f]/.test(secret)) throw new TypeError("Worker credential must be configured")
  const expected = createHash("sha256").update(secret).digest()

  return async request => {
    const supplied = request.headers.get(WORKER_HEADER)
    if (!supplied || !timingSafeEqual(expected, createHash("sha256").update(supplied).digest())) return response("unavailable", 401)
    if (request.method !== "POST") return response("unavailable", 405)
    const encoding = request.headers.get("content-encoding")
    if (!JSON_MEDIA_TYPE.test(request.headers.get("content-type") ?? "") || (encoding !== null && encoding.toLowerCase() !== "identity")) {
      return response("unavailable", 415)
    }
    const body = await readNomination(request)
    if ("error" in body) return response("unavailable", body.error)
    if (request.signal.aborted) return response("unavailable", 400)
    const { ownerId, handoffId } = body.nomination
    try {
      // The nomination carries no approval. The existing scoped recovery owns authorization and ACK.
      const status = readStatus(await recoverWorkbenchSubmitEnqueueHandoff({ userId: ownerId, candidateId: handoffId }))
      if (status) return response(status, 200)
    } catch { /* The caller can retry the same exact nomination. */ }
    return response("retryable", 503)
  }
}
