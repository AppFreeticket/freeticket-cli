import type { Command } from "commander";
import { client } from "../client/client.gen";
import { CONTRACT_VERSION, ROUTES } from "../client/routes.gen";
import { configureClient, fail, unwrap } from "../lib/api";
import { clientHeaders } from "../lib/client-headers";
import { confirmOrExit, parseData } from "../lib/input";
import { print } from "../lib/output";

type Route = (typeof ROUTES)[number];

/** `/events/{id}/dates` → a regex that matches one concrete path. */
function templateRegex(template: string): RegExp {
  const body = template
    .split(/\{[^}]+\}/)
    .map((part) => part.replace(/[.*+?^$()|[\]\\]/g, "\\$&"))
    .join("[^/]+");
  return new RegExp(`^${body}$`);
}

/** One char per segment, literal (0) before parameter (1): sorts literal-first. */
function specificity(template: string): string {
  return template
    .split("/")
    .map((seg) => (seg.startsWith("{") ? "1" : "0"))
    .join("");
}

/**
 * Finds the contract operation a concrete request hits. Literal routes win
 * over templated ones (`/events/search` before `/events/{id}`), like the
 * backend's own router. Returns the methods the path does accept when the
 * method is wrong, so the error can say which ones.
 */
export function matchRoute(
  method: string,
  path: string,
  routes: readonly Route[] = ROUTES,
): { route?: Route; allowed: string[] } {
  const hits = routes
    .filter((r) => templateRegex(r.path).test(path))
    .sort((a, b) => specificity(a.path).localeCompare(specificity(b.path)));
  const best = hits[0]?.path;
  const sameTemplate = hits.filter((r) => r.path === best);
  return {
    route: sameTemplate.find((r) => r.method === method),
    allowed: sameTemplate.map((r) => r.method),
  };
}

/** `"/api/v1/events?q=x"` → `{ path: "/events", query: { q: "x" } }`. */
export function splitPath(input: string): {
  path: string;
  query: URLSearchParams;
} {
  const [rawPath = "", rawQuery = ""] = input.split("?", 2);
  let path = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
  path = path.replace(/^\/api\/v1(?=\/)/, "").replace(/\/+$/, "") || "/";
  return { path, query: new URLSearchParams(rawQuery) };
}

function collect(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

function parsePair(raw: string, sep: string, flag: string): [string, string] {
  const i = raw.indexOf(sep);
  if (i <= 0) fail(`Invalid ${flag} "${raw}". Use name${sep}value.`);
  return [raw.slice(0, i).trim(), raw.slice(i + 1).trim()];
}

function printRoutes(filter?: string, json?: boolean): void {
  const needle = filter?.toLowerCase();
  const rows = ROUTES.filter(
    (r) =>
      !needle ||
      `${r.method} ${r.path} ${r.operationId} ${r.summary}`
        .toLowerCase()
        .includes(needle),
  );
  print(
    rows.map(({ method, path, operationId }) => ({
      method,
      path,
      operationId,
    })),
    { json },
  );
  console.error(
    `(B2B contract ${CONTRACT_VERSION}: ${rows.length} operations)`,
  );
}

/**
 * `ft api <method> <path>`: raw access to every operation of the B2B contract
 * (/api/v1), with the stored credentials and workspace. The route is checked
 * against the committed contract before anything is sent; writes confirm
 * first, like every other mutating command.
 */
export function registerApi(program: Command): void {
  program
    .command("api")
    .description(
      "Call any operation of the B2B contract (/api/v1) with your credentials",
    )
    .argument("[method]", "GET, POST, PUT, PATCH or DELETE")
    .argument("[path]", "path under /api/v1, e.g. /raffles/my-raffle")
    .option("--list", "list the contract's operations ([method] filters them)")
    .option("-q, --query <name=value>", "query parameter (repeatable)", collect)
    .option(
      "-H, --header <name:value>",
      "extra header, e.g. Idempotency-Key or X-Customer-Session (repeatable)",
      collect,
    )
    .option("-d, --data <json>", "JSON body: inline or @path/to/file.json")
    .option("--workspace <id>", "act on this workspace")
    .option("--yes", "skip the confirmation for writes")
    .option("--json", "JSON output for --list (responses are always JSON)")
    .addHelpText(
      "after",
      `
Examples:
  ft api --list raffles
  ft api GET /raffles/my-raffle
  ft api GET /sales -q status=CONFIRMED -q limit=50
  ft api POST /venues -d '{"name":"Teatro","address":"Cra 7","city":"Bogotá","country":"CO"}'

Prints the response body as JSON (text bodies such as CSV as-is). A 302 to a
signed download prints { "url": … }. Errors exit 1 with the API's code.`,
    )
    .action(
      async (
        methodArg: string | undefined,
        pathArg: string | undefined,
        opts,
      ) => {
        if (opts.list) return printRoutes(methodArg, opts.json);
        if (!methodArg || !pathArg)
          fail(
            "Usage: ft api <method> <path>",
            "See every operation with `ft api --list [filter]`.",
          );
        const method = methodArg.toUpperCase();
        const { path, query } = splitPath(pathArg);
        for (const q of (opts.query as string[] | undefined) ?? []) {
          const [k, v] = parsePair(q, "=", "--query");
          query.append(k, v);
        }
        const { route, allowed } = matchRoute(method, path);
        if (!route)
          fail(
            allowed.length
              ? `${path} does not accept ${method} (it accepts ${allowed.join(", ")}).`
              : `${method} ${path} is not in the B2B contract ${CONTRACT_VERSION}.`,
            "See every operation with `ft api --list [filter]`.",
          );
        const body = opts.data !== undefined ? parseData(opts.data) : undefined;
        const headers: Record<string, string> = {};
        for (const h of (opts.header as string[] | undefined) ?? []) {
          const [k, v] = parsePair(h, ":", "--header");
          headers[k] = v;
        }

        configureClient(opts.workspace);
        const cfg = client.getConfig();
        const ws = (cfg.headers as Record<string, string> | undefined)?.[
          "X-Workspace-Id"
        ];
        if (method !== "GET")
          await confirmOrExit(
            `${method} ${path} (${route.operationId})${ws ? ` on workspace ${ws}` : ""}?`,
            opts.yes,
          );

        const qs = query.toString();
        const res = await fetch(`${cfg.baseUrl}${path}${qs ? `?${qs}` : ""}`, {
          method,
          redirect: "manual",
          headers: {
            ...clientHeaders(),
            ...(cfg.headers as Record<string, string>),
            ...(body !== undefined
              ? { "Content-Type": "application/json" }
              : {}),
            ...headers,
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });

        const location = res.headers.get("location");
        if (res.status >= 300 && res.status < 400 && location)
          return print({ url: location }, { json: true });
        const text = await res.text();
        const isJson = res.headers.get("content-type")?.includes("json");
        const parsed = isJson && text ? JSON.parse(text) : undefined;
        if (!res.ok) unwrap({ data: undefined, error: parsed, response: res });
        if (parsed !== undefined) print(parsed, { json: true });
        else if (text)
          process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
      },
    );
}
