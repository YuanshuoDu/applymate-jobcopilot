import type { NextRequest } from 'next/server'
import { err, isErrorResponse, ok, requireAuth } from '@/lib/api-helpers'
import { db } from '@/lib/db'
import { readObjectivePlanningPersonaSnapshot } from '@/lib/agent/session/objective-planning-persona-snapshot-read'

interface RouteContext { params: Promise<{ id: string }> }

function noStore(response: Response): Response {
  response.headers.set('Cache-Control', 'private, no-store')
  return response
}

export async function GET(request: NextRequest, context: RouteContext): Promise<Response> {
  const auth = await requireAuth(request)
  if (isErrorResponse(auth)) return noStore(auth)

  const { id: sessionId } = await context.params
  const snapshot = await readObjectivePlanningPersonaSnapshot(db, { userId: auth.userId, sessionId })
    .catch(() => ({ kind: 'unavailable' as const }))
  if (snapshot.kind === 'not_found') return noStore(err('Session not found', 404))
  if (snapshot.kind === 'unavailable') return noStore(Response.json({ snapshot }, { status: 503 }))
  if (snapshot.kind !== 'captured') return noStore(ok({ snapshot }))
  const facts = snapshot.facts.filter(fact => fact.category !== 'planning_instruction')
  if (new URL(request.url).searchParams.get('projection') === 'v2') {
    return noStore(ok({ snapshot: { ...snapshot, facts } }))
  }
  return noStore(ok({ snapshot: { kind: snapshot.kind, capturedAt: snapshot.capturedAt, facts: snapshot.facts } }))
}
