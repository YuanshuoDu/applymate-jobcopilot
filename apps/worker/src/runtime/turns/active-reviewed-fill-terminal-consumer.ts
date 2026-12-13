import { createHash } from "node:crypto"
import { canonicalJson } from "@jobcopilot/shared"
import type { Pool } from "pg"
import type { ActiveReviewedFillAccountingSigner } from "./active-reviewed-fill-accounting-signature.js"
import { readSettledApprovedFillAccounting } from "../../queue/settled-approved-fill-resume-claim.js"
import { executionOwnerFence } from "../execution-owner.js"
import { bindActiveReviewedFillTerminalAdmission } from "./active-reviewed-fill-terminal-admission.js"
import { inspectActiveReviewedFillTerminalTransactionProof, withActiveReviewedFillTerminalClaim,
  type ActiveReviewedFillTerminalStage } from "./active-reviewed-fill-terminal-claim.js"
import { commitActiveReviewedFillInterruptedTerminalInTransaction } from "./active-reviewed-fill-interrupted-terminal.js"
import { readActiveReviewedFillInterruptedStepProof, type ActiveReviewedFillInterruptedStepProofStage } from "./active-reviewed-fill-interrupted-step-proof.js"
import { LeaseUnavailable } from "./lease-transaction.js"
import type { TurnJobPayload } from "./lease.js"
import { createSettledApprovedFillTerminalAdmission, settledApprovedFillTerminalAdmissionData,
  SETTLED_FILL_NOMINATED_PROOF_KEYS, type SettledApprovedFillTerminalNomination } from "./settled-approved-fill-terminal-admission.js"
import { commitSettledApprovedFillTerminalInTransaction } from "./turn-engine-terminal-commit.js"

const ACCOUNTING_PROOF_STAGES: Record<ActiveReviewedFillInterruptedStepProofStage, ActiveReviewedFillTerminalStage> = {
  identity: "settled_accounting_after_interrupted_proof_identity", owner_scope: "settled_accounting_after_interrupted_proof_owner_scope",
  step_rows: "settled_accounting_after_interrupted_proof_step_rows", step_origin: "settled_accounting_after_interrupted_proof_step_origin",
  late_input: "settled_accounting_after_interrupted_proof_late_input", step_effects: "settled_accounting_after_interrupted_proof_step_effects",
  model_step_started: "settled_accounting_after_interrupted_proof_model_step_started",
  model_event_window: "settled_accounting_after_interrupted_proof_model_event_window",
  model_turn_started: "settled_accounting_after_interrupted_proof_model_turn_started",
  model_agenda: "settled_accounting_after_interrupted_proof_model_agenda",
  model_started: "settled_accounting_after_interrupted_proof_model_started",
  event_outbox: "settled_accounting_after_interrupted_proof_event_outbox",
}

/** Completes an already-settled reviewed Fill using only the original transaction and claim. */
export async function consumeActiveReviewedFillTerminal(input: Readonly<{
  pool: Pool; payload: TurnJobPayload; jobId: string | undefined; now: Date; leaseMs: number; accountingSigner?: ActiveReviewedFillAccountingSigner
  onStage?: (stage: ActiveReviewedFillTerminalStage) => void
}>) {
  const observe = (stage: ActiveReviewedFillTerminalStage) => { try { input.onStage?.(stage) } catch { /* Diagnostics cannot affect recovery. */ } }
  return withActiveReviewedFillTerminalClaim(input, async (client, chronologyLock, capability) => {
    const active = inspectActiveReviewedFillTerminalTransactionProof(capability, client, chronologyLock)
    if (!active) throw new LeaseUnavailable()
    const { lease, proof, reclaim, link, approvals } = active
    observe("interrupted_step_proof")
    let interruptedProofStage: ActiveReviewedFillInterruptedStepProofStage | undefined
    if (typeof client.query === "function" && await readActiveReviewedFillInterruptedStepProof(client,
      { lease, reclaim, settled: proof }, stage => { interruptedProofStage = stage })) {
      observe("interrupted_terminal_write")
      return commitActiveReviewedFillInterruptedTerminalInTransaction({ client, chronologyLock, capability })
    }
    const rootTaskId = reclaim.receipt.rootTaskId
    observe("settled_accounting")
    const accounting = await readSettledApprovedFillAccounting(client, {
      userId: lease.userId, sessionId: lease.sessionId, fillTurnId: lease.turnId, rootTaskId,
    })
    if (!accounting) {
      if (interruptedProofStage) observe(ACCOUNTING_PROOF_STAGES[interruptedProofStage])
      throw new LeaseUnavailable()
    }
    const nomination = { schemaVersion: "agent-harness.v2.approved-fill-terminal-nomination.v1",
      ...Object.fromEntries(SETTLED_FILL_NOMINATED_PROOF_KEYS.map(key => [key, proof[key]])),
    } as SettledApprovedFillTerminalNomination
    observe("settled_terminal_admission")
    const handoffHash = createHash("sha256").update(canonicalJson({
      schemaVersion: "agent-harness.v2.active-reviewed-fill-terminal-handoff.v1", reclaim, link,
    }), "utf8").digest("hex")
    const descriptor = createSettledApprovedFillTerminalAdmission({ nomination, lease, rootTaskId, approvals, handoffHash,
      ordinal: accounting.nextOrdinal, inputThroughSequence: accounting.inputThroughSequence,
      stepCount: accounting.stepCount, toolCallCount: accounting.toolCallCount, usage: accounting.usage })
    await bindActiveReviewedFillTerminalAdmission(descriptor, capability, client, chronologyLock)
    const data = settledApprovedFillTerminalAdmissionData(descriptor)
    const owner = executionOwnerFence({ kind: "turn", taskId: rootTaskId, lease })
    if (!data || owner.kind !== "turn") throw new LeaseUnavailable()
    observe("settled_terminal_write")
    return commitSettledApprovedFillTerminalInTransaction({ client, chronologyLock }, {
      ...data.terminal, owner, response: data.response, now: lease.leaseStartedAt,
    }, descriptor)
  })
}
