import { createInterface } from "node:readline"
import { Pool } from "pg"

export function ownerBuildFixtureInput(input) {
  if (!input || !["a", "b", "dispatch"].includes(input.mode) || Object.keys(input).sort().join(",") !== "mode,ownerId,probeGoal,sourceSessionId"
    || ![input.ownerId, input.probeGoal, input.sourceSessionId].every(value =>
      typeof value === "string" && value.length > 0 && value.length <= 160 && value.trim() === value)) {
    throw new Error("owner_build_fixture_input_invalid")
  }
  return input
}

export function restrictedOwnerBuildNominationPool(pgUrl, marker) {
  const pool = new Pool({ connectionString: pgUrl, application_name: "owner-build-nominator-" + process.pid, max: 1 })
  return {
    async connect() {
      const client = await pool.connect()
      const release = client.release.bind(client)
      try {
        if ((await client.query('SET ROLE "applymate_owner_history_build_nominator"')).command !== "SET") throw new Error()
        const role = await client.query("SELECT CURRENT_USER::text AS role")
        if (role.rowCount !== 1 || role.rows[0]?.role !== "applymate_owner_history_build_nominator") throw new Error()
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

export function ownerBuildFixtureControls(marker) {
  let phase = "idle", release
  const proceed = new Promise(resolve => { release = resolve })
  const commands = createInterface({ input: process.stdin, crlfDelay: Infinity })
  const stopped = new Promise(resolve => commands.once("close", () => { release(false); resolve() }))
  commands.on("line", line => {
    if (line === "arm-probe" && phase === "idle") {
      phase = "capture"
      marker("OWNER_BUILD_PROBE_ARMED")
    } else if (line === "resume-probe" && phase === "capture") {
      phase = "replay"
      release(true)
    } else if (line === "shutdown") commands.close()
    else {
      process.exitCode = 1
      commands.close()
    }
  })
  return { stopped, proceed, phase: () => phase, close: () => commands.close() }
}
