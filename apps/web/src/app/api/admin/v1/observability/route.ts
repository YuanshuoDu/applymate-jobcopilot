import { NextRequest, NextResponse } from 'next/server'
import { getObservabilitySnapshot } from '@/lib/admin/observability'
import { isAdminResponse, requireAdmin } from '@/lib/admin/authorization'
import { writeAdminAudit } from '@/lib/admin/audit'
import { getQueueSloSnapshot } from '@/lib/admin/queue-slo'

export async function GET(request: NextRequest) {
  const actor = await requireAdmin('observability.read', request)
  if (isAdminResponse(actor)) return actor
  const params = new URL(request.url).searchParams
  const costObservationOptions = params.getAll('includeAiCostObservation')
  if (costObservationOptions.length > 1 || (costObservationOptions.length === 1 && costObservationOptions[0] !== '1')) {
    return NextResponse.json({ error: 'Invalid AI cost observation option' }, { status: 400, headers: { 'Cache-Control': 'no-store', 'x-request-id': actor.requestId } })
  }
  const includeCostObservation = costObservationOptions[0] === '1'
  const daysValue = Number(params.get('days'))
  const days = Number.isInteger(daysValue) && daysValue >= 1 && daysValue <= 3_650 ? daysValue : undefined
  const atsType = params.get('atsType')?.trim().slice(0, 40) || undefined
  const [snapshot, queue] = await Promise.all([getObservabilitySnapshot({ days, atsType }), getQueueSloSnapshot()])
  await writeAdminAudit({ requestId: actor.requestId, actorUserId: actor.userId, actorRoleKey: actor.roleKey, action: 'observability.viewed', outcome: 'success' })
  const headers = { 'Cache-Control': 'no-store', 'x-request-id': actor.requestId }
  if (!includeCostObservation && snapshot.ai.costObservation.state !== 'complete') {
    return NextResponse.json({ error: 'AI cost observation is unavailable', code: 'ai_cost_observation_unavailable', state: snapshot.ai.costObservation.state }, { status: 503, headers })
  }
  const { costObservation, ...ai } = snapshot.ai
  return NextResponse.json({
    ...snapshot,
    ai: includeCostObservation ? { ...ai, costObservation } : ai,
    ...(includeCostObservation ? { accountingVersion: 'ai-cost-observation.v1' } : {}),
    queue,
  }, { headers })
}
