import { NextRequest } from 'next/server'
import { requireAuth, isErrorResponse, ok, err } from '@/lib/api-helpers'
import {
  listObjectivePlanningPersonaFacts, setObjectivePlanningPersonaFactConsent,
  type ObjectivePlanningPersonaFact, type ObjectivePlanningPersonaFactConsentResult,
} from '@/lib/persona-facts'

export async function GET(req: NextRequest) {
  const auth = await requireAuth(req)
  if (isErrorResponse(auth)) return auth
  let facts: ObjectivePlanningPersonaFact[]
  try { facts = await listObjectivePlanningPersonaFacts(auth.userId) }
  catch (error) {
    if (objectivePlanningCapacityErrorStatus(error) === 503) return err('objective_planning_capacity_unavailable', 503)
    throw error
  }
  const response = ok({ facts })
  response.headers.set('Cache-Control', 'private, no-store')
  return response
}

export async function PUT(req: NextRequest) {
  const auth = await requireAuth(req)
  if (isErrorResponse(auth)) return auth
  const body = await req.json().catch(() => null)
  if (!body || typeof body.factId !== 'string' || typeof body.key !== 'string' ||
    typeof body.expectedValue !== 'string' || typeof body.expectedNormalizedValue !== 'string' ||
    typeof body.expectedUpdatedAt !== 'string' || typeof body.enabled !== 'boolean') {
    return err('Invalid objective planning consent request')
  }
  let result: ObjectivePlanningPersonaFactConsentResult
  try {
    result = await setObjectivePlanningPersonaFactConsent(auth.userId, {
      factId: body.factId, key: body.key, expectedValue: body.expectedValue,
      expectedNormalizedValue: body.expectedNormalizedValue, expectedUpdatedAt: body.expectedUpdatedAt,
      enabled: body.enabled,
    })
  } catch (error) {
    const status = objectivePlanningCapacityErrorStatus(error)
    if (status === 409) return err('objective_planning_capacity_exceeded', status)
    if (status === 503) return err('objective_planning_capacity_unavailable', status)
    throw error
  }
  if (result.kind === 'not_found') return err('persona_fact_not_found', 404)
  if (result.kind === 'stale') return err('persona_fact_stale', 409)
  if (result.kind === 'capacity_exceeded') return err('objective_planning_capacity_exceeded', 409)
  const response = ok({ fact: result.fact })
  response.headers.set('Cache-Control', 'private, no-store')
  return response
}

function objectivePlanningCapacityErrorStatus(error: unknown): 409 | 503 | null {
  if (typeof error !== 'object' || error === null) return null
  const code = Object.getOwnPropertyDescriptor(error, 'code')?.value
  const status = Object.getOwnPropertyDescriptor(error, 'status')?.value
  if (code === 'objective_planning_capacity_exceeded' && status === 409) return 409
  if (code === 'objective_planning_capacity_unavailable' && status === 503) return 503
  return null
}
