import { createInterface } from "node:readline"
import { Pool } from "pg"

export function isNativeV3Witness(input) {
  return input.mode === "native-v3-a" || input.mode === "native-v3-b"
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
  if (!input || !["a", "b", "dispatch", "native-v3-a", "native-v3-b"].includes(input.mode)) {
    throw new Error("owner_build_fixture_input_invalid")
  }
  const expected = ["mode", "ownerId", "probeGoal", "sourceSessionId"]
  if (input.mode === "native-v3-a") expected.push("historyJobId")
  if (input.mode === "native-v3-b") expected.push("probeSessionId", "probeJobId", "coldSessionId")
  if (Object.keys(input).sort().join(",") !== expected.sort().join(",")
    || !expected.every(key => {
      const value = input[key]
      return typeof value === "string" && value.length > 0 && value.length <= 160 && value.trim() === value
    })
    || (input.mode === "native-v3-a" && !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(input.historyJobId))
    || (input.mode === "native-v3-b"
      && (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(input.probeJobId)
        || new Set([input.sourceSessionId, input.probeSessionId, input.coldSessionId]).size !== 3))) {
    throw new Error("owner_build_fixture_input_invalid")
  }
  return input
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

export function ownerBuildFixtureControls(marker, holdNomination = false, allowCold = false, holdPlanReplay = false) {
  let phase = "idle", release, releaseNomination, releasePlanReplay, waitingPlanReplay = false
  let waiting = holdNomination
  const proceed = new Promise(resolve => { release = resolve })
  const nomination = new Promise(resolve => { releaseNomination = resolve })
  const planReplay = new Promise(resolve => { releasePlanReplay = resolve })
  const commands = createInterface({ input: process.stdin, crlfDelay: Infinity })
  const stopped = new Promise(resolve => commands.once("close", () => {
    release(false)
    releaseNomination(false)
    releasePlanReplay(false)
    resolve()
  }))
  commands.on("line", line => {
    if (line === "arm-probe" && phase === "idle") {
      phase = "capture"
      marker("OWNER_BUILD_PROBE_ARMED")
    } else if (line === "resume-probe" && phase === "capture") {
      phase = "replay"
      release(true)
    } else if (line === "arm-cold" && allowCold && phase === "replay") {
      phase = "cold"
      marker("OWNER_BUILD_COLD_ARMED")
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

export function observeOwnerBuildQueries(pool, input, phase) {
  const { sourceSessionId, ownerId, probeSessionId } = input
  const nativeV3 = isNativeV3Witness(input)
  const calls = { coverage: false, source: false, replay: false, coldSource: false, deletedSourceRechecked: false }
  const connect = pool.connect.bind(pool), wrapped = new WeakSet()
  function instrument(client) {
    if (wrapped.has(client)) return client
    wrapped.add(client)
    const query = client.query.bind(client)
    client.query = (statement, ...args) => {
      const sql = typeof statement === "string" ? statement : statement?.text
      const values = Array.isArray(args[0]) ? args[0] : statement?.values
      if (typeof sql === "string" && phase() !== "idle") {
        const retainedLookup = sql.includes('AS "retainedSourceSessionId"')
        if (input.mode === "native-v3-b" && phase() === "replay" && retainedLookup && values?.length === 6
          && values[2] === ownerId && values[3] === probeSessionId) {
          return query(statement, ...args).then(result => {
            if (result?.command === "SELECT" && result.rowCount === 0 && result.rows.length === 0) calls.deletedSourceRechecked = true
            else calls.replay = true
            return result
          })
        }
        const coverage = sql.includes('"agent_root_history_eligible_') || sql.includes('"agent_root_history_session_runs"')
        const source = retainedLookup || sql.includes('AS "boundTerminalEventId"') || sql.includes('event."sessionId" <> $1')
          || Boolean(values?.includes(sourceSessionId))
        if (phase() === "capture") {
          calls.coverage ||= sql.includes('"agent_root_history_eligible_coverage_certificates"') && (!nativeV3 || values?.includes(3))
          calls.source ||= source
        } else if (phase() === "cold") calls.coldSource ||= source
        else if (coverage || source) calls.replay = true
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
