# Candidate RLS rollout

The application uses Prisma connection pooling, so `app.user_id` must be set with `SET LOCAL` inside the same transaction as the candidate query. Use `src/lib/db/tenant-context.ts` for candidate-service transactions; do not set this value with a session-level `SET`.

`enable.sql` is intentionally deployment-gated. Apply it only after the tenant-query inventory and cross-tenant SQL tests pass, using the audited direct superuser migration connection described below; do not run the migration as the candidate-service database role. Running it against the current shared Prisma connection before that migration will deny existing candidate traffic because those requests do not yet carry a tenant transaction context.

`enable.sql` includes `tenant-context-proof.sql` with psql's `\ir` command. This entrypoint requires a direct, audited PostgreSQL superuser migration connection, without `SET ROLE`; an ordinary `CREATEROLE` login is rejected. Run it in one transaction so the temporary proof-owner membership cannot be committed before it is revoked. From the repository root, use `psql --single-transaction --set ON_ERROR_STOP=1 --command "SET LOCAL app.applymate_enable_rls = 'on'" --file apps/web/prisma/rls/enable.sql`. The SQL checks that one transaction spans the entrypoint and include. JavaScript and Prisma test harnesses must load `tenant-context-proof.sql` and substitute its text for that include inside their transaction before executing or inspecting the SQL. Keep the candidate grants revoked until the narrow proof capabilities have been independently reviewed; this proof does not make the existing mutable-GUC RLS policies tenant-safe.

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
