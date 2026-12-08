import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import pkg from "../../package.json" with { type: "json" };
import { clientHeaders, commandPath, setCommand } from "./client-headers";

afterEach(() => {
  setCommand(undefined);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("clientHeaders", () => {
  it("identifies the CLI and its version", () => {
    expect(clientHeaders()).toEqual({
      "X-FT-Client": "cli",
      "X-FT-Client-Name": "ft",
      "X-FT-Client-Version": pkg.version,
    });
  });

  it("adds the command path once one is running", () => {
    setCommand("events list");
    expect(clientHeaders()["X-FT-Command"]).toBe("events list");
  });
});

describe("commandPath", () => {
  const root = new Command("ft");
  const admin = root.command("admin");
  const ws = admin.command("workspaces");
  const del = ws.command("delete <id>");
  const events = root.command("events");
  const list = events.command("list");

  it("joins the command names without the root program", () => {
    expect(commandPath(list)).toBe("events list");
    expect(commandPath(del)).toBe("admin workspaces delete");
    expect(commandPath(root)).toBe("");
  });

  it("never carries arguments or option values, even after a parse", async () => {
    let seen = "";
    const r = new Command("ft").exitOverride();
    r.command("sales")
      .command("get <id>")
      .option("--email <email>")
      .action((_id, _opts, cmd: Command) => {
        seen = commandPath(cmd);
      });
    await r.parseAsync(["sales", "get", "sal_123", "--email", "a@b.co"], {
      from: "user",
    });
    expect(seen).toBe("sales get");
  });
});

describe("every API call of a real command carries the headers", () => {
  it("ft events get <id>: X-FT-Command is the path, the id stays out", async () => {
    vi.stubEnv("HOME", mkdtempSync(join(tmpdir(), "ft-cli-")));
    vi.stubEnv("FT_API_KEY", "ft_test_key");
    vi.stubEnv("FT_API_URL", "https://api.test");
    vi.stubEnv("FT_WORKSPACE_ID", "ws_1");
    const seen: Request[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (req: Request) => {
        seen.push(req);
        return new Response(JSON.stringify({ data: { id: "evt_SECRET_9" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(console, "log").mockImplementation(() => {});

    vi.resetModules();
    const { program } = await import("../program");
    await program.parseAsync(["events", "get", "evt_SECRET_9", "--json"], {
      from: "user",
    });

    expect(seen.length).toBeGreaterThan(0);
    for (const r of seen) {
      expect(r.headers.get("x-ft-client")).toBe("cli");
      expect(r.headers.get("x-ft-client-name")).toBe("ft");
      expect(r.headers.get("x-ft-client-version")).toBe(pkg.version);
      expect(r.headers.get("x-ft-command")).toBe("events get");
      expect(r.headers.get("authorization")).toBe("Bearer ft_test_key");
      const ft = [...r.headers.entries()]
        .filter(([k]) => k.startsWith("x-ft-"))
        .map(([, v]) => v)
        .join(" ");
      expect(ft).not.toContain("SECRET");
    }
  });
});
