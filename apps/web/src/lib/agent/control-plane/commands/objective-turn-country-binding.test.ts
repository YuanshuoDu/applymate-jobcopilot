import type { Prisma } from "@prisma/client"
import { describe, expect, it, vi } from "vitest"
import {
  OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT,
  SELECTED_JOB_BATCH_PREPARATION_INTENT,
  VERIFIED_SHORTLIST_SELECTION_SCHEMA,
} from "@jobcopilot/agent-protocol"

import { bindRootTurnInput, type RootTurnInputBindingRequest } from "./objective-turn-country-binding"

const ireland = {
  schemaVersion: "agent-harness.v2.objective-sponsorship-target-country.v1",
  countryCode: "IE",
} as const

const command = {
  sessionId: "session_1",
  userId: "user_1",
  clientMessageId: "client_1",
  source: "user" as const,
}

function transaction(predecessorInput?: unknown) {
  return {
    agentTurn: { findFirst: vi.fn().mockResolvedValue(predecessorInput === undefined ? null : { input: predecessorInput }) },
  }
}

describe("bindRootTurnInput", () => {
  it("preserves a fresh Objective country and canonical execution binding", async () => {
    const tx = transaction()
    const request: RootTurnInputBindingRequest = {
      command,
      content: [{ type: "text", text: "Find roles in Ireland" }],
      intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT,
      sponsorshipTargetCountry: ireland,
    }

    await expect(bindRootTurnInput(tx as unknown as Prisma.TransactionClient, request)).resolves.toEqual({
      executionMode: "canonical_task_graph",
      input: {
        goal: "Find roles in Ireland",
        content: request.content,
        clientMessageId: command.clientMessageId,
        intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT,
        sponsorshipTargetCountry: ireland,
      },
    })
    expect(tx.agentTurn.findFirst).not.toHaveBeenCalled()
  })

  it("binds a retried country to the exact owner-scoped predecessor in the same transaction", async () => {
    const predecessorInput = {
      goal: "Find roles in Ireland",
      content: [{ type: "text", text: "Find roles in Ireland" }],
      clientMessageId: "client_original",
      intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT,
      sponsorshipTargetCountry: ireland,
    }
    const tx = transaction(predecessorInput)
    const request: RootTurnInputBindingRequest = {
      command: { ...command, source: "automation", targetTurnId: "turn_predecessor" },
      content: [{ type: "text", text: "Find roles in Ireland" }],
      explicitGoal: "Find roles in Ireland",
      intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT,
      sponsorshipTargetCountry: ireland,
    }

    await expect(bindRootTurnInput(tx as unknown as Prisma.TransactionClient, request)).resolves.toMatchObject({
      input: { sponsorshipTargetCountry: ireland },
    })
    expect(tx.agentTurn.findFirst).toHaveBeenCalledWith({
      where: { id: "turn_predecessor", sessionId: "session_1", userId: "user_1" },
      select: { input: true },
    })
  })

  it("rejects country drift and selected-batch bindings outside their exact user scope", async () => {
    const tx = transaction({
      goal: "Find roles in Ireland",
      content: [{ type: "text", text: "Find roles in Ireland" }],
      clientMessageId: "client_original",
      intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT,
      sponsorshipTargetCountry: { ...ireland, countryCode: "US" },
    })
    await expect(bindRootTurnInput(tx as unknown as Prisma.TransactionClient, {
      command: { ...command, source: "automation", targetTurnId: "turn_predecessor" },
      content: [{ type: "text", text: "Find roles in Ireland" }],
      intent: OBJECTIVE_TASK_GRAPH_EXECUTION_INTENT,
      sponsorshipTargetCountry: ireland,
    })).rejects.toThrow("objective_sponsorship_target_country_turn_binding_invalid")

    const selection = {
      schemaVersion: VERIFIED_SHORTLIST_SELECTION_SCHEMA,
      source: { sessionId: "session_1", sourceTurnId: "source_turn", rootTaskId: "root_1", graphItemId: "task-graph-root_1", graphRevision: 3 },
      selectedJobIds: ["job_1", "job_2"],
    }
    await expect(bindRootTurnInput(transaction() as unknown as Prisma.TransactionClient, {
      command: { ...command, source: "automation" },
      content: [{ type: "text", text: "Prepare selected jobs" }],
      intent: SELECTED_JOB_BATCH_PREPARATION_INTENT,
      verifiedShortlistSelection: selection,
    })).rejects.toThrow("selected_job_batch_turn_binding_invalid")
  })
})
