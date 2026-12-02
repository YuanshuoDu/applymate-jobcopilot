import { Prisma, PrismaClient } from "@prisma/client"

export const artifactReadColumns = {
  agent_artifact: [
    "id", "userId", "jobId", "artifactType", "lifecycle", "baseId", "baseHash", "hash", "version", "previousHash",
    "constraintHash", "provenanceRefs", "evidenceRefs", "content",
  ],
  agent_artifact_version: [
    "id", "artifactId", "version", "userId", "sessionId", "jobId", "artifactType", "content", "contentHash", "sourceDigest", "taskId",
  ],
  agent_artifact_review: [
    "id", "artifactVersionId", "userId", "sessionId", "jobId", "artifactId", "version", "contentHash", "sourceDigest",
    "currentSourceDigest", "status", "taskId", "toolCallId", "reviewHash",
  ],
} as const

type Target = Readonly<{ url: string; database: string; login: string; port: number; role: string; schema: string }>
const dedicatedTargets = new WeakSet<Target>()
const INVALID_TARGET = "An explicitly isolated loopback Workbench ACL test database is required"

export function readWorkbenchArtifactRoleTarget(value: string | undefined, isolated: string | undefined): Target | null {
  if (value === undefined && isolated !== "1") return null
  if (isolated !== "1" || !value) throw new Error(INVALID_TARGET)
  let url: URL
  try { url = new URL(value) }
  catch { throw new Error(INVALID_TARGET) }
  const token = /^\/applymate_workbench_acl_([a-f0-9]{12})$/.exec(url.pathname)?.[1]
  const port = Number(url.port), login = "wb_acl_admin_" + token
  if (!["postgresql:", "postgres:"].includes(url.protocol) || url.hostname !== "127.0.0.1" || !url.port
    || !Number.isInteger(port) || port < 1024 || port > 65535 || !token || url.username !== login || !url.password
    || url.search || url.hash) throw new Error(INVALID_TARGET)
  const target = Object.freeze({ url: url.toString(), database: url.pathname.slice(1), login, port,
    role: "wb_acl_candidate_" + token, schema: "wb_acl_material_" + token })
  dedicatedTargets.add(target)
  return target
}

function ident(value: string): string {
  if (!/^[A-Za-z_][A-Za-z_0-9]*$/.test(value)) throw new Error("Invalid Workbench ACL fixture identifier")
  return `"${value}"`
}

const artifactSchema = [
  `CREATE TYPE "AgentArtifactLifecycle" AS ENUM ('base', 'draft')`,
  `CREATE TABLE "agent_artifact" (
    "id" text PRIMARY KEY, "userId" text NOT NULL, "jobId" text NOT NULL, "artifactType" text NOT NULL,
    "lifecycle" "AgentArtifactLifecycle" NOT NULL, "baseId" text, "baseHash" text, "content" jsonb NOT NULL,
    "hash" text NOT NULL, "constraintHash" text NOT NULL, "provenanceRefs" text[] NOT NULL, "evidenceRefs" text[] NOT NULL,
    "previousHash" text, "version" integer NOT NULL, "createdAt" timestamp NOT NULL DEFAULT now(),
    "updatedAt" timestamp NOT NULL DEFAULT now(), UNIQUE ("id", "userId", "jobId")
  )`,
  `CREATE TABLE "agent_artifact_version" (
    "id" text PRIMARY KEY, "artifactId" text NOT NULL, "version" integer NOT NULL, "userId" text NOT NULL,
    "sessionId" text NOT NULL, "jobId" text NOT NULL, "artifactType" text NOT NULL, "content" jsonb NOT NULL,
    "contentHash" text NOT NULL, "sourceDigest" text NOT NULL, "taskId" text NOT NULL, "requestHash" text NOT NULL,
    "createdAt" timestamp NOT NULL DEFAULT now(),
    UNIQUE ("id", "userId", "sessionId", "jobId", "artifactId", "version", "contentHash", "sourceDigest"),
    FOREIGN KEY ("artifactId", "userId", "jobId") REFERENCES "agent_artifact" ("id", "userId", "jobId"),
    FOREIGN KEY ("sessionId", "userId") REFERENCES "agent_sessions" ("id", "userId")
  )`,
  `CREATE TABLE "agent_artifact_review" (
    "id" text PRIMARY KEY, "artifactVersionId" text NOT NULL, "userId" text NOT NULL, "sessionId" text NOT NULL,
    "jobId" text NOT NULL, "artifactId" text NOT NULL, "version" integer NOT NULL, "contentHash" text NOT NULL,
    "sourceDigest" text NOT NULL, "currentSourceDigest" text NOT NULL, "status" text NOT NULL, "taskId" text NOT NULL,
    "toolCallId" text NOT NULL, "reviewHash" text NOT NULL, "findings" jsonb NOT NULL DEFAULT '[]',
    "createdAt" timestamp NOT NULL DEFAULT now(),
    FOREIGN KEY ("artifactVersionId", "userId", "sessionId", "jobId", "artifactId", "version", "contentHash", "sourceDigest")
      REFERENCES "agent_artifact_version" ("id", "userId", "sessionId", "jobId", "artifactId", "version", "contentHash", "sourceDigest")
  )`,
]

const supportingSchema = [
  `CREATE TABLE "agent_sessions" ("id" text PRIMARY KEY, "userId" text NOT NULL, UNIQUE ("id", "userId"))`,
  `CREATE TABLE "agent_turns" (
    "id" text PRIMARY KEY, "userId" text NOT NULL, "sessionId" text NOT NULL, "rootTaskId" text NOT NULL, "source" text NOT NULL,
    "executionMode" text NOT NULL, "status" text NOT NULL, "input" jsonb NOT NULL
  )`,
  `CREATE TABLE "sub_agent_tasks" (
    "id" text PRIMARY KEY, "sessionId" text NOT NULL, "turnId" text NOT NULL, "rootTaskId" text NOT NULL, "parentTaskId" text,
    "role" text NOT NULL, "taskType" text NOT NULL, "depth" integer NOT NULL, "status" text NOT NULL
  )`,
  `CREATE TABLE "agent_items" (
    "id" text PRIMARY KEY, "sessionId" text NOT NULL, "turnId" text NOT NULL, "taskId" text NOT NULL, "type" text NOT NULL, "revision" integer NOT NULL
  )`,
  `CREATE TABLE "Job" (
    "id" text PRIMARY KEY, "userId" text NOT NULL, "company" text NOT NULL, "role" text NOT NULL, "location" text, "status" text NOT NULL,
    "score" double precision, "url" text, "source" text, "salary" text, "description" text, "keywords" text, "createdAt" timestamp NOT NULL,
    "updatedAt" timestamp NOT NULL
  )`,
  `CREATE TABLE "Resume" (
    "id" text PRIMARY KEY, "userId" text NOT NULL, "name" text NOT NULL, "kind" text NOT NULL, "origin" text NOT NULL,
    "isDefault" boolean NOT NULL, "content" jsonb NOT NULL, "createdAt" timestamp NOT NULL, "updatedAt" timestamp NOT NULL
  )`,
  `CREATE TABLE "persona_facts" (
    "id" text PRIMARY KEY, "userId" text NOT NULL, "key" text NOT NULL, "category" text NOT NULL, "value" text NOT NULL,
    "source" text NOT NULL, "source_ref" text, "confidence" numeric, "allowedUses" text[] NOT NULL, "status" text NOT NULL,
    "expires_at" timestamp, "updated_at" timestamp NOT NULL
  )`,
]

async function assertEmptyDisposableDatabase(tx: Prisma.TransactionClient, target: Target) {
  const [identity] = await tx.$queryRaw<{
    database: string; login: string; effective: string; owner: string; address: string; port: number
  }[]>`SELECT current_database() AS "database", session_user::text AS "login", current_user::text AS "effective",
      pg_get_userbyid(datdba) AS "owner", host(inet_server_addr()) AS "address", inet_server_port() AS "port"
    FROM pg_database WHERE datname = current_database()`
  if (!identity || identity.database !== target.database || identity.login !== target.login || identity.effective !== target.login
    || identity.owner !== target.login || identity.address !== "127.0.0.1" || identity.port !== target.port) throw new Error(INVALID_TARGET)
  await tx.$queryRaw`SELECT 1::integer FROM pg_advisory_xact_lock(hashtext(${target.database}))`
  const [guard] = await tx.$queryRaw<{ empty: boolean; newRole: boolean }[]>`SELECT
    NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname NOT IN ('pg_catalog', 'information_schema', 'public') AND nspname !~ '^pg_')
      AND NOT EXISTS (SELECT 1 FROM pg_class WHERE relnamespace = 'public'::regnamespace)
      AND NOT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()) AS "empty",
    NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${target.role}) AS "newRole"`
  if (!guard?.empty || !guard.newRole) throw new Error(INVALID_TARGET)
}

export async function provisionWorkbenchArtifactRole(target: Target) {
  if (!dedicatedTargets.has(target)) throw new Error(INVALID_TARGET)
  const uri = new URL(target.url)
  uri.searchParams.set("connection_limit", "1")
  uri.searchParams.set("connect_timeout", "3")
  const admin = new PrismaClient({ datasourceUrl: uri.toString() })
  const schema = ident(target.schema), role = ident(target.role)
  const statements = [
    ...supportingSchema, ...artifactSchema,
    `CREATE FUNCTION app_current_user_id() RETURNS text LANGUAGE sql STABLE
      AS $$ SELECT NULLIF(current_setting('app.user_id', true), '') $$`,
  ]
  try {
    await admin.$transaction(async tx => {
      await assertEmptyDisposableDatabase(tx, target)
      await tx.$executeRawUnsafe(`CREATE ROLE ${role} NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`)
      await tx.$executeRawUnsafe(`GRANT ${role} TO ${ident(target.login)}`)
      await tx.$executeRawUnsafe(`CREATE SCHEMA ${schema}`)
      await tx.$executeRawUnsafe(`SET LOCAL search_path TO ${schema}, pg_catalog`)
      for (const statement of statements) await tx.$executeRawUnsafe(statement)
      await tx.$executeRawUnsafe(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`)
      await tx.$executeRawUnsafe(`REVOKE EXECUTE ON FUNCTION app_current_user_id() FROM PUBLIC`)
      await tx.$executeRawUnsafe(`GRANT EXECUTE ON FUNCTION app_current_user_id() TO ${role}`)
      const ownerScoped = ["agent_sessions", "agent_turns", "Job", "Resume", "persona_facts", ...Object.keys(artifactReadColumns)]
      const sessionScoped = ["sub_agent_tasks", "agent_items"]
      for (const name of [...ownerScoped, ...sessionScoped]) {
        const table = ident(name)
        const owner = sessionScoped.includes(name)
          ? `EXISTS (SELECT 1 FROM "agent_sessions" AS session WHERE session."id" = ${table}."sessionId" AND session."userId" = app_current_user_id())`
          : `"userId" = app_current_user_id()`
        await tx.$executeRawUnsafe(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`)
        await tx.$executeRawUnsafe(`CREATE POLICY fixture_owner_read ON ${table} FOR SELECT TO ${role} USING (${owner})`)
      }
      for (const [table, columns] of Object.entries(artifactReadColumns)) {
        await tx.$executeRawUnsafe(`GRANT SELECT (${columns.map(ident).join(", ")}) ON ${ident(table)} TO ${role}`)
      }
      await tx.$executeRawUnsafe(`GRANT SELECT ON "agent_sessions", "agent_turns", "sub_agent_tasks", "agent_items", "Job", "Resume", "persona_facts" TO ${role}`)
    }, { timeout: 20_000 })
  } catch (error) {
    await admin.$disconnect()
    throw error
  }
  uri.searchParams.set("schema", target.schema)
  return {
    appUrl: uri.toString(), role: target.role, login: target.login, database: target.database, schema: target.schema,
    asAdministrator<T>(callback: (tx: Prisma.TransactionClient) => Promise<T>) {
      return admin.$transaction(async tx => {
        await tx.$executeRawUnsafe(`SET LOCAL search_path TO ${schema}, pg_catalog`)
        return callback(tx)
      })
    },
    grantReviewHash(allowed: boolean) {
      const clause = allowed ? `GRANT SELECT ("reviewHash") ON ${schema}."agent_artifact_review" TO`
        : `REVOKE SELECT ("reviewHash") ON ${schema}."agent_artifact_review" FROM`
      return admin.$executeRawUnsafe(`${clause} ${role}`)
    },
    async close() {
      try {
        await admin.$transaction([
          admin.$executeRawUnsafe(`DROP SCHEMA ${schema} CASCADE`),
          admin.$executeRawUnsafe(`DROP ROLE ${role}`),
        ])
      } finally { await admin.$disconnect() }
    },
  }
}
