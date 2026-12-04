# Candidate RLS rollout

The application uses Prisma connection pooling, so `app.user_id` must be set with `SET LOCAL` inside the same transaction as the candidate query. Use `src/lib/db/tenant-context.ts` for candidate-service transactions; do not set this value with a session-level `SET`.

`enable.sql` is intentionally deployment-gated. Run it only with a candidate-service database role after the tenant-query inventory and cross-tenant SQL tests pass. Running it against the current shared Prisma connection before that migration will deny existing candidate traffic because those requests do not yet carry a tenant transaction context.

Candidate requests activate their tenant context in `requireAuth`, and the
Prisma runtime wrapper starts an interactive transaction, sets `app.user_id`,
and switches to `applymate_candidate` for every tenant model query. Explicit
multi-operation candidate work must use an interactive callback transaction;
array transactions fail closed while RLS is enabled.

Required rollout checks:

- candidate request auth activates a tenant context before tenant queries;
- candidate multi-operation paths use `db.$transaction(async tx => ...)`;
- admin reporting uses safe allow-listed queries and does not rely on an RLS bypass;
- a cross-tenant query returns zero rows;
- the candidate role cannot disable RLS or read another tenant's rows;
- the migration is applied in a maintenance window and followed by the web/worker smoke suite.

Run the reversible cross-tenant smoke test with a direct database credential before
enabling the policies:

```powershell
pnpm --filter @jobcopilot/web exec tsx scripts/verify-rls.ts
```

The verifier creates a temporary `NOBYPASSRLS` role, runs the policy inside a
rolled-back transaction, checks two tenant contexts and the empty-context case,
then drops the temporary role.

## Owner history build nomination

Apply the separately reviewed `owner-history-relay.sql` script as an explicit database
operation. Use a trusted provisioning identity with `CREATEROLE` and permission to
create a routine in public. The routine runs as that identity. It must own
`agent_outbox` and `agent_sessions` without forced RLS, or have approved RLS bypass
and SELECT on both tables. Run it against UTF-8 PostgreSQL 16 or later. The
installer checks the PostgreSQL version before creating any objects. Treat
existing objects with the same names as a provisioning conflict.

The script creates the `NOLOGIN` role `applymate_owner_history_build_nominator` and
grants it schema usage and execution of
`public.nominate_agent_owner_history_builds(timestamptz, text, integer)`.
The routine returns `user_id`, `job_id`, `created_at`, and `row_id`. For the first page
supply two null cursors. For subsequent pages pass the previous row's UTC
`created_at` at millisecond precision and its exact `row_id`. The page size is 1–64.
The routine nominates committed pending v1 and v2 job envelopes from the same
private intent topic. Both versions bind the outbox row to its original owner
and Session. V2 also binds the flat Objective start reference to the job ID.
The routine accepts semantics version 2 for both job envelopes. The Worker relay
rechecks the owner, current consent, planning Session, and any required source
evidence before publishing.

The installation assigns no callers. PostgreSQL may record an admin-only edge
for a non-superuser provisioner with neither inheritance nor SET ROLE access.
Before activation, independently verify the actual definer and execution ACL,
there is no capability membership available to existing application identities,
and the separately approved selector connection can call the routine while
raw outbox table access and unrelated private routines remain denied. Keep
selector credentials separate from the tenant relay pool. Production role
assignment and activation require a coordinated release.
