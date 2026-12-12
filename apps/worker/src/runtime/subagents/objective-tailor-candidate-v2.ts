import { Buffer } from "node:buffer"
import type pg from "pg"
import { isTaskGraphTerminal } from "../planning/task-graph-transition-rules.js"
import { createPostgresReadToolDataSource } from "../tools/read-data-source.js"
import type { JobRecord } from "../tools/read-tools.js"
import { isCanonicalJobId } from "../tools/job-read-output-redaction.js"
import { hasScheduledDraftMembershipRequirement,
  type ScheduledDraftAnalystProof } from "./scheduled-draft-candidate-analyst-proof.js"
import { scheduledDraftJobMaterialDigest } from "./scheduled-draft-job-material.js"
import type { GraphIdentityScope, LoadedGraph } from "./task-graph-pg-state.js"
import { createObjectiveTailorAnalystProofReader } from "./objective-tailor-candidate.js"
import { readObjectiveTailorAnalystMaterialProof } from "./objective-tailor-analyst-material.js"
import { readObjectiveTailorWaveInventory, type ObjectiveTailorWaveInventory } from "./objective-tailor-wave-inventory.js"
import { makeObjectiveTailorWaveCandidateSelection, parseObjectiveTailorWaveCandidateRefs,
  type ObjectiveTailorWaveCandidateSelection } from "./objective-tailor-wave-witness.js"

export const OBJECTIVE_TAILOR_WAVE_CATALOG_SCHEMA = "agent-harness.v2.objective-tailor-wave-catalog.v1" as const
const MAX_ANALYSTS = 8, MAX_FINDINGS = 512, MAX_CANDIDATES = 8
type Queryable = Pick<pg.PoolClient, "query">
export type ObjectiveTailorWaveCandidateCard = Readonly<{ candidateRef: string; title: string; company: string; score: number }>
export type ObjectiveTailorWaveCandidateCatalog = Readonly<{
  schemaVersion: typeof OBJECTIVE_TAILOR_WAVE_CATALOG_SCHEMA
  graphRevision: number
  candidates: readonly ObjectiveTailorWaveCandidateCard[]
}>
type Occurrence = Readonly<{ analystKey: string; score: number; materialDigest?: string; proof: ScheduledDraftAnalystProof }>
type RankedJob = Readonly<{ jobId: string; score: number }>
type CandidateEntry = RankedJob & Readonly<{ selection: ObjectiveTailorWaveCandidateSelection; card: ObjectiveTailorWaveCandidateCard }>
type Pool = Readonly<{ inventory: ObjectiveTailorWaveInventory; catalog: ObjectiveTailorWaveCandidateCatalog;
  selections: readonly ObjectiveTailorWaveCandidateSelection[] }>
export type ResolvedObjectiveTailorWaveCandidates = Readonly<{
  inventory: ObjectiveTailorWaveInventory
  selections: readonly ObjectiveTailorWaveCandidateSelection[]
}>

/** Builds a public-only catalog from the frozen source prefix and exact occupied wave inventory. */
export async function buildObjectiveTailorWaveCandidateCatalog(
  client: Queryable, scope: GraphIdentityScope, loaded: LoadedGraph,
): Promise<ObjectiveTailorWaveCandidateCatalog | undefined> {
  return (await candidatePool(client, scope, loaded))?.catalog
}

/** Re-resolves one bounded distinct wave against the current whole-graph CAS revision. */
export async function resolveObjectiveTailorWaveCandidates(
  client: Queryable, scope: GraphIdentityScope, loaded: LoadedGraph, expectedRevision: unknown, candidateRefs: unknown,
): Promise<ResolvedObjectiveTailorWaveCandidates | undefined> {
  const refs = parseObjectiveTailorWaveCandidateRefs(candidateRefs)
  if (!Number.isSafeInteger(expectedRevision) || !refs) return undefined
  const pool = await candidatePool(client, scope, loaded)
  if (!pool || pool.catalog.graphRevision !== expectedRevision) return undefined
  const selected = refs.map(ref => pool.selections.find(selection => selection.candidateRef === ref))
  return selected.every((value): value is ObjectiveTailorWaveCandidateSelection => Boolean(value))
    ? { inventory: pool.inventory, selections: selected } : undefined
}

async function candidatePool(client: Queryable, scope: GraphIdentityScope, loaded: LoadedGraph): Promise<Pool | undefined> {
  const inventory = await readObjectiveTailorWaveInventory(client, scope, loaded)
  if (!inventory) return undefined
  const sourceNodes = inventory.sourceSnapshot.nodes, occupied = new Set(inventory.occupiedJobIds)
  const analysts = sourceNodes.filter(node => node.templateId === "analyst" && node.verificationDisposition === "typed"
    && hasScheduledDraftMembershipRequirement(node.verification)
    && loaded.state?.nodes.find(current => current.key === node.key)?.status === "completed")
  if (analysts.length > MAX_ANALYSTS || sourceNodes.some(node => {
    const status = loaded.state?.nodes.find(current => current.key === node.key)?.status
    return status === undefined || !isTaskGraphTerminal(status)
  })) return undefined
  const readProof = createObjectiveTailorAnalystProofReader(client, scope, inventory.sourceSnapshot, loaded.tasks)
  if (!readProof) return undefined
  const proofs = new Map<string, ScheduledDraftAnalystProof>()
  for (const node of analysts) {
    const proof = await readProof(node)
    if (!proof || proof.result.findings.length > MAX_FINDINGS) return undefined
    proofs.set(node.key, proof)
  }
  const occurrences = new Map<string, Occurrence[]>()
  for (const [analystKey, proof] of proofs) for (const finding of proof.result.findings) {
    if (!isCanonicalJobId(finding.jobId) || !Number.isFinite(finding.score) || finding.score < 0 || finding.score > 10) continue
    const list = occurrences.get(finding.jobId) ?? []
    list.push({ analystKey, score: finding.score, materialDigest: proof.materialDigests.get(finding.jobId), proof })
    occurrences.set(finding.jobId, list)
  }
  const ranked = [...occurrences.entries()].flatMap(([jobId, rows]) => {
    if (occupied.has(jobId) || new Set(rows.map(row => row.analystKey)).size !== rows.length) return []
    // Keep the existing source order preference when more than one proof matches the current Job.
    const eligible = rows.filter(row => typeof row.materialDigest === "string" && /^sha256:[a-f0-9]{64}$/.test(row.materialDigest)).reverse()
    return eligible.length ? [{ jobId, score: Math.max(...eligible.map(row => row.score)), rows: eligible }] : []
  }).sort(compareRank)
  const source = createPostgresReadToolDataSource(client), entries: CandidateEntry[] = []
  for (const group of ranked) {
    // The highest possible score for each unread Job bounds whether it can enter the confirmed top eight.
    const last = entries[MAX_CANDIDATES - 1]
    if (last && compareRank(group, last) >= 0) break
    const { jobId, rows } = group
    const job = await source.getJob(scope.userId, jobId)
    if (!validDisplayJob(job, jobId)) continue
    const materialDigest = scheduledDraftJobMaterialDigest(job)
    if (!materialDigest) continue
    let current: Occurrence | undefined
    let currentSourceProof: Awaited<ReturnType<typeof readObjectiveTailorAnalystMaterialProof>> = undefined
    for (const row of rows.filter(candidate => candidate.materialDigest === materialDigest).sort((a, b) => b.score - a.score)) {
      const sourceNode = inventory.sourceSnapshot.nodes.find(node => node.key === row.analystKey)
      const sourceProof = sourceNode && await readObjectiveTailorAnalystMaterialProof(client, scope, sourceNode, row.proof, jobId)
      if (sourceProof) { current = row; currentSourceProof = sourceProof; break }
    }
    if (!current || !currentSourceProof) continue
    const selection = makeObjectiveTailorWaveCandidateSelection({ scope, sourceGraphRevision: inventory.sourceGraphRevision,
      sourceGraphDigest: inventory.sourceGraphDigest, sourceStatusDigest: inventory.sourceStatusDigest,
      analystProofDigest: currentSourceProof.analystProofDigest, candidate: { jobId, score: current.score, materialDigest },
      sourceAnalystKey: current.analystKey })
    if (!selection) continue
    const card = { candidateRef: selection.candidateRef, title: job.role.trim().slice(0, 160).trim(),
      company: job.company.trim().slice(0, 160).trim(), score: current.score }
    entries.push({ jobId, score: current.score, selection, card })
    entries.sort(compareRank)
    if (entries.length > MAX_CANDIDATES) entries.pop()
  }
  return { inventory, catalog: { schemaVersion: OBJECTIVE_TAILOR_WAVE_CATALOG_SCHEMA,
    graphRevision: inventory.graphRevision, candidates: entries.map(entry => entry.card) },
    selections: entries.map(entry => entry.selection) }
}

function compareRank(left: RankedJob, right: RankedJob): number {
  return right.score - left.score || compare(left.jobId, right.jobId)
}
function validDisplayJob(job: JobRecord | null, jobId: string): job is JobRecord {
  return Boolean(job && job.id === jobId && typeof job.role === "string" && job.role.trim().length > 0 && job.role.trim().length <= 500
    && typeof job.company === "string" && job.company.trim().length > 0 && job.company.trim().length <= 500)
}
function compare(left: string, right: string): number { return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8")) }
