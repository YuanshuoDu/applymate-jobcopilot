import type { TaskGraphTaskTemplate } from "./subagents/task-graph-command-port.js"

/** Keeps only server-owned active template roles for advisory current-context checks. */
export function taskGraphTemplateRoleView(
  templates: Readonly<Record<string, TaskGraphTaskTemplate>> | undefined,
): Readonly<Record<string, string>> | undefined {
  try {
    if (!templates || typeof templates !== "object" || Array.isArray(templates)) return undefined
    const prototype = Object.getPrototypeOf(templates)
    if (prototype !== Object.prototype && prototype !== null) return undefined
    const roles = Object.create(null) as Record<string, string>
    for (const key of Reflect.ownKeys(templates)) {
      if (typeof key !== "string") return undefined
      const templateDescriptor = Object.getOwnPropertyDescriptor(templates, key)
      if (!templateDescriptor?.enumerable || !Object.hasOwn(templateDescriptor, "value")) continue
      const template = templateDescriptor.value
      if (!template || typeof template !== "object" || Array.isArray(template)) continue
      const roleDescriptor = Object.getOwnPropertyDescriptor(template, "role")
      if (!roleDescriptor?.enumerable || !Object.hasOwn(roleDescriptor, "value")) continue
      const role = roleDescriptor.value
      if (!key || key.trim() !== key || key.length > 128 || typeof role !== "string"
        || !role || role.trim() !== role || role.length > 128) continue
      roles[key] = role
    }
    return Object.freeze(roles)
  } catch { return undefined }
}
