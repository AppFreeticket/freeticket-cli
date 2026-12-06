import { readFileSync } from "node:fs";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONTRACT_VERSION, ROUTES } from "../client/routes.gen";
import { matchRoute, registerApi, splitPath } from "./api";

vi.mock("../lib/api", async (orig) => ({
  ...(await orig<typeof import("../lib/api")>()),
  configureClient: vi.fn(),
}));
vi.mock("../client/client.gen", () => ({
  client: {
    getConfig: () => ({
      baseUrl: "https://api.test/api/v1",
      headers: { Authorization: "Bearer ft_test", "X-Workspace-Id": "ws_1" },
    }),
  },
}));

const spec = JSON.parse(readFileSync("openapi.json", "utf8")) as {
  info: { version: string };
  paths: Record<string, Record<string, unknown>>;
};

describe("route table", () => {
  it("is generated from the committed contract", () => {
    expect(CONTRACT_VERSION).toBe(spec.info.version);
    const ops = Object.entries(spec.paths).flatMap(([p, item]) =>
      Object.keys(item)
        .filter((m) => ["get", "post", "put", "patch", "delete"].includes(m))
        .map((m) => `${m.toUpperCase()} ${p}`),
    );
    expect(ROUTES.map((r) => `${r.method} ${r.path}`).sort()).toEqual(
      ops.sort(),
    );
  });

  it("reaches every operation of the contract through `ft api`", () => {
    // A concrete path per template: each {param} becomes a sample value.
    const unreachable = ROUTES.filter((r) => {
      const concrete = r.path.replace(/\{[^}]+\}/g, "x_1");
      return (
        matchRoute(r.method, concrete).route?.operationId !== r.operationId
      );
    }).map((r) => `${r.method} ${r.path}`);
    // A literal segment that collides with a param of another template still
    // resolves (literal wins), so only genuine shadowing would show up here.
    expect(unreachable).toEqual([]);
  });
});

describe("matchRoute", () => {
  it("matches templated paths and prefers literal segments", () => {
    expect(matchRoute("GET", "/raffles/gran-sorteo").route?.operationId).toBe(
      "getRafflesSlug",
    );
    expect(matchRoute("POST", "/venues").route?.operationId).toBe("postVenues");
  });

  it("names the accepted methods when the method is wrong", () => {
    const { route, allowed } = matchRoute("DELETE", "/raffles/x");
    expect(route).toBeUndefined();
    expect(allowed).toEqual(["GET"]);
  });

  it("rejects paths outside the contract", () => {
    expect(matchRoute("GET", "/nope").allowed).toEqual([]);
  });
});

describe("splitPath", () => {
  it("drops the /api/v1 prefix, a trailing slash and keeps the query", () => {
    const { path, query } = splitPath("/api/v1/sales/?status=CONFIRMED");
    expect(path).toBe("/sales");
    expect(query.get("status")).toBe("CONFIRMED");
    expect(splitPath("events").path).toBe("/events");
  });
});

describe("ft api", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let out: string;
  beforeEach(() => {
    out = "";
    fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ data: { slug: "x" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(process.stdout, "write").mockImplementation((s) => {
      out += String(s);
      return true;
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function run(...args: string[]) {
    const program = new Command().exitOverride();
    registerApi(program);
    return program.parseAsync(["node", "ft", "api", ...args]);
  }

  it("sends a read with the stored credentials, query and headers", async () => {
    await run(
      "get",
      "/raffles/gran-sorteo",
      "-q",
      "a=1",
      "-H",
      "X-Customer-Session: sess",
    );
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.test/api/v1/raffles/gran-sorteo?a=1");
    expect(init.method).toBe("GET");
    expect(init.headers).toMatchObject({
      Authorization: "Bearer ft_test",
      "X-Workspace-Id": "ws_1",
      "X-Customer-Session": "sess",
    });
    expect(JSON.parse(out)).toEqual({ data: { slug: "x" } });
  });

  it("sends a write with --yes and a JSON body", async () => {
    await run("post", "/venues", "-d", '{"name":"Teatro"}', "--yes");
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.method).toBe("POST");
    expect(init.body).toBe('{"name":"Teatro"}');
  });

  it("refuses a write without --yes and no TTY, before any request", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation(((
      code: number,
    ) => {
      throw new Error(`exit ${code}`);
    }) as never);
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(run("delete", "/venues/v_1")).rejects.toThrow("exit 1");
    expect(exit).toHaveBeenCalledWith(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses a route the contract does not have, before any request", async () => {
    vi.spyOn(process, "exit").mockImplementation(((code: number) => {
      throw new Error(`exit ${code}`);
    }) as never);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(run("get", "/nope")).rejects.toThrow("exit 1");
    expect(String(err.mock.calls[0]?.[0])).toContain("not in the B2B contract");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
