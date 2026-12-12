import type pg from "pg"
import { redactSensitiveText } from "@jobcopilot/shared"
import { isSafeAnswerEvidenceDisplayText } from "../turns/final-answer-evidence-projection.js"

type Queryable = Pick<pg.PoolClient, "query">
type Row = Record<string, unknown>

const MAX_LABEL_PART_BYTES = 96
const MAX_LABEL_BYTES = 200
const SAFE_LABEL_FIELD = /^[\p{L}\p{N}\p{M}][\p{L}\p{N}\p{M}\s&,'’+./:-]{0,159}$/u
const SAFE_PUBLIC_LABEL = /^[\p{L}\p{N}\p{M}][\p{L}\p{N}\p{M}\s&,'’+./:—-]{0,255}$/u
const CONTROL_AND_BIDI = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu
const MARKDOWN_SYNTAX = /[\\`*_()[\]]/gu
const URL_OR_DOMAIN = /(?:https?:\/\/|ftp:\/\/|www\.)[^\s]+|\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}\b/giu

/** Reads only owner-scoped display fields while retaining the caller's transaction lock. */
export async function readOwnedSponsorshipJobLabelWithClient(client: Queryable, input: Readonly<{
  userId: string; jobId: string; protectedIds: readonly string[]
}>): Promise<string | null> {
  if (!input.userId.trim() || !input.jobId.trim()) return null
  const result = await client.query(`SELECT "company", "role", "location" FROM "Job"
    WHERE "id" = $1 AND "userId" = $2 FOR SHARE`, [input.jobId, input.userId])
  if (result.rows.length !== 1) return null
  const row = asRecord(result.rows[0])
  if (!row) return null
  const company = safeLabelPart(row.company, input.protectedIds)
  const role = safeLabelPart(row.role, input.protectedIds)
  if (!company || !role) return null
  const location = row.location === null ? null : safeLabelPart(row.location, input.protectedIds)
  const label = `${company} — ${role}${location ? ` — ${location}` : ""}`
  return truncateUtf8(label, MAX_LABEL_BYTES)
}

/** Assigns a stable, distinct ordinal even when source labels collide or are unavailable. */
export function numberedSponsorshipJobLabel(ordinal: number, label: string | null): string | null {
  if (!Number.isSafeInteger(ordinal) || ordinal < 1 || ordinal > 8
    || label !== null && !isSafeSponsorshipJobLabel(label)) return null
  const prefix = `Job ${ordinal} — `
  const suffix = label ?? "job identity unavailable"
  const bounded = truncateUtf8WithEllipsis(suffix, MAX_LABEL_BYTES - utf8ByteLength(prefix))
  const result = `${prefix}${bounded}`
  return isSafeSponsorshipJobLabel(result) ? result : null
}

export function isCurrentSponsorshipCandidate(scout: Readonly<{
  taskId: string; attempt: number; jobs: ReadonlySet<string>
}> | undefined, target: Readonly<{ scoutTaskId: string; scoutAttempt: number; jobId: string }>): boolean {
  return !!scout && scout.taskId === target.scoutTaskId && scout.attempt === target.scoutAttempt
    && scout.jobs.has(target.jobId)
}

export async function projectCurrentCandidateSponsorshipJobLabelWithClient(client: Queryable, input: Readonly<{
  ordinal: number; userId: string; jobId: string; protectedIds: readonly string[]
  scout?: Readonly<{ taskId: string; attempt: number; jobs: ReadonlySet<string> }>
  target?: Readonly<{ scoutTaskId: string; scoutAttempt: number; jobId: string }>
}>): Promise<Readonly<{ label: string | null; available: boolean }>> {
  const bound = input.target !== undefined && input.target.jobId === input.jobId
    && isCurrentSponsorshipCandidate(input.scout, input.target)
  const rawLabel = bound ? await readOwnedSponsorshipJobLabelWithClient(client, input) : null
  return { label: numberedSponsorshipJobLabel(input.ordinal, bound ? rawLabel : null), available: bound && rawLabel !== null }
}

export function isSafeSponsorshipJobLabel(value: unknown): value is string {
  return typeof value === "string" && utf8ByteLength(value) <= MAX_LABEL_BYTES
    && value.length > 0 && value === value.normalize("NFKC")
    && !/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\\`*_()[\]]/u.test(value)
    && SAFE_PUBLIC_LABEL.test(value) && redactSensitiveText(value) === value
    && isSafeAnswerEvidenceDisplayText(value, MAX_LABEL_BYTES, [])
}

function safeLabelPart(value: unknown, protectedIds: readonly string[]): string | null {
  if (typeof value !== "string") return null
  const normalized = value.normalize("NFKC").replace(CONTROL_AND_BIDI, " ").replace(URL_OR_DOMAIN, " ")
    .replace(MARKDOWN_SYNTAX, " ").replace(/\s+/gu, " ").trim()
  const redacted = redactSensitiveText(normalized).trim()
  const bounded = truncateUtf8(redacted, MAX_LABEL_PART_BYTES)
  if (!bounded || !SAFE_LABEL_FIELD.test(bounded)
    || !isSafeAnswerEvidenceDisplayText(bounded, MAX_LABEL_PART_BYTES, protectedIds)) return null
  return bounded
}

function truncateUtf8(value: string, maximumBytes: number): string {
  let result = "", bytes = 0
  for (const character of value) {
    const size = utf8ByteLength(character)
    if (bytes + size > maximumBytes) break
    result += character
    bytes += size
  }
  return result.trim()
}

function truncateUtf8WithEllipsis(value: string, maximumBytes: number): string {
  if (utf8ByteLength(value) <= maximumBytes) return value
  const marker = "..."
  return `${truncateUtf8(value, maximumBytes - utf8ByteLength(marker)).trimEnd()}${marker}`
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength
}

function asRecord(value: unknown): Row | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  try {
    const prototype = Object.getPrototypeOf(value)
    return prototype === Object.prototype || prototype === null ? value as Row : null
  } catch { return null }
}
