import { NextRequest } from 'next/server'
import { db } from '@/lib/db'
import { requireAuth, isErrorResponse, ok, err } from '@/lib/api-helpers'
import { validatePersonaField, type PersonaField } from '@/lib/persona'
import { confirmPersonaFacts, isPersonaAllowedUse, listConfirmedPersonaFacts, revokePersonaFact } from '@/lib/persona-facts'
import type { Prisma } from '@prisma/client'

/**
 * GET /api/me/persona/fields — returns saved persona fields
 * POST /api/me/persona/fields — upsert (merge) persona fields
 * DELETE /api/me/persona/fields — delete a field by key
 */

export async function GET(req: NextRequest) {
  const auth = await requireAuth(req)
  if (isErrorResponse(auth)) return auth

  const requestedUse = new URL(req.url).searchParams.get('use')
  const allowedUse = isPersonaAllowedUse(requestedUse) ? requestedUse : undefined
  if (requestedUse && !allowedUse) {
    return err('use must be form_fill, tailor, or cover_letter')
  }

  const [user, confirmedFacts] = await Promise.all([db.user.findUnique({
    where: { id: auth.userId },
    select: { personaFields: true },
  }), listConfirmedPersonaFacts(auth.userId, allowedUse)])
  const fields = mergeFields((user?.personaFields ?? []) as unknown as PersonaField[], confirmedFacts)

  return privateOk({ fields })
}

export async function POST(req: NextRequest) {
  const auth = await requireAuth(req)
  if (isErrorResponse(auth)) return auth

  const body = await req.json().catch(() => null)
  if (!body?.fields || !Array.isArray(body.fields)) {
    return err('fields array is required')
  }

  if (body.fields.length > 100) return err('A Persona can contain at most 100 saved fields.')
  const rawFields: unknown[] = body.fields
  for (const field of rawFields) {
    const validationError = validatePersonaField(field)
    if (validationError) return err(validationError)
  }
  const incoming: PersonaField[] = rawFields.map(value => {
    const field = value as PersonaField
    return {
      key: field.key, category: field.category, label: field.label, value: field.value,
      confidence: Number.isFinite(field.confidence) ? field.confidence : 1,
      source: typeof field.source === 'string' ? field.source : 'manual', updatedAt: '',
    }
  })

  // Fetch existing fields
  const user = await db.user.findUnique({
    where: { id: auth.userId },
    select: { personaFields: true },
  })
  const existing = (user?.personaFields ?? []) as unknown as PersonaField[]

  // Merge: update existing by key, append new
  const map = new Map<string, PersonaField>()
  for (const f of existing) map.set(f.key, f)
  for (const f of incoming) {
    const now = new Date().toISOString()
    map.set(f.key, { ...f, updatedAt: now, consentAt: now })
  }

  const merged = Array.from(map.values())

  let confirmedFacts: PersonaField[]
  try {
    confirmedFacts = await confirmPersonaFacts(auth.userId, incoming)
  } catch (error) {
    const status = objectivePlanningCapacityErrorStatus(error)
    if (status === 409) return err('objective_planning_capacity_exceeded', status)
    if (status === 503) return err('objective_planning_capacity_unavailable', status)
    throw error
  }
  await db.user.update({
    where: { id: auth.userId },
    data: { personaFields: merged as unknown as Prisma.InputJsonValue },
  })

  return privateOk({ fields: mergeFields(merged, confirmedFacts) })
}

export async function DELETE(req: NextRequest) {
  const auth = await requireAuth(req)
  if (isErrorResponse(auth)) return auth

  const body = await req.json().catch(() => null)
  if (!body?.key) return err('key is required')

  const user = await db.user.findUnique({
    where: { id: auth.userId },
    select: { personaFields: true },
  })
  const existing = (user?.personaFields ?? []) as unknown as PersonaField[]
  const filtered = existing.filter(f => f.key !== body.key)

  await db.user.update({
    where: { id: auth.userId },
    data: { personaFields: filtered as unknown as Prisma.InputJsonValue },
  })
  await revokePersonaFact(auth.userId, body.key)

  return privateOk({ ok: true })
}

/** New facts win on the same key while legacy JSON remains readable during rollout. */
function mergeFields(legacy: PersonaField[], facts: PersonaField[]) {
  const byKey = new Map(legacy.map(field => [field.key, field]))
  for (const fact of facts) byKey.set(fact.key, fact)
  return [...byKey.values()]
}

function privateOk<T>(data: T) {
  const response = ok(data)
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
