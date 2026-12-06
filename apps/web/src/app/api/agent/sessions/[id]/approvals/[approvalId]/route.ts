import { NextRequest } from "next/server"

import { decideApproval } from "@/lib/agent/broker/store"
import { db } from "@/lib/db"
import { err, ok, requireAuthWithTenantContext } from "@/lib/api-helpers"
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
  return noStore(await requireAuthWithTenantContext(_request, async userId => {
    const { id: sessionId, approvalId } = await context.params
    try {
      return ok(await reissueApprovalNonce(db, { approvalId, sessionId, userId }))
    } catch (error: unknown) {
      const response = error instanceof ApprovalStoreError && error.code === "approval_expired"
        ? err(error.message, 410)
        : error instanceof ApprovalStoreError && error.code === "approval_not_found"
          ? err(error.message, 404)
          : err(error instanceof Error ? error.message : "Approval receipt could not be refreshed", 409)
      return response
    }
  }))
}

export async function POST(request: NextRequest, context: RouteContext) {
  return requireAuthWithTenantContext(request, async userId => {
    const { id: sessionId, approvalId } = await context.params
    const body = await readJsonBody(request)
    if (isResponse(body)) return body
    const command = parseApprovalDecision(body, request)
    if (command instanceof Response) return command
    try {
      const result = await decideApproval(db, {
        sessionId,
        userId,
        waitId: approvalId,
        ...command,
      })
      return ok(result, 202)
    } catch (error: unknown) {
      return waitErrorResponse(error)
    }
  })
}
