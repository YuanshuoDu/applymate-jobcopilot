import { Type, type Static } from '@sinclair/typebox'
import { IdSchema } from './common.js'

const ReviewedSelectionIdSchema = Type.String({
  minLength: IdSchema.minLength,
  maxLength: IdSchema.maxLength,
  pattern: '^\\S(?:[\\s\\S]*\\S)?(?![\\s\\S])',
})

export const TurnIntentSchema = Type.Union([
  Type.Object({
    kind: Type.Literal('interactive_discovery_shortlist'),
    version: Type.Literal(1),
  }, { additionalProperties: false }),
  Type.Object({
    kind: Type.Literal('objective_task_graph_execution'),
    version: Type.Literal(1),
  }, { additionalProperties: false }),
  Type.Object({
    kind: Type.Literal('selected_job_batch_preparation'),
    version: Type.Literal(1),
  }, { additionalProperties: false }),
  // Persisted by the authorized server command after selecting the source.
  Type.Object({
    kind: Type.Literal('reviewed_application_review'),
    version: Type.Literal(1),
    sourceTurnId: ReviewedSelectionIdSchema,
    jobId: ReviewedSelectionIdSchema,
  }, { additionalProperties: false }),
], { $id: 'agent.turn-intent' })

export type TurnIntent = Static<typeof TurnIntentSchema>

export const OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT = Object.freeze({
  kind: 'objective_task_graph_execution',
  version: 1,
} as const)

export const SELECTED_JOB_BATCH_PREPARATION_INTENT = Object.freeze({
  kind: 'selected_job_batch_preparation',
  version: 1,
} as const)

/** Server-owned Turn marker. Source and Job IDs identify the request. */
export const REVIEWED_APPLICATION_REVIEW_INTENT = Object.freeze({
  kind: 'reviewed_application_review',
  version: 1,
} as const)
