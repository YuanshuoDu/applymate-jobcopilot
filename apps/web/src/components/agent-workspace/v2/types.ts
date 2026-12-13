import type { ChildWorkerFailure } from "./child-worker-failure"

export type TaskNodeKind = "turn" | "step" | "tool" | "task"

export type TaskTreeNode = {
  readonly id: string
  readonly kind: TaskNodeKind
  readonly label: string
  readonly status: string
  readonly itemId?: string
  readonly detail?: string
  readonly childFailure?: ChildWorkerFailure
  readonly taskMeta?: { readonly role: string; readonly attemptCount: number }
  readonly resultAvailable?: boolean
  readonly children?: readonly TaskTreeNode[]
}

export type PendingApproval = {
  readonly approvalId: string
  readonly scopeHash: string
  readonly expiresAt: string
  readonly evidenceRefs: readonly string[]
  readonly action?: string
  readonly answeredAt?: string | null
}

export type ArtifactSummary = {
  readonly artifactId: string
  readonly version: number
  readonly status: "current" | "stale" | "draft"
  readonly hash?: string
}

export type BudgetUsage = {
  readonly tokensUsed: number
  readonly tokensBudget: number
  readonly percentage: number
}

export type CompactionEvent = {
  readonly lastCompactionAt: string | null
}
