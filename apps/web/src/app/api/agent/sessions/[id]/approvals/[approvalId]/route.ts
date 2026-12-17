import { NextRequest } from "next/server"

import { decideApproval } from "@/lib/agent/broker/store"
import { db } from "@/lib/db"
import { err, isErrorResponse, ok, requireAuth } from "@/lib/api-helpers"
import { reissueApprovalNonce } from "@/lib/agent/approval/legacy-receipt"
import { ApprovalStoreError } from "@/lib/agent/approval/types"

import { isResponse, readJsonBody } from "../../../command-route-helpers"
import { parseApprovalDecision, waitErrorResponse } from "../../../wait-route-helpers"

interface RouteContext {
  params: Promise<{ id: string; approvalId: string }>
}

export const runtime = "nodejs"

function noStore(response: Response): Response {
  response.headers.set("Cache-Control", "no-store")
  return response
}

export async function GET(_request: NextRequest, context: RouteContext) {
  const auth = await requireAuth(_request)
  if (isErrorResponse(auth)) return noStore(auth)
  const { id: sessionId, approvalId } = await context.params
  try {
    return noStore(ok(await reissueApprovalNonce(db, { approvalId, sessionId, userId: auth.userId })))
  } catch (error: unknown) {
    if (error instanceof ApprovalStoreError && error.code === "approval_not_approved") {
      return noStore(Response.json({ error: { code: "approval_no_longer_pending", message: "Approval is no longer pending", details: {} } }, { status: 409 }))
    }
    const response = error instanceof ApprovalStoreError && error.code === "approval_expired"
      ? err(error.message, 410)
      : error instanceof ApprovalStoreError && error.code === "approval_not_found"
        ? err(error.message, 404)
        : err(error instanceof Error ? error.message : "Approval receipt could not be refreshed", 409)
    return noStore(response)
  }
}

export async function POST(request: NextRequest, context: RouteContext) {
  const auth = await requireAuth(request)
  if (isErrorResponse(auth)) return auth
  const { id: sessionId, approvalId } = await context.params
  const body = await readJsonBody(request)
  if (isResponse(body)) return body
  const command = parseApprovalDecision(body, request)
  if (command instanceof Response) return command
  try {
    if (command.decision === "approved") {
      const approval = await db.agentApproval.findFirst({
        where: { id: approvalId, sessionId, userId: auth.userId }, select: { type: true },
      })
      if (approval?.type === "submit_application") return noStore(err("Submission approval must use the application action route", 409))
    }
    const result = await decideApproval(db, {
      sessionId,
      userId: auth.userId,
      waitId: approvalId,
      ...command,
    }, command.decision === "approved" ? { rejectSubmitApproval: true } : undefined)
    return noStore(ok(result, 202))
  } catch (error: unknown) {
    return noStore(waitErrorResponse(error))
  }
}
