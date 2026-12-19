import { NextRequest, NextResponse } from 'next/server'
import { Prisma } from '@prisma/client'

import { db } from '@/lib/db'
import { runWithTenantContext } from '@/lib/db/tenant-store'
import { isErrorResponse, ok, requireAuth } from '@/lib/api-helpers'
import { readRootBudgetWaitStatus, rootBudgetWaitStatusEnabled } from '@/lib/agent/session/root-budget-wait-status-read'

import { sessionNotFound } from '../../query-helpers'

interface RouteContext {
  params: Promise<{ id: string }>
}

function noStore(response: Response): Response {
  response.headers.set('Cache-Control', 'private, no-store')
  return response
}

function unavailable(): Response {
  return noStore(NextResponse.json({ error: { code: 'root_budget_wait_unavailable', message: 'Wait status is unavailable', details: {} } }, { status: 503 }))
}

function validId(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(value)
}

export async function GET(request: NextRequest, context: RouteContext): Promise<Response> {
  const auth = await requireAuth(request)
  if (isErrorResponse(auth)) return noStore(auth)

  try {
    return await runWithTenantContext(auth.userId, async () => {
      const { id: sessionId } = await context.params
      if (!validId(sessionId) || new URL(request.url).search.length > 0) {
        return noStore(NextResponse.json({ error: { code: 'invalid_root_budget_wait_request', message: 'Wait status request is invalid', details: {} } }, { status: 400 }))
      }
      const result = await db.$transaction(async tx => {
        const session = await tx.agentSession.findFirst({ where: { id: sessionId, userId: auth.userId }, select: { id: true, status: true } })
        if (!session) return { kind: 'not-found' as const }
        if (session.status === 'aborted' || session.status === 'archived' || !rootBudgetWaitStatusEnabled()) {
          return { kind: 'ok' as const, rootBudgetWaitStatus: null }
        }
        const turns = await tx.agentTurn.findMany({
          where: { sessionId, userId: auth.userId, status: 'waiting_for_dependency' },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: 2,
          select: { id: true, rootTaskId: true },
        })
        const turn = turns[0]
        if (turns.length !== 1 || !turn || typeof turn.rootTaskId !== 'string' || !validId(turn.rootTaskId)) {
          return { kind: 'ok' as const, rootBudgetWaitStatus: null }
        }
        const rootBudgetWaitStatus = await readRootBudgetWaitStatus(tx, {
          userId: auth.userId, sessionId, turnId: turn.id, rootTaskId: turn.rootTaskId,
        })
        return { kind: 'ok' as const, rootBudgetWaitStatus }
      }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead })

      if (result.kind === 'not-found') return noStore(sessionNotFound())
      return noStore(ok({ rootBudgetWaitStatus: result.rootBudgetWaitStatus }))
    })
  } catch {
    return unavailable()
  }
}
