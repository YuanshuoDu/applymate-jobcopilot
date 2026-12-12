import { describe, expect, it } from "vitest"
import { TASK_GRAPH_TEMPLATES } from "./subagents/task-graph-templates.js"
import { taskGraphTemplateRoleView } from "./canonical-turn-task-graph-template-roles.js"

describe("active TaskGraph template role view", () => {
  it("freezes only valid role values from the active template map", () => {
    const roles = taskGraphTemplateRoleView({
      scout: { ...TASK_GRAPH_TEMPLATES.scout, role: "analyst", context: { privateRegistryContext: "PRIVATE_TEMPLATE_CONTEXT" } },
      analyst: TASK_GRAPH_TEMPLATES.analyst,
      invalidRole: { ...TASK_GRAPH_TEMPLATES.scout, role: "" },
    })

    expect(roles?.scout).toBe("analyst")
    expect(roles?.analyst).toBe("analyst")
    expect(roles).not.toHaveProperty("invalidRole")
    expect(Object.isFrozen(roles)).toBe(true)
    expect(Object.keys(roles ?? {})).toEqual(["scout", "analyst"])
    expect(JSON.stringify(roles)).not.toMatch(/privateRegistryContext|PRIVATE_TEMPLATE_CONTEXT|allowedActions/)
    expect(taskGraphTemplateRoleView(undefined)).toBeUndefined()
  })
})
