import type { Command } from "commander";
import { getSite, putSite } from "../client/sdk.gen";
import type { PutSiteData, Site } from "../client/types.gen";
import { configureClient, fail, unwrap } from "../lib/api";
import { confirmOrExit, parseData } from "../lib/input";
import { print } from "../lib/output";

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/** `{ hero: { title: "x" }, faq: [{ q }] }` → `hero.title`, `faq[0].q`. */
function leaves(
  value: unknown,
  path: string,
  out = new Map<string, unknown>(),
) {
  if (Array.isArray(value))
    value.forEach((v, i) => {
      leaves(v, `${path}[${i}]`, out);
    });
  else if (isObject(value))
    for (const [k, v] of Object.entries(value))
      leaves(v, path ? `${path}.${k}` : k, out);
  else if (value !== undefined) out.set(path, value);
  return out;
}

/**
 * What a body would change on the site, one line per field. `config` is a full
 * replacement, so a field the body leaves out is a change too: it is removed
 * or goes back to its default. `identity` is partial: only what is sent counts,
 * and `""` clears a value just like null.
 */
export function siteChanges(current: Site, body: Json): string[] {
  const lines: string[] = [];
  if (body.config !== undefined) {
    const before = leaves(current.config, "config");
    const after = leaves(body.config, "config");
    for (const path of new Set([...before.keys(), ...after.keys()])) {
      const from = JSON.stringify(before.get(path));
      const to = JSON.stringify(after.get(path));
      if (from !== to)
        lines.push(
          `${path}: ${from ?? "(not set)"} -> ${to ?? "(left out: removed or back to its default)"}`,
        );
    }
  }
  const before = leaves(current.identity, "identity");
  for (const [path, value] of leaves(body.identity, "identity")) {
    const from = JSON.stringify(before.get(path) ?? null);
    const to = JSON.stringify(value || null);
    if (from !== to) lines.push(`${path}: ${from} -> ${to}`);
  }
  return lines;
}

/**
 * Turns `--data` into the PUT body. The output of `ft site get --json` is
 * accepted as is, so its read-only fields are dropped when they were not
 * edited; an edited one stops the command instead of being ignored.
 */
export function siteBody(current: Site, data: unknown): Json {
  if (!isObject(data)) fail("--data must be a JSON object.");
  const { domain, status, ...body } = structuredClone(data);
  const readOnly: [string, unknown, unknown][] = [
    ["domain", domain, current.domain],
    ["status", status, current.status],
  ];
  if (isObject(body.identity)) {
    const { name, logoUrl, ...identity } = body.identity;
    readOnly.push(
      ["identity.name", name, current.identity.name],
      ["identity.logoUrl", logoUrl, current.identity.logoUrl],
    );
    body.identity = identity;
  }
  const edited = readOnly
    .filter(([, sent, now]) => sent !== undefined && sent !== now)
    .map(([path]) => path);
  if (edited.length > 0)
    fail(
      `Cannot be changed here: ${edited.join(", ")}. Nothing was saved.`,
      "Only config, identity.bio and identity.socials can be edited.",
    );
  if (body.config === undefined && body.identity === undefined)
    fail("--data needs `config`, `identity` or both.");
  return body;
}

/**
 * `ft site get|update`: the workspace's own site, on its own domain (GET/PUT
 * /site). Not the FreeTicket page of the workspace, which is `/website`.
 */
export function registerSite(program: Command): void {
  const root = program
    .command("site")
    .description("The workspace's own site, on its own domain");

  root
    .command("get")
    .description("Read the site's configuration and public identity")
    .option("--workspace <id>", "workspace override")
    .option("--json", "raw JSON output")
    .action(async (opts) => {
      configureClient(opts.workspace);
      print(unwrap(await getSite({})).data, { json: opts.json });
    });

  root
    .command("update")
    .description(
      "Save the site: shows what changes and asks first (`config` is REPLACED whole)",
    )
    .requiredOption("--data <json>", "JSON body (inline or @file.json)")
    .option("--yes", "skip confirmation (scripts); the changes are still shown")
    .option("--workspace <id>", "workspace override")
    .option("--json", "raw JSON output")
    .addHelpText(
      "after",
      `
Edit the whole configuration:
  ft site get --json > site.json
  ft site update --data @site.json

"config" replaces everything: a field you leave out is removed or goes back to
its default. "identity" (bio, socials) is partial: a field you leave out stays.`,
    )
    .action(async (opts) => {
      const data = parseData(opts.data);
      configureClient(opts.workspace);
      const current = unwrap(await getSite({})).data;
      const body = siteBody(current, data);
      const changes = siteChanges(current, body);
      if (changes.length === 0) {
        console.error("No changes: nothing was saved.");
        print(current, { json: opts.json });
        return;
      }
      console.error(
        `Changes on ${current.domain}:\n${changes.map((c) => `  ${c}`).join("\n")}`,
      );
      await confirmOrExit(`Save them on ${current.domain}?`, opts.yes);
      const saved = unwrap(
        await putSite({ body: body as PutSiteData["body"] }),
      );
      print(saved.data, { json: opts.json });
    });
}
