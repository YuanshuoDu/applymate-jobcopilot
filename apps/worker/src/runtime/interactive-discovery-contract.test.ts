import { describe, expect, it } from "vitest"
import { TASK_GRAPH_TEMPLATES } from "./subagents/task-graph-template-definitions.js"

import {
  failedInteractiveDiscoveryShortlist, INTERACTIVE_DISCOVERY_TEMPLATES, interactiveDiscoveryRootToolAllowed, parseInteractiveDiscoveryShortlist,
  rootTaskAllowedActions, rootToolNames, rootToolSurface, terminalInteractiveDiscoveryShortlist, validInteractiveDiscoveryShortlist, validTerminalInteractiveDiscoveryShortlist,
} from "./interactive-discovery-contract.js"

const completed = { schemaVersion: 1, status: "completed", items: [{ jobId: "job-1", score: 8, evidenceIds: ["read:job:job-1"] }], failures: [] }

describe("interactive discovery contract", () => {
  it("uses the canonical leaf Scout and Analyst templates", () => {
    expect(INTERACTIVE_DISCOVERY_TEMPLATES.scout).toBe(TASK_GRAPH_TEMPLATES.scout)
    expect(INTERACTIVE_DISCOVERY_TEMPLATES.analyst).toBe(TASK_GRAPH_TEMPLATES.analyst)
  })

  it("accepts only a bounded, ordered, evidence-bearing result", () => {
    expect(parseInteractiveDiscoveryShortlist(completed)).toEqual(completed)
    expect(validInteractiveDiscoveryShortlist(completed)).toBe(true)
    expect(parseInteractiveDiscoveryShortlist({ ...completed, rawOutput: "private" })).toBeUndefined()
    expect(parseInteractiveDiscoveryShortlist({ ...completed, items: [{ ...completed.items[0], evidenceIds: [] }] })).toBeUndefined()
  })

  it("restricts the root tools and preserves accepted items as partial on terminal failure", () => {
    expect(["agent.plan", "agent.wait", "agent.list", "list_subagents", "agent.ask_user", "agent.reconcile"].every(interactiveDiscoveryRootToolAllowed)).toBe(true)
    expect(interactiveDiscoveryRootToolAllowed("jobs.search")).toBe(false)
    const tools = [{ name: "agent.plan" }, { name: "agent.reconcile" }, { name: "jobs.search" }, { name: "selected.read" }, { name: "application.outcomes_summary" }]
    const nonPlanningTools = tools.filter(tool => tool.name !== "agent.reconcile")
    const general = rootToolNames(rootToolSurface(nonPlanningTools, false, false, tool => tool.name === "selected.read"))
    const discovery = rootToolNames(rootToolSurface(tools, false, true, tool => tool.name === "selected.read"))
    const selectedJob = rootToolNames(rootToolSurface(tools, true, false, tool => tool.name === "selected.read"))
    expect(general).toContain("application.outcomes_summary")
    expect(nonPlanningTools.map(tool => tool.name)).not.toContain("agent.reconcile")
    expect(discovery).toEqual(["agent.plan", "agent.reconcile"])
    expect(discovery).not.toContain("application.outcomes_summary")
    expect(selectedJob).toEqual(["selected.read"])
    expect(selectedJob).not.toContain("application.outcomes_summary")
    expect(terminalInteractiveDiscoveryShortlist("failed", completed)).toEqual({
      ...completed, status: "partial", failures: ["discovery_runtime_failed"],
    })
    expect(terminalInteractiveDiscoveryShortlist("waiting_for_dependency", completed)).toBeUndefined()
  })

  it("adds only enabled server-template actions to the persisted root delegation allowlist", () => {
    const rootTools = [{ name: "agent.plan" }, { name: "agent.wait" }]
    const templates = {
      scout: { allowedActions: ["jobs.search", "jobs.get"] },
      analyst: { allowedActions: ["jobs.get", "persona.retrieve"] },
    }
    expect(rootTaskAllowedActions(rootTools, templates, true)).toEqual([
      "agent.plan", "agent.wait", "jobs.search", "jobs.get", "persona.retrieve",
    ])
    expect(rootTaskAllowedActions(rootTools, templates, false)).toEqual(["agent.plan", "agent.wait"])
    expect(rootTaskAllowedActions(rootTools, undefined, true)).toEqual(["agent.plan", "agent.wait"])
  })

  it("creates explicit safe terminal failures without converting them to success", () => {
    const failed = failedInteractiveDiscoveryShortlist("discovery_runtime_unavailable")
    expect(validTerminalInteractiveDiscoveryShortlist(failed)).toBe(true)
    expect(validInteractiveDiscoveryShortlist(failed)).toBe(false)
    expect(parseInteractiveDiscoveryShortlist({ ...failed, items: [completed.items[0]] })).toBeUndefined()
  })

  it("accepts bounded role-specific task failure codes", () => {
    const failed = {
      schemaVersion: 1, status: "failed", items: [], failures: ["scout_task_failed", "analyst_task_incomplete"],
    }
    expect(parseInteractiveDiscoveryShortlist(failed)).toEqual(failed)
    expect(validTerminalInteractiveDiscoveryShortlist(failed)).toBe(true)
  })
})
