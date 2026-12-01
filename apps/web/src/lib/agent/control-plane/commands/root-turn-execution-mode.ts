import {
  OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT, SELECTED_JOB_BATCH_PREPARATION_INTENT,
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
}

/** Projects server-admitted intent and selection into the new Root Turn. */
export function rootTurnExecutionData(
  command: Pick<CommandIdentity, "source" | "clientMessageId">,
  { goal, content, selectedJobPreparation, intent, verificationRequirements, verifiedShortlistSelection }: RootTurnInput,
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
  const singleJob = Boolean(selectedJobPreparation) && intent === undefined && verificationRequirements === undefined
  const canonical = userTurn && (singleJob || selectedJobBatch || objective)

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
