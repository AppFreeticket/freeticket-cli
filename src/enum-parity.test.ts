import { readFileSync } from "node:fs";
import type { Command } from "commander";
import { expect, test } from "vitest";
import { program } from "./program";

/**
 * Every list of values the help shows (`A | B | C`) must be the contract's.
 * They are written by hand, so without this a value added to the API never
 * reaches the CLI and nothing fails.
 *
 * A new list has to be added to SOURCES: the first test fails until it is.
 */
type Source = [
  spec: "openapi.json" | "admin-openapi.json",
  op: string,
  field: string,
];

const V1 = "openapi.json";
const ADMIN = "admin-openapi.json";
const SOURCES: Record<string, Source> = {
  "events list --status": [V1, "get /events", "status"],
  "settlements list --status": [V1, "get /settlements", "status"],
  "settlements list --kind": [V1, "get /settlements", "kind"],
  "staff set-role role": [V1, "patch /staff/{id}/role", "role"],
  "staff set-access accessType": [V1, "put /staff/{id}/access", "accessType"],
  "staff set-access sections": [V1, "put /staff/{id}/access", "sections"],
  "reports summary --period": [V1, "get /reports/summary", "period"],
  "reports reconciliation --match": [
    V1,
    "get /reports/reconciliation",
    "match_status",
  ],
  "reports timeseries --interval": [V1, "get /reports/timeseries", "interval"],
  "reports inventory --group-by": [V1, "get /reports/inventory", "groupBy"],
  "admin workspaces plan planSlug": [
    ADMIN,
    "post /workspaces/{id}/plan",
    "planSlug",
  ],
  "admin settlements list --status": [ADMIN, "get /settlements", "status"],
  "admin crm campaigns list --channel": [
    ADMIN,
    "get /crm/campaigns",
    "channel",
  ],
  "admin crm campaigns list --status": [ADMIN, "get /crm/campaigns", "status"],
  "admin crm events search --purpose": [ADMIN, "get /crm/events", "purpose"],
};

/** Contract values the CLI leaves out on purpose. */
const OMITTED: Record<string, string[]> = {
  // Platform role, not a staff role.
  "staff set-role role": ["SUPER_ADMIN"],
};

// biome-ignore lint/suspicious/noExplicitAny: raw OpenAPI
type Json = any;

const LIST = String.raw`[\w-]+(?: \| [\w-]+)+`;

function helpText(cmd: Command): string {
  let out = "";
  cmd.configureOutput({
    writeOut: (s) => {
      out += s;
    },
  });
  cmd.outputHelp();
  return out;
}

/** `command --flag` / `command field` → the values its help lists. */
function helpLists(cmd: Command, path: string[] = []): [string, string[]][] {
  return cmd.commands.flatMap((sub) => {
    const p = [...path, sub.name()];
    const found: [string, string[]][] = [];
    const add = (name: string, list?: string) => {
      if (list) found.push([[...p, name].join(" "), list.split(/ ?\| ?/)]);
    };
    for (const o of sub.options)
      add(o.long ?? "", o.description.match(LIST)?.[0]);
    for (const m of helpText(sub).matchAll(
      new RegExp(`^(\\w+): (${LIST})$`, "gm"),
    ))
      add(m[1] ?? "", m[2]);
    for (const m of sub.description().matchAll(/"(\w+)":"(\w+(?:\|\w+)+)"/g))
      add(m[1] ?? "", m[2]);
    return [...found, ...helpLists(sub, p)];
  });
}

function contractList([spec, op, field]: Source): string[] {
  const doc: Json = JSON.parse(readFileSync(spec, "utf8"));
  const [method, path] = op.split(" ") as [string, string];
  const operation = doc.paths[path]?.[method];
  if (!operation) throw new Error(`${op} is not in ${spec}`);
  const deref = (s: Json): Json =>
    s?.$ref ? deref(doc.components.schemas[s.$ref.split("/").pop()]) : s;
  const values = (s: Json): string[] => {
    const d = deref(s);
    if (!d) return [];
    return [
      ...(d.enum ?? []),
      ...(d.items ? values(d.items) : []),
      ...[...(d.anyOf ?? []), ...(d.oneOf ?? [])].flatMap(values),
    ].filter((v) => v !== null);
  };
  const body = deref(
    operation.requestBody?.content?.["application/json"]?.schema,
  );
  return values(
    operation.parameters?.find((p: Json) => p.name === field)?.schema ??
      body?.properties?.[field],
  );
}

const lists = helpLists(program);

test("every list of values in the help is compared with the contract", () => {
  expect(lists.map(([key]) => key).sort()).toEqual(Object.keys(SOURCES).sort());
});

test.each(lists)("%s lists the contract's values", (key, listed) => {
  const source = SOURCES[key];
  if (!source) return; // reported by the test above
  const contract = contractList(source);
  expect(contract.length).toBeGreaterThan(0);
  for (const v of OMITTED[key] ?? []) expect(contract).toContain(v);
  expect([...listed].sort()).toEqual(
    contract.filter((v) => !OMITTED[key]?.includes(v)).sort(),
  );
});
