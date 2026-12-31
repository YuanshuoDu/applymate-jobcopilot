// ── LLM utilities ─────────────────────────────────────────────────────────────
// IMPORTANT: Do NOT remove these exports.
// apps/worker/src/db/load-task-context.ts imports callLlm + loadWorkerAiConfig
// from this package. Worker cannot import apps/web/src/lib/model-router.ts
// (Prisma dependency) — this shared package is the isolation layer.
export type { AiConfig, ChatMessage, ChatResult, Provider } from "./llm.js";
export { callLlm, callLlmText, loadWorkerAiConfig, resolveWorkerAiConfig, closeSharedPool } from "./llm.js";
export { estimateSharedAiCost, hasSharedAiPrice, recordSharedAiUsage, sharedAiUsageErrorCode } from "./ai-usage.js";
export {
  MINIMAX_CN_ANTHROPIC_BASE_URL,
  MINIMAX_CN_OPENAI_BASE_URL,
  MINIMAX_DEFAULT_ANTHROPIC_BASE_URL,
  MINIMAX_DEFAULT_BASE_URL,
  MINIMAX_INTERNATIONAL_ANTHROPIC_BASE_URL,
  MINIMAX_INTERNATIONAL_OPENAI_BASE_URL,
  miniMaxAnthropicBaseUrl,
  miniMaxOpenAiBaseUrl,
  inferMiniMaxRegionFromApiKey,
  parseMiniMaxRegion,
  resolveMiniMaxBaseUrl,
  type MiniMaxBaseUrlOptions,
  type MiniMaxRegion,
} from "./minimax.js";
export {
  ATS_POLICIES,
  getDefaultAtsPolicy,
  getHardRpsLimit,
  isAtsSourceKey,
  type DefaultAtsPolicy,
  type AtsSourceKey,
} from "./ats-policy.js";
export { detectAtsSource } from "./ats-url.js";
export { isSafeAiEndpoint } from "./safe-ai-endpoint.js";
export { credentialContext, decryptSecret, encryptSecret, isEncryptedSecret, maskStoredSecret } from "./secret-crypto.js";
export { pinnedFetch, validatePinnedUrl, type PinnedFetchOptions } from "./pinned-outbound.js";
export { redactAgentEvent, redactSensitiveText, redactSensitiveValue } from "./agent-redaction.js";
export { hashAgentReceiptValue } from "./agent-receipt.js";
export { OBJECTIVE_HISTORY_INDEX_SEMANTICS_VERSION, ROOT_TASK_HISTORY_CHRONOLOGY_LOCK_NAMESPACE } from "./agent-root-history-chronology.js";
export {
  REVIEWED_FILL_HANDOFF_SCHEMA,
  REVIEWED_FILL_HANDOFF_TOPIC,
  buildReviewedFillHandoffIntent,
  buildReviewedFillHandoffOutboxData,
  parseReviewedFillHandoffIntent,
  parseReviewedFillHandoffOutboxRow,
  reviewedFillHandoffIdempotencyKey,
  type ReviewedFillHandoffIdentity,
  type ReviewedFillHandoffIntent,
  type ReviewedFillHandoffOutboxData,
  type ReviewedFillHandoffOutboxRow,
} from "./agent-reviewed-fill-handoff.js";
export {
  bindReviewedApplicationSubmissionMaterial,
  buildApplicationSubmissionManifest,
  hashApplicationSubmissionMaterial,
  hashReviewedApplicationMaterialProof,
  isApplicationSubmissionManifest,
  isApplicationSubmissionMaterial,
  matchesReviewedApplicationMaterialProof,
  type ApplicationSubmissionManifest,
  type ApplicationSubmissionMaterial,
  type LegacyApplicationSubmissionManifest,
  type LegacyApplicationSubmissionMaterial,
  type ReviewedApplicationMaterialProof,
  type ReviewedApplicationSubmissionManifest,
  type ReviewedApplicationSubmissionMaterial,
} from "./application-submission-material.js";
export {
  parseReviewedApplicationFillBrowserStartEvent,
  parseReviewedApplicationFillSource,
  REVIEWED_APPLICATION_FILL_BROWSER_START_SCHEMA,
  REVIEWED_APPLICATION_FILL_SOURCE_SCHEMA,
  type ReviewedApplicationFillBrowserStartBinding,
  type ReviewedApplicationFillSourceSelection,
} from "./application-reviewed-fill-proof.js";
export {
  buildAgentSourceMaterialFenceKey,
  normalizeAgentSourceMaterialFenceError,
  sortUniqueAgentSourceMaterialFenceUserIds,
} from "./agent-source-material-fence.js";
export { normalizeAgentLocation, normalizeAgentLocationAllowlist } from "./agent-location-normalization.js";
export {
  ISO_3166_1_ALPHA_2_CODES,
  OBJECTIVE_SPONSORSHIP_TARGET_COUNTRY_SCHEMA_VERSION,
  isIso3166Alpha2CountryCode,
  parseObjectiveSponsorshipTargetCountry,
  type Iso3166Alpha2CountryCode,
  type ObjectiveSponsorshipTargetCountry,
} from "./objective-sponsorship-target-country.js";
export { normalizeExternalApiErrorCode, sharedExternalApiErrorCode, type ExternalApiErrorCode, type SharedExternalApiUsage, recordSharedExternalApiUsage } from "./external-api-usage.js";
export { getAzureManagementToken, type AzureManagementTokenCredential } from "./azure-management.js";
export { canonicalJson, CanonicalJsonError, hashContent } from "./canonical-json.js";
export {
  buildAgentSelectedJobMaterial,
  readAgentSelectedJobBaseResume,
  readAgentSelectedJobJob,
  readAgentSelectedJobMaterial,
  readAgentSelectedJobPersonaFacts,
  type AgentSelectedJobJob,
  type AgentSelectedJobMaterial,
  type AgentSelectedJobMaterialQueryClient,
  type AgentSelectedJobPersonaFact,
  type AgentSelectedJobQueryParameter,
  type AgentSelectedJobResume,
  type AgentSelectedJobSourceMaterial,
} from "./agent-selected-job-material.js";
export {
  SELECTED_JOB_BATCH_REVIEWED_PROOF_SCHEMA,
  hashSelectedJobBatchReviewedProof,
  parseSelectedJobBatchReviewedProof,
  type SelectedJobBatchReviewedProof,
} from "./agent-selected-job-batch-reviewed-proof.js";
export {
  DISCOVERY_PERSONA_BYTE_LIMIT,
  DISCOVERY_PERSONA_FACT_LIMIT,
  DISCOVERY_PERSONA_PROJECTION_SCHEMA,
  buildDiscoveryPersonaProjection,
  canonicalDiscoveryPersonaProjection,
  compareDiscoveryPersonaFacts,
  normalizeDiscoveryPersonaValue,
  utf8ByteLength,
  type DiscoveryPersonaFact,
  type DiscoveryPersonaFactRow,
  type DiscoveryPersonaProjection,
  type DiscoveryPersonaProjectionBuildResult,
} from "./discovery-persona-projection.js";
export {
  OBJECTIVE_PLANNING_PERSONA_BYTE_LIMIT,
  OBJECTIVE_PLANNING_PERSONA_EVENT_SCHEMA,
  OBJECTIVE_PLANNING_PERSONA_FACT_LIMIT,
  OBJECTIVE_PLANNING_PERSONA_OVERFLOW_EVENT,
  OBJECTIVE_PLANNING_PERSONA_PROJECTION_SCHEMA,
  OBJECTIVE_PLANNING_PERSONA_SNAPSHOT_EVENT,
  OBJECTIVE_PLANNING_PERSONA_SNAPSHOT_V2_SCHEMA,
  canonicalObjectivePlanningPersonaProjection,
  parseObjectivePlanningPersonaOverflowPayload,
  parseObjectivePlanningPersonaSnapshotPayload,
  projectObjectivePlanningPersonaFacts,
  projectObjectivePlanningPersonaSnapshot,
  type ObjectivePlanningPersonaFact,
  type ObjectivePlanningPersonaFactRow,
  type ObjectivePlanningPersonaFactsProjectionResult,
  type ObjectivePlanningPersonaOverflowPayload,
  type ObjectivePlanningPersonaProjection,
  type ObjectivePlanningPersonaProjectionResult,
  type ObjectivePlanningPersonaSnapshotPayload,
  type ObjectivePlanningPersonaSnapshotV1Payload,
  type ObjectivePlanningPersonaSnapshotV2Payload,
} from "./objective-planning-persona-snapshot.js";
export {
  OBJECTIVE_PLANNING_PERSONA_ORIGIN_BYTE_LIMIT,
  OBJECTIVE_PLANNING_PERSONA_ORIGIN_SCHEMA,
  canonicalObjectivePlanningPersonaInstructionOrigins,
  createObjectivePlanningPersonaInstructionOrigins,
  parseObjectivePlanningPersonaInstructionOrigins,
  type ObjectivePlanningPersonaInstructionOrigin,
  type ObjectivePlanningPersonaInstructionOrigins,
} from "./objective-planning-persona-origin.js";
export {
  objectivePlanningEvidenceMatchesSource,
  objectivePlanningInstructionOriginMatchesSource,
  objectivePlanningInstructionSourceRef,
  objectivePlanningInstructionSourceRefs,
  parseObjectivePlanningInstructionBinding,
} from "./objective-planning-instruction-binding.js";
export type {
  ObjectivePlanningInstructionBinding,
  ObjectivePlanningInstructionBoundSource,
  ObjectivePlanningInstructionSelector,
} from "./objective-planning-instruction-binding.js";
export { canonicalJsonFixtures, type CanonicalJsonFixture } from "./fixtures/canonical-json-fixtures.js";
export {
  AGENT_HARNESS_FEATURES,
  evaluateManagedFeature,
  evaluateAgentHarnessFeature,
  getAgentHarnessFeatureHealth,
  isAgentHarnessFeatureKey,
  isManagedFeatureKey,
  isPlatformFeatureKey,
  MANAGED_FEATURES,
  PLATFORM_FEATURES,
  platformEnvironment,
  type AgentHarnessFeatureFallback,
  type AgentHarnessFeatureHealth,
  type AgentHarnessFeatureKey,
  type FeatureFlagEvaluationInput,
  type ManagedFeatureKey,
  type ManagedFeatureOverride,
  type PlatformEnvironment,
  type PlatformFeatureKey,
} from "./feature-flags.js";

interface ApplyTaskPayloadBase {
  readonly applicationTaskId: string;
  readonly jobId: string;
  readonly userId: string;
  readonly applyUrl: string;
  readonly personaId: string;
  readonly resumePath: string;
  readonly coverLetterPath?: string;
  readonly dryRun?: boolean;
}

export interface ApplyTaskSubmitIdentity {
  readonly applicationTaskId: string;
  readonly jobId: string;
  readonly userId: string;
  readonly sessionId: string;
  /** The immutable canonical fill Turn authorized for this submit. */
  readonly fillTurnId: string;
  /** The existing AgentApproval.id; do not mint a parallel approval ID. */
  readonly receiptId: string;
  readonly constraintHash: string;
}

export interface ApplyTaskSubmitPayload extends ApplyTaskPayloadBase, ApplyTaskSubmitIdentity {
  readonly operation: "submit";
}

interface ApplyTaskFillPayload extends ApplyTaskPayloadBase {
  readonly operation: "fill";
  readonly receiptId?: never;
  readonly constraintHash?: never;
}

/** Job payload pushed to the apply-tasks queue. Submit is an identity-bound variant. */
export type ApplyTaskPayload = ApplyTaskFillPayload | ApplyTaskSubmitPayload;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** Checks a decoded submit payload against the current task and approval identity. */
export function matchesApplyTaskSubmitPayload(
  value: unknown,
  expected: ApplyTaskSubmitIdentity,
): value is ApplyTaskSubmitPayload {
  if (!isRecord(value) || value.operation !== "submit" || typeof value.applyUrl !== "string" ||
    typeof value.personaId !== "string" || typeof value.resumePath !== "string" ||
    (value.coverLetterPath !== undefined && typeof value.coverLetterPath !== "string") ||
    (value.dryRun !== undefined && typeof value.dryRun !== "boolean")) return false;
  const identityKeys: (keyof ApplyTaskSubmitIdentity)[] = [
    "applicationTaskId", "jobId", "userId", "sessionId", "fillTurnId", "receiptId", "constraintHash",
  ];
  return identityKeys.every(key => isNonEmptyString(value[key]) && value[key] === expected[key]);
}

/** Outcome written to apply_results after each task */
export interface ApplyResult {
  id?: number;
  userId: string;
  jobId: string;
  mode: 'unattended' | 'assisted';
  atsType?: string | null;
  flowUsed?: string | null;
  status: 'submitted' | 'manual' | 'failed' | 'dry-run' | 'submission_blocked';
  error?: string | null;
  durationMs?: number | null;
  createdAt?: string;
}

/** Rate-limit check response */
export interface RateLimitResult {
  allowed: boolean;
  retryAfterMs?: number;
}
