import { NextResponse } from "next/server"

import { db } from "@/lib/db"
import { isTenantContextAuthenticated, markTenantContextAuthenticated, runWithTenantContext, tenantRlsEnabled } from "@/lib/db/tenant-store"
import { receiveReviewedFillHandoff, resolveReviewedFillHandoffOwner, ReviewedFillHandoffNotFoundError } from "@/lib/agent/approval/reviewed-fill-handoff-receiver"
import { startReviewedApplicationFillForReview } from "@/lib/agent/control-plane/commands/application-fill-command"

const MAX_REQUEST_BYTES = 1024
const STATUSES = ["queued", "duplicate", "deferred", "terminal"] as const

async function readOutboxId(request: Request): Promise<string | null> {
  if (Number(request.headers.get("content-length")) > MAX_REQUEST_BYTES) return null
  const reader = request.body?.getReader()
  if (!reader) return null
  const decoder = new TextDecoder("utf-8", { fatal: true })
  let bytes = 0, text = ""
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      bytes += chunk.value.byteLength
      if (bytes > MAX_REQUEST_BYTES) {
        await reader.cancel().catch(() => undefined)
        return null
      }
      text += decoder.decode(chunk.value, { stream: true })
    }
    const value: unknown = JSON.parse(text + decoder.decode())
    if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 1 || !Object.hasOwn(value, "outboxId")) return null
    const id = (value as Record<string, unknown>).outboxId
    return typeof id === "string" && id.length > 0 && id.length <= 256 && id.trim() === id ? id : null
  } catch {
    return null
  } finally { reader.releaseLock() }
}

export async function POST(request: Request): Promise<NextResponse> {
  const secret = process.env.AGENT_WORKER_SECRET?.trim()
  if (!secret || request.headers.get("x-agent-worker-secret") !== secret) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  }
  const outboxId = await readOutboxId(request)
  if (!outboxId) return NextResponse.json({ error: "Invalid handoff request" }, { status: 400 })
  try {
    const dispatch = () => receiveReviewedFillHandoff(db, outboxId, delivery => startReviewedApplicationFillForReview(db, delivery))
    const status = tenantRlsEnabled()
      ? await (async () => {
        const owner = await resolveReviewedFillHandoffOwner(db, outboxId)
        if (!owner) return null
        return runWithTenantContext(owner.userId, async () => {
          markTenantContextAuthenticated(owner.userId, owner.authVersion)
          if (!isTenantContextAuthenticated(owner.userId)) return null
          return dispatch()
        })
      })()
      : await dispatch()
    if (status === null) return NextResponse.json({ error: "Handoff unavailable" }, { status: 503 })
    if (STATUSES.some(candidate => candidate === status)) return NextResponse.json({ status })
  } catch (error: unknown) {
    if (error instanceof ReviewedFillHandoffNotFoundError) return NextResponse.json({ error: "Handoff not found" }, { status: 404 })
  }
  return NextResponse.json({ error: "Handoff unavailable" }, { status: 503 })
}
