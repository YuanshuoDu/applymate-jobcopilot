import { randomUUID } from "node:crypto"
import pg from "pg"
import { afterEach, describe, expect, it, vi } from "vitest"

import { turnEngineTenantTransaction, type TurnEnginePool } from "../runtime/turns/turn-engine-owner-sql.js"
import {
  prepareWorkbenchSubmitEnqueueHandoffPublisher,
  startWorkbenchSubmitEnqueueHandoffPublisher,
  type WorkbenchSubmitEnqueueHandoffPreparation,
} from "./workbench-submit-enqueue-handoff-publisher.js"
import { createWorkbenchSubmitEnqueueHandoffTarget } from "./workbench-submit-enqueue-handoff-transport.js"

const topic = "application.submit.enqueue-handoff.v1"
const ownerA = "owner_a"
const ownerB = "owner_b"
const pollMs = 250

type Handoff = { ownerId: string; handoffId: string; topic?: string; published?: boolean }
type Statement = { client: number; text: string; values: unknown[] }
const handoff = (n: number) => "application-submit-enqueue-handoff-" + n.toString(16).padStart(64, "0")

function fixture(rows: Handoff[]) {
  const commands: Statement[] = []
  const release = vi.fn()
  const scope = {
    active: true,
    readPage: async (nomination: { ownerId: string; handoffId: string }[]) => nomination,
  }
  let connections = 0
  const connect = vi.fn(async () => {
    const client = ++connections
    let tenant: unknown
    let scoped = false
    return {
      release,
      query: async (input: string | { text: string; values: unknown[] }, parameters: unknown[] = []) => {
        const { text, values } = typeof input === "string" ? { text: input, values: parameters } : input
        commands.push({ client, text, values })
        if (text.startsWith("SELECT set_config")) tenant = values[1]
        if (text.includes("row_security_active")) {
          scoped = tenant === values[0] && scope.active
          return { rows: [{ active: scoped }] }
        }
        if (text.includes('FROM "agent_outbox"')) {
          const [ownerId, topicFilter, after, through, limit] = values as [string, string, string | null, string | null, number]
          if (!scoped || tenant !== ownerId) throw new Error("Unscoped discovery")
          const candidates = rows.filter(row => row.ownerId === ownerId && (row.topic ?? topic) === topicFilter
            && !row.published && (after === null || row.handoffId > after) && (through === null || row.handoffId <= through))
            .sort((a, b) => a.handoffId < b.handoffId ? -1 : Number(a.handoffId > b.handoffId))
          const selected = (through === null ? candidates.reverse() : candidates).slice(0, limit)
            .map(({ ownerId, handoffId }) => ({ ownerId, handoffId }))
          return { rows: through === null ? selected : await scope.readPage(selected) }
        }
        return { rows: [] }
      },
    }
  })
  const pool = { connect } as unknown as TurnEnginePool
  return { pool, commands, connect, release, scope }
}

function target(fetcher: typeof fetch) {
  return createWorkbenchSubmitEnqueueHandoffTarget({
    endpointUrl: "https://web.example/internal/workbench-submit-enqueue",
    secret: "isolated-secret",
    fetch: fetcher,
  })
}

function nominations(fetcher: ReturnType<typeof vi.fn<typeof fetch>>): { ownerId: string; handoffId: string }[] {
  return fetcher.mock.calls.map(([, options]) => JSON.parse(String(options?.body)))
}

function pendingReads(commands: Statement[]): Statement[] {
  return commands.filter(({ text }) => text.includes('FROM "agent_outbox"'))
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("private Workbench submit handoff nomination", () => {
  it("binds a snapshot of the trusted owners and projects only a current owned pending hint", async () => {
    vi.useFakeTimers()
    const { pool, commands, connect } = fixture([
      { ownerId: ownerA, handoffId: handoff(1) },
      { ownerId: ownerA, handoffId: handoff(2), published: true },
      { ownerId: ownerA, handoffId: handoff(3), topic: "other.topic" },
      { ownerId: ownerB, handoffId: handoff(4) },
    ])
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ status: "enqueued" }))
    const ownerUserIds = [ownerA, ownerA]
    const preparation = await prepareWorkbenchSubmitEnqueueHandoffPublisher({ pool, ownerUserIds, target: target(fetcher) })
    ownerUserIds.push(ownerB)
    expect(fetcher).not.toHaveBeenCalled()
    expect(() => startWorkbenchSubmitEnqueueHandoffPublisher({ ...preparation })).toThrow("nomination is unavailable")
    expect(() => startWorkbenchSubmitEnqueueHandoffPublisher({} as WorkbenchSubmitEnqueueHandoffPreparation)).toThrow()
    expect(() => startWorkbenchSubmitEnqueueHandoffPublisher(preparation, { batchSize: 26 })).toThrow(RangeError)
    expect(() => startWorkbenchSubmitEnqueueHandoffPublisher(preparation, { pollMs: 0 })).toThrow(RangeError)
    expect(connect).toHaveBeenCalledOnce()

    const running = startWorkbenchSubmitEnqueueHandoffPublisher(preparation, { pollMs })
    await vi.advanceTimersByTimeAsync(0)
    await running.close()

    expect(nominations(fetcher)).toEqual([{ ownerId: ownerA, handoffId: handoff(1) }])
    const reads = pendingReads(commands)
    expect(reads).toHaveLength(3)
    expect(reads.map(read => read.values[4])).toEqual([0, 1, 25])
    for (const { client, text } of reads) {
      expect(text).toContain('SELECT session."userId" AS "ownerId", receipt."id" AS "handoffId"')
      expect(text).toContain('session."id" = receipt."aggregateId" AND session."userId" = $1')
      expect(text).not.toMatch(/payload|idempotencyKey|FOR UPDATE/)
      const transaction = commands.filter(command => command.client === client)
      expect(transaction[0]?.text).toBe("BEGIN")
      expect(transaction[1]?.values).toEqual(["app.user_id", ownerA])
      expect(transaction[2]?.text).toContain("row_security_active('agent_sessions'::regclass)")
      expect(transaction[2]?.text).toContain("row_security_active('agent_outbox'::regclass)")
      expect(transaction.at(-1)?.text).toBe("COMMIT")
    }
    expect(commands.every(({ text }) => /^(BEGIN|COMMIT|SELECT)/.test(text.trim()))).toBe(true)
  })

  it("requires a nonempty bounded owner nomination and active RLS before any pending read", async () => {
    const { pool, commands, connect, scope } = fixture([])
    const fetcher = vi.fn<typeof fetch>()
    const destination = target(fetcher)
    for (const ownerUserIds of [[], [ownerA, " invalid"], Array<string>(1), Array<string>(129).fill(ownerA)]) {
      await expect(prepareWorkbenchSubmitEnqueueHandoffPublisher({ pool, ownerUserIds, target: destination }))
        .rejects.toThrow("nomination is unavailable")
    }
    expect(connect).not.toHaveBeenCalled()

    scope.active = false
    await expect(prepareWorkbenchSubmitEnqueueHandoffPublisher({ pool, ownerUserIds: [ownerA], target: destination }))
      .rejects.toThrow("nomination is unavailable")
    expect(pendingReads(commands)).toEqual([])
    expect(commands.at(-1)?.text).toBe("ROLLBACK")
    expect(fetcher).not.toHaveBeenCalled()
  })

  it("advances bounded owner pages past malformed, missing-response and deferred candidates", async () => {
    vi.useFakeTimers()
    const rows = [
      { ownerId: ownerA, handoffId: "0_malformed" },
      ...[1, 2, 3, 4].map(n => ({ ownerId: ownerA, handoffId: handoff(n) })),
      { ownerId: ownerB, handoffId: handoff(6) },
    ]
    const { pool, commands } = fixture(rows)
    const dispositions = new Map([
      [handoff(2), "stopped"], [handoff(3), "expired"], [handoff(4), "retryable"],
      [handoff(5), "unavailable"], [handoff(6), "ineligible"],
    ])
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const { handoffId } = JSON.parse(String(init?.body)) as { handoffId: string }
      if (handoffId === handoff(1)) throw new Error("response unavailable")
      return Response.json({ status: dispositions.get(handoffId) })
    })
    const preparation = await prepareWorkbenchSubmitEnqueueHandoffPublisher({ pool, ownerUserIds: [ownerA, ownerB], target: target(fetcher) })
    const running = startWorkbenchSubmitEnqueueHandoffPublisher(preparation, { pollMs, batchSize: 1 })

    await vi.advanceTimersByTimeAsync(0)
    expect(fetcher).not.toHaveBeenCalled()
    rows.push({ ownerId: ownerA, handoffId: handoff(5) })
    await vi.advanceTimersByTimeAsync(pollMs * 20)
    await running.close()

    const sent = nominations(fetcher)
    expect(sent[0]).toEqual({ ownerId: ownerB, handoffId: handoff(6) })
    expect(sent.filter(hint => hint.ownerId === ownerA).map(hint => hint.handoffId)).toEqual(
      [1, 2, 3, 4, 1, 2, 3, 4, 5].map(handoff),
    )
    expect(sent.filter(hint => hint.ownerId === ownerB)).toHaveLength(10)
    expect(pendingReads(commands).every(read => Number(read.values[4]) <= 1)).toBe(true)
  })

  it("drops a cross-owner projection and continues with another owner after a failed page", async () => {
    vi.useFakeTimers()
    const { pool, scope } = fixture([{ ownerId: ownerA, handoffId: handoff(1) }, { ownerId: ownerB, handoffId: handoff(2) }])
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    const original = scope.readPage
    scope.readPage = vi.fn(original).mockResolvedValueOnce([{ ownerId: ownerB, handoffId: handoff(1) }])
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ status: "retryable" }))
    const preparation = await prepareWorkbenchSubmitEnqueueHandoffPublisher({ pool, ownerUserIds: [ownerA, ownerB], target: target(fetcher) })
    const running = startWorkbenchSubmitEnqueueHandoffPublisher(preparation, { pollMs })

    await vi.advanceTimersByTimeAsync(2 * pollMs)
    await running.close()
    expect(log).toHaveBeenCalledExactlyOnceWith("[workbench-submit-enqueue-handoff] nomination failed")
    expect(nominations(fetcher)).toEqual([
      { ownerId: ownerB, handoffId: handoff(2) }, { ownerId: ownerA, handoffId: handoff(1) },
    ])
  })

  it("rechecks effective RLS when a newly borrowed client scans", async () => {
    vi.useFakeTimers()
    const { pool, commands, scope } = fixture([{ ownerId: ownerA, handoffId: handoff(1) }])
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    const fetcher = vi.fn<typeof fetch>()
    const preparation = await prepareWorkbenchSubmitEnqueueHandoffPublisher({ pool, ownerUserIds: [ownerA], target: target(fetcher) })
    scope.active = false
    const running = startWorkbenchSubmitEnqueueHandoffPublisher(preparation, { pollMs })
    await vi.advanceTimersByTimeAsync(0)
    await running.close()

    expect(pendingReads(commands)).toHaveLength(1)
    expect(log).toHaveBeenCalledExactlyOnceWith("[workbench-submit-enqueue-handoff] nomination failed")
    expect(fetcher).not.toHaveBeenCalled()
  })

  it("renominates exactly the pending row after restart and follows durable ACK after another lost response", async () => {
    vi.useFakeTimers()
    const row = { ownerId: ownerA, handoffId: handoff(1), published: false }
    const { pool } = fixture([row])
    const fetcher = vi.fn<typeof fetch>().mockRejectedValueOnce(new Error("delivery lost"))
      .mockImplementationOnce(async () => {
        row.published = true
        throw new Error("response lost after simulated Web ACK")
      })
    const destination = target(fetcher)
    for (let restart = 0; restart < 3; restart++) {
      const preparation = await prepareWorkbenchSubmitEnqueueHandoffPublisher({ pool, ownerUserIds: [ownerA], target: destination })
      const running = startWorkbenchSubmitEnqueueHandoffPublisher(preparation, { pollMs })
      await vi.advanceTimersByTimeAsync(0)
      await running.close()
    }

    expect(nominations(fetcher)).toEqual([
      { ownerId: ownerA, handoffId: row.handoffId }, { ownerId: ownerA, handoffId: row.handoffId },
    ])
  })

  it("aborts and joins a held transport before taking another nomination", async () => {
    vi.useFakeTimers()
    const { pool, connect } = fixture([1, 2].map(n => ({ ownerId: ownerA, handoffId: handoff(n) })))
    const fetcher = vi.fn<typeof fetch>().mockImplementation(() => new Promise(() => {}))
    const preparation = await prepareWorkbenchSubmitEnqueueHandoffPublisher({ pool, ownerUserIds: [ownerA], target: target(fetcher) })
    const running = startWorkbenchSubmitEnqueueHandoffPublisher(preparation, { pollMs })

    await vi.advanceTimersByTimeAsync(0)
    const signal = fetcher.mock.calls[0]?.[1]?.signal
    expect(signal?.aborted).toBe(false)
    const closing = running.close()
    expect(running.close()).toBe(closing)
    await closing
    expect(signal?.aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(20 * pollMs)
    expect(connect).toHaveBeenCalledTimes(2)
    expect(fetcher).toHaveBeenCalledOnce()
  })

  it("joins a held database page and closes intake before releasing it", async () => {
    vi.useFakeTimers()
    const { pool, release, scope } = fixture([{ ownerId: ownerA, handoffId: handoff(1) }])
    let releasePage!: () => void
    const heldPage = new Promise<void>(resolve => { releasePage = resolve })
    scope.readPage = vi.fn(async rows => {
      await heldPage
      return rows
    })
    const fetcher = vi.fn<typeof fetch>()
    const preparation = await prepareWorkbenchSubmitEnqueueHandoffPublisher({ pool, ownerUserIds: [ownerA], target: target(fetcher) })
    const running = startWorkbenchSubmitEnqueueHandoffPublisher(preparation, { pollMs })
    await vi.advanceTimersByTimeAsync(0)
    expect(scope.readPage).toHaveBeenCalledOnce()

    const joined = vi.fn()
    const closing = running.close().then(joined)
    await vi.advanceTimersByTimeAsync(0)
    expect(joined).not.toHaveBeenCalled()
    releasePage()
    await closing
    expect(fetcher).not.toHaveBeenCalled()
    expect(release).toHaveBeenCalledTimes(2)
  })
})

function disposableDatabase(): string | undefined {
  const input = process.env.AGENT_WORKBENCH_SUBMIT_ENQUEUE_PG_TEST_URL
  if (!input) return undefined
  const url = new URL(input)
  if (process.env.AGENT_RUNTIME_PG_TEST_DISPOSABLE !== "true" || url.protocol !== "postgresql:"
    || url.hostname !== "127.0.0.1" || url.username !== "postgres" || !url.port || url.search || url.hash
    || url.pathname !== "/applymate_workbench_enqueue_1595") {
    throw new Error("Workbench submit handoff PostgreSQL test requires a disposable loopback database")
  }
  return input
}

const database = disposableDatabase()
describe.skipIf(!database)("Workbench submit handoff nomination with a restricted PostgreSQL role", () => {
  it("discovers an owned row without payload or write privileges and rejects RLS bypass", async () => {
    const suffix = randomUUID().replaceAll("-", "")
    const schema = "handoff_schema_" + suffix
    const role = "handoff_reader_" + suffix
    const admin = new pg.Pool({ connectionString: database, options: `-c search_path=${schema}` })
    const reader = new pg.Pool({ connectionString: database, options: `-c search_path=${schema} -c role=${role}` })
    try {
      await admin.query(`
        CREATE SCHEMA "${schema}";
        CREATE ROLE "${role}" NOLOGIN NOSUPERUSER NOINHERIT NOBYPASSRLS;
        CREATE FUNCTION app_current_user_id() RETURNS text LANGUAGE sql STABLE
          AS $$ SELECT NULLIF(current_setting('app.user_id', true), '') $$;
        CREATE TABLE "agent_sessions" ("id" text PRIMARY KEY, "userId" text NOT NULL);
        CREATE TABLE "agent_outbox" ("id" text PRIMARY KEY, "aggregateId" text NOT NULL,
          "topic" text NOT NULL, "publishedAt" timestamp, "payload" jsonb NOT NULL DEFAULT '{}');
        ALTER TABLE "agent_sessions" ENABLE ROW LEVEL SECURITY;
        ALTER TABLE "agent_outbox" ENABLE ROW LEVEL SECURITY;
        CREATE POLICY session_owner ON "agent_sessions" USING ("userId" = app_current_user_id());
        CREATE POLICY outbox_owner ON "agent_outbox" USING (EXISTS (
          SELECT 1 FROM "agent_sessions" AS session
          WHERE session."id" = "aggregateId" AND session."userId" = app_current_user_id()));
        GRANT USAGE ON SCHEMA "${schema}" TO "${role}";
        GRANT SELECT ("id", "userId") ON "agent_sessions" TO "${role}";
        GRANT SELECT ("id", "aggregateId", "topic", "publishedAt") ON "agent_outbox" TO "${role}";
      `)
      await admin.query('INSERT INTO "agent_sessions" VALUES ($1, $2), ($3, $4)', ["s_a", ownerA, "s_b", ownerB])
      await admin.query(`INSERT INTO "agent_outbox" ("id", "aggregateId", "topic", "publishedAt")
        VALUES ($1, 's_a', $6, NULL), ($2, 's_b', $6, NULL), ($3, 's_a', 'other.topic', NULL),
          ($4, 's_a', $6, clock_timestamp()), ($5, 'gone', $6, NULL)`,
      [handoff(1), handoff(2), handoff(3), handoff(4), handoff(5), topic])

      expect((await reader.query('SELECT "id" FROM "agent_outbox"')).rows).toEqual([])
      await turnEngineTenantTransaction(reader, ownerA, async client => {
        expect((await client.query('SELECT "id" FROM "agent_outbox" WHERE "id" = $1', [handoff(2)])).rows).toEqual([])
        const permissions = await client.query(`SELECT has_column_privilege('agent_outbox', 'payload', 'SELECT') AS "readPayload",
          has_table_privilege('agent_outbox', 'UPDATE') AS "writeReceipt"`)
        expect(permissions.rows).toEqual([{ readPayload: false, writeReceipt: false }])
      })

      const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ status: "acknowledged" }))
      const destination = target(fetcher)
      await expect(prepareWorkbenchSubmitEnqueueHandoffPublisher({ pool: admin, ownerUserIds: [ownerA], target: destination }))
        .rejects.toThrow("nomination is unavailable")
      const preparation = await prepareWorkbenchSubmitEnqueueHandoffPublisher({ pool: reader, ownerUserIds: [ownerA], target: destination })
      const running = startWorkbenchSubmitEnqueueHandoffPublisher(preparation)
      try {
        await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce())
      } finally {
        await running.close()
      }
      expect(nominations(fetcher)).toEqual([{ ownerId: ownerA, handoffId: handoff(1) }])
      const row = await admin.query('SELECT "publishedAt" FROM "agent_outbox" WHERE "id" = $1', [handoff(1)])
      expect(row.rows).toEqual([{ publishedAt: null }])
    } finally {
      await reader.end()
      try {
        await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE; DROP ROLE IF EXISTS "${role}"`)
      } finally {
        await admin.end()
      }
    }
  })
})
