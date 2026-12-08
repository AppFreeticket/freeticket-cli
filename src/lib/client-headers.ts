import type { Command } from "commander";
import pkg from "../../package.json" with { type: "json" };

/**
 * Who is calling free-admin, sent on every request so it (and its PostHog
 * `api_request` event) can tell the CLI apart from the MCP:
 *
 *   X-FT-Client          "cli"
 *   X-FT-Client-Name     "ft"
 *   X-FT-Client-Version  this package's version
 *   X-FT-Command         the command path, e.g. "events list"
 *
 * That is all the CLI reports, and only to the FreeTicket API it already
 * talks to: nothing else leaves the user's machine. The command path is built
 * from command NAMES only, never from arguments or option values, so no id,
 * email, slug or flag value can end up in it.
 */

/** Same cap and charset free-admin applies to X-FT-Command. */
const COMMAND_MAX = 64;

let currentCommand: string | undefined;

/**
 * The command path of a commander action command: its name and its parents'
 * names, without the root program (`ft`). `ft events get evt_1 --json` →
 * "events get".
 */
export function commandPath(cmd: Command): string {
  const names: string[] = [];
  for (let c: Command | null = cmd; c?.parent; c = c.parent)
    names.unshift(c.name());
  return names
    .join(" ")
    .replace(/[^a-z0-9 _:-]/gi, "")
    .slice(0, COMMAND_MAX)
    .trim();
}

/** Set once per run by the preAction hook in program.ts. */
export function setCommand(cmd: Command | string | undefined): void {
  currentCommand =
    typeof cmd === "string" || cmd === undefined ? cmd : commandPath(cmd);
}

/** The X-FT-* headers for one request. */
export function clientHeaders(
  command: string | undefined = currentCommand,
): Record<string, string> {
  return {
    "X-FT-Client": "cli",
    "X-FT-Client-Name": "ft",
    "X-FT-Client-Version": pkg.version,
    ...(command ? { "X-FT-Command": command } : {}),
  };
}

type WithInterceptors = {
  // Optional: test doubles of the generated clients carry no interceptors.
  interceptors?: {
    request: { use(fn: (r: Request) => Request | Promise<Request>): unknown };
  };
};

/**
 * Adds the headers to every request of a generated client. The interceptor
 * reads the command at request time and survives `setConfig`, so the singleton
 * clients need it once.
 */
export function withClientHeaders<C extends WithInterceptors>(client: C): C {
  client.interceptors?.request.use((request) => {
    for (const [k, v] of Object.entries(clientHeaders()))
      request.headers.set(k, v);
    return request;
  });
  return client;
}
