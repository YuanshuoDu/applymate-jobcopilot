import { createHmac } from "node:crypto"
import { describe, expect, it } from "vitest"

import { DURABLE_WAIT_CREATE_PROOF_TTL_MS, signDurableWaitCreateProof } from "./durable-wait-create-proof.js"
import type { DurableWaitInvocation } from "../tools/coordination-types.js"
import type { TurnLease } from "../turns/lease.js"

const lease: TurnLease = { userId: "user-a", sessionId: "session-a", turnId: "turn-a", ownerId: "worker-a", leaseVersion: 4,
  leaseStartedAt: new Date("2026-12-11T10:00:00.000Z"), leaseExpiresAt: new Date("2026-12-11T10:01:00.000Z") }
const request: DurableWaitInvocation = { userId: "user-a", sessionId: "session-a", turnId: "turn-a", stepId: "step-a", taskId: "task-a", rootTaskId: "root-a",
  targetTaskIds: ["child-b", "child-a"], mode: "all", timeoutMs: 30_000, idempotencyKey: "wait-key-a" }
const key = Buffer.alloc(32, 7)
const context = { databaseName: "agent-test", backendPid: 1234, transactionId: "9123", now: new Date("2026-12-11T10:00:01.000Z") }
const domain = "applymate:agent_wait_conditions:create:v1\0"

describe("durable Wait create proof", () => {
  it("binds the signed request to the exact active lease and one backend transaction", () => {
    const signed = signDurableWaitCreateProof({ request, lease, key, context })
    const proof = JSON.parse(signed.body) as Record<string, unknown>
    expect(proof).toMatchObject({ purpose: "applymate.agent_wait_conditions.create.v1", databaseName: "agent-test", backendPid: 1234, transactionId: "9123" })
    expect(proof).toHaveProperty("lease.leaseVersion", 4)
    expect(proof).toHaveProperty("request.targetTaskIds", ["child-a", "child-b"])
    expect(Date.parse(String(proof.expiresAt)) - Date.parse(String(proof.issuedAt))).toBe(DURABLE_WAIT_CREATE_PROOF_TTL_MS)
    const expected = createHmac("sha256", key).update(domain).update(signed.body).digest("hex")
    expect(signed.signature).toBe(expected)
    expect(signed.nonce).toBe((proof.nonce))
  })

  it.each([
    ["foreign owner", { ...lease, ownerId: "worker-b" }],
    ["foreign lease version", { ...lease, leaseVersion: 5 }],
  ])("binds %s into a distinct signature for database lease revalidation", (_name, otherLease) => {
    const original = signDurableWaitCreateProof({ request, lease, key, context })
    const changed = signDurableWaitCreateProof({ request, lease: otherLease, key, context })
    expect(changed.body).not.toBe(original.body)
    expect(changed.signature).not.toBe(original.signature)
  })

  it("rejects weak keys, invalid backend/transaction identity and malformed requests", () => {
    expect(() => signDurableWaitCreateProof({ request, lease, key: Buffer.alloc(31), context })).toThrow()
    expect(() => signDurableWaitCreateProof({ request, lease, key, context: { ...context, backendPid: 0 } })).toThrow()
    expect(() => signDurableWaitCreateProof({ request: { ...request, targetTaskIds: ["child-a", "child-a"] }, lease, key, context })).toThrow()
    expect(() => signDurableWaitCreateProof({ request: { ...request, userId: "user-b" }, lease, key, context })).toThrow()
  })
})
