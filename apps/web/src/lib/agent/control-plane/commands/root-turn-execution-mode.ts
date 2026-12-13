import {
  OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, REVIEWED_APPLICATION_REVIEW_INTENT, SELECTED_JOB_BATCH_PREPARATION_INTENT,
  TurnIntentSchema, validate,
  type InputContentPart, type VerifiedShortlistSelectionBinding,
} from "@jobcopilot/agent-protocol"

import type { CommandIdentity, ObjectiveVerificationRequirements, SelectedJobPreparationScope, ServerAgentTurnIntent } from "./types"

type RootTurnInput = {
  goal: string
  content: InputContentPart[]
  selectedJobPreparation?: SelectedJobPreparationScope
  intent?: ServerAgentTurnIntent
  verificationRequirements?: ObjectiveVerificationRequirements | null
  verifiedShortlistSelection?: VerifiedShortlistSelectionBinding
  pinValidatedSingleJob?: boolean
}

/** Projects server-admitted intent and selection into the new Root Turn. */
export function rootTurnExecutionData(
  command: Pick<CommandIdentity, "source" | "clientMessageId">,
  { goal, content, selectedJobPreparation, intent, verificationRequirements, verifiedShortlistSelection, pinValidatedSingleJob }: RootTurnInput,
) {
  const userTurn = command.source === "user"
  const batchIntent = intent?.kind === SELECTED_JOB_BATCH_PREPARATION_INTENT.kind
  const selectedJobBatch = userTurn && batchIntent && intent.version === SELECTED_JOB_BATCH_PREPARATION_INTENT.version
    && verifiedShortlistSelection !== undefined && selectedJobPreparation === undefined && verificationRequirements === undefined
  if ((batchIntent || verifiedShortlistSelection !== undefined) && !selectedJobBatch) {
    throw new Error("selected_job_batch_turn_binding_invalid")
  }

  const objective = intent?.kind === OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT.kind
    && intent.version === OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT.version
  const reviewedApplicationReview = intent?.kind === REVIEWED_APPLICATION_REVIEW_INTENT.kind
  if (reviewedApplicationReview && (!userTurn || !exactReviewedApplicationReviewIntent(intent)
    || selectedJobPreparation !== undefined || verificationRequirements !== undefined
    || verifiedShortlistSelection !== undefined)) {
    throw new Error("reviewed_application_review_turn_binding_invalid")
  }
  const singleJob = userTurn && pinValidatedSingleJob === true && exactSelectedJob(selectedJobPreparation) && intent === undefined
    && verificationRequirements === undefined && verifiedShortlistSelection === undefined
  const canonical = userTurn && (singleJob || selectedJobBatch || objective || reviewedApplicationReview)

  return {
    ...(canonical ? { executionMode: "canonical_task_graph" as const } : {}),
    input: {
      goal,
      content,
      clientMessageId: command.clientMessageId,
      ...(selectedJobPreparation ? { selectedJobPreparation } : {}),
      ...(intent ? { intent } : {}),
      ...(selectedJobBatch ? { verifiedShortlistSelection } : {}),
      ...(verificationRequirements !== undefined ? { verificationRequirements } : {}),
    },
  }
}

function exactReviewedApplicationReviewIntent(intent: ServerAgentTurnIntent): boolean {
  return intent.kind === REVIEWED_APPLICATION_REVIEW_INTENT.kind && validate(TurnIntentSchema, intent)
}

function exactSelectedJob(value: unknown): boolean {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false
    const prototype = Object.getPrototypeOf(value), keys = Reflect.ownKeys(value)
    const job = Object.getOwnPropertyDescriptor(value, "jobId")
    return (prototype === Object.prototype || prototype === null) && keys.length === 1 && keys[0] === "jobId"
      && !!job?.enumerable && "value" in job && typeof job.value === "string" && job.value.length <= 256
      && job.value.length > 0 && job.value.trim() === job.value
  } catch { return false }
}
