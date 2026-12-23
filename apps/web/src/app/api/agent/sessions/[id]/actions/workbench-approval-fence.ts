import { verifyWorkbenchSubmitReplay } from "@/lib/agent/approval/decision"

export type WorkbenchApprovalFence = { expectedTurnId: string; expectedRevision: number }

export function readWorkbenchApprovalFence(value: unknown): WorkbenchApprovalFence | null | false {
  const row = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
  if (!row || (!Object.prototype.hasOwnProperty.call(row, "expectedTurnId") && !Object.prototype.hasOwnProperty.call(row, "expectedRevision"))) return null
  if (typeof row.expectedTurnId !== "string" || !row.expectedTurnId || row.expectedTurnId.trim() !== row.expectedTurnId
    || typeof row.expectedRevision !== "number" || !Number.isSafeInteger(row.expectedRevision) || row.expectedRevision < 0 || row.expectedRevision === Number.MAX_SAFE_INTEGER) return false
  return { expectedTurnId: row.expectedTurnId, expectedRevision: row.expectedRevision }
}

export function workbenchFenceMatchesAction(fence: WorkbenchApprovalFence | null, action: { type: string; approvalId?: string }): boolean {
  return !fence || (action.type === "approval_response" && Boolean(action.approvalId))
}

export function parseWorkbenchApprovalRequest<Action>(
  value: unknown,
  readAction: (value: unknown) => Action | null,
):
  | { ok: true; fence: WorkbenchApprovalFence | null; action: Action }
  | { ok: false; status: number; message: string } {
  const fence = readWorkbenchApprovalFence(value)
  if (fence === false) return { ok: false, status: 422, message: "Workbench approval scope is invalid" }
  const action = readAction(value)
  if (!action) return { ok: false, status: 400, message: "Unsupported action type" }
  const row = action as { type?: unknown; approvalId?: unknown; reviewedSourceTurnId?: unknown }
  if (typeof row.type !== "string") return { ok: false, status: 400, message: "Unsupported action type" }
  if (row.type === "approval_response" && row.reviewedSourceTurnId && !row.approvalId) {
    return { ok: false, status: 400, message: "A reviewed source selector requires an approval" }
  }
  if (!workbenchFenceMatchesAction(fence, { type: row.type, approvalId: typeof row.approvalId === "string" ? row.approvalId : undefined })) {
    return { ok: false, status: 422, message: "Workbench approval scope requires a receipt" }
  }
  return { ok: true, fence, action }
}

export function workbenchFenceMatchesApproval(
  fence: WorkbenchApprovalFence | null,
  approval: { type: string; turnId: string | null },
  decision: string,
): boolean {
  return !fence || (approval.type === "submit_application"
    && (decision === "approved" || decision === "rejected")
    && approval.turnId === fence.expectedTurnId)
}

export async function verifyWorkbenchSubmitReplayFence(
  db: Parameters<typeof verifyWorkbenchSubmitReplay>[0],
  input: {
    fence: WorkbenchApprovalFence | null
    sessionId: string
    userId: string
    approvalId: string
    nonce: string
  },
): Promise<boolean> {
  if (!input.fence) return true
  return verifyWorkbenchSubmitReplay(db, {
    sessionId: input.sessionId,
    userId: input.userId,
    approvalId: input.approvalId,
    nonce: input.nonce,
    turnId: input.fence.expectedTurnId,
    expectedRevision: input.fence.expectedRevision,
  }).catch(() => false)
}
