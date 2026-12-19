import type { NextRequest } from "next/server"
import { isErrorResponse, requireAuth } from "@/lib/api-helpers"
import { db } from "@/lib/db"
import {
  editObjectivePlanningInstruction,
  listObjectivePlanningInstructions,
  ObjectivePlanningInstructionError,
  revokeObjectivePlanningInstruction,
  saveObjectivePlanningInstruction,
} from "@/lib/agent/session/objective-planning-instruction"

interface RouteContext { params: Promise<{ id: string }> }
const MAX_BODY_BYTES = 16_384

function response(data: unknown, status = 200): Response {
  const result = Response.json(data, { status })
  result.headers.set("Cache-Control", "private, no-store")
  return result
}
function failure(error: unknown): Response {
  if (error instanceof ObjectivePlanningInstructionError) return response({ error: error.code }, error.status)
  return response({ error: "planning_instruction_unavailable" }, 503)
}
async function body<const Keys extends readonly string[]>(request: Request, keys: Keys): Promise<Record<Keys[number], unknown> | null> {
  try {
    const raw = await request.text()
    if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES) return null
    const value: unknown = JSON.parse(raw)
    if (!value || typeof value !== "object" || Array.isArray(value)) return null
    const record = value as Record<string, unknown>, ownKeys = Object.keys(record)
    return ownKeys.length === keys.length && keys.every(key => Object.hasOwn(record, key))
      ? record as Record<Keys[number], unknown> : null
  } catch { return null }
}

export async function GET(request: NextRequest, context: RouteContext): Promise<Response> {
  const auth = await requireAuth(request)
  if (isErrorResponse(auth)) { auth.headers.set("Cache-Control", "private, no-store"); return auth }
  try {
    const { id: sessionId } = await context.params
    return response(await listObjectivePlanningInstructions(db, { userId: auth.userId, sessionId }))
  } catch (error: unknown) { return failure(error) }
}

export async function POST(request: NextRequest, context: RouteContext): Promise<Response> {
  const auth = await requireAuth(request)
  if (isErrorResponse(auth)) { auth.headers.set("Cache-Control", "private, no-store"); return auth }
  const input = await body(request, ["sourceKind", "sourceId", "text", "requestId"])
  if (!input) return response({ error: "invalid_planning_instruction" }, 400)
  try {
    const { id: sessionId } = await context.params
    const instruction = await saveObjectivePlanningInstruction(db, { userId: auth.userId, sessionId }, input)
    return response({ instruction }, 201)
  } catch (error: unknown) { return failure(error) }
}

export async function PATCH(request: NextRequest): Promise<Response> {
  const auth = await requireAuth(request)
  if (isErrorResponse(auth)) { auth.headers.set("Cache-Control", "private, no-store"); return auth }
  const input = await body(request, ["instructionId", "expectedVersion", "text"])
  if (!input) return response({ error: "invalid_planning_instruction" }, 400)
  try {
    const instruction = await editObjectivePlanningInstruction(db, auth.userId, input)
    return response({ instruction })
  } catch (error: unknown) { return failure(error) }
}

export async function DELETE(request: NextRequest): Promise<Response> {
  const auth = await requireAuth(request)
  if (isErrorResponse(auth)) { auth.headers.set("Cache-Control", "private, no-store"); return auth }
  const input = await body(request, ["instructionId", "expectedVersion"])
  if (!input) return response({ error: "invalid_planning_instruction" }, 400)
  try {
    const instruction = await revokeObjectivePlanningInstruction(db, auth.userId, input)
    return response({ instruction })
  } catch (error: unknown) { return failure(error) }
}
