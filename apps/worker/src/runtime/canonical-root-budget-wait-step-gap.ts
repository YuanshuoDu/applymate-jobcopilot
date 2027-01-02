import type pg from "pg"

type Client = Pick<pg.PoolClient, "query">
type Row = Readonly<Record<string, unknown>>
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/

export function hasCanonicalRootBudgetWaitRootStepOrder(steps: readonly Row[]): boolean {
  let prior = -1
  const ids = new Set<string>()
  for (const step of steps) {
    if (typeof step.id !== "string" || !ID.test(step.id) || ids.has(step.id)
      || typeof step.ordinal !== "number" || !Number.isSafeInteger(step.ordinal) || step.ordinal <= prior) return false
    ids.add(step.id); prior = step.ordinal
  }
  return true
}

export function matchesCanonicalRootBudgetWaitRootStepReadback(input: Readonly<{
  previous: Row | undefined; wait: Row | undefined; expectedPrevious: Readonly<{ id: string; ordinal: number }>;
  expectedWait: Readonly<{ id: string; ordinal: number }>; sessionId: string; turnId: string; rootTaskId: string
}>): boolean {
  if (!input.previous || !input.wait) return false
  const matches = (row: Row, expected: Readonly<{ id: string; ordinal: number }>) => row.id === expected.id
    && row.sessionId === input.sessionId && row.turnId === input.turnId && row.taskId === input.rootTaskId && row.attempt === 1
  const previousOrdinal = input.previous.ordinal, waitOrdinal = input.wait.ordinal
  return matches(input.previous, input.expectedPrevious) && matches(input.wait, input.expectedWait)
    && typeof previousOrdinal === "number" && Number.isSafeInteger(previousOrdinal) && previousOrdinal === input.expectedPrevious.ordinal
    && typeof waitOrdinal === "number" && Number.isSafeInteger(waitOrdinal) && waitOrdinal === input.expectedWait.ordinal
    && previousOrdinal < waitOrdinal
}

/** Proves every global Turn ordinal between the adjacent Root Steps is one unique same-Root Child Step. */
export async function provesCanonicalRootBudgetWaitChildStepGaps(input: Readonly<{
  client: Client; sessionId: string; turnId: string; rootTaskId: string
  ordinals: readonly number[]; stepLimit: number
}>): Promise<boolean> {
  if (input.ordinals.length < 2 || input.ordinals.length > 3 || !Number.isSafeInteger(input.stepLimit) || input.stepLimit < 0) return false
  for (let index = 1; index < input.ordinals.length; index += 1) {
    const earlier = input.ordinals[index - 1]!, later = input.ordinals[index]!, gap = later - earlier - 1
    if (!Number.isSafeInteger(earlier) || earlier < 0 || !Number.isSafeInteger(later) || later <= earlier
      || !Number.isSafeInteger(gap) || gap > input.stepLimit) return false
    if (!gap) continue
    const { rows } = await input.client.query<Row>(`SELECT COUNT(*)::text AS "stepCount", COUNT(DISTINCT step."ordinal")::text AS "ordinalCount",
      COALESCE(BOOL_AND(COALESCE(child."id" = step."taskId" AND child."id" <> $5 AND child."rootTaskId" = $5
        AND child."parentTaskId" IS NOT NULL, FALSE)), FALSE) AS "onlyChildSteps"
    FROM "agent_steps" AS step LEFT JOIN "sub_agent_tasks" AS child
      ON child."id" = step."taskId" AND child."sessionId" = step."sessionId" AND child."turnId" = step."turnId"
    WHERE step."sessionId" = $1 AND step."turnId" = $2 AND step."ordinal" > $3 AND step."ordinal" < $4`,
    [input.sessionId, input.turnId, earlier, later, input.rootTaskId])
    const row = rows[0]
    if (rows.length !== 1 || row?.stepCount !== String(gap) || row.ordinalCount !== String(gap) || row.onlyChildSteps !== true) return false
  }
  return true
}
