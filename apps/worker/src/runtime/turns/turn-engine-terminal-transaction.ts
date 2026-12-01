import type pg from "pg"
import { acquireSourceMaterialFence } from "../../db/source-material-fence.js"
import { revokeSessionTerminalAdmissionsForClient } from "../session-gate.js"

export async function withTurnTerminalTransaction<T>(
  pool: Pick<pg.Pool, "connect">,
  userId: string,
  options: Readonly<{ guarded: boolean; reviewedFillSourceFence: boolean }>,
  work: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query(options.guarded ? "BEGIN ISOLATION LEVEL READ COMMITTED" : "BEGIN")
    await client.query("SELECT set_config($1, $2, true)", ["app.user_id", userId])
    // Material writers take the source fence before entering Session scope.
    if (options.reviewedFillSourceFence) await acquireSourceMaterialFence(client, [userId])
    const value = await work(client)
    await client.query("COMMIT")
    return value
  } catch (error: unknown) {
    await client.query("ROLLBACK").catch(() => undefined)
    throw error
  } finally {
    revokeSessionTerminalAdmissionsForClient(client)
    client.release()
  }
}
