import { attributesOf, countLeaves } from "./conditions"
import type { PolicyFile, RoleDerivation } from "./types"

export interface Issue {
  message: string
  severity: "error" | "warning"
  /** SourceMap key of the DSL entity this issue belongs to */
  dslKey?: string
  /** a string to search for in JSON text */
  jsonNeedle?: string
  scope: "schema" | "data" | "tests"
}

const BUILTIN_RESOURCE_ATTRS = new Set(["key", "type", "tenant"])

export function validate(
  file: PolicyFile,
  opts: { skipEmptyConditionCheck?: boolean; declaredUsers?: Set<string> } = {},
): Issue[] {
  const issues: Issue[] = []
  const { schema, data, tests } = file
  const add = (scope: Issue["scope"], severity: Issue["severity"], message: string, dslKey?: string, jsonNeedle?: string) =>
    issues.push({ scope, severity, message, dslKey, jsonNeedle })

  const resources = new Map(schema.resources.map((r) => [r.key, r]))
  const roles = new Map(schema.roles.map((r) => [r.key, r]))
  const sets = new Map(schema.condition_sets.map((s) => [s.key, s]))
  const tenants = new Set(schema.tenants.map((t) => t.key))
  const instances = new Set(data.resource_instances.map((i) => `${i.resource}:${i.key}`))

  const dupes = (keys: string[], what: string, prefix: string, scope: Issue["scope"] = "schema") => {
    const seen = new Set<string>()
    for (const k of keys) {
      if (seen.has(k)) add(scope, "error", `Duplicate ${what} '${k}'`, `${prefix}:${k}`, k)
      seen.add(k)
    }
  }
  dupes(
    schema.resources.map((r) => r.key),
    "resource",
    "resource",
  )
  dupes(
    schema.roles.map((r) => r.key),
    "role",
    "role",
  )
  dupes(
    schema.condition_sets.map((s) => s.key),
    "condition set",
    "set",
  )
  dupes(
    data.users.map((u) => u.key),
    "user",
    "user",
    "data",
  )
  dupes(
    data.resource_instances.map((i) => `${i.resource}:${i.key}`),
    "resource instance",
    "instance",
    "data",
  )

  const validateDerivations = (ownerResKey: string, ownerRoleKey: string, derivations: RoleDerivation[], keyPrefix: string) => {
    const ownerRes = resources.get(ownerResKey)
    for (const d of derivations) {
      const dk = `${keyPrefix}/derive:${ownerRoleKey}<-${d.on_resource}#${d.role}`
      const src = resources.get(d.on_resource)
      if (!src) {
        add("schema", "error", `Derivation of '${ownerResKey}#${ownerRoleKey}' uses unknown resource '${d.on_resource}'`, dk, d.on_resource)
        continue
      }
      if (!src.roles?.[d.role]) add("schema", "error", `Resource '${d.on_resource}' has no role '${d.role}'`, dk, d.role)
      const rel = ownerRes?.relations?.[d.linked_by_relation]
      if (!rel) add("schema", "error", `Resource '${ownerResKey}' has no relation '${d.linked_by_relation}'`, dk, d.linked_by_relation)
      else if (rel !== d.on_resource)
        add(
          "schema",
          "error",
          `Relation '${ownerResKey}.${d.linked_by_relation}' links to '${rel}', not '${d.on_resource}'`,
          dk,
          d.linked_by_relation,
        )
    }
  }

  const resourceIndex = new Map(schema.resources.map((r, i) => [r.key, i]))
  for (const [idx, r] of schema.resources.entries()) {
    const rk = `resource:${r.key}`
    if (!Object.keys(r.actions).length) add("schema", "warning", `Resource '${r.key}' has no actions`, rk, r.key)
    for (const [rel, target] of Object.entries(r.relations ?? {})) {
      if (!resources.has(target))
        add("schema", "error", `Relation '${r.key}.${rel}' points to unknown resource '${target}'`, `${rk}/relation:${rel}`, rel)
      else {
        const targetIdx = resourceIndex.get(target)
        if (targetIdx !== undefined && target !== r.key && targetIdx > idx) {
          add(
            "schema",
            "warning",
            `Resource '${r.key}' relation '${rel}' targets '${target}', which appears later in 'resources' (order does not matter; output is auto-sorted into dependency order)`,
            `${rk}/relation:${rel}`,
            rel,
          )
        }
      }
    }
    for (const [roleKey, role] of Object.entries(r.roles ?? {})) {
      const key = `${rk}/role:${roleKey}`
      if (roles.has(roleKey))
        add("schema", "warning", `Resource role '${r.key}#${roleKey}' shares its name with a top-level role`, key, roleKey)
      for (const p of role.permissions) {
        if (p === "*") add("schema", "error", `Role '${r.key}#${roleKey}' cannot use '*' wildcard; inline roles must list bare action keys`, key, roleKey)
        else if (!(p in r.actions)) add("schema", "error", `Role '${r.key}#${roleKey}' grants unknown action '${p}'`, key, roleKey)
      }
      if (role.extends?.length)
        add("schema", "error", `Resource role '${r.key}#${roleKey}' cannot use 'extends'; list its permissions directly`, key, roleKey)
      validateDerivations(r.key, roleKey, role.granted_to?.users_with_role ?? [], rk)
    }
  }

  for (const role of schema.roles) {
    const key = `role:${role.key}`
    for (const p of role.permissions) {
      const [res, action] = p.split(":")
      const r = resources.get(res)
      if (!r) add("schema", "error", `Role '${role.key}' grants '${p}' on unknown resource '${res}'`, key, p)
      else if (action !== "*" && !(action in r.actions)) add("schema", "error", `Role '${role.key}' grants unknown action '${p}'`, key, p)
    }
    if (role.resource) {
      if (!resources.has(role.resource))
        add("schema", "error", `Top-level role '${role.key}' references unknown resource '${role.resource}'`, key, role.resource)
      else if (role.granted_to?.users_with_role?.length)
        validateDerivations(role.resource, role.key, role.granted_to.users_with_role, key)
    }
  }

  // Map unbound resource sets to resource types referenced by rules so attribute warnings still work
  const inferredResourceTypes = new Map<string, Set<string>>()
  for (const rule of schema.condition_set_rules) {
    const [resKey] = rule.permission.split(":")
    if (resKey && resources.has(resKey)) {
      const s = inferredResourceTypes.get(rule.resource_set) ?? new Set<string>()
      s.add(resKey)
      inferredResourceTypes.set(rule.resource_set, s)
    }
  }

  for (const s of schema.condition_sets) {
    const key = `set:${s.key}`
    const res = s.type === "resourceset" && s.resource_type ? resources.get(s.resource_type) : undefined
    if (s.type === "resourceset" && s.resource_type && !res)
      add("schema", "error", `Resource set '${s.key}' targets unknown resource '${s.resource_type}'`, key, s.key)
    if (!opts.skipEmptyConditionCheck && countLeaves(s.conditions) === 0)
      add("schema", "error", `Condition set '${s.key}' must contain at least one condition`, key, s.key)

    // Candidate resources for checking attribute declarations on resourcesets
    const candidateResources =
      s.type === "resourceset"
        ? res
          ? [res]
          : [...(inferredResourceTypes.get(s.key) ?? [])].map((rk) => resources.get(rk)!).filter(Boolean)
        : []

    for (const path of attributesOf(s.conditions)) {
      const [scope, attr] = path.split(".")
      if (scope === "resource" && s.type === "userset")
        add("schema", "error", `User set '${s.key}' cannot read '${path}'; user sets only see user attributes`, key, path)
      if (scope === "resource" && candidateResources.length > 0 && !BUILTIN_RESOURCE_ATTRS.has(attr)) {
        for (const cr of candidateResources) {
          if (!cr.attributes?.[attr]) add("schema", "warning", `Resource '${cr.key}' does not declare attribute '${attr}'`, key, path)
        }
      }
    }
  }

  schema.condition_set_rules.forEach((rule, i) => {
    const key = `rule:${i}`
    const us = sets.get(rule.user_set)
    if (!us) add("schema", "error", `Rule uses unknown user set '${rule.user_set}'`, key, rule.user_set)
    else if (us.type !== "userset") add("schema", "error", `'${rule.user_set}' is a resource set, not a user set`, key, rule.user_set)
    const rs = sets.get(rule.resource_set)
    const [res, action] = rule.permission.split(":")
    if (rs && rs.type !== "resourceset")
      add("schema", "error", `'${rule.resource_set}' is a user set, not a resource set`, key, rule.resource_set)
    if (!rs && !resources.has(rule.resource_set))
      add("schema", "error", `Rule targets unknown resource set or resource '${rule.resource_set}'`, key, rule.resource_set)
    const r = resources.get(res)
    if (!r) add("schema", "error", `Rule grants '${rule.permission}' on unknown resource '${res}'`, key, rule.permission)
    else if (action === "*")
      add("schema", "error", `Rule '${rule.permission}' cannot use '*' wildcard; specify explicit 'resource:action'`, key, rule.permission)
    else if (!(action in r.actions)) add("schema", "error", `Rule grants unknown action '${rule.permission}'`, key, rule.permission)
    if (rs?.type === "resourceset" && rs.resource_type && res && rs.resource_type !== res)
      add(
        "schema",
        "error",
        `Rule permission '${rule.permission}' does not match resource set '${rs.key}' type '${rs.resource_type}'`,
        key,
        rule.permission,
      )
    if (!rs && resources.has(rule.resource_set) && res && rule.resource_set !== res)
      add(
        "schema",
        "error",
        `Rule permission '${rule.permission}' does not match target resource '${rule.resource_set}'`,
        key,
        rule.permission,
      )
  })

  if (schema.resource_menus?.length) {
    const menuKeys = new Set(schema.resource_menus.map((m) => m.key))
    const seenMenuDevice = new Set<string>()
    for (const m of schema.resource_menus) {
      const pair = `${m.key}\u0000${m.device}`
      if (seenMenuDevice.has(pair))
        add("schema", "warning", `Duplicate menu '${m.key}' for device '${m.device}' (skipped on import)`, undefined, m.key)
      seenMenuDevice.add(pair)
      if (m.parent_key && !menuKeys.has(m.parent_key))
        add("schema", "warning", `Menu '${m.key}' references unknown parent_key '${m.parent_key}'`, undefined, m.parent_key)
      for (const rk of m.roles ?? []) {
        if (!roles.has(rk)) add("schema", "warning", `Menu '${m.key}' references unknown role '${rk}'`, undefined, rk)
      }
    }
  }

  for (const u of data.users) {
    for (const [i, a] of (u.roles ?? []).entries()) {
      const key = `assign:${u.key}:${i}`
      if (opts.declaredUsers && !opts.declaredUsers.has(u.key)) {
        add("data", "error", `Role assignment: user '${u.key}' is not declared in 'users'`, key, u.key)
      }
      if (a.resource_instance) {
        const [type] = a.resource_instance.split(":")
        const r = resources.get(type)
        if (!r) add("data", "error", `User '${u.key}': unknown resource in '${a.resource_instance}'`, key, a.resource_instance)
        else if (!r.roles?.[a.role]) add("data", "error", `User '${u.key}': resource '${type}' has no role '${a.role}'`, key, a.role)
        if (!instances.has(a.resource_instance))
          add("data", "warning", `User '${u.key}': instance '${a.resource_instance}' is not declared`, key, a.resource_instance)
      } else {
        if (!roles.has(a.role)) add("data", "error", `User '${u.key}': unknown top-level role '${a.role}'`, key, a.role)
        if (a.tenant && tenants.size && !tenants.has(a.tenant))
          add("data", "warning", `User '${u.key}': unknown tenant '${a.tenant}'`, key, a.tenant)
      }
    }
  }
  for (const i of data.resource_instances) {
    const key = `instance:${i.resource}:${i.key}`
    if (!resources.has(i.resource)) add("data", "error", `Instance '${i.resource}:${i.key}' uses unknown resource`, key, i.key)
    if (i.tenant && tenants.size && !tenants.has(i.tenant))
      add("data", "warning", `Instance '${i.resource}:${i.key}' uses unknown tenant '${i.tenant}'`, key, i.tenant)
  }
  data.relationship_tuples.forEach((t, i) => {
    const key = `tuple:${i}`
    const [st] = t.subject.split(":")
    const [ot] = t.object.split(":")
    const obj = resources.get(ot)
    if (!obj) return add("data", "error", `Relationship object '${t.object}' uses unknown resource`, key, t.object)
    const rel = obj.relations?.[t.relation]
    if (!rel) add("data", "error", `Resource '${ot}' has no relation '${t.relation}'`, key, t.relation)
    else if (rel !== st) add("data", "error", `Relation '${ot}.${t.relation}' expects a '${rel}' subject, got '${st}'`, key, t.subject)
  })

  tests.forEach((t, i) => {
    const key = `test:${i}`
    const [type] = t.resource.split(":")
    const r = resources.get(type)
    if (!r) add("tests", "error", `Test ${i + 1}: unknown resource '${type}'`, key, t.resource)
    else if (!(t.action in r.actions)) add("tests", "error", `Test ${i + 1}: resource '${type}' has no action '${t.action}'`, key, t.action)
    if (!data.users.some((u) => u.key === t.user)) add("tests", "warning", `Test ${i + 1}: user '${t.user}' is not declared`, key, t.user)
  })

  return issues
}
