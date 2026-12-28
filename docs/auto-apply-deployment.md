# Deploying unattended auto-apply

The auto-apply feature has two separate runtime components. The Web app accepts
user approval and starts manual Agent runs. The Worker owns the browser
automation, the durable BullMQ queues, and the high-frequency automation scheduler.

```
Worker scheduler -> /api/agent/automations/due -> Redis agent-runs
                                                     |
Web manual run -> Agent pipeline -> Redis apply-tasks -> Worker -> ATS
```

## Required production configuration

Configuration templates are available at `apps/web/.env.example` and
`apps/worker/.env.example`. Populate them only through your host's encrypted
environment-variable store; never commit the resulting values.

Apply pending Prisma migrations before deploying this version. The auto-apply
workflow needs the queued/submitting states and control-plane tables; the
admin-settings work also needs `20260603170000_add_ai_budget` and
`20260807110000_add_user_preferences_admin_permission`. `migrate deploy`
applies every missing migration in order. When using a Neon pooled runtime URL,
set `DIRECT_DATABASE_URL` to the direct endpoint for this migration step; the
Vercel build script prefers it without changing the runtime `DATABASE_URL`.

```powershell
pnpm --filter @jobcopilot/web exec prisma migrate status
pnpm --filter @jobcopilot/web exec prisma migrate deploy
```

Set the following Web environment variables in Vercel:

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | Production Neon/Postgres database |
| `DIRECT_DATABASE_URL` | Optional direct Neon/Postgres URL used by Prisma migrations; keep `DATABASE_URL` pooled for runtime traffic |
| `REDIS_URL` | Same Redis instance used by the Worker |
| `CRON_SECRET` | Vercel's daily Gmail-sync Cron authentication secret |
| `AGENT_AUTOMATION_CRON_SECRET` | Shared secret for the Worker to invoke due automations |
| `WEB_MAINTENANCE_CRON_SECRET` | Shared secret for the Worker to run scheduled broadcasts and observability alert evaluation |
| `AGENT_WORKER_SECRET` | Shared secret used only by the Worker internal callback |
| `WORKER_CONTROL_URL` | Worker base URL without `/internal/admin/control`; for Fly use `https://applymate-worker.fly.dev` |
| `WORKER_CONTROL_SECRET` | HMAC secret that exactly matches the Worker secret for admin queue and ATS controls |
| `MINIMAX_API_KEY` | Platform default model, unless every user brings a key |
| `MINIMAX_REGION` | Optional MiniMax deployment region (`cn`/`international`); `sk-cp...` Token Plan keys auto-select `cn` |
| `MINIMAX_BASE_URL` | Optional explicit MiniMax OpenAI-compatible endpoint; overrides the region selector |
| `PAID_REDIS_KV_REST_API_URL` | Server-only Upstash REST endpoint used for the Redis usage alert |
| `PAID_REDIS_KV_REST_API_TOKEN` | Server-only Upstash standard REST token; never expose as `NEXT_PUBLIC_*` |
| `PAID_REDIS_DATABASE_ID` | Upstash database ID used by the current-month management stats endpoint |
| `UPSTASH_API_EMAIL` | Server-only Upstash Developer API email for monthly usage stats |
| `UPSTASH_API_KEY` | Server-only Upstash Developer API key for monthly usage stats |
| `REDIS_COST_PER_100K_COMMANDS` | Pay-as-you-go estimate rate; set to `0.2` for the current `$0.20/100K` rate |
| `REDIS_COST_ALERT_USD` | Application notification threshold; set to `5` without stopping Redis |
| `REDIS_MAX_BUDGET_USD` | Documents the provider-side Max Budget cap; set to `20` and enforce it in the Upstash console |
| `REDIS_INFO_CACHE_TTL_SECONDS` | Successful Redis `INFO` fallback cache lifetime; defaults to `900` (15 minutes), bounded to 60 seconds–24 hours |
| `REDIS_INFO_FALLBACK_ENABLED` | Set to `0` to disable the command-based INFO fallback when management stats are available |
| `NEON_API_KEY` | Server-only Neon API key for current-month consumption metrics |
| `NEON_ORG_ID` | Neon organization ID required by the consumption endpoint |
| `NEON_PROJECT_ID` | Optional Neon project scope for project-level fallback metrics |
| `NEON_PLAN` / `NEON_COST_*` | Optional plan and rate overrides for estimated Neon cost |

Set the following Worker secrets in Fly.io (or the chosen long-running host):

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | Same production database |
| `REDIS_URL` | Same Redis instance as the Web app |
| `AGENT_WEB_URL` | Public Web origin, for example `https://app.example.com` |
| `AGENT_WORKER_SECRET` | Exact same value as the Web app |
| `AGENT_AUTOMATION_CRON_SECRET` | Exact same value as the Web app |
| `WEB_MAINTENANCE_CRON_SECRET` | Exact same value as the Web app; the Worker runs broadcast delivery and alert evaluation every five minutes |
| `WORKER_CONTROL_SECRET` | Exact same HMAC value as the Web app; required for every non-loopback listener |
| `AGENT_SCHEDULER_INTERVAL_MS` | Optional due-check interval; defaults to `300000` (five minutes) |
| `CLOAK_MAX_WORKERS` | Start at `1` to respect ATS rate limits |

When the Vercel variables are marked hidden, `vercel env pull` cannot return
their plaintext values. Run the checked-in synchronizer from the repository
root before deploying the Worker; it refreshes the database/web origin values,
preserves hidden values it cannot read, and never prints secret contents:

```powershell
pwsh -NoProfile -File scripts/sync-worker-production-runtime.ps1
```

The Worker requires a Redis endpoint with available request quota. If the
provider returns `ERR max requests limit exceeded`, do not deploy repeatedly:
provision or upgrade a Redis resource first, then set the same `REDIS_URL` in
Vercel and Fly before restarting the Worker.

### Upstash Redis

Upstash is compatible with this deployment when its TLS Redis protocol endpoint
is used as `REDIS_URL` in both Vercel and Fly:

```text
REDIS_URL=rediss://default:<password>@<endpoint>:6379
```

Use the connection string shown by the Upstash console and URL-encode special
characters in the password. Do not put `UPSTASH_REDIS_REST_URL` or
`UPSTASH_REDIS_REST_TOKEN` into `REDIS_URL`: those credentials are for the
HTTP REST SDK, while BullMQ and ioredis require the Redis protocol endpoint.
The Web and Worker must point to the same Upstash database so queue state,
rate limits, pause state, and dead-letter records remain shared.

The dashboard can read current-month request, bandwidth, and billed-cost
statistics from the Upstash management API when `PAID_REDIS_DATABASE_ID`,
`UPSTASH_API_EMAIL`, and `UPSTASH_API_KEY` are configured. Without those
management credentials it falls back to Redis `INFO` and estimates command
cost using `REDIS_COST_PER_100K_COMMANDS`; that fallback is instance-lifetime
telemetry and cannot trigger the monthly application alert. With current-month
management stats, `REDIS_COST_ALERT_USD` creates the existing admin
alert/incident and notification; it never changes the Upstash budget or stops
the database. Upstash's console remains the billing source of truth, and its
`$20` Max Budget is the independent hard stop. The INFO fallback is cached for
15 minutes by default (`REDIS_INFO_CACHE_TTL_SECONDS`, bounded to 60 seconds–24
hours), so a dashboard refresh does not issue a Redis command every minute; set
`REDIS_INFO_FALLBACK_ENABLED=0` to disable it.

The Worker invokes `/api/agent/automations/due`, `/api/notifications/broadcasts/due`,
and `/api/admin/observability/alerts/evaluate` every five minutes by default.
This avoids Vercel Hobby Cron's daily-only restriction while retaining a secured,
private scheduler. Set `AGENT_SCHEDULER_ENABLED=0` for a Worker instance that
must not schedule automations. A globally paused Worker also suppresses
scheduler requests at runtime and pauses the BullMQ Worker consumers, so
pausing queues does not continue generating maintenance or idle polling
traffic. Manual Search Jobs is a separate Web request to `/api/search/unified`
and remains available while the Worker is paused; Scout returns a clear
conflict instead of accumulating an unprocessable queue job.

## Fly.io Worker deployment

The repository includes the production configuration at `apps/worker/fly.toml`.
It creates one always-on Worker Machine in London (`lhr`), keeps the Bull Board
disabled, and uses `/healthz` for the Fly health check. The `cloak_profiles`
volume preserves per-user browser state between Machine restarts.

The admin pause control is an application-level automation off switch: it stops
BullMQ consumers and scheduled callbacks while keeping the lightweight health
listener available for a later resume. It prevents background Redis polling and
provider work, but it does not scale the Fly Machine to zero; machine-level
cost control remains a separate Fly deployment decision.

Because the Web app runs on Vercel, `REDIS_URL` must be a public TLS Redis
endpoint (`rediss://...`) that both Vercel and Fly can reach. Do not use the
private URL produced by `fly redis create`: Fly restricts that endpoint to its
own private network, so it cannot serve as the shared BullMQ queue.

Create the volume and deploy from the repository root:

```powershell
fly volumes create cloak_profiles --app applymate-worker --region lhr --size 1
fly secrets set --app applymate-worker DATABASE_URL=... REDIS_URL=... AGENT_WEB_URL=https://web-stevens-projects-894c8977.vercel.app AGENT_WORKER_SECRET=... AGENT_AUTOMATION_CRON_SECRET=... WORKER_CONTROL_SECRET=...
fly deploy --config apps/worker/fly.toml --remote-only
```

Use the stable Vercel project alias for `AGENT_WEB_URL`, rather than a custom
public domain. This Worker-to-Web callback remains valid if the customer-facing
domain changes later. Set `AGENT_SCHEDULER_ENABLED=1` only after the Web deployment
containing the due-automation endpoint has reached production and the Worker health
check is green. The checked-in Fly config binds port 3001 on `0.0.0.0` so Fly's
HTTPS proxy can reach it. Only `/healthz` and the HMAC-protected
`/internal/admin/control` endpoint are available there; Bull Board remains disabled.
Set `WORKER_CONTROL_URL` in Vercel to the base URL only because the Web client
appends `/internal/admin/control` itself.

## Objective-planning instruction origin snapshots

The Worker writes v2 origin metadata only when
`ENABLE_OBJECTIVE_PLANNING_PERSONA_ORIGIN_V2` is exactly `1`. An unset value or
any other value keeps the existing v1 snapshot writer. The checked-in Fly
configuration leaves this flag unset, so the default deployment remains on v1
writes. Web and Worker readers accept both v1 and v2 snapshots regardless of the
write-gate value.

The flag affects only a Session's first snapshot. A Session captured while the
flag is off keeps its v1 snapshot permanently, and the Web disclosure reports
the instruction origin as unavailable for that snapshot. Later enabling the
flag does not enrich or replace an existing v1 snapshot. The saved instruction
continues to be available in the existing model-facing projection.

The Session Persona-memory API keeps its original v1 response as the default so
already deployed disclosure clients continue to receive the same closed shape.
The new disclosure opts into the separated instruction-origin response with
`projection=v2`; it also accepts the v1 response from an older Web API and shows
captured planning instructions with origin unavailable. Deploying the API and
client can overlap without sending new fields to old clients. Keep the default
v1 projection until old clients are no longer served.

Roll out the writer in stages.

1. Deploy the Web build with the dual-version reader.
2. Deploy the Worker build with the dual-version reader while leaving the write
   flag unset or set to a value other than `1`.
3. Verify from the deployment inventory that every serving Web and Worker
   instance runs a dual-reader build, and confirm the previous Worker instances
   have exited. Do not enable v2 writes while an older Worker may resume a
   Session.
4. After those compatibility checks, set
   `ENABLE_OBJECTIVE_PLANNING_PERSONA_ORIGIN_V2=1` in the Worker runtime
   configuration. Confirm the configured value through the host's existing
   environment-variable view and check that the existing Worker `/healthz`
   endpoint remains healthy. Do not expose the flag value in logs or require a
   real-user Session to verify activation.
5. Before enabling the v2 writer, require the protected disposable PostgreSQL
   Worker-to-Web snapshot test to pass on the exact candidate head. It exercises
   the gate-on v2 source path and Web readback with synthetic test data. This
   automated database/hand-off acceptance does not add a staging approval-flow
   rehearsal.

To stop creating new v2 snapshots, unset the flag or set it to a value other
than `1`. Existing v2 snapshots remain unchanged and still require a reader that
understands v2. Any rollback after v2 snapshots have been written must use Web
and Worker versions that retain v2 read support. A v1-only Worker cannot replay
those snapshots safely. No fixed delay substitutes for confirming the serving
versions and Worker drain state.

## First verification

1. Deploy the Web app after the migration, then deploy the Worker image.
2. Verify the Worker endpoint: `GET https://<worker-host>/healthz` returns 200.
3. Sign in as an MFA-enrolled administrator with queue permissions and load the
   queue summary. It must return live Worker counts rather than `404` or
   `Worker control plane is not configured`; corroborate the signed command in
   Fly logs. Use a staging queue for pause/resume mutation checks.
4. Create an automation with `requireApproval=true` and `autoApply=false`.
   This checks discovery, scoring, material preparation, and session history
   without sending an application.
5. Run it manually from the Agent console and confirm its session completes.
6. Within the next scheduler interval, confirm the scheduled session records an
   `Automation dispatched` event and reaches a terminal state.
7. Only then enable `autoApply=true` and `requireApproval=false` for a test job
   whose ATS application may safely be submitted.

If a task remains queued, inspect `agent-runs` and `apply-tasks` through the
admin queue view and corroborate the result in Fly logs. Keep Bull Board
disabled in production. If a submission is not confirmed, the Worker returns
the job to `ready_to_apply`; it does not mark it applied speculatively.
