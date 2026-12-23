import { describe, expect, it } from "vitest"
import { SAMPLES } from "@/samples"
import { compile, Engine, NATIVE_OPERATORS, parseDsl, parseJson, printDsl, printJson } from ".."

describe.each(SAMPLES)("sample $id", (sample) => {
  const { file, diagnostics } = compile(sample.source, sample.format)

  it("compiles without errors", () => {
    expect(diagnostics.filter((d) => d.severity === "error")).toEqual([])
    expect(file).toBeDefined()
  })

  it("passes its own tests", () => {
    const engine = new Engine(file!)
    const failures = file!.tests
      .map((t) => ({ t, r: engine.check(t) }))
      .filter(({ t, r }) => r.allowed !== t.expected)
      .map(({ t, r }) => ({ test: t, grants: r.grants, misses: r.misses }))
    expect(failures).toEqual([])
  })

  it("round-trips DSL <-> JSON cleanly and exports valid schema JSON", () => {
    const viaDsl = parseDsl(printDsl(file!)).file
    expect(viaDsl).toEqual(file)

    const jsonText = printJson(file!)
    const compiledJson = compile(jsonText, "json")
    expect(compiledJson.diagnostics.filter((d) => d.severity === "error")).toEqual([])

    const viaJson = parseJson(jsonText)
    expect(printJson(viaJson)).toBe(jsonText)
    if (sample.format === "json") expect(viaJson).toEqual(file)

    const engine = new Engine(viaJson)
    for (const t of viaJson.tests) expect({ t, allowed: engine.check(t).allowed }).toEqual({ t, allowed: t.expected })
  })
})

describe("diagnostics", () => {
  it("points at DSL syntax errors", () => {
    const src = "resource doc {\n  actions read\n  role viewer read\n}"
    const { diagnostics } = compile(src, "dsl")
    expect(diagnostics[0].message).toMatch(/Unknown resource item 'read'/)
    expect(src.slice(diagnostics[0].from, diagnostics[0].to)).toBe("read")
  })

  it("reports unknown actions", () => {
    const { diagnostics } = compile("resource doc { actions read role viewer: write }", "dsl")
    expect(diagnostics.map((d) => d.message)).toContain("Role 'doc#viewer' grants unknown action 'write'")
  })

  it("rejects extends on top-level roles in DSL", () => {
    const src = "resource doc { actions read }\nrole viewer: doc:read\nrole editor extends viewer: doc:read"
    const { diagnostics, file } = compile(src, "dsl")
    expect(file).toBeUndefined()
    expect(diagnostics[0].message).toMatch(/Top-level role 'editor' cannot extend/)
    expect(src.slice(diagnostics[0].from, diagnostics[0].to)).toBe("extends")
  })

  it("rejects extends on top-level roles in JSON", () => {
    const src = JSON.stringify(
      {
        resources: [{ key: "doc", actions: { read: {} } }],
        roles: [
          { key: "a", permissions: [] },
          { key: "b", permissions: [], extends: ["a"] },
        ],
      },
      null,
      2,
    )
    const { diagnostics } = compile(src, "json")
    expect(diagnostics[0].message).toMatch(/Top-level role 'b' cannot extend/)
    expect(src.slice(diagnostics[0].from, diagnostics[0].to)).toBe('"extends"')
  })

  it("rejects extends on resource roles in DSL", () => {
    const src = "resource doc { actions read, edit role viewer: read role editor extends viewer: edit }"
    const { diagnostics, file } = compile(src, "dsl")
    expect(file).toBeUndefined()
    expect(diagnostics[0].message).toMatch(/Resource role 'doc#editor' cannot extend/)
    expect(src.slice(diagnostics[0].from, diagnostics[0].to)).toBe("extends")
  })

  it("enforces schema parity in DSL: rejects wildcards, out-of-order resources, undeclared assign users, and unsupported operators", () => {
    // inline wildcard
    expect(compile("resource doc { actions read role owner: * }", "dsl").diagnostics[0].message).toMatch(/cannot use '\*' wildcard/)
    // permit wildcard
    expect(compile('resource doc { actions read } userset u where user.key != "-" permit u to doc: *', "dsl").diagnostics[0].message).toMatch(
      /cannot use '\*' wildcard/,
    )
    // not contains
    expect(compile('userset u where user.tags not contains "x"', "dsl").diagnostics[0].message).toMatch(/not supported/)
    // ref-only operator with literal
    expect(compile('userset u where user.tags subset_of "x"', "dsl").diagnostics[0].message).toMatch(/requires an attribute reference/)
    // numeric literal-only operator with ref
    expect(compile("userset u where user.tags array_length user.n", "dsl").diagnostics[0].message).toMatch(/requires a numeric literal/)
    // numeric comparison with non-numeric literal
    expect(compile('userset u where user.score > "abc"', "dsl").diagnostics[0].message).toMatch(/requires a numeric literal/)
    // out-of-order resource relation
    const unordered = compile("resource doc { actions read relations { parent: folder } }\nresource folder { actions read }", "dsl")
    expect(unordered.diagnostics.some((d) => d.severity === "warning" && d.message.includes("appears later in 'resources'"))).toBe(true)
    expect(unordered.diagnostics.some((d) => d.severity === "error" && d.message.includes("appears later in 'resources'"))).toBe(false)
    // printDsl sorts resources into valid dependency order just like printJson
    const sortedDsl = printDsl(unordered.file!)
    expect(sortedDsl.indexOf("resource folder")).toBeLessThan(sortedDsl.indexOf("resource doc"))
    expect(compile(sortedDsl, "dsl").diagnostics).toEqual([])
    // undeclared user in assign
    const undeclared = compile("resource doc { actions read role viewer: read }\nassign ghost viewer on doc:1", "dsl")
    expect(undeclared.diagnostics.some((d) => d.severity === "error" && d.message.includes("user 'ghost' is not declared"))).toBe(true)
  })

  it("reports JSON syntax errors", () => {
    const { diagnostics } = compile('{ "resources": [ }', "json")
    expect(diagnostics[0].severity).toBe("error")
  })
})

describe("strict policy JSON validation", () => {
  const fullValid = {
    resources: [
      {
        key: "folder",
        name: "Folder",
        description: null,
        group: false,
        urn: null,
        actions: { read: { name: "Read" }, write: {} },
        attributes: {
          meta: { type: "object", description: "Metadata" },
          items: { type: "object_array" },
        },
        roles: {
          owner: { permissions: ["read", "write"] },
        },
        relations: {
          parent: { resource: "folder", name: "Parent folder" },
        },
      },
      {
        key: "document",
        name: "Document",
        actions: { read: {}, edit: {} },
        attributes: {
          owner_id: { type: "string" },
          tags: { type: "array" },
        },
        roles: {
          editor: {
            permissions: ["read", "edit"],
            grantedTo: {
              when: { noDirectRolesOnObject: true },
              usersWithRole: [{ role: "owner", onResource: "folder", linkedByRelation: "parent" }],
            },
          },
        },
        relations: {
          parent: { resource: "folder" },
        },
      },
    ],
    roles: [{ key: "admin", name: "Admin", permissions: ["folder:*", "document:*"] }],
    condition_sets: [
      {
        key: "pro_users",
        type: "userset",
        conditions: {
          all_of: [{ all_of: [{ left: "user.plan", operator: "EQUALS", right: "pro" }] }],
        },
      },
      {
        key: "own_docs",
        type: "resourceset",
        conditions: {
          all_of: [{ all_of: [{ left: "resource.owner_id", operator: "EQUALS_REF", right: "user.key" }] }],
        },
      },
    ],
    condition_set_rules: [{ key: "r1", userSet: "pro_users", permission: "document:edit", resourceSet: "own_docs" }],
    resource_menus: [
      { key: "root", name: "Root", viewOrder: 1, device: "WEBSITE", roles: ["admin"], path: "/", icon: "home" },
      { key: "docs", name: "Docs", parentKey: "root", viewOrder: 2, device: "MOBILE", roles: ["admin"] },
    ],
    project_detail: {
      appVersion: "1.0.0",
      versionDescription: "Initial",
      icon: null,
      color: "#ff9900",
      path: "/app",
      userManual: ["https://docs.example/manual"],
    },
    resource_instances: [
      { key: "f1", resource: "folder", tenant: "default" },
      { key: "d1", resource: "document", tenant: "default", attributes: { owner_id: "alice", tags: ["a", "b"] } },
    ],
    users: [
      {
        key: "alice",
        email: "alice@example.com",
        firstName: "Alice",
        lastName: "Nguyen",
        tenantId: "default",
        attributes: { plan: "pro" },
      },
    ],
    role_assignments: [
      { user: "alice", role: "admin", tenant: "default" },
      { user: "alice", role: "owner", resourceInstance: "folder:f1" },
    ],
    relationship_tuples: [{ subject: "folder:f1", relation: "parent", object: "document:d1", tenant: "default" }],
  }

  it("accepts a complete valid export payload with zero diagnostics", () => {
    const src = JSON.stringify(fullValid, null, 2)
    const { file, diagnostics } = compile(src, "json")
    expect(diagnostics).toEqual([])
    expect(file).toBeDefined()
    const printed = printJson(parseJson(src))
    expect(JSON.parse(printed)).toEqual(fullValid)
    expect(printJson(parseJson(printed))).toBe(printed)
  })

  it("rejects legacy data, schema, and unknown top-level fields while allowing playground tenants and tests", () => {
    const src = JSON.stringify({
      schema: { resources: [] },
      data: { users: [{ key: "u1" }] },
      tenants: [{ key: "default", name: "Default" }],
      tests: [{ user: "u1", action: "read", resource: "doc", expected: "not-bool" }],
      bogus_field: 123,
    })
    const { diagnostics } = compile(src, "json")
    const msgs = diagnostics.map((d) => d.message)
    expect(msgs.some((m) => m.includes("Legacy 'schema' wrapper"))).toBe(true)
    expect(msgs.some((m) => m.includes("Legacy 'data' wrapper"))).toBe(true)
    expect(msgs.some((m) => m.includes("Unknown top-level field 'bogus_field'"))).toBe(true)
    expect(msgs.some((m) => m.includes("Test 1 requires boolean 'expected'"))).toBe(true)
    expect(() => parseJson(src)).toThrow()
  })

  it("rejects snake_case nested fields and hints their camelCase equivalents", () => {
    const src = JSON.stringify({
      resources: [
        { key: "folder", actions: { read: {} }, roles: { owner: { permissions: ["read"] } } },
        {
          key: "doc",
          actions: { read: {} },
          relations: { parent: { resource: "folder" } },
          roles: {
            editor: {
              permissions: ["read"],
              granted_to: { users_with_role: [{ role: "owner", on_resource: "folder", linked_by_relation: "parent" }] },
            },
          },
        },
      ],
      roles: [{ key: "admin", permissions: ["doc:read"] }],
      condition_sets: [
        {
          key: "u",
          type: "userset",
          conditions: { all_of: [{ all_of: [{ left: "user.key", operator: "NOT_EQUALS", right: "" }] }] },
        },
        {
          key: "rs",
          type: "resourceset",
          resource_type: "doc",
          conditions: { all_of: [{ all_of: [{ left: "resource.key", operator: "NOT_EQUALS", right: "" }] }] },
        },
      ],
      condition_set_rules: [{ user_set: "u", permission: "doc:read", resource_set: "rs" }],
      resource_menus: [{ key: "m1", device: "WEBSITE", parent_key: "root", view_order: 1 }],
      project_detail: { app_version: "1.0", version_description: "v1", user_manual: [] },
      users: [{ key: "alice", first_name: "Alice", last_name: "Ng", tenant_id: "default" }],
      role_assignments: [{ user: "alice", role: "owner", resource_instance: "folder:f1" }],
    })
    const { diagnostics } = compile(src, "json")
    const msgs = diagnostics.filter((d) => d.severity === "error").map((d) => d.message)
    expect(msgs.some((m) => m.includes("unknown field 'granted_to'") && m.includes("'grantedTo'"))).toBe(true)
    expect(msgs.some((m) => m.includes("unknown field 'resource_type'"))).toBe(true)
    expect(msgs.some((m) => m.includes("unknown field 'user_set'") && m.includes("'userSet'"))).toBe(true)
    expect(msgs.some((m) => m.includes("unknown field 'resource_set'") && m.includes("'resourceSet'"))).toBe(true)
    expect(msgs.some((m) => m.includes("unknown field 'parent_key'") && m.includes("'parentKey'"))).toBe(true)
    expect(msgs.some((m) => m.includes("unknown field 'view_order'") && m.includes("'viewOrder'"))).toBe(true)
    expect(msgs.some((m) => m.includes("unknown field 'app_version'") && m.includes("'appVersion'"))).toBe(true)
    expect(msgs.some((m) => m.includes("unknown field 'first_name'") && m.includes("'firstName'"))).toBe(true)
    expect(msgs.some((m) => m.includes("unknown field 'resource_instance'") && m.includes("'resourceInstance'"))).toBe(true)
  })

  it("accepts null on optional fields", () => {
    const beExport = {
      resources: [
        {
          key: "note",
          name: "note",
          description: null,
          group: false,
          urn: null,
          actions: {
            read: { key: "read", name: "read", description: null, attributes: null },
            create: { key: "create", name: "create", description: null, attributes: null },
            update: { key: "update", name: "update", description: null, attributes: null },
            delete: { key: "delete", name: "delete", description: null, attributes: null },
          },
          attributes: {},
          roles: {
            owner: { key: "owner", name: "Owner", description: null, permissions: ["delete", "update"], resource: null, grantedTo: null },
          },
          relations: {},
        },
        {
          key: "doc",
          name: "Document",
          description: null,
          group: false,
          urn: null,
          actions: {
            deny: { key: "deny", name: "deny", description: null, attributes: null },
            read: { key: "read", name: "read", description: null, attributes: null },
            approve: { key: "approve", name: "approve", description: null, attributes: null },
            review: { key: "review", name: "review", description: null, attributes: null },
            update: { key: "update", name: "update", description: null, attributes: null },
            write: { key: "write", name: "write", description: null, attributes: null },
            delete: { key: "delete", name: "delete", description: null, attributes: null },
          },
          attributes: {},
          roles: {},
          relations: {},
        },
      ],
      roles: [
        { key: "manager", name: "Manager", description: null, permissions: ["note:create", "note:delete", "note:read", "note:update"], resource: null, grantedTo: null },
        { key: "viewer", name: "Viewer", description: "Read-only access to notes", permissions: ["note:read"], resource: null, grantedTo: null },
        { key: "member", name: "Member", description: null, permissions: [], resource: null, grantedTo: null },
        { key: "admin", name: "Admin", description: null, permissions: [], resource: null, grantedTo: null },
        { key: "default", name: "Mặc định", description: "System auto generated role", permissions: [], resource: null, grantedTo: null },
      ],
      condition_sets: [],
      condition_set_rules: [],
      project_detail: null,
      resource_menus: [],
      resource_instances: [],
      users: [],
      role_assignments: [],
      relationship_tuples: [],
    }
    const { diagnostics } = compile(JSON.stringify(beExport, null, 2), "json")
    expect(diagnostics).toEqual([])
  })

  it("allows empty string right in condition leaves", () => {
    const src = JSON.stringify({
      resources: [{ key: "doc", actions: { read: {} } }],
      condition_sets: [
        {
          key: "everyone",
          type: "userset",
          conditions: { all_of: [{ all_of: [{ left: "user.key", operator: "NOT_EQUALS", right: "" }] }] },
        },
      ],
      condition_set_rules: [{ userSet: "everyone", permission: "doc:read", resourceSet: "doc" }],
    })
    const { diagnostics } = compile(src, "json")
    expect(diagnostics).toEqual([])
  })

  it("rejects legacy Permit conditions (allOf / attribute maps) and empty conditions", () => {
    const src = JSON.stringify({
      resources: [{ key: "doc", actions: { read: {} } }],
      condition_sets: [
        { key: "legacy", type: "userset", conditions: { allOf: [{ "user.plan": { equals: "pro" } }] } },
        { key: "empty_outer", type: "userset", conditions: { all_of: [] } },
        { key: "empty_group", type: "userset", conditions: { all_of: [{ all_of: [] }] } },
        {
          key: "unwrapped_leaf",
          type: "userset",
          conditions: { all_of: [{ left: "user.plan", operator: "EQUALS", right: "pro" }] },
        },
        {
          key: "bad_leaf",
          type: "userset",
          conditions: {
            all_of: [
              {
                all_of: [
                  { left: "user.age", operator: "BOGUS", right: 10 },
                  { left: "user.role", operator: "EQUALS_REF", right: "not_a_path" },
                  { left: "user.score", operator: "GREATER_THAN", right: "abc" },
                  { left: "resource.owner", operator: "EQUALS", right: "alice" },
                ],
              },
            ],
          },
        },
      ],
    })
    const { diagnostics } = compile(src, "json")
    const msgs = diagnostics.filter((d) => d.severity === "error").map((d) => d.message)
    expect(msgs.some((m) => m.includes("uses legacy 'allOf'"))).toBe(true)
    expect(msgs.some((m) => m.includes("at least one condition group"))).toBe(true)
    expect(msgs.some((m) => m.includes("at least one leaf condition"))).toBe(true)
    expect(msgs.some((m) => m.includes("must wrap leaf conditions"))).toBe(true)
    expect(msgs.some((m) => m.includes("invalid operator 'BOGUS'"))).toBe(true)
    expect(msgs.some((m) => m.includes("requires string 'right'"))).toBe(true)
    expect(msgs.some((m) => m.includes("requires an attribute path in 'right'"))).toBe(true)
    expect(msgs.some((m) => m.includes("requires a numeric string in 'right'"))).toBe(true)
    expect(msgs.some((m) => m.includes("User set 'bad_leaf' cannot read 'resource.owner'"))).toBe(true)
  })

  it("rejects legacy actions array, string relations, missing top-level role key, extends, and wildcards", () => {
    const src = JSON.stringify({
      resources: [
        {
          key: "doc",
          actions: ["read"],
          relations: { parent: "folder", alt: { subject_resource: "folder" } },
          roles: {
            viewer: { permissions: ["*"] },
            editor: { permissions: ["read"], extends: ["viewer"] },
          },
        },
      ],
      roles: [{ name: "Missing Key", permissions: ["doc:read"] }],
      condition_sets: [
        { key: "u", type: "userset", conditions: { all_of: [{ all_of: [{ left: "user.key", operator: "NOT_EQUALS", right: "-" }] }] } },
      ],
      condition_set_rules: [{ userSet: "u", permission: "doc:*", resourceSet: "doc" }],
    })
    const { diagnostics } = compile(src, "json")
    const msgs = diagnostics.filter((d) => d.severity === "error").map((d) => d.message)
    expect(msgs.some((m) => m.includes("'actions' must be an object map"))).toBe(true)
    expect(msgs.some((m) => m.includes("relation 'parent' must be an object"))).toBe(true)
    expect(msgs.some((m) => m.includes("use 'resource', not 'subject_resource'"))).toBe(true)
    expect(msgs.some((m) => m.includes("Top-level role '#0' requires string 'key'"))).toBe(true)
    expect(msgs.some((m) => m.includes("cannot use '*' wildcard; inline roles must list bare action keys"))).toBe(true)
    expect(msgs.some((m) => m.includes("cannot use 'extends'"))).toBe(true)
    expect(msgs.some((m) => m.includes("cannot use '*' wildcard; specify explicit 'resource:action'"))).toBe(true)
  })

  it("enforces resource declaration ordering for relations and sorts automatically on printJson", () => {
    const unordered = JSON.stringify({
      resources: [
        { key: "document", actions: { read: {} }, relations: { parent: { resource: "folder" } } },
        { key: "folder", actions: { read: {} } },
      ],
    })
    const { diagnostics } = compile(unordered, "json")
    expect(diagnostics.some((d) => d.severity === "warning" && d.message.includes("appears later in 'resources'"))).toBe(true)
    expect(diagnostics.some((d) => d.severity === "error" && d.message.includes("appears later in 'resources'"))).toBe(false)

    const dsl = `resource document {
  actions read
  relations { parent: folder }
}
resource folder {
  actions read
}
`
    const exported = printJson(parseDsl(dsl).file)
    const parsed = JSON.parse(exported)
    expect(parsed.resources.map((r: { key: string }) => r.key)).toEqual(["folder", "document"])
    expect(compile(exported, "json").diagnostics).toEqual([])
  })

  it("rejects roles on users[] and validates role_assignments, relationship_tuples, menus, and project_detail", () => {
    const src = JSON.stringify({
      resources: [{ key: "doc", actions: { read: {} }, attributes: { bad: { type: "invalid_type" } } }],
      roles: [{ key: "admin", permissions: ["doc:read"] }],
      resource_menus: [{ key: "m1", device: "TV", viewOrder: 1.5, parentKey: "missing", roles: ["ghost"] }],
      project_detail: { appVersion: 123, userManual: "not_an_array" },
      users: [{ key: "alice", roles: [{ role: "admin", tenant: "default" }] }],
      role_assignments: [{ user: "ghost_user", role: "admin", resourceInstance: "bad_ref" }],
      relationship_tuples: [{ subject: "missing_colon", relation: "parent", object: "also_missing" }],
    })
    const { diagnostics } = compile(src, "json")
    const errors = diagnostics.filter((d) => d.severity === "error").map((d) => d.message)
    const warnings = diagnostics.filter((d) => d.severity === "warning").map((d) => d.message)
    expect(errors.some((m) => m.includes("invalid type 'invalid_type'"))).toBe(true)
    expect(errors.some((m) => m.includes("'device' must be one of WEBSITE, MOBILE, TABLET"))).toBe(true)
    expect(errors.some((m) => m.includes("'viewOrder' must be an integer"))).toBe(true)
    expect(errors.some((m) => m.includes("project_detail.appVersion"))).toBe(true)
    expect(errors.some((m) => m.includes("project_detail.userManual"))).toBe(true)
    expect(errors.some((m) => m.includes("User 'alice' cannot contain 'roles'"))).toBe(true)
    expect(errors.some((m) => m.includes("user 'ghost_user' is not declared in 'users'"))).toBe(true)
    expect(errors.some((m) => m.includes("must use 'type:key' format"))).toBe(true)
    expect(errors.some((m) => m.includes("must use 'resource:key' format"))).toBe(true)
    expect(warnings.some((m) => m.includes("unknown parent_key 'missing'"))).toBe(true)
    expect(warnings.some((m) => m.includes("unknown role 'ghost'"))).toBe(true)
  })

  it("supports all 22 native schema operators in validation, evaluation, and JSON <-> DSL round-trip", () => {
    const policy = {
      resources: [
        {
          key: "doc",
          actions: { read: {} },
          attributes: {
            num: { type: "number" },
            text: { type: "string" },
            tags: { type: "array" },
            owner: { type: "string" },
          },
        },
      ],
      roles: [],
      condition_sets: [
        {
          key: "all_ops_users",
          type: "userset",
          conditions: {
            all_of: [
              {
                all_of: [
                  { left: "user.a", operator: "EQUALS", right: "x" },
                  { left: "user.a", operator: "NOT_EQUALS", right: "y" },
                  { left: "user.a", operator: "EQUALS_REF", right: "user.b" },
                  { left: "user.a", operator: "NOT_EQUALS_REF", right: "user.c" },
                  { left: "user.tags", operator: "CONTAINS", right: "t1" },
                  { left: "user.tags", operator: "CONTAINS_REF", right: "user.a" },
                  { left: "user.tags", operator: "ARRAY_LENGTH", right: "2" },
                  { left: "user.tags", operator: "ARRAY_LENGTH_GREATER", right: "1" },
                  { left: "user.tags", operator: "ARRAY_LENGTH_LESS", right: "3" },
                  { left: "user.sub", operator: "SUBSET_OF_REF", right: "user.tags" },
                  { left: "user.tags", operator: "SUPERSET_OF_REF", right: "user.sub" },
                  { left: "user.tags", operator: "INTERSECTS_WITH_REF", right: "user.other" },
                  { left: "user.name", operator: "STRING_CONTAINS", right: "ali" },
                  { left: "user.name", operator: "STRING_CONTAINS_REF", right: "user.nick" },
                  { left: "user.score", operator: "GREATER_THAN", right: "5" },
                  { left: "user.score", operator: "LESS_THAN", right: "20" },
                  { left: "user.score", operator: "GREATER_THAN_OR_EQUAL", right: "10" },
                  { left: "user.score", operator: "LESS_THAN_OR_EQUAL", right: "10" },
                  { left: "user.score", operator: "GREATER_THAN_REF", right: "user.low" },
                  { left: "user.score", operator: "LESS_THAN_REF", right: "user.high" },
                  { left: "user.score", operator: "GREATER_THAN_OR_EQUAL_REF", right: "user.eq" },
                  { left: "user.score", operator: "LESS_THAN_OR_EQUAL_REF", right: "user.eq" },
                ],
              },
            ],
          },
        },
      ],
      condition_set_rules: [{ userSet: "all_ops_users", permission: "doc:read", resourceSet: "doc" }],
      resource_instances: [{ key: "d1", resource: "doc" }],
      users: [
        {
          key: "alice",
          attributes: {
            a: "x",
            b: "x",
            c: "z",
            tags: ["t1", "x"],
            sub: ["t1"],
            other: ["x", "q"],
            name: "alice_smith",
            nick: "ali",
            score: 10,
            low: 5,
            high: 15,
            eq: 10,
          },
        },
      ],
    }

    const used = new Set(policy.condition_sets[0].conditions.all_of[0].all_of.map((c) => c.operator))
    expect(used.size).toBe(NATIVE_OPERATORS.length)

    const src = JSON.stringify(policy, null, 2)
    const { file, diagnostics } = compile(src, "json")
    expect(diagnostics).toEqual([])
    expect(new Engine(file!).check({ user: "alice", action: "read", resource: "doc:d1" }).allowed).toBe(true)

    const dsl = printDsl(file!)
    const fromDsl = parseDsl(dsl).file
    expect(new Engine(fromDsl).check({ user: "alice", action: "read", resource: "doc:d1" }).allowed).toBe(true)
    const backToJson = printJson(fromDsl)
    expect(compile(backToJson, "json").diagnostics).toEqual([])
  })

  it("enforces grantedTo.when.noDirectRolesOnObject in Engine", () => {
    const src = JSON.stringify({
      resources: [
        { key: "folder", actions: { read: {} }, roles: { owner: { permissions: ["read"] } } },
        {
          key: "doc",
          actions: { read: {}, edit: {} },
          relations: { parent: { resource: "folder" } },
          roles: {
            viewer: { permissions: ["read"] },
            editor: {
              permissions: ["read", "edit"],
              grantedTo: {
                when: { noDirectRolesOnObject: true },
                usersWithRole: [{ role: "owner", onResource: "folder", linkedByRelation: "parent" }],
              },
            },
          },
        },
      ],
      roles: [],
      resource_instances: [
        { key: "f1", resource: "folder" },
        { key: "d1", resource: "doc" },
        { key: "d2", resource: "doc" },
      ],
      users: [{ key: "alice" }],
      role_assignments: [
        { user: "alice", role: "owner", resourceInstance: "folder:f1" },
        { user: "alice", role: "viewer", resourceInstance: "doc:d2" },
      ],
      relationship_tuples: [
        { subject: "folder:f1", relation: "parent", object: "doc:d1" },
        { subject: "folder:f1", relation: "parent", object: "doc:d2" },
      ],
    })
    const { file, diagnostics } = compile(src, "json")
    expect(diagnostics).toEqual([])
    const engine = new Engine(file!)
    expect(engine.check({ user: "alice", action: "edit", resource: "doc:d1" }).allowed).toBe(true)
    expect(engine.check({ user: "alice", action: "edit", resource: "doc:d2" }).allowed).toBe(false)
    expect(engine.check({ user: "alice", action: "read", resource: "doc:d2" }).allowed).toBe(true)
  })
})

describe("text edits", async () => {
  const { applyMutation } = await import("../edits")
  const src = `// keep me\nresource doc { actions read role viewer: read }\n\nuser ann\n\nrelate doc:a parent doc:b\nassert ann can read doc:a\n`

  it("adds a tuple next to the other tuples and keeps comments", () => {
    const out = applyMutation(src, "dsl", { op: "addTuple", tuple: { subject: "doc:x", relation: "parent", object: "doc:y" } })
    expect(out).toContain("// keep me")
    expect(out).toContain("relate doc:a parent doc:b\nrelate doc:x parent doc:y\nassert")
  })

  it("removes a test line", () => {
    const out = applyMutation(src, "dsl", { op: "removeTest", index: 0 })
    expect(out).not.toContain("assert")
    expect(out.endsWith("doc:b\n")).toBe(true)
  })

  it("adds an assignment and removes a user with its assignments", () => {
    let out = applyMutation(src, "dsl", { op: "addAssignment", user: "ann", assignment: { role: "viewer", resource_instance: "doc:a" } })
    expect(out).toContain("user ann\nassign ann viewer on doc:a\n")
    out = applyMutation(out, "dsl", { op: "removeUser", key: "ann" })
    expect(out).not.toMatch(/ann viewer|user ann/)
  })

  it("edits JSON policies using top-level schema sections and preserves tests in playground JSON", () => {
    const json = JSON.stringify({ resources: [{ key: "doc", actions: { read: {} } }] })
    let out = applyMutation(json, "json", { op: "addUser", user: { key: "ann", attributes: { x: 1 } } })
    expect(JSON.parse(out).users).toEqual([{ key: "ann", attributes: { x: 1 } }])
    expect(JSON.parse(out).data).toBeUndefined()
    out = applyMutation(out, "json", { op: "addTest", test: { user: "ann", action: "read", resource: "doc", expected: false } })
    expect(JSON.parse(out).tests).toEqual([{ user: "ann", action: "read", resource: "doc", expected: false }])
    expect(JSON.parse(printJson(parseJson(out), { tests: false })).tests).toBeUndefined()
  })
})

describe("matrix schema edits", async () => {
  const { applyMutation } = await import("../edits")
  const src = `resource folder { actions read role editor: read }
resource doc {
  actions read, edit, delete
  relations { parent: folder }
  // viewers only read
  role viewer: read
  derive editor from folder#editor via parent
}

role admin: doc:*
userset pros where user.plan == "pro"
permit pros to doc: read
`

  it("rewrites a top-level role line in place", () => {
    const out = applyMutation(src, "dsl", { op: "setRolePermissions", role: "admin", permissions: ["doc:read", "doc:edit"] })
    expect(out).toContain("role admin: doc:read, doc:edit\n")
    expect(out).toContain("// viewers only read")
  })

  it("rewrites a resource role, and adds a statement for a role that only had derive lines", () => {
    let out = applyMutation(src, "dsl", {
      op: "setResourceRolePermissions",
      resource: "doc",
      role: "viewer",
      permissions: ["read", "edit"],
    })
    expect(out).toContain("  role viewer: read, edit\n")
    out = applyMutation(out, "dsl", { op: "setResourceRolePermissions", resource: "doc", role: "editor", permissions: ["edit"] })
    expect(out).toMatch(/derive editor from folder#editor via parent\n {2}role editor: edit\n\}/)
    expect(compile(out, "dsl").diagnostics.filter((d) => d.severity === "error")).toEqual([])
  })

  it("rewrites, merges and removes permit lines", () => {
    let out = applyMutation(src, "dsl", {
      op: "setRuleActions",
      userSet: "pros",
      target: "doc",
      resource: "doc",
      actions: ["read", "edit"],
    })
    expect(out).toContain("permit pros to doc: read, edit\n")
    out = applyMutation(out, "dsl", { op: "setRuleActions", userSet: "pros", target: "doc", resource: "doc", actions: [] })
    expect(out).not.toContain("permit")
    out = applyMutation(out, "dsl", { op: "setRuleActions", userSet: "pros", target: "doc", resource: "doc", actions: ["delete"] })
    expect(out.trimEnd().endsWith("permit pros to doc: delete")).toBe(true)
  })

  it("prints wildcard permissions unquoted", () => {
    const out = applyMutation(src, "dsl", { op: "setRolePermissions", role: "admin", permissions: ["doc:*", "folder:read"] })
    expect(out).toContain("role admin: doc:*, folder:read\n")
  })

  it("adds roles", () => {
    let out = applyMutation(src, "dsl", { op: "addRole", key: "auditor" })
    expect(out).toContain("role admin: doc:*\nrole auditor\n")
    out = applyMutation(out, "dsl", { op: "addResourceRole", resource: "folder", key: "owner" })
    expect(out).toContain("resource folder { actions read role editor: read role owner }")
    expect(compile(out, "dsl").file?.schema.resources[0].roles?.owner).toEqual({ permissions: [] })
  })

  it("edits JSON policies", () => {
    const json = printJson(compile(src, "dsl").file!)
    const out = applyMutation(json, "json", { op: "setRuleActions", userSet: "pros", target: "doc", resource: "doc", actions: ["edit"] })
    expect(JSON.parse(out).condition_set_rules).toEqual([{ userSet: "pros", permission: "doc:edit", resourceSet: "doc" }])
  })
})

describe("engine on cyclic relationships", () => {
  const src = `resource folder {
  actions read
  relations { parent: folder }
  role viewer: read
  derive viewer from folder#viewer via parent
}
user ann
assign ann viewer on folder:a
relate folder:a parent folder:b
relate folder:b parent folder:c
relate folder:c parent folder:b
assert ann can read folder:c
assert ann can read folder:b
assert bob cannot read folder:c
`
  it("terminates and still finds roles through the cycle, in any order", () => {
    const file = compile(src, "dsl").file!
    for (const order of [file.tests, [...file.tests].reverse()]) {
      const engine = new Engine(file)
      for (const t of order) expect(engine.check(t).allowed).toBe(t.expected)
    }
  })
})

describe("user guide syntax example", async () => {
  const { SYNTAX_EXAMPLE } = await import("@/components/docs/syntax-example")
  it("parses without problems, passes its tests and exports valid schema JSON", () => {
    const { file, diagnostics } = compile(SYNTAX_EXAMPLE, "dsl")
    expect(diagnostics).toEqual([])
    const engine = new Engine(file!)
    for (const t of file!.tests) expect({ t, allowed: engine.check(t).allowed }).toEqual({ t, allowed: t.expected })

    const jsonText = printJson(file!)
    expect(compile(jsonText, "json").diagnostics).toEqual([])
    const viaJson = parseJson(jsonText)
    const jsonEngine = new Engine(viaJson)
    for (const t of file!.tests) expect({ t, allowed: jsonEngine.check(t).allowed }).toEqual({ t, allowed: t.expected })
  })
})
