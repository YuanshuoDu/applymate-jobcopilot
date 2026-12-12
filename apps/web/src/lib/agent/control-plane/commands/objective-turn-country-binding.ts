import type { Prisma } from "@prisma/client"
import {
  OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT,
  SELECTED_JOB_BATCH_PREPARATION_INTENT,
  type InputContentPart,
  type VerifiedShortlistSelectionBinding,
} from "@jobcopilot/agent-protocol"
import type { ObjectiveSponsorshipTargetCountry } from "@jobcopilot/shared"
import { persistedRetryHasExactSponsorshipCountry } from "./retry-input"
import type {
  CommandIdentity,
  ObjectiveVerificationRequirements,
  SelectedJobPreparationScope,
  ServerAgentTurnIntent,
} from "./types"

export interface RootTurnInputBindingRequest {
  command: CommandIdentity & { targetTurnId?: string }
  content: InputContentPart[]
  explicitGoal?: string
  selectedJobPreparation?: SelectedJobPreparationScope
  intent?: ServerAgentTurnIntent
  verificationRequirements?: ObjectiveVerificationRequirements | null
  verifiedShortlistSelection?: VerifiedShortlistSelectionBinding
  sponsorshipTargetCountry?: ObjectiveSponsorshipTargetCountry
}

export interface RootTurnInputBinding {
  executionMode?: "canonical_task_graph"
  input: Record<string, unknown>
}

export async function bindRootTurnInput(
  tx: Prisma.TransactionClient,
  request: RootTurnInputBindingRequest,
): Promise<RootTurnInputBinding> {
  const {
    command,
    content,
    explicitGoal,
    selectedJobPreparation,
    intent,
    verificationRequirements,
    verifiedShortlistSelection,
    sponsorshipTargetCountry,
  } = request
  const goal = explicitGoal ?? (content.filter((part) => part.type === "text").map((part) => part.text).join("\n").trim() || "Process the provided content")
  const selectedJobBatch = command.source === "user"
    && intent?.kind === SELECTED_JOB_BATCH_PREPARATION_INTENT.kind
    && intent.version === SELECTED_JOB_BATCH_PREPARATION_INTENT.version
    && verifiedShortlistSelection !== undefined
    && selectedJobPreparation === undefined
    && verificationRequirements === undefined
    && sponsorshipTargetCountry === undefined
  if ((intent?.kind === SELECTED_JOB_BATCH_PREPARATION_INTENT.kind || verifiedShortlistSelection !== undefined) && !selectedJobBatch) {
    throw new Error("selected_job_batch_turn_binding_invalid")
  }

  const retryTargetTurnId = command.targetTurnId
  const retryCountryMatches = sponsorshipTargetCountry !== undefined && retryTargetTurnId !== undefined
    ? await tx.agentTurn.findFirst({
      where: { id: retryTargetTurnId, sessionId: command.sessionId, userId: command.userId },
      select: { input: true },
    }).then((predecessor) => predecessor !== null && persistedRetryHasExactSponsorshipCountry(
      retryTargetTurnId, predecessor.input, sponsorshipTargetCountry,
    ))
    : false
  const objectiveIntent = intent?.kind === OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT.kind
    && intent.version === OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT.version
  const retryCountryRequired = command.source !== "user" || retryTargetTurnId !== undefined
  if (sponsorshipTargetCountry !== undefined && (!objectiveIntent || (retryCountryRequired && !retryCountryMatches))) {
    throw new Error("objective_sponsorship_target_country_turn_binding_invalid")
  }

  return {
    ...(command.source === "user" && (selectedJobBatch || objectiveIntent)
      ? { executionMode: "canonical_task_graph" as const }
      : {}),
    input: {
      goal,
      content,
      clientMessageId: command.clientMessageId,
      ...(selectedJobPreparation ? { selectedJobPreparation } : {}),
      ...(intent ? { intent } : {}),
      ...(selectedJobBatch ? { verifiedShortlistSelection } : {}),
      ...(verificationRequirements !== undefined ? { verificationRequirements } : {}),
      ...(sponsorshipTargetCountry !== undefined ? { sponsorshipTargetCountry } : {}),
    },
  }
}
