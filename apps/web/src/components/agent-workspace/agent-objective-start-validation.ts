import { normalizeAgentLocationAllowlist } from "@jobcopilot/shared/agent-location-normalization"
import {
  OBJECTIVE_SPONSORSHIP_TARGET_COUNTRY_SCHEMA_VERSION,
  parseObjectiveSponsorshipTargetCountry,
  type ObjectiveSponsorshipTargetCountry,
} from "@jobcopilot/shared/objective-sponsorship-target-country"

export interface ObjectiveContextDraft {
  readonly objective: string
  readonly context: string
}

export class ObjectiveStartCommandError extends Error {
  readonly status: number
  readonly code: string
  readonly details: Readonly<Record<string, unknown>>

  constructor(status: number, code: string, message: string, details: Readonly<Record<string, unknown>> = {}) {
    super(message)
    this.name = "ObjectiveStartCommandError"
    this.status = status
    this.code = code
    this.details = details
  }
}

export const MAX_OBJECTIVE_START_DRAFT_BYTES = 2_000
const MAX_CONTEXT_CHARACTERS = 20_000
const MAX_OBJECTIVE_BYTES = MAX_OBJECTIVE_START_DRAFT_BYTES
const MAX_LOCATION_DRAFT_BYTES = MAX_OBJECTIVE_START_DRAFT_BYTES

export function validateObjectiveContextDraft(draft: ObjectiveContextDraft): ObjectiveContextDraft {
  const objective = typeof draft.objective === "string" ? draft.objective.trim() : ""
  const context = typeof draft.context === "string" ? draft.context : ""
  if (!objective || new TextEncoder().encode(objective).byteLength > MAX_OBJECTIVE_BYTES) {
    throw invalidInput("Objective must contain 1 to 2,000 UTF-8 bytes")
  }
  if (context.length > MAX_CONTEXT_CHARACTERS) {
    throw invalidInput("Background context must be 20,000 characters or fewer")
  }
  return { objective, context }
}

export function normalizeAllowedLocationDraft(value: string): readonly string[] | undefined {
  if (typeof value !== "string" || new TextEncoder().encode(value).byteLength > MAX_LOCATION_DRAFT_BYTES) {
    throw invalidInput("Allowed locations must be 2,000 UTF-8 bytes or fewer")
  }
  if (value.trim() === "") return undefined
  const entries = value.split(/\r?\n/).filter(entry => entry.trim() !== "")
  const locations = normalizeAgentLocationAllowlist(entries)
  if (!locations) throw invalidInput("Enter 1 to 8 allowed locations, each 128 UTF-8 bytes or fewer")
  return locations
}

export function parseObjectiveSponsorshipTargetCountryDraft(countryCode: string): ObjectiveSponsorshipTargetCountry | undefined {
  return parseObjectiveSponsorshipTargetCountry({
    schemaVersion: OBJECTIVE_SPONSORSHIP_TARGET_COUNTRY_SCHEMA_VERSION,
    countryCode,
  }) ?? undefined
}

function invalidInput(message: string): ObjectiveStartCommandError {
  return new ObjectiveStartCommandError(422, "invalid_command", message)
}
