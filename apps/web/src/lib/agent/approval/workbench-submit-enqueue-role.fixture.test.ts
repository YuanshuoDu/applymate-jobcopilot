import { describe, expect, it } from "vitest"
import { provisionWorkbenchArtifactRole, readWorkbenchArtifactRoleTarget } from "./workbench-submit-enqueue-role.fixture"

const token = "abcdef012345"
const url = `postgresql://wb_acl_admin_${token}:fixture-password@127.0.0.1:54923/applymate_workbench_acl_${token}`

describe("Workbench material ACL database guard", () => {
  it("allows offline collection when the dedicated database is absent", () => {
    expect(readWorkbenchArtifactRoleTarget(undefined, undefined)).toBeNull()
  })

  it("only accepts explicit dedicated loopback coordinates", () => {
    expect(readWorkbenchArtifactRoleTarget(url, "1")).toMatchObject({
      database: `applymate_workbench_acl_${token}`, login: `wb_acl_admin_${token}`, port: 54923,
      role: `wb_acl_candidate_${token}`, schema: `wb_acl_material_${token}`,
    })
    expect(() => readWorkbenchArtifactRoleTarget(url, undefined)).toThrow("explicitly isolated")
    expect(() => readWorkbenchArtifactRoleTarget(undefined, "1")).toThrow("explicitly isolated")
  })

  it.each([
    url.replace("127.0.0.1", "localhost"), url.replace("127.0.0.1", "db.example.invalid"),
    url.replace(":54923", ""), url.replace("fixture-password", ""), url.replace("/applymate_workbench_acl_" + token, "/postgres"),
    url.replace("wb_acl_admin_" + token, "postgres"), url + "?schema=public", url + "#fragment", url.replace("postgresql:", "http:"),
  ])("rejects alternative endpoints, usernames or connection overrides", unsafe => {
    expect(() => readWorkbenchArtifactRoleTarget(unsafe, "1")).toThrow("explicitly isolated")
  })

  it("will not contact PostgreSQL with an unvalidated descriptor", async () => {
    const target = readWorkbenchArtifactRoleTarget(url, "1")!
    await expect(provisionWorkbenchArtifactRole({ ...target })).rejects.toThrow("explicitly isolated")
  })
})
