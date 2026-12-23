import {
  fromNativeConditions,
  NATIVE_OPERATOR_SET,
  NUMERIC_LITERAL_OPERATORS,
  REF_NATIVE_OPERATORS,
  toNativeConditions,
} from "./conditions"
import {
  ATTRIBUTE_TYPES,
  emptyData,
  emptySchema,
  type ActionDef,
  type AttributeDef,
  type AttributeType,
  type ConditionSet,
  type ConditionSetRule,
  type DerivedRoleBlock,
  type Diagnostic,
  type MenuDevice,
  type NativeConditions,
  type NativeOperator,
  type PolicyFile,
  type ProjectDetail,
  type RelationshipTuple,
  type Resource,
  type ResourceInstance,
  type ResourceMenu,
  type ResourceRole,
  type Role,
  type RoleAssignment,
  type RoleDerivation,
  type User,
} from "./types"
import type { Issue } from "./validate"

export class JsonPolicyError extends Error {
  from: number
  to: number
  constructor(message: string, from = 0, to = 0) {
    super(message)
    this.from = from
    this.to = to
  }
}

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v)
const isNonEmptyStr = (v: unknown): v is string => typeof v === "string" && v.length > 0
const isOptNullableStr = (v: unknown): boolean => v === undefined || v === null || typeof v === "string"
const ATTR_TYPE_SET = new Set<string>(ATTRIBUTE_TYPES)
const MENU_DEVICES = new Set<string>(["WEBSITE", "MOBILE", "TABLET"])
const ATTR_PATH_RE = /^(user|resource)\.[A-Za-z0-9_.-]+$/

const TOP_LEVEL_KEYS = new Set([
  "tenants",
  "resources",
  "roles",
  "condition_sets",
  "condition_set_rules",
  "resource_menus",
  "project_detail",
  "resource_instances",
  "users",
  "role_assignments",
  "relationship_tuples",
  "tests",
])
const TENANT_KEYS = new Set(["key", "name"])
const TEST_KEYS = new Set(["user", "action", "resource", "tenant", "expected", "context"])
const RESOURCE_KEYS = new Set(["key", "name", "description", "group", "urn", "actions", "attributes", "roles", "relations"])
const ACTION_KEYS = new Set(["key", "name", "description", "attributes"])
const ATTRIBUTE_KEYS = new Set(["key", "description", "type"])
const ROLE_KEYS = new Set(["key", "name", "description", "permissions", "resource", "grantedTo"])
const DERIVED_BLOCK_KEYS = new Set(["when", "usersWithRole"])
const DERIVED_WHEN_KEYS = new Set(["noDirectRolesOnObject"])
const DERIVED_ITEM_KEYS = new Set(["role", "onResource", "linkedByRelation"])
const RELATION_KEYS = new Set(["resource", "name"])
const CONDITION_SET_KEYS = new Set(["key", "name", "description", "type", "conditions"])
const CONDITIONS_KEYS = new Set(["all_of", "any_of"])
const LEAF_CONDITION_KEYS = new Set(["left", "operator", "right"])
const CONDITION_RULE_KEYS = new Set(["key", "userSet", "permission", "resourceSet"])
const MENU_KEYS = new Set(["key", "name", "description", "parentKey", "viewOrder", "device", "roles", "path", "icon"])
const PROJECT_DETAIL_KEYS = new Set(["appVersion", "versionDescription", "icon", "color", "path", "userManual"])
const INSTANCE_KEYS = new Set(["key", "tenant", "resource", "attributes"])
const USER_KEYS = new Set(["key", "email", "firstName", "lastName", "tenantId", "attributes"])
const ASSIGNMENT_KEYS = new Set(["user", "role", "tenant", "resourceInstance"])
const TUPLE_KEYS = new Set(["subject", "relation", "object", "tenant"])

const CAMEL_HINTS: Record<string, string> = {
  granted_to: "grantedTo",
  users_with_role: "usersWithRole",
  no_direct_roles_on_object: "noDirectRolesOnObject",
  on_resource: "onResource",
  linked_by_relation: "linkedByRelation",
  user_set: "userSet",
  resource_set: "resourceSet",
  parent_key: "parentKey",
  view_order: "viewOrder",
  app_version: "appVersion",
  version_description: "versionDescription",
  user_manual: "userManual",
  first_name: "firstName",
  last_name: "lastName",
  tenant_id: "tenantId",
  resource_instance: "resourceInstance",
  subject_resource: "resource",
}

function syntaxErrorOffset(src: string, msg: string): number {
  const pos = /position (\d+)/.exec(msg)
  if (pos) return Number(pos[1])
  const lc = /line (\d+) column (\d+)/.exec(msg)
  if (lc) {
    const lines = src.split("\n")
    let off = 0
    for (let i = 0; i < Number(lc[1]) - 1; i++) off += lines[i].length + 1
    return off + Number(lc[2]) - 1
  }
  return src.length
}

/** Best-effort location of a key inside JSON text, for diagnostics. */
export function locateInJson(src: string, needle: string, after = 0): { from: number; to: number } | undefined {
  const quoted = JSON.stringify(needle)
  const i = src.indexOf(quoted, Math.max(after, 0))
  return i < 0 ? undefined : { from: i, to: i + quoted.length }
}

function locateNear(src: string, contextNeedle: string | undefined, targetNeedle: string): { from: number; to: number } {
  const anchor = contextNeedle ? locateInJson(src, contextNeedle) : undefined
  const hit = locateInJson(src, targetNeedle, anchor?.from ?? 0) ?? locateInJson(src, targetNeedle) ?? anchor
  return hit ?? { from: 0, to: 0 }
}

/* ------------------------------------------------- strict schema validator */

export interface JsonValidationResult {
  issues: Issue[]
  diagnostics: Diagnostic[]
}

/**
 * Validates raw parsed JSON against the policy JSON format:
 * unknown fields are rejected, top-level keys and `conditions` (`all_of`/`any_of`)
 * use snake_case, and nested objects use camelCase.
 */
export function validateJsonSchema(raw: unknown, src: string): JsonValidationResult {
  const issues: Issue[] = []
  const diagnostics: Diagnostic[] = []

  const report = (
    scope: Issue["scope"],
    severity: "error" | "warning",
    message: string,
    needle: string,
    contextNeedle?: string,
  ) => {
    issues.push({ scope, severity, message, jsonNeedle: needle })
    const span = locateNear(src, contextNeedle, needle)
    diagnostics.push({ message, severity, from: span.from, to: span.to })
  }

  const checkUnknownKeys = (
    obj: Obj,
    allowed: Set<string>,
    label: string,
    scope: Issue["scope"],
    anchor: string,
    skip?: Set<string>,
  ) => {
    for (const k of Object.keys(obj)) {
      if (allowed.has(k) || skip?.has(k)) continue
      const hint = CAMEL_HINTS[k]
      const suffix = hint ? `; nested fields must be camelCase (use '${hint}')` : " (unknown fields fail hard on import)"
      report(scope, "error", `${label}: unknown field '${k}'${suffix}`, k, anchor)
    }
  }

  if (!isObj(raw)) {
    report("schema", "error", "Policy JSON must be an object", "")
    return { issues, diagnostics }
  }

  // Reject unknown top-level keys (only schema keys + playground `tenants`/`tests` are allowed)
  for (const k of Object.keys(raw)) {
    if (TOP_LEVEL_KEYS.has(k)) continue
    if (k === "schema") {
      report(
        "schema",
        "error",
        "Legacy 'schema' wrapper is not supported; place resources, roles, condition_sets, and condition_set_rules at the top level",
        "schema",
      )
    } else if (k === "data") {
      report(
        "data",
        "error",
        "Legacy 'data' wrapper is not supported; place resource_instances, users, role_assignments, and relationship_tuples at the top level",
        "data",
      )
    } else {
      report("schema", "error", `Unknown top-level field '${k}' (unrecognized fields fail hard on import)`, k)
    }
  }
  if ("tenants" in raw && raw.tenants !== undefined && raw.tenants !== null) {
    if (!Array.isArray(raw.tenants)) {
      report("schema", "error", "'tenants' must be an array", "tenants")
    } else {
      raw.tenants.forEach((t, i) => {
        if (!isObj(t)) {
          report("schema", "error", `tenants[${i}] must be an object`, "tenants")
          return
        }
        const ctx = isNonEmptyStr(t.key) ? t.key : "tenants"
        checkUnknownKeys(t, TENANT_KEYS, `Tenant '${ctx}'`, "schema", ctx)
        if (!isNonEmptyStr(t.key)) report("schema", "error", `tenants[${i}] requires string 'key'`, "tenants")
        if (!isOptNullableStr(t.name)) report("schema", "error", `Tenant '${ctx}': 'name' must be a string or null`, "name", ctx)
      })
    }
  }
  if ("tests" in raw && raw.tests !== undefined && raw.tests !== null) {
    if (!Array.isArray(raw.tests)) {
      report("tests", "error", "'tests' must be an array", "tests")
    } else {
      raw.tests.forEach((t, i) => {
        if (!isObj(t)) {
          report("tests", "error", `tests[${i}] must be an object`, "tests")
          return
        }
        const ctx = isNonEmptyStr(t.resource) ? t.resource : "tests"
        checkUnknownKeys(t, TEST_KEYS, `Test ${i + 1}`, "tests", ctx)
        for (const f of ["user", "action", "resource"] as const) {
          if (!isNonEmptyStr(t[f])) report("tests", "error", `Test ${i + 1} requires string '${f}'`, f, ctx)
        }
        if (typeof t.expected !== "boolean") report("tests", "error", `Test ${i + 1} requires boolean 'expected'`, "expected", ctx)
        if (!isOptNullableStr(t.tenant)) report("tests", "error", `Test ${i + 1}: 'tenant' must be a string or null`, "tenant", ctx)
        if ("context" in t && t.context !== undefined && t.context !== null && !isObj(t.context))
          report("tests", "error", `Test ${i + 1}: 'context' must be an object or null`, "context", ctx)
      })
    }
  }

  const validateDerivedRoleBlock = (block: unknown, label: string, anchor: string) => {
    if (!isObj(block)) {
      report("schema", "error", `${label}: 'grantedTo' must be an object or null`, "grantedTo", anchor)
      return
    }
    checkUnknownKeys(block, DERIVED_BLOCK_KEYS, `${label} grantedTo`, "schema", anchor)
    if ("when" in block && block.when !== undefined && block.when !== null) {
      if (!isObj(block.when)) {
        report("schema", "error", `${label}: 'grantedTo.when' must be an object or null`, "when", anchor)
      } else {
        checkUnknownKeys(block.when, DERIVED_WHEN_KEYS, `${label} grantedTo.when`, "schema", anchor)
        if (
          "noDirectRolesOnObject" in block.when &&
          block.when.noDirectRolesOnObject !== undefined &&
          block.when.noDirectRolesOnObject !== null &&
          typeof block.when.noDirectRolesOnObject !== "boolean"
        ) {
          report("schema", "error", `${label}: 'noDirectRolesOnObject' must be a boolean`, "noDirectRolesOnObject", anchor)
        }
      }
    }
    if ("usersWithRole" in block && block.usersWithRole !== undefined && block.usersWithRole !== null) {
      if (!Array.isArray(block.usersWithRole)) {
        report("schema", "error", `${label}: 'usersWithRole' must be an array`, "usersWithRole", anchor)
      } else {
        block.usersWithRole.forEach((d, idx) => {
          if (!isObj(d)) {
            report("schema", "error", `${label}: usersWithRole[${idx}] must be an object`, "usersWithRole", anchor)
            return
          }
          checkUnknownKeys(d, DERIVED_ITEM_KEYS, `${label} usersWithRole[${idx}]`, "schema", anchor)
          for (const field of ["role", "onResource", "linkedByRelation"] as const) {
            if (!isNonEmptyStr(d[field]))
              report("schema", "error", `${label}: usersWithRole[${idx}] requires string '${field}'`, field, anchor)
          }
        })
      }
    }
  }

  const validateRoleExport = (r: unknown, label: string, kind: "top" | "inline", anchor: string, mapKey?: string) => {
    if (!isObj(r)) {
      report("schema", "error", `${label} must be an object`, anchor)
      return
    }
    const roleKey = isNonEmptyStr(r.key) ? r.key : undefined
    const ctx = roleKey ?? anchor
    if (kind === "top" && !roleKey) {
      report("schema", "error", `${label} requires string 'key'`, anchor)
    } else if (kind === "inline" && "key" in r && r.key !== undefined) {
      if (!isNonEmptyStr(r.key)) report("schema", "error", `${label}: 'key' must be a non-empty string`, "key", anchor)
      else if (mapKey && r.key.toLowerCase() !== mapKey.toLowerCase())
        report("schema", "warning", `${label}: role key '${r.key}' does not match map key '${mapKey}'`, r.key, anchor)
    }

    if ("extends" in r && r.extends !== undefined) {
      const msg =
        kind === "top"
          ? `Top-level role '${roleKey ?? mapKey ?? "?"}' cannot extend other roles; list its permissions directly`
          : `Resource role '${anchor}#${roleKey ?? mapKey ?? "?"}' cannot use 'extends'; list its permissions directly`
      report("schema", "error", msg, "extends", ctx)
    }

    checkUnknownKeys(r, ROLE_KEYS, label, "schema", ctx, new Set(["extends"]))

    if (!isOptNullableStr(r.name)) report("schema", "error", `${label}: 'name' must be a string or null`, "name", ctx)
    if (!isOptNullableStr(r.description))
      report("schema", "error", `${label}: 'description' must be a string or null`, "description", ctx)
    if (!isOptNullableStr(r.resource)) report("schema", "error", `${label}: 'resource' must be a string or null`, "resource", ctx)

    if (!Array.isArray(r.permissions) || !r.permissions.every((p) => typeof p === "string")) {
      report("schema", "error", `${label} requires 'permissions' as an array of strings`, "permissions", ctx)
    } else if (kind === "inline") {
      for (const p of r.permissions) {
        if (p === "*")
          report("schema", "error", `${label} cannot use '*' wildcard; inline roles must list bare action keys`, "*", ctx)
      }
    }

    if ("grantedTo" in r && r.grantedTo !== undefined && r.grantedTo !== null) validateDerivedRoleBlock(r.grantedTo, label, ctx)
  }

  // resources
  const resourceIndex = new Map<string, number>()
  const resourceRelations: { resKey: string; index: number; relKey: string; target: string }[] = []
  if ("resources" in raw && raw.resources !== undefined && raw.resources !== null) {
    if (!Array.isArray(raw.resources)) {
      report("schema", "error", "'resources' must be an array", "resources")
    } else {
      raw.resources.forEach((r, i) => {
        if (!isObj(r)) {
          report("schema", "error", `resources[${i}] must be an object`, "resources")
          return
        }
        const key = isNonEmptyStr(r.key) ? r.key : undefined
        const label = `Resource '${key ?? `#${i}`}'`
        if (!key) report("schema", "error", `resources[${i}] requires string 'key'`, "resources")
        else if (!resourceIndex.has(key)) resourceIndex.set(key, i)

        const ctx = key ?? "resources"
        checkUnknownKeys(r, RESOURCE_KEYS, label, "schema", ctx)

        if (!isOptNullableStr(r.name)) report("schema", "error", `${label}: 'name' must be a string or null`, "name", ctx)
        if (!isOptNullableStr(r.description))
          report("schema", "error", `${label}: 'description' must be a string or null`, "description", ctx)
        if ("group" in r && r.group !== undefined && r.group !== null && typeof r.group !== "boolean")
          report("schema", "error", `${label}: 'group' must be a boolean`, "group", ctx)
        if (!isOptNullableStr(r.urn)) report("schema", "error", `${label}: 'urn' must be a string or null`, "urn", ctx)

        if ("actions" in r && r.actions !== undefined && r.actions !== null) {
          if (!isObj(r.actions)) {
            report(
              "schema",
              "error",
              `${label}: 'actions' must be an object map (action key -> action object), not an array`,
              "actions",
              ctx,
            )
          } else {
            for (const [ak, av] of Object.entries(r.actions)) {
              if (!isObj(av)) {
                report("schema", "error", `${label}: action '${ak}' must be an object`, ak, ctx)
                continue
              }
              checkUnknownKeys(av, ACTION_KEYS, `${label} action '${ak}'`, "schema", ak)
              if (!isOptNullableStr(av.key)) report("schema", "error", `${label}: action '${ak}.key' must be a string or null`, ak, ctx)
              if (!isOptNullableStr(av.name)) report("schema", "error", `${label}: action '${ak}.name' must be a string or null`, ak, ctx)
              if (!isOptNullableStr(av.description))
                report("schema", "error", `${label}: action '${ak}.description' must be a string or null`, ak, ctx)
              if ("attributes" in av && av.attributes !== undefined && av.attributes !== null && !isObj(av.attributes))
                report("schema", "error", `${label}: action '${ak}.attributes' must be an object or null`, ak, ctx)
            }
          }
        }

        if ("attributes" in r && r.attributes !== undefined && r.attributes !== null) {
          if (!isObj(r.attributes)) {
            report("schema", "error", `${label}: 'attributes' must be an object`, "attributes", ctx)
          } else {
            for (const [ak, av] of Object.entries(r.attributes)) {
              if (!isObj(av)) {
                report("schema", "error", `${label}: attribute '${ak}' must be an object`, ak, ctx)
                continue
              }
              checkUnknownKeys(av, ATTRIBUTE_KEYS, `${label} attribute '${ak}'`, "schema", ak)
              if (typeof av.type !== "string" || !ATTR_TYPE_SET.has(av.type)) {
                report(
                  "schema",
                  "error",
                  `${label}: attribute '${ak}' has invalid type '${String(av.type)}'. Expected one of: ${ATTRIBUTE_TYPES.join(", ")}`,
                  typeof av.type === "string" ? av.type : ak,
                  ctx,
                )
              }
              if (!isOptNullableStr(av.key)) report("schema", "error", `${label}: attribute '${ak}.key' must be a string or null`, ak, ctx)
              if (!isOptNullableStr(av.description))
                report("schema", "error", `${label}: attribute '${ak}.description' must be a string or null`, ak, ctx)
            }
          }
        }

        if ("relations" in r && r.relations !== undefined && r.relations !== null) {
          if (!isObj(r.relations)) {
            report("schema", "error", `${label}: 'relations' must be an object`, "relations", ctx)
          } else {
            for (const [relKey, relVal] of Object.entries(r.relations)) {
              if (!isObj(relVal)) {
                report(
                  "schema",
                  "error",
                  `${label}: relation '${relKey}' must be an object { "resource": "<target>" }, not a string`,
                  relKey,
                  ctx,
                )
                continue
              }
              checkUnknownKeys(relVal, RELATION_KEYS, `${label} relation '${relKey}'`, "schema", relKey)
              if (!isNonEmptyStr(relVal.resource)) {
                const hint = "subject_resource" in relVal ? " (use 'resource', not 'subject_resource')" : ""
                report("schema", "error", `${label}: relation '${relKey}' requires string 'resource'${hint}`, relKey, ctx)
              } else if (key) {
                resourceRelations.push({ resKey: key, index: i, relKey, target: relVal.resource })
              }
              if (!isOptNullableStr(relVal.name))
                report("schema", "error", `${label}: relation '${relKey}.name' must be a string or null`, relKey, ctx)
            }
          }
        }

        if ("roles" in r && r.roles !== undefined && r.roles !== null) {
          if (!isObj(r.roles)) {
            report("schema", "error", `${label}: inline 'roles' must be an object map, not an array`, "roles", ctx)
          } else {
            for (const [rk, rv] of Object.entries(r.roles)) {
              validateRoleExport(rv, `${label} inline role '${rk}'`, "inline", rk, rk)
            }
          }
        }
      })

      // ordering check: target resources of relations must be declared earlier in `resources`
      for (const { resKey, index, relKey, target } of resourceRelations) {
        const targetIdx = resourceIndex.get(target)
        if (targetIdx !== undefined && target !== resKey && targetIdx > index) {
          report(
            "schema",
            "warning",
            `Resource '${resKey}' relation '${relKey}' targets '${target}', which appears later in 'resources' (order does not matter; output is auto-sorted into dependency order)`,
            relKey,
            resKey,
          )
        }
      }
    }
  }

  // top-level roles
  if ("roles" in raw && raw.roles !== undefined && raw.roles !== null) {
    if (!Array.isArray(raw.roles)) {
      report("schema", "error", "Top-level 'roles' must be an array", "roles")
    } else {
      raw.roles.forEach((r, i) => {
        const key = isObj(r) && isNonEmptyStr(r.key) ? r.key : undefined
        validateRoleExport(r, `Top-level role '${key ?? `#${i}`}'`, "top", key ?? "roles")
      })
    }
  }

  // condition_sets
  const validateLeafCondition = (leaf: unknown, setKey: string, setType: string, idxLabel: string): boolean => {
    if (!isObj(leaf)) {
      report("schema", "error", `Condition set '${setKey}': ${idxLabel} must be an object { left, operator, right }`, setKey)
      return false
    }
    if ("allOf" in leaf || "anyOf" in leaf || "all_of" in leaf || "any_of" in leaf) {
      report("schema", "error", `Condition set '${setKey}': ${idxLabel} cannot nest groups more than 2 levels`, setKey)
      return false
    }
    let ok = true
    const hasNative = "left" in leaf || "operator" in leaf || "right" in leaf
    if (!hasNative) {
      report(
        "schema",
        "error",
        `Condition set '${setKey}': ${idxLabel} must use native { left, operator, right } format (Permit attribute-map conditions are not supported)`,
        Object.keys(leaf)[0] ?? setKey,
        setKey,
      )
      return false
    }
    checkUnknownKeys(leaf, LEAF_CONDITION_KEYS, `Condition set '${setKey}' ${idxLabel}`, "schema", setKey)
    if (!isNonEmptyStr(leaf.left)) {
      report("schema", "error", `Condition set '${setKey}': ${idxLabel} requires string 'left'`, "left", setKey)
      ok = false
    } else {
      if (!ATTR_PATH_RE.test(leaf.left)) {
        report(
          "schema",
          "error",
          `Condition set '${setKey}': ${idxLabel} 'left' ('${leaf.left}') must be a user.* or resource.* attribute path`,
          leaf.left,
          setKey,
        )
        ok = false
      } else if (setType === "userset" && leaf.left.startsWith("resource.")) {
        report(
          "schema",
          "error",
          `User set '${setKey}' cannot read '${leaf.left}'; user sets only see user attributes`,
          leaf.left,
          setKey,
        )
        ok = false
      }
    }
    const op = typeof leaf.operator === "string" ? leaf.operator : undefined
    if (!op || !NATIVE_OPERATOR_SET.has(op)) {
      report(
        "schema",
        "error",
        `Condition set '${setKey}': ${idxLabel} has invalid operator '${String(leaf.operator)}'`,
        op ?? "operator",
        setKey,
      )
      ok = false
    }
    if (typeof leaf.right !== "string") {
      report(
        "schema",
        "error",
        `Condition set '${setKey}': ${idxLabel} requires string 'right' (literals must be strings, e.g. "true", "5")`,
        "right",
        setKey,
      )
      ok = false
    } else if (op && NATIVE_OPERATOR_SET.has(op)) {
      const natOp = op as NativeOperator
      if (REF_NATIVE_OPERATORS.has(natOp)) {
        if (!ATTR_PATH_RE.test(leaf.right)) {
          report(
            "schema",
            "error",
            `Condition set '${setKey}': ${idxLabel} operator '${natOp}' requires an attribute path in 'right', got '${leaf.right}'`,
            leaf.right,
            setKey,
          )
          ok = false
        } else if (setType === "userset" && leaf.right.startsWith("resource.")) {
          report(
            "schema",
            "error",
            `User set '${setKey}' cannot read '${leaf.right}'; user sets only see user attributes`,
            leaf.right,
            setKey,
          )
          ok = false
        }
      } else if (NUMERIC_LITERAL_OPERATORS.has(natOp)) {
        if (leaf.right.trim() === "" || !Number.isFinite(Number(leaf.right))) {
          report(
            "schema",
            "error",
            `Condition set '${setKey}': ${idxLabel} operator '${natOp}' requires a numeric string in 'right', got '${leaf.right}'`,
            leaf.right,
            setKey,
          )
          ok = false
        }
      }
    }
    return ok
  }

  const validateConditionsBlock = (conds: unknown, setKey: string, setType: string) => {
    if (!isObj(conds)) {
      report("schema", "error", `Condition set '${setKey}' requires 'conditions' object`, "conditions", setKey)
      return
    }
    if ("allOf" in conds || "anyOf" in conds) {
      const bad = "allOf" in conds ? "allOf" : "anyOf"
      report(
        "schema",
        "error",
        `Condition set '${setKey}' uses legacy '${bad}'; use snake_case 'all_of' / 'any_of' with { left, operator, right }`,
        bad,
        setKey,
      )
      return
    }
    checkUnknownKeys(conds, CONDITIONS_KEYS, `Condition set '${setKey}' conditions`, "schema", setKey)
    const groups = Array.isArray(conds.all_of) ? conds.all_of : Array.isArray(conds.any_of) ? conds.any_of : undefined
    if (!groups) {
      report(
        "schema",
        "error",
        `Condition set '${setKey}': 'conditions' must have a non-empty 'all_of' or 'any_of' array of condition groups`,
        "conditions",
        setKey,
      )
      return
    }
    if (groups.length === 0) {
      report("schema", "error", `Condition set '${setKey}': 'conditions' must have at least one condition group`, "conditions", setKey)
      return
    }
    let totalLeaves = 0
    groups.forEach((group, gi) => {
      if (!isObj(group)) {
        report("schema", "error", `Condition set '${setKey}': group ${gi + 1} must be an object with 'all_of' or 'any_of'`, setKey)
        return
      }
      if ("allOf" in group || "anyOf" in group) {
        const bad = "allOf" in group ? "allOf" : "anyOf"
        report("schema", "error", `Condition set '${setKey}': group ${gi + 1} uses legacy '${bad}'; use 'all_of' or 'any_of'`, bad, setKey)
        return
      }
      if ("left" in group || "operator" in group || "right" in group) {
        report(
          "schema",
          "error",
          `Condition set '${setKey}': group ${gi + 1} must wrap leaf conditions in { "all_of": [...] } or { "any_of": [...] }`,
          "left",
          setKey,
        )
        return
      }
      checkUnknownKeys(group, CONDITIONS_KEYS, `Condition set '${setKey}' group ${gi + 1}`, "schema", setKey)
      const leaves = Array.isArray(group.all_of) ? group.all_of : Array.isArray(group.any_of) ? group.any_of : undefined
      if (!leaves) {
        report(
          "schema",
          "error",
          `Condition set '${setKey}': group ${gi + 1} must contain an 'all_of' or 'any_of' array of conditions`,
          setKey,
        )
        return
      }
      leaves.forEach((leaf, li) => {
        totalLeaves++
        validateLeafCondition(leaf, setKey, setType, `group ${gi + 1} condition ${li + 1}`)
      })
    })
    if (totalLeaves === 0) {
      report("schema", "error", `Condition set '${setKey}': 'conditions' must contain at least one leaf condition`, "conditions", setKey)
    }
  }

  if ("condition_sets" in raw && raw.condition_sets !== undefined && raw.condition_sets !== null) {
    if (!Array.isArray(raw.condition_sets)) {
      report("schema", "error", "'condition_sets' must be an array", "condition_sets")
    } else {
      raw.condition_sets.forEach((s, i) => {
        if (!isObj(s)) {
          report("schema", "error", `condition_sets[${i}] must be an object`, "condition_sets")
          return
        }
        const key = isNonEmptyStr(s.key) ? s.key : undefined
        const ctx = key ?? "condition_sets"
        if (!key) report("schema", "error", `condition_sets[${i}] requires string 'key'`, "condition_sets")
        checkUnknownKeys(s, CONDITION_SET_KEYS, `Condition set '${ctx}'`, "schema", ctx)
        if (!isOptNullableStr(s.name)) report("schema", "error", `Condition set '${ctx}': 'name' must be a string or null`, "name", ctx)
        if (!isOptNullableStr(s.description))
          report("schema", "error", `Condition set '${ctx}': 'description' must be a string or null`, "description", ctx)
        if (s.type !== "userset" && s.type !== "resourceset") {
          report(
            "schema",
            "error",
            `Condition set '${ctx}' has invalid type '${String(s.type)}'. Expected 'userset' or 'resourceset'`,
            typeof s.type === "string" ? s.type : "type",
            ctx,
          )
        }
        validateConditionsBlock(s.conditions, ctx, String(s.type ?? ""))
      })
    }
  }

  // condition_set_rules
  if ("condition_set_rules" in raw && raw.condition_set_rules !== undefined && raw.condition_set_rules !== null) {
    if (!Array.isArray(raw.condition_set_rules)) {
      report("schema", "error", "'condition_set_rules' must be an array", "condition_set_rules")
    } else {
      raw.condition_set_rules.forEach((r, i) => {
        if (!isObj(r)) {
          report("schema", "error", `condition_set_rules[${i}] must be an object`, "condition_set_rules")
          return
        }
        const ctx = isNonEmptyStr(r.permission) ? r.permission : isNonEmptyStr(r.userSet) ? r.userSet : "condition_set_rules"
        checkUnknownKeys(r, CONDITION_RULE_KEYS, `Rule ${i + 1}`, "schema", ctx)
        if (!isOptNullableStr(r.key)) report("schema", "error", `Rule ${i + 1}: 'key' must be a string or null`, "key", ctx)
        for (const field of ["userSet", "permission", "resourceSet"] as const) {
          if (!isNonEmptyStr(r[field])) report("schema", "error", `Rule ${i + 1} requires string '${field}'`, field, ctx)
        }
        if (isNonEmptyStr(r.permission)) {
          const [res, act] = r.permission.split(":")
          if (!res || !act) {
            report("schema", "error", `Rule ${i + 1}: 'permission' must be 'resource:action', got '${r.permission}'`, r.permission)
          } else if (act === "*") {
            report(
              "schema",
              "error",
              `Rule ${i + 1}: 'permission' ('${r.permission}') cannot use '*' wildcard; specify explicit 'resource:action'`,
              r.permission,
            )
          }
        }
      })
    }
  }

  // resource_menus
  if ("resource_menus" in raw && raw.resource_menus !== undefined && raw.resource_menus !== null) {
    if (!Array.isArray(raw.resource_menus)) {
      report("schema", "error", "'resource_menus' must be an array", "resource_menus")
    } else {
      raw.resource_menus.forEach((m, i) => {
        if (!isObj(m)) {
          report("schema", "error", `resource_menus[${i}] must be an object`, "resource_menus")
          return
        }
        const ctx = isNonEmptyStr(m.key) ? m.key : "resource_menus"
        checkUnknownKeys(m, MENU_KEYS, `Menu '${ctx}'`, "schema", ctx)
        if (!isNonEmptyStr(m.key)) report("schema", "error", `resource_menus[${i}] requires string 'key'`, "resource_menus")
        if (typeof m.device !== "string" || !MENU_DEVICES.has(m.device)) {
          report(
            "schema",
            "error",
            `Menu '${ctx}': 'device' must be one of WEBSITE, MOBILE, TABLET (got '${String(m.device)}')`,
            typeof m.device === "string" ? m.device : "device",
            ctx,
          )
        }
        for (const f of ["name", "description", "parentKey", "path", "icon"] as const) {
          if (!isOptNullableStr(m[f])) report("schema", "error", `Menu '${ctx}': '${f}' must be a string or null`, f, ctx)
        }
        if ("viewOrder" in m && m.viewOrder !== undefined && m.viewOrder !== null) {
          if (typeof m.viewOrder !== "number" || !Number.isInteger(m.viewOrder))
            report("schema", "error", `Menu '${ctx}': 'viewOrder' must be an integer or null`, "viewOrder", ctx)
        }
        if ("roles" in m && m.roles !== undefined && m.roles !== null) {
          if (!Array.isArray(m.roles) || !m.roles.every((x) => typeof x === "string"))
            report("schema", "error", `Menu '${ctx}': 'roles' must be an array of strings`, "roles", ctx)
        }
      })
    }
  }

  // project_detail
  if ("project_detail" in raw && raw.project_detail !== undefined && raw.project_detail !== null) {
    const pd = raw.project_detail
    if (!isObj(pd)) {
      report("schema", "error", "'project_detail' must be an object or null", "project_detail")
    } else {
      checkUnknownKeys(pd, PROJECT_DETAIL_KEYS, "project_detail", "schema", "project_detail")
      for (const f of ["appVersion", "versionDescription", "icon", "color", "path"] as const) {
        if (!isOptNullableStr(pd[f]))
          report("schema", "error", `project_detail.${f} must be a string or null`, f, "project_detail")
      }
      if ("userManual" in pd && pd.userManual !== undefined && pd.userManual !== null) {
        if (!Array.isArray(pd.userManual) || !pd.userManual.every((x) => typeof x === "string"))
          report("schema", "error", "project_detail.userManual must be an array of strings", "userManual", "project_detail")
      }
    }
  }

  // resource_instances
  if ("resource_instances" in raw && raw.resource_instances !== undefined && raw.resource_instances !== null) {
    if (!Array.isArray(raw.resource_instances)) {
      report("schema", "error", "'resource_instances' must be an array", "resource_instances")
    } else {
      raw.resource_instances.forEach((inst, i) => {
        if (!isObj(inst)) {
          report("data", "error", `resource_instances[${i}] must be an object`, "resource_instances")
          return
        }
        const ctx = isNonEmptyStr(inst.key) ? inst.key : "resource_instances"
        checkUnknownKeys(inst, INSTANCE_KEYS, `Instance '${ctx}'`, "data", ctx)
        if (!isNonEmptyStr(inst.key)) report("data", "error", `resource_instances[${i}] requires string 'key'`, "resource_instances")
        if (!isNonEmptyStr(inst.resource)) report("data", "error", `Instance '${ctx}' requires string 'resource'`, "resource", ctx)
        if (!isOptNullableStr(inst.tenant)) report("data", "error", `Instance '${ctx}': 'tenant' must be a string or null`, "tenant", ctx)
        if ("attributes" in inst && inst.attributes !== undefined && inst.attributes !== null && !isObj(inst.attributes))
          report("data", "error", `Instance '${ctx}': 'attributes' must be an object or null`, "attributes", ctx)
      })
    }
  }

  // users
  const declaredUsers = new Set<string>()
  if ("users" in raw && raw.users !== undefined && raw.users !== null) {
    if (!Array.isArray(raw.users)) {
      report("data", "error", "'users' must be an array", "users")
    } else {
      raw.users.forEach((u, i) => {
        if (!isObj(u)) {
          report("data", "error", `users[${i}] must be an object`, "users")
          return
        }
        const key = isNonEmptyStr(u.key) ? u.key : undefined
        const ctx = key ?? "users"
        if (!key) report("data", "error", `users[${i}] requires string 'key'`, "users")
        else declaredUsers.add(key)

        if ("roles" in u && u.roles !== undefined) {
          report(
            "data",
            "error",
            `User '${ctx}' cannot contain 'roles'; place role assignments in top-level 'role_assignments'`,
            "roles",
            ctx,
          )
        }
        checkUnknownKeys(u, USER_KEYS, `User '${ctx}'`, "data", ctx, new Set(["roles"]))

        for (const f of ["email", "firstName", "lastName", "tenantId"] as const) {
          if (!isOptNullableStr(u[f])) report("data", "error", `User '${ctx}': '${f}' must be a string or null`, f, ctx)
        }
        if ("attributes" in u && u.attributes !== undefined && u.attributes !== null && !isObj(u.attributes))
          report("data", "error", `User '${ctx}': 'attributes' must be an object or null`, "attributes", ctx)
      })
    }
  }

  // role_assignments
  if ("role_assignments" in raw && raw.role_assignments !== undefined && raw.role_assignments !== null) {
    if (!Array.isArray(raw.role_assignments)) {
      report("data", "error", "'role_assignments' must be an array", "role_assignments")
    } else {
      raw.role_assignments.forEach((a, i) => {
        if (!isObj(a)) {
          report("data", "error", `role_assignments[${i}] must be an object`, "role_assignments")
          return
        }
        const ctx = isNonEmptyStr(a.user) ? a.user : "role_assignments"
        checkUnknownKeys(a, ASSIGNMENT_KEYS, `Role assignment ${i + 1}`, "data", ctx)
        if (!isNonEmptyStr(a.user)) report("data", "error", `role_assignments[${i}] requires string 'user'`, "user", ctx)
        else if (!declaredUsers.has(a.user))
          report("data", "error", `Role assignment ${i + 1}: user '${a.user}' is not declared in 'users'`, a.user, "role_assignments")
        if (!isNonEmptyStr(a.role)) report("data", "error", `role_assignments[${i}] requires string 'role'`, "role", ctx)
        if (!isOptNullableStr(a.tenant))
          report("data", "error", `Role assignment ${i + 1}: 'tenant' must be a string or null`, "tenant", ctx)
        if (!isOptNullableStr(a.resourceInstance)) {
          report(
            "data",
            "error",
            `Role assignment ${i + 1}: 'resourceInstance' must be a string or null`,
            "resourceInstance",
            ctx,
          )
        } else if (isNonEmptyStr(a.resourceInstance) && !a.resourceInstance.includes(":")) {
          report(
            "data",
            "error",
            `Role assignment ${i + 1}: 'resourceInstance' ('${a.resourceInstance}') must use 'type:key' format`,
            a.resourceInstance,
          )
        }
      })
    }
  }

  // relationship_tuples
  if ("relationship_tuples" in raw && raw.relationship_tuples !== undefined && raw.relationship_tuples !== null) {
    if (!Array.isArray(raw.relationship_tuples)) {
      report("data", "error", "'relationship_tuples' must be an array", "relationship_tuples")
    } else {
      raw.relationship_tuples.forEach((t, i) => {
        if (!isObj(t)) {
          report("data", "error", `relationship_tuples[${i}] must be an object`, "relationship_tuples")
          return
        }
        const ctx = isNonEmptyStr(t.subject) ? t.subject : "relationship_tuples"
        checkUnknownKeys(t, TUPLE_KEYS, `Relationship tuple ${i + 1}`, "data", ctx)
        for (const f of ["subject", "relation", "object"] as const) {
          if (!isNonEmptyStr(t[f])) report("data", "error", `relationship_tuples[${i}] requires string '${f}'`, f, ctx)
        }
        if (isNonEmptyStr(t.subject) && !t.subject.includes(":"))
          report("data", "error", `Relationship tuple ${i + 1}: 'subject' ('${t.subject}') must use 'resource:key' format`, t.subject)
        if (isNonEmptyStr(t.object) && !t.object.includes(":"))
          report("data", "error", `Relationship tuple ${i + 1}: 'object' ('${t.object}') must use 'resource:key' format`, t.object)
        if (!isOptNullableStr(t.tenant))
          report("data", "error", `Relationship tuple ${i + 1}: 'tenant' must be a string or null`, "tenant", ctx)
      })
    }
  }

  return { issues, diagnostics }
}

/* ----------------------------------------------------------- normalization */

function normalizeDerivedRoleBlock(v: unknown): DerivedRoleBlock | undefined {
  if (!isObj(v)) return undefined
  const out: DerivedRoleBlock = {}
  if (isObj(v.when) && typeof v.when.noDirectRolesOnObject === "boolean") {
    out.when = { no_direct_roles_on_object: v.when.noDirectRolesOnObject }
  } else if (v.when === null) {
    out.when = null
  }
  if (Array.isArray(v.usersWithRole) && v.usersWithRole.length) {
    out.users_with_role = v.usersWithRole
      .filter(isObj)
      .map(
        (d): RoleDerivation => ({
          role: String(d.role ?? ""),
          on_resource: String(d.onResource ?? ""),
          linked_by_relation: String(d.linkedByRelation ?? ""),
        }),
      )
  }
  return out.users_with_role?.length || out.when !== undefined ? out : undefined
}

function normalizeActions(v: unknown): Resource["actions"] {
  if (!isObj(v)) return {}
  const out: Record<string, ActionDef> = {}
  for (const [k, a] of Object.entries(v)) {
    if (!isObj(a)) {
      out[k] = {}
      continue
    }
    const def: ActionDef = {}
    if (typeof a.key === "string") def.key = a.key
    if (typeof a.name === "string" || a.name === null) def.name = a.name
    if (typeof a.description === "string" || a.description === null) def.description = a.description
    if (isObj(a.attributes)) def.attributes = a.attributes
    out[k] = def
  }
  return out
}

function normalizeAttributes(v: unknown): Record<string, AttributeDef> | undefined {
  if (!isObj(v)) return undefined
  const out: Record<string, AttributeDef> = {}
  for (const [k, a] of Object.entries(v)) {
    if (!isObj(a) || typeof a.type !== "string" || !ATTR_TYPE_SET.has(a.type)) continue
    const def: AttributeDef = { type: a.type as AttributeType }
    if (typeof a.key === "string") def.key = a.key
    if (typeof a.description === "string" || a.description === null) def.description = a.description
    out[k] = def
  }
  return Object.keys(out).length ? out : undefined
}

function normalizeRelations(v: unknown): { relations?: Record<string, string>; relation_names?: Record<string, string | null> } {
  if (!isObj(v)) return {}
  const relations: Record<string, string> = {}
  const relation_names: Record<string, string | null> = {}
  for (const [k, r] of Object.entries(v)) {
    if (!isObj(r) || typeof r.resource !== "string") continue
    relations[k] = r.resource
    if (typeof r.name === "string" || r.name === null) relation_names[k] = r.name
  }
  return {
    ...(Object.keys(relations).length ? { relations } : {}),
    ...(Object.keys(relation_names).length ? { relation_names } : {}),
  }
}

function normalizeResourceRoles(v: unknown): Record<string, ResourceRole> | undefined {
  if (!isObj(v)) return undefined
  const out: Record<string, ResourceRole> = {}
  for (const [mapKey, r] of Object.entries(v)) {
    if (!isObj(r)) continue
    const key = isNonEmptyStr(r.key) ? r.key : mapKey
    const role: ResourceRole = { permissions: Array.isArray(r.permissions) ? r.permissions.map(String) : [] }
    if (typeof r.name === "string" || r.name === null) role.name = r.name
    if (typeof r.description === "string" || r.description === null) role.description = r.description
    const granted = normalizeDerivedRoleBlock(r.grantedTo)
    if (granted) role.granted_to = granted
    out[key] = role
  }
  return Object.keys(out).length ? out : undefined
}

function isValidNativeConditions(v: unknown): v is NativeConditions {
  if (!isObj(v)) return false
  const groups = Array.isArray(v.all_of) ? v.all_of : Array.isArray(v.any_of) ? v.any_of : undefined
  if (!groups || groups.length === 0) return false
  return groups.every(
    (g) =>
      isObj(g) &&
      ((Array.isArray(g.all_of) &&
        g.all_of.every(
          (c) =>
            isObj(c) &&
            typeof c.left === "string" &&
            typeof c.operator === "string" &&
            NATIVE_OPERATOR_SET.has(c.operator) &&
            typeof c.right === "string",
        )) ||
        (Array.isArray(g.any_of) &&
          g.any_of.every(
            (c) =>
              isObj(c) &&
              typeof c.left === "string" &&
              typeof c.operator === "string" &&
              NATIVE_OPERATOR_SET.has(c.operator) &&
              typeof c.right === "string",
          ))),
  )
}

/** Normalizes a parsed policy JSON object into a `PolicyFile`. */
export function normalizePolicy(raw: unknown): PolicyFile {
  if (!isObj(raw)) throw new JsonPolicyError("Policy JSON must be an object")

  const schema = emptySchema()

  if (Array.isArray(raw.tenants)) {
    schema.tenants = raw.tenants.filter(isObj).map((t) => ({
      key: String(t.key ?? ""),
      ...(typeof t.name === "string" ? { name: t.name } : {}),
    }))
  }

  if (Array.isArray(raw.resources)) {
    schema.resources = raw.resources.filter(isObj).map((r) => {
      const res: Resource = {
        key: String(r.key ?? ""),
        ...(typeof r.name === "string" ? { name: r.name } : {}),
        ...(typeof r.description === "string" || r.description === null ? { description: r.description } : {}),
        ...(typeof r.group === "boolean" ? { group: r.group } : {}),
        ...(typeof r.urn === "string" || r.urn === null ? { urn: r.urn } : {}),
        actions: normalizeActions(r.actions),
      }
      const attrs = normalizeAttributes(r.attributes)
      if (attrs) res.attributes = attrs
      const { relations, relation_names } = normalizeRelations(r.relations)
      if (relations) res.relations = relations
      if (relation_names) res.relation_names = relation_names
      const roles = normalizeResourceRoles(r.roles)
      if (roles) res.roles = roles
      return res
    })
  }

  if (Array.isArray(raw.roles)) {
    schema.roles = raw.roles.filter(isObj).map((r) => {
      const role: Role = {
        key: String(r.key ?? ""),
        permissions: Array.isArray(r.permissions) ? r.permissions.map(String) : [],
      }
      if (typeof r.name === "string" || r.name === null) role.name = r.name
      if (typeof r.description === "string" || r.description === null) role.description = r.description
      if (typeof r.resource === "string" || r.resource === null) role.resource = r.resource
      const granted = normalizeDerivedRoleBlock(r.grantedTo)
      if (granted) role.granted_to = granted
      return role
    })
  }

  if (Array.isArray(raw.condition_sets)) {
    schema.condition_sets = raw.condition_sets.filter(isObj).map((s) => {
      const conditions = isValidNativeConditions(s.conditions) ? fromNativeConditions(s.conditions) : { allOf: [] }
      const base = {
        key: String(s.key ?? ""),
        ...(typeof s.name === "string" || s.name === null ? { name: s.name } : {}),
        ...(typeof s.description === "string" || s.description === null ? { description: s.description } : {}),
        conditions,
      }
      if (s.type === "resourceset") {
        return { ...base, type: "resourceset" } satisfies ConditionSet
      }
      return { ...base, type: "userset" } satisfies ConditionSet
    })
  }

  if (Array.isArray(raw.condition_set_rules)) {
    schema.condition_set_rules = raw.condition_set_rules.filter(isObj).map(
      (r): ConditionSetRule => ({
        ...(typeof r.key === "string" || r.key === null ? { key: r.key } : {}),
        user_set: String(r.userSet ?? ""),
        permission: String(r.permission ?? ""),
        resource_set: String(r.resourceSet ?? ""),
      }),
    )
  }

  if (Array.isArray(raw.resource_menus)) {
    schema.resource_menus = raw.resource_menus.filter(isObj).map(
      (m): ResourceMenu => ({
        key: String(m.key ?? ""),
        ...(typeof m.name === "string" || m.name === null ? { name: m.name } : {}),
        ...(typeof m.description === "string" || m.description === null ? { description: m.description } : {}),
        ...(typeof m.parentKey === "string" || m.parentKey === null ? { parent_key: m.parentKey } : {}),
        ...(typeof m.viewOrder === "number" || m.viewOrder === null ? { view_order: m.viewOrder } : {}),
        device: (typeof m.device === "string" ? m.device : "WEBSITE") as MenuDevice,
        ...(Array.isArray(m.roles) ? { roles: m.roles.map(String) } : {}),
        ...(typeof m.path === "string" || m.path === null ? { path: m.path } : {}),
        ...(typeof m.icon === "string" || m.icon === null ? { icon: m.icon } : {}),
      }),
    )
  }

  if (isObj(raw.project_detail)) {
    const pd = raw.project_detail
    const detail: ProjectDetail = {}
    if (typeof pd.appVersion === "string" || pd.appVersion === null) detail.app_version = pd.appVersion
    if (typeof pd.versionDescription === "string" || pd.versionDescription === null) detail.version_description = pd.versionDescription
    if (typeof pd.icon === "string" || pd.icon === null) detail.icon = pd.icon
    if (typeof pd.color === "string" || pd.color === null) detail.color = pd.color
    if (typeof pd.path === "string" || pd.path === null) detail.path = pd.path
    if (Array.isArray(pd.userManual)) detail.user_manual = pd.userManual.map(String)
    schema.project_detail = detail
  }

  const data = emptyData()

  if (Array.isArray(raw.resource_instances)) {
    data.resource_instances = raw.resource_instances.filter(isObj).map(
      (i): ResourceInstance => ({
        key: String(i.key ?? ""),
        resource: String(i.resource ?? ""),
        ...(typeof i.tenant === "string" || i.tenant === null ? { tenant: i.tenant } : {}),
        ...(isObj(i.attributes) ? { attributes: i.attributes as ResourceInstance["attributes"] } : {}),
      }),
    )
  }

  const usersByKey = new Map<string, User>()
  if (Array.isArray(raw.users)) {
    for (const u of raw.users) {
      if (!isObj(u) || !isNonEmptyStr(u.key)) continue
      const user: User = {
        key: u.key,
        ...(typeof u.email === "string" || u.email === null ? { email: u.email } : {}),
        ...(typeof u.firstName === "string" || u.firstName === null ? { first_name: u.firstName } : {}),
        ...(typeof u.lastName === "string" || u.lastName === null ? { last_name: u.lastName } : {}),
        ...(typeof u.tenantId === "string" || u.tenantId === null ? { tenant_id: u.tenantId } : {}),
        ...(isObj(u.attributes) ? { attributes: u.attributes as User["attributes"] } : {}),
      }
      data.users.push(user)
      usersByKey.set(user.key, user)
    }
  }

  if (Array.isArray(raw.role_assignments)) {
    for (const a of raw.role_assignments) {
      if (!isObj(a) || !isNonEmptyStr(a.user) || !isNonEmptyStr(a.role)) continue
      const user = usersByKey.get(a.user)
      if (!user) continue
      const assignment: RoleAssignment = {
        role: a.role,
        ...(typeof a.tenant === "string" || a.tenant === null ? { tenant: a.tenant } : {}),
        ...(typeof a.resourceInstance === "string" || a.resourceInstance === null ? { resource_instance: a.resourceInstance } : {}),
      }
      ;(user.roles ??= []).push(assignment)
    }
  }

  if (Array.isArray(raw.relationship_tuples)) {
    data.relationship_tuples = raw.relationship_tuples.filter(isObj).map(
      (t): RelationshipTuple => ({
        subject: String(t.subject ?? ""),
        relation: String(t.relation ?? ""),
        object: String(t.object ?? ""),
        ...(typeof t.tenant === "string" || t.tenant === null ? { tenant: t.tenant } : {}),
      }),
    )
  }

  const tests = Array.isArray(raw.tests) ? (raw.tests as PolicyFile["tests"]) : []

  return { schema, data, tests }
}

/** Parses JSON and returns both the normalized file and all schema validation diagnostics. */
export function parseJsonWithSchemaValidation(src: string): { file: PolicyFile; issues: Issue[]; diagnostics: Diagnostic[] } {
  let raw: unknown
  try {
    raw = JSON.parse(src)
  } catch (e) {
    const msg = (e as Error).message
    const at = syntaxErrorOffset(src, msg)
    throw new JsonPolicyError(msg.replace(/^JSON\.parse: /, ""), at, at + 1)
  }
  if (!isObj(raw)) throw new JsonPolicyError("Policy JSON must be an object", 0, Math.min(src.length, 1))
  const { issues, diagnostics } = validateJsonSchema(raw, src)
  const file = normalizePolicy(raw)
  return { file, issues, diagnostics }
}

/** Strictly parses policy JSON; throws on any validation error. */
export function parseJson(src: string): PolicyFile {
  const { file, diagnostics } = parseJsonWithSchemaValidation(src)
  const firstError = diagnostics.find((d) => d.severity === "error")
  if (firstError) throw new JsonPolicyError(firstError.message, firstError.from, firstError.to)
  return file
}

export function jsonErrorToDiagnostic(e: unknown): Diagnostic {
  if (e instanceof JsonPolicyError) return { message: e.message, severity: "error", from: e.from, to: e.to }
  return { message: String((e as Error)?.message ?? e), severity: "error", from: 0, to: 0 }
}

/* ----------------------------------------------------------------- printer */

/** Topologically sorts resources so relation targets appear before referencing resources. */
export function sortResourcesByRelations(resources: Resource[]): Resource[] {
  const byKey = new Map(resources.map((r) => [r.key, r]))
  const order = new Map(resources.map((r, i) => [r.key, i]))
  const inDegree = new Map<string, number>(resources.map((r) => [r.key, 0]))
  const dependents = new Map<string, string[]>(resources.map((r) => [r.key, []]))

  for (const r of resources) {
    const targets = new Set(Object.values(r.relations ?? {}).filter((t) => t !== r.key && byKey.has(t)))
    inDegree.set(r.key, targets.size)
    for (const t of targets) dependents.get(t)!.push(r.key)
  }

  const ready = resources.filter((r) => inDegree.get(r.key) === 0).map((r) => r.key)
  const sorted: Resource[] = []
  const placed = new Set<string>()

  while (ready.length) {
    ready.sort((a, b) => order.get(a)! - order.get(b)!)
    const key = ready.shift()!
    if (placed.has(key)) continue
    placed.add(key)
    sorted.push(byKey.get(key)!)
    for (const dep of dependents.get(key) ?? []) {
      const next = (inDegree.get(dep) ?? 1) - 1
      inDegree.set(dep, next)
      if (next === 0) ready.push(dep)
    }
  }

  // append any cyclic resources in their original order
  for (const r of resources) if (!placed.has(r.key)) sorted.push(r)
  return sorted
}

/** Flattens `extends` and expands `*` on an inline resource role into bare action keys. */
function flattenInlinePermissions(res: Resource, startKey: string): string[] {
  const visited = new Set<string>()
  const perms: string[] = []
  let hasWildcard = false

  const walk = (key: string) => {
    if (visited.has(key)) return
    visited.add(key)
    const role = res.roles?.[key]
    if (!role) return
    for (const p of role.permissions) {
      if (p === "*") hasWildcard = true
      else if (!perms.includes(p)) perms.push(p)
    }
    for (const parent of role.extends ?? []) walk(parent)
  }

  walk(startKey)
  if (hasWildcard) {
    for (const action of Object.keys(res.actions)) if (!perms.includes(action)) perms.push(action)
  }
  return perms
}

function exportDerivedRoleBlock(block?: DerivedRoleBlock): Obj | undefined {
  if (!block) return undefined
  const out: Obj = {}
  if (block.when !== undefined) {
    out.when =
      block.when === null
        ? null
        : {
            ...(block.when.no_direct_roles_on_object !== undefined
              ? { noDirectRolesOnObject: block.when.no_direct_roles_on_object }
              : {}),
          }
  }
  if (block.users_with_role?.length) {
    out.usersWithRole = block.users_with_role.map((d) => ({
      role: d.role,
      onResource: d.on_resource,
      linkedByRelation: d.linked_by_relation,
    }))
  }
  return Object.keys(out).length ? out : undefined
}

/**
 * Produces a policy JSON object: snake_case top-level keys, camelCase nested
 * record fields, and snake_case `all_of`/`any_of` for `conditions`.
 */
export function toJsonObject(file: PolicyFile, opts: { schema?: boolean; data?: boolean; tests?: boolean } = {}) {
  const { schema: withSchema = true, data: withData = true, tests: withTests = true } = opts
  const out: Obj = {}

  if (withSchema) {
    if (file.schema.tenants.length) out.tenants = file.schema.tenants

    const sortedResources = sortResourcesByRelations(file.schema.resources)
    const resourcesByKey = new Map(file.schema.resources.map((r) => [r.key, r]))

    out.resources = sortedResources.map((r) => {
      const resObj: Obj = { key: r.key }
      if (r.name !== undefined) resObj.name = r.name
      if (r.description !== undefined) resObj.description = r.description
      if (r.group !== undefined) resObj.group = r.group
      if (r.urn !== undefined) resObj.urn = r.urn
      resObj.actions = r.actions
      if (r.attributes && Object.keys(r.attributes).length) resObj.attributes = r.attributes
      if (r.roles && Object.keys(r.roles).length) {
        resObj.roles = Object.fromEntries(
          Object.entries(r.roles).map(([rk, role]) => {
            const roleObj: Obj = {}
            if (role.name !== undefined) roleObj.name = role.name
            if (role.description !== undefined) roleObj.description = role.description
            roleObj.permissions = flattenInlinePermissions(r, rk)
            const granted = exportDerivedRoleBlock(role.granted_to)
            if (granted) roleObj.grantedTo = granted
            return [rk, roleObj]
          }),
        )
      }
      if (r.relations && Object.keys(r.relations).length) {
        resObj.relations = Object.fromEntries(
          Object.entries(r.relations).map(([relKey, target]) => {
            const relObj: Obj = { resource: target }
            const name = r.relation_names?.[relKey]
            if (name !== undefined) relObj.name = name
            return [relKey, relObj]
          }),
        )
      }
      return resObj
    })

    out.roles = file.schema.roles.map((r) => {
      const roleObj: Obj = { key: r.key }
      if (r.name !== undefined) roleObj.name = r.name
      if (r.description !== undefined) roleObj.description = r.description
      roleObj.permissions = r.permissions
      if (r.resource !== undefined) roleObj.resource = r.resource
      const granted = exportDerivedRoleBlock(r.granted_to)
      if (granted) roleObj.grantedTo = granted
      return roleObj
    })

    if (file.schema.condition_sets.length) {
      out.condition_sets = file.schema.condition_sets.map((s) => {
        const setObj: Obj = { key: s.key }
        if (s.name !== undefined) setObj.name = s.name
        if (s.description !== undefined) setObj.description = s.description
        setObj.type = s.type
        setObj.conditions = toNativeConditions(s.conditions)
        return setObj
      })
    }

    if (file.schema.condition_set_rules.length) {
      const expanded: Obj[] = []
      for (const rule of file.schema.condition_set_rules) {
        const [resKey, act] = rule.permission.split(":")
        const res = resourcesByKey.get(resKey)
        const perms = act === "*" && res ? Object.keys(res.actions).map((a) => `${resKey}:${a}`) : [rule.permission]
        for (const permission of perms) {
          const ruleObj: Obj = {}
          if (rule.key !== undefined) ruleObj.key = rule.key
          ruleObj.userSet = rule.user_set
          ruleObj.permission = permission
          ruleObj.resourceSet = rule.resource_set
          expanded.push(ruleObj)
        }
      }
      out.condition_set_rules = expanded
    }

    if (file.schema.resource_menus?.length) {
      out.resource_menus = file.schema.resource_menus.map((m) => {
        const menuObj: Obj = { key: m.key }
        if (m.name !== undefined) menuObj.name = m.name
        if (m.description !== undefined) menuObj.description = m.description
        if (m.parent_key !== undefined) menuObj.parentKey = m.parent_key
        if (m.view_order !== undefined) menuObj.viewOrder = m.view_order
        menuObj.device = m.device
        if (m.roles !== undefined) menuObj.roles = m.roles
        if (m.path !== undefined) menuObj.path = m.path
        if (m.icon !== undefined) menuObj.icon = m.icon
        return menuObj
      })
    }

    if (file.schema.project_detail) {
      const pd = file.schema.project_detail
      const pdObj: Obj = {}
      if (pd.app_version !== undefined) pdObj.appVersion = pd.app_version
      if (pd.version_description !== undefined) pdObj.versionDescription = pd.version_description
      if (pd.icon !== undefined) pdObj.icon = pd.icon
      if (pd.color !== undefined) pdObj.color = pd.color
      if (pd.path !== undefined) pdObj.path = pd.path
      if (pd.user_manual !== undefined) pdObj.userManual = pd.user_manual
      out.project_detail = pdObj
    }
  }

  if (withData) {
    if (file.data.resource_instances.length) out.resource_instances = file.data.resource_instances
    if (file.data.users.length) {
      out.users = file.data.users.map((u) => {
        const userObj: Obj = { key: u.key }
        if (u.email !== undefined) userObj.email = u.email
        if (u.first_name !== undefined) userObj.firstName = u.first_name
        if (u.last_name !== undefined) userObj.lastName = u.last_name
        if (u.tenant_id !== undefined) userObj.tenantId = u.tenant_id
        if (u.attributes && Object.keys(u.attributes).length) userObj.attributes = u.attributes
        return userObj
      })
    }
    const assignments = file.data.users.flatMap((u) =>
      (u.roles ?? []).map((a) => {
        const obj: Obj = { user: u.key, role: a.role }
        if (a.tenant !== undefined) obj.tenant = a.tenant
        if (a.resource_instance !== undefined) obj.resourceInstance = a.resource_instance
        return obj
      }),
    )
    if (assignments.length) out.role_assignments = assignments
    if (file.data.relationship_tuples.length) out.relationship_tuples = file.data.relationship_tuples
  }

  if (withTests && file.tests.length) out.tests = file.tests

  return out
}

export function printJson(file: PolicyFile, opts?: { schema?: boolean; data?: boolean; tests?: boolean }): string {
  return JSON.stringify(toJsonObject(file, opts), null, 2) + "\n"
}
