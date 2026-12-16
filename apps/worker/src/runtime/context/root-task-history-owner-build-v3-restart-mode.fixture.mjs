import { createInterface } from "node:readline"
import { Pool } from "pg"
import {
  awaitOwnerBuildSourceRead, createOwnerBuildProbeIdentityBinding, createOwnerBuildReplaySourceReadBarrier,
} from "./root-task-history-owner-build-replay-source-barrier.fixture.mjs"

export function isNativeV3Witness(input) {
  return ["native-v3-a", "native-v3-b", "native-v3-c"].includes(input.mode)
}

function reportedCounts(turn) {
  if (!Array.isArray(turn?.nodes)) return ""
  return turn.nodes.map(node => {
    const report = node?.reportedOutput, key = report?.role === "scout" ? "candidateCount" : "findingCount"
    return node?.status === "completed" && report && report.role === node.taskKind && report.resultStatus === "completed"
      && Object.keys(report).sort().join(",") === [key, "resultStatus", "role"].sort().join(",")
      && Number.isSafeInteger(report[key]) && report[key] >= 0 ? report.role + ":" + report[key] : "invalid"
  }).sort().join(",")
}

export function ownerBuildCountHistory(frames, afterExit) {
  const frame = frames[0], turns = frame?.turns
  if (frames.length !== 1 || frame?.kind !== "root_task_history" || frame.historical !== true
    || frame.informationalOnly !== true || frame.advisoryOnly !== true || frame.notCurrentEvidence !== true
    || !Array.isArray(turns) || turns.length !== (afterExit ? 1 : 2)
    || !turns.some(turn => reportedCounts(turn) === "analyst:6,scout:0,scout:5")) throw new Error("owner_build_counts_unproved")
  if (afterExit) return
  const original = turns.find(turn => reportedCounts(turn) === "analyst:1")
  if (!original) throw new Error("owner_build_removable_count_unproved")
  return { ...frame, turns: [original] }
}

export function ownerBuildProbePlan(history) {
  const turns = history?.turns, nodes = turns?.[0]?.nodes
  const analysts = Array.isArray(nodes) ? nodes.filter(node => node?.taskKind === "analyst" && node.status === "completed") : []
  const lesson = analysts[0]?.lesson, passed = lesson?.passedCriteria
  const criterion = Array.isArray(passed) && passed.length === 1 ? passed[0] : undefined
  const check = criterion?.check
  if (history?.kind !== "root_task_history" || history.historical !== true || history.informationalOnly !== true
    || history.advisoryOnly !== true || history.notCurrentEvidence !== true || !Array.isArray(turns) || turns.length !== 1
    || !Array.isArray(nodes) || nodes.length !== 1 || analysts.length !== 1
    || lesson?.ordinalScope !== "source_graph_local" || lesson.advisoryOnly !== true || lesson.notCurrentEvidence !== true
    || lesson.nodeOrdinal !== 1 || !Array.isArray(lesson.criterionFailures) || lesson.criterionFailures.length !== 0
    || Object.keys(criterion ?? {}).sort().join(",") !== "check,criterionOrdinal,status"
    || criterion.criterionOrdinal !== 1 || criterion.status !== "passed"
    || Object.keys(check ?? {}).sort().join(",") !== "kind,minimum,role" || check.role !== "analyst"
    || check.kind !== "finding_count_gte" || check.minimum !== 1) throw new Error("owner_build_advisory_missing")
  return { expectedRevision: 0, nodes: [{
    key: "history-guided-analyst", templateId: "analyst", goal: "Create a fresh current assessment.",
    successCriteria: ["Produce a new finding from current task input."], dependsOn: [],
    verification: { schemaVersion: "agent-harness.v2.task-graph-verification.v1", role: "analyst",
      criteria: [{ id: "history-guided-fresh-finding-count", check: { kind: check.kind, minimum: check.minimum } }] },
  }] }
}

export function ownerBuildProbePlanAccepted(value) {
  const nodes = value?.nodes, node = Array.isArray(nodes) && nodes.length === 1 ? nodes[0] : undefined
  return value?.status === "accepted" && value.revision === 1
    && node?.key === "history-guided-analyst" && typeof node.taskId === "string" && node.taskId.length > 0
}
export function ownerBuildFixtureInput(input) {
  if (!input || !["a", "b", "dispatch", "native-v3-a", "native-v3-b", "native-v3-c"].includes(input.mode)) {
    throw new Error("owner_build_fixture_input_invalid")
  }
  const probe = ["native-v3-b", "native-v3-c"].includes(input.mode)
  const expected = ["mode", "ownerId", "probeGoal", "sourceSessionId"]
  if (input.mode === "native-v3-a") expected.push("historyJobId")
  if (input.mode === "native-v3-a" && Object.hasOwn(input, "retainedSessionId")) expected.push("retainedSessionId")
  if (probe) expected.push("probeSessionId", "probeJobId", "coldSessionId")
  if (input.mode === "native-v3-c") expected.push("probeTurnId", "probeRootTaskId", "probeTaskId", "probeWaitId")
  const scope = probe && input.historyScope
  const fields = scope ? [...expected, "historyScope"] : expected
  if (Object.keys(input).sort().join(",") !== fields.sort().join(",") || !expected.every(key => witnessText(input[key]))
    || (input.mode === "native-v3-c" && !scope) || input.retainedSessionId === input.sourceSessionId
    || (input.mode === "native-v3-a" && !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(input.historyJobId))
    || (probe
      && (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(input.probeJobId)
        || new Set([input.sourceSessionId, input.probeSessionId, input.coldSessionId]).size !== 3
        || (scope && !validHistoryScope(input, scope))))) {
    throw new Error("owner_build_fixture_input_invalid")
  }
  return input
}
function witnessText(value) { return typeof value === "string" && value.length > 0 && value.length <= 160 && value.trim() === value }
function validHistoryScope(input, scope) {
  if (Object.keys(scope).sort().join(",") !== "removed,retained" || scope.removed?.sessionId !== input.sourceSessionId
    || [input.sourceSessionId, input.probeSessionId, input.coldSessionId].includes(scope.retained?.sessionId)) return false
  return [scope.removed, scope.retained].every(source => source && Object.keys(source).sort().join(",") === "rootTaskId,sessionId,turnId"
    && Object.values(source).every(witnessText)) && scope.removed.turnId !== scope.retained.turnId
    && scope.removed.rootTaskId !== scope.retained.rootTaskId
}

export function restrictedOwnerBuildNominationPool(pgUrl, marker, nativeV3 = false, beforeScan) {
  const roleName = nativeV3 ? "applymate_owner_history_build_v3_nominator" : "applymate_owner_history_build_nominator"
  const pool = new Pool({ connectionString: pgUrl, application_name: "owner-build-nominator-" + process.pid, max: 1 })
  let first = true
  return {
    async connect() {
      const hold = !first && beforeScan
      first = false
      if (hold && !await hold()) throw new Error("owner_build_nomination_fixture_closed")
      const client = await pool.connect()
      const release = client.release.bind(client)
      try {
        if ((await client.query('SET ROLE "' + roleName + '"')).command !== "SET") throw new Error()
        const role = await client.query("SELECT CURRENT_USER::text AS role")
        if (role.rowCount !== 1 || role.rows[0]?.role !== roleName) throw new Error()
        marker("OWNER_BUILD_NOMINATOR_ATTESTED")
        client.release = error => {
          if (error) return release(error)
          void client.query("RESET ROLE").then(() => release(), () => release(true))
        }
        return client
      } catch {
        release(true)
        throw new Error("owner_build_nomination_role_unavailable")
      }
    },
    end: () => pool.end(),
  }
}

export function ownerBuildFixtureControls(marker, holdNomination = false, allowCold = false, holdPlanReplay = false, restarted = false, input) {
  let phase = "idle", release, releaseNomination, releasePlanReplay, waitingPlanReplay = false
  const probeIdentity = createOwnerBuildProbeIdentityBinding(marker)
  const replaySourceRead = createOwnerBuildReplaySourceReadBarrier(marker, {
    ownerId: input?.ownerId, probeSessionId: input?.probeSessionId, historyScope: input?.historyScope,
  })
  let waiting = holdNomination
  const proceed = new Promise(resolve => { release = resolve })
  const nomination = new Promise(resolve => { releaseNomination = resolve })
  const planReplay = new Promise(resolve => { releasePlanReplay = resolve })
  const commands = createInterface({ input: process.stdin, crlfDelay: Infinity })
  const stopped = new Promise(resolve => commands.once("close", () => {
    release(false)
    releaseNomination(false)
    releasePlanReplay(false)
    replaySourceRead.close()
    resolve()
  }))
  commands.on("line", line => {
    if (line === "arm-probe" && phase === "idle") {
      phase = restarted ? "replay" : "capture"
      marker("OWNER_BUILD_PROBE_ARMED")
    } else if (line === "resume-probe" && phase === "capture") {
      phase = "replay"
      release(true)
    } else if (line === "arm-cold" && allowCold && phase === "replay") {
      phase = "cold"
      marker("OWNER_BUILD_COLD_ARMED")
    } else if (line === "hold-replay-source-read" && phase === "capture" && holdPlanReplay) {
      if (!replaySourceRead.arm(probeIdentity.read())) { process.exitCode = 1; commands.close() }
    } else if (line === "release-replay-source-read") {
      if (!replaySourceRead.release()) { process.exitCode = 1; commands.close() }
    } else if (line.startsWith("bind-probe-identity ")) {
      if (!holdPlanReplay || !probeIdentity.bind(line, phase)) { process.exitCode = 1; commands.close() }
    } else if (line === "release-nomination" && waiting) {
      waiting = false
      releaseNomination(true)
    } else if (line === "resume-plan-replay" && holdPlanReplay && phase === "replay" && waitingPlanReplay) {
      waitingPlanReplay = false
      releasePlanReplay(true)
    } else if (line === "shutdown") commands.close()
    else {
      process.exitCode = 1
      commands.close()
    }
  })
  const beforeScan = holdNomination ? () => {
    if (waiting) marker("OWNER_BUILD_NOMINATION_HELD")
    return nomination
  } : undefined
  return { stopped, proceed, beforeScan, phase: () => phase,
    awaitPlanReplay: () => { waitingPlanReplay = holdPlanReplay; return holdPlanReplay ? planReplay : Promise.resolve(false) },
    waitAtReplaySourceRead: replaySourceRead.waitAtReplaySourceRead,
    recordReplaySourceRead: replaySourceRead.record, consumeReplaySourceReadProof: replaySourceRead.consume,
    probeIdentity: probeIdentity.read,
    close: () => commands.close() }
}

export function observeNativeV3ProbeModel(input, marker) {
  let observed = false
  return (phase, state, metadata, selected) => {
    if (observed || input.mode !== "native-v3-b" || phase !== "capture" || typeof selected !== "boolean"
      || state?.scope?.userId !== input.ownerId
      || metadata?.userId !== input.ownerId || metadata?.sessionId !== input.probeSessionId
      || ![metadata.turnId, metadata.taskId, metadata.stepId].every(id => typeof id === "string" && id.length > 0)) return
    observed = true
    marker(selected ? "OWNER_BUILD_PROBE_MODEL_SELECTED" : "OWNER_BUILD_PROBE_MODEL_NOT_SELECTED")
  }
}

export function observeOwnerBuildQueries(pool, input, phase, control) {
  const { sourceSessionId, ownerId, probeSessionId, historyScope } = input
  const nativeV3 = isNativeV3Witness(input)
  const calls = { coverage: false, source: false, replay: false, coldSource: false, removedSourceRechecked: false, retainedSourceRechecked: false }
  const sources = historyScope ? [historyScope.removed, historyScope.retained] : []
  const connect = pool.connect.bind(pool), wrapped = new WeakSet()
  function instrument(client) {
    if (wrapped.has(client)) return client
    wrapped.add(client)
    const query = client.query.bind(client)
    client.query = (statement, ...args) => {
      const sql = typeof statement === "string" ? statement : statement?.text
      const values = Array.isArray(args[0]) ? args[0] : statement?.values
      if (typeof sql === "string" && phase() !== "idle") {
        const sourceLock = nativeV3 && input.mode === "native-v3-b" && phase() === "replay"
          && sql.includes('FROM "agent_turns" AS turn') && sql.includes('JOIN "sub_agent_tasks" AS root')
          && sql.includes('WHERE turn."sessionId" = $1 AND turn."userId" = $2 AND turn."id" = $3 AND turn."rootTaskId" = $4')
          && sql.includes("FOR UPDATE OF turn, root")
        if (sourceLock) {
          return awaitOwnerBuildSourceRead(query, statement, args, calls, control)
        }
        const retainedLookup = sql.includes('AS "retainedSourceSessionId"')
        if (nativeV3 && phase() === "replay" && retainedLookup && values?.length === 6
          && values[2] === ownerId && values[3] === probeSessionId) {
          const locator = sources.find(source => values[0] === source.turnId && values[1] === source.rootTaskId)
          return query(statement, ...args).then(result => {
            const expectAbsent = !historyScope || (input.mode === "native-v3-c" && locator === historyScope.removed)
            if (result?.command !== "SELECT" || (historyScope && !locator)) calls.replay = true
            else if (expectAbsent && result.rowCount === 0 && result.rows.length === 0) calls.removedSourceRechecked = true
            else if (!expectAbsent && result.rowCount === 1 && result.rows[0]?.retainedSourceSessionId === locator?.sessionId) {
              if (locator === historyScope.retained) calls.retainedSourceRechecked = true
              else calls.removedSourceRechecked = true
            }
            else calls.replay = true
            return result
          })
        }
        const coverage = sql.includes('"agent_root_history_eligible_') || sql.includes('"agent_root_history_session_runs"')
        const source = retainedLookup || sql.includes('AS "boundTerminalEventId"') || sql.includes('event."sessionId" <> $1')
          || Boolean(values?.includes(sourceSessionId)) || sources.some(scope => values?.includes(scope.sessionId))
        if (phase() === "capture") {
          calls.coverage ||= sql.includes('"agent_root_history_eligible_coverage_certificates"') && (!nativeV3 || values?.includes(3))
          calls.source ||= source
        } else if (phase() === "cold") calls.coldSource ||= source
        else if (coverage || (source && !sources.some(scope => values?.includes(scope.sessionId)
          && (values?.includes(scope.turnId) || (values?.length === 2 && values[1] === ownerId))
          && !(input.mode === "native-v3-c" && scope === historyScope.removed)
          && !sql.includes(' AND item."type" = \'task_graph\'')))) calls.replay = true
      }
      return query(statement, ...args)
    }
    return client
  }
  pool.connect = callback => typeof callback === "function"
    ? connect((error, client, release) => callback(error, client ? instrument(client) : client, release))
    : connect().then(instrument)
  return calls
}
