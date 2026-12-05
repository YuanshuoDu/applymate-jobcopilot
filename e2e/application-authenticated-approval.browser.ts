// A seeded synthetic Turn tests existing approval UI/broker only. It does not
// start a Worker queue or prove actual application submission or receipt.
import { createRequire } from 'node:module'
import path from 'node:path'
import { expect, test, type Page } from '@playwright/test'

const origin = 'http://127.0.0.1:3100'
const dbUrl = 'postgresql://fixture:fixture@db:5432/application_flow_fixture'
const sessionId = 'fixture-approval-session'
const turnId = 'fixture-approval-turn'
const approvalId = 'fixture-approval-receipt'
const jobId = 'fixture-approval-job'
const approvalPath = `/api/agent/sessions/${sessionId}/approvals/${approvalId}`
const actionsPath = `/api/agent/sessions/${sessionId}/actions`

async function login(page: Page, email: string) {
  await page.goto('/login')
  await page.getByPlaceholder('you@example.com').fill(email)
  await page.locator('input[type="password"]').fill('Fixture-only-password-123')
  await page.getByRole('button', { name: /^(Sign in|Log in)$/ }).click()
  await page.waitForURL(url => url.origin === origin && url.pathname === '/')
  expect((await (await page.request.get('/api/auth/session')).json()).user.email).toBe(email)
}

test('authenticated application rejects through its canonical action without enqueueing', async ({ browser }) => {
  if (process.env.CI !== 'true' || process.env.APPLICATION_AUTH_DISPOSABLE !== 'true'
    || process.env.APPLICATION_AUTH_APPROVAL_FIXTURE !== 'true' || process.env.DATABASE_URL !== dbUrl
    || process.env.DIRECT_URL !== dbUrl || process.env.RLS_RUNTIME_MODE !== 'off'
    || process.env.AGENT_PREVIEW_FIXTURE || process.env.ENABLE_AGENT_CANONICAL_AUTOMATION === '1') throw new Error('Not the isolated approval fixture')
  const requireWorker = createRequire(path.resolve('apps/worker/package.json'))
  const { Pool } = requireWorker('pg') as { Pool: new (options: { connectionString: string; max: number }) => {
    query: (text: string, values?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>; end: () => Promise<void>
  } }
  const pool = new Pool({ connectionString: dbUrl, max: 2 })
  const context = await browser.newContext({ baseURL: origin })
  const other = await browser.newContext({ baseURL: origin })
  try {
    const database = await pool.query('SELECT current_database() AS name')
    const users = await pool.query('SELECT "email" FROM "User" ORDER BY "email"')
    expect(database.rows[0].name).toBe('application_flow_fixture')
    expect(users.rows.map(row => row.email)).toEqual(['candidate-a@example.invalid', 'candidate-b@example.invalid'])
    const state = async () => (await pool.query(`SELECT approval."status" AS approval_status, turn."status" AS turn_status,
      turn."revision" AS turn_revision, item."status" AS item_status, job."status" AS job_status,
      job."workflowState" AS job_workflow_state, task."status" AS task_status, task."checkpoint" AS task_checkpoint,
      task."workerTaskId" AS task_worker_task_id,
      (SELECT COUNT(*)::int FROM "agent_events" WHERE "sessionId" = $1 AND "type" = 'approval.resolved') AS resolved,
      (SELECT COUNT(*)::int FROM "agent_events" WHERE "sessionId" = $1 AND "type" = 'turn.wakeup') AS wakeups,
      (SELECT COUNT(*)::int FROM "agent_action_reservations" WHERE "approvalId" = $2) AS reservations,
      (SELECT COUNT(*)::int FROM "agent_outbox" WHERE "aggregateId" = $1 AND "topic" = 'application.submit.dispatch'
        AND payload->>'applicationTaskId' = task."id") AS submission_dispatches,
      (SELECT COUNT(*)::int FROM "application_task_events" WHERE "taskId" = task."id"
        AND "type" = 'submission_rejected' AND "actor" = 'user') AS submission_rejections
      FROM "agent_approvals" approval JOIN "agent_turns" turn ON turn."id" = approval."turnId"
      JOIN "agent_sessions" session ON session."id" = approval."sessionId" AND session."userId" = approval."userId"
      JOIN "User" candidate ON candidate."id" = session."userId"
      JOIN "Job" job ON job."id" = approval."jobId" AND job."userId" = candidate."id"
      JOIN "application_tasks" task ON task."id" = 'fixture-approval-task' AND task."jobId" = job."id"
        AND task."sessionId" = session."id" AND task."userId" = candidate."id"
      JOIN "agent_items" item ON item."id" = $3 AND item."turnId" = turn."id"
      WHERE session."id" = $1 AND approval."id" = $2 AND candidate."email" = 'candidate-a@example.invalid'`,
      [sessionId, approvalId, `agent-wait:approval:${approvalId}`])).rows
    const initial = await state()
    expect(initial).toEqual([expect.objectContaining({
      approval_status: 'pending', turn_status: 'waiting_for_approval', turn_revision: 1,
      item_status: 'started', job_status: 'saved', task_status: 'waiting_for_authorization', task_checkpoint: 'form_filled',
      resolved: 0, wakeups: 0, reservations: 0, submission_dispatches: 0, submission_rejections: 0,
    })])
    const initialRow = initial[0]!
    const receiptBinding = async () => (await pool.query(`SELECT "scopeHash", "nonceHash" FROM "agent_approvals"
      WHERE "id" = $1 AND "sessionId" = $2`, [approvalId, sessionId])).rows[0]
    const initialReceiptBinding = await receiptBinding()
    expect(initialReceiptBinding).toBeTruthy()
    const expectReceiptBindingUnchanged = async () => {
      const current = await receiptBinding()
      expect(current?.scopeHash === initialReceiptBinding?.scopeHash).toBe(true)
      expect(current?.nonceHash === initialReceiptBinding?.nonceHash).toBe(true)
    }
    for (const browserContext of [context, other]) await browserContext.route('**/*', route =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
    const page = await context.newPage()
    const otherPage = await other.newPage()
    const applicationMutations: string[] = []
    context.on('request', request => {
      const pathname = new URL(request.url()).pathname
      if (request.method() !== 'GET' && (pathname === `/api/jobs/${jobId}/apply` || pathname === '/api/auto-apply'
        || pathname === '/api/agent/application-tasks')) {
        applicationMutations.push(`${request.method()} ${pathname}`)
      }
    })
    await login(page, 'candidate-a@example.invalid')
    await login(otherPage, 'candidate-b@example.invalid')
    const staleRequest = { clientMessageId: 'fixture-stale-approval', expectedTurnId: turnId, expectedRevision: 0, decision: 'approved' }
    const currentGenericRequest = { ...staleRequest, clientMessageId: 'fixture-generic-submit-approval', expectedRevision: 1 }
    expect((await otherPage.request.post(approvalPath, { data: currentGenericRequest })).status()).toBe(404)
    expect((await page.request.post(approvalPath, { data: staleRequest })).status()).toBe(409)
    expect((await page.request.post(approvalPath, { data: currentGenericRequest })).status()).toBe(409)
    expect(await state()).toEqual(initial)
    await expectReceiptBindingUnchanged()
    const tasks = await page.request.get('/api/agent/application-tasks')
    expect(tasks.status()).toBe(200)
    expect((await tasks.json()).tasks).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'fixture-approval-task', jobId, sessionId, status: 'waiting_for_authorization' })]))
    const browserApprovalPosts: string[] = []
    const browserNonceGets: string[] = []
    const browserActionPosts: Array<{ body: unknown }> = []
    context.on('request', request => {
      const url = new URL(request.url())
      if (url.origin !== origin) return
      if (request.method() === 'POST' && url.pathname === approvalPath) browserApprovalPosts.push(url.pathname)
      if (request.method() === 'GET' && url.pathname === approvalPath) browserNonceGets.push(url.pathname)
      if (request.method() === 'POST' && url.pathname === actionsPath) browserActionPosts.push({ body: request.postDataJSON() })
    })
    await page.goto(`/?page=jobs&highlight=${jobId}`)
    await expect(page.getByRole('dialog')).toContainText('Fixture Approval Engineer')
    expect(await state()).toEqual(initial)
    expect(browserApprovalPosts).toEqual([])
    expect(browserNonceGets).toEqual([])
    await page.getByRole('link', { name: /Review in Agent|前往 Agent 审核/ }).click()
    await expect(page).toHaveURL(/page=agent/)
    await expect(page).toHaveURL(new RegExp(`sessionId=${sessionId}`))
    await page.getByRole('button', { name: /^(Tasks & results|任务与结果)/ }).click()
    const ledger = page.locator('[data-agent-approval-ledger="true"]')
    await expect(ledger).toBeVisible()
    // Opening the original session and its approval view must not authorize it.
    expect(await state()).toEqual(initial)
    await expectReceiptBindingUnchanged()
    expect(browserApprovalPosts).toEqual([])
    expect(browserNonceGets).toEqual([])
    const actionBody = {
      type: 'approval_response', approvalId, decision: 'rejected', expectedTurnId: turnId, expectedRevision: 1,
    }
    const actionRequest = page.waitForRequest(request => new URL(request.url()).pathname === actionsPath && request.method() === 'POST')
    const actionResponse = page.waitForResponse(response => new URL(response.url()).pathname === actionsPath && response.request().method() === 'POST')
    await ledger.getByRole('button', { name: /^(Reject|拒绝)$/ }).click()
    const [submitted, response] = await Promise.all([actionRequest, actionResponse])
    expect(submitted.postDataJSON()).toEqual(actionBody)
    expect(response.status()).toBe(202)
    expect(await response.json()).toEqual({ disposition: 'rejected', duplicate: false })
    expect(browserActionPosts).toEqual([{ body: actionBody }])
    expect(browserApprovalPosts).toEqual([])
    expect(browserNonceGets).toEqual([])
    expect(await state()).toEqual([{
      ...initialRow, approval_status: 'rejected', turn_revision: 2, item_status: 'completed',
      task_status: 'waiting_for_user', task_checkpoint: 'review_requested', resolved: 1, wakeups: 1,
      reservations: 0, submission_dispatches: 0, submission_rejections: 1,
    }])
    await expectReceiptBindingUnchanged()
    const lineage = await pool.query(`SELECT
      (SELECT COUNT(*)::int FROM "agent_events" WHERE "sessionId" = $1 AND "turnId" = $2
        AND "correlationId" = $3 AND "type" = 'approval.requested' AND "taskId" = 'fixture-approval-task') AS requested_for_task,
      (SELECT COUNT(*)::int FROM "agent_events" WHERE "sessionId" = $1 AND "turnId" = $2
        AND "correlationId" = $3 AND "type" = 'approval.resolved' AND "taskId" = 'fixture-approval-task') AS resolved_for_task`,
      [sessionId, turnId, approvalId])
    expect(lineage.rows).toEqual([{ requested_for_task: 1, resolved_for_task: 1 }])
    // A reload reconstructs the decision from persisted events rather than
    // relying on transient button feedback in the current React tree.
    await page.reload()
    await page.getByRole('button', { name: /^(Tasks & results|任务与结果)/ }).click()
    const reloadedLedger = page.locator('[data-agent-approval-ledger="true"]')
    await expect(reloadedLedger).toBeVisible()
    await expect(reloadedLedger.getByRole('button', { name: /^(Approve|批准|Reject|拒绝)$/ })).toHaveCount(0)
    await expect(reloadedLedger.getByText(/^(Rejected|已拒绝)$/)).toBeVisible()
    expect(browserActionPosts).toEqual([{ body: actionBody }])
    expect(browserApprovalPosts).toEqual([])
    expect(browserNonceGets).toEqual([])
    expect(await state()).toEqual([{
      ...initialRow, approval_status: 'rejected', turn_revision: 2, item_status: 'completed',
      task_status: 'waiting_for_user', task_checkpoint: 'review_requested', resolved: 1, wakeups: 1,
      reservations: 0, submission_dispatches: 0, submission_rejections: 1,
    }])
    expect(applicationMutations).toEqual([])
  } finally {
    await context.close()
    await other.close()
    await pool.end()
  }
})
