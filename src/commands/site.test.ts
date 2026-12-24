import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Site } from "../client/types.gen";

const sdk = vi.hoisted(() => ({ getSite: vi.fn(), putSite: vi.fn() }));
vi.mock("../client/sdk.gen", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../client/sdk.gen")>()),
  ...sdk,
}));
vi.mock("../lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/api")>()),
  configureClient: vi.fn(),
}));

const { registerSite, siteChanges } = await import("./site");

const SITE = {
  domain: "example.com",
  status: "ACTIVE",
  config: {
    version: 1,
    modules: { shows: true, tienda: true },
    hero: { title: "Hi" },
    seo: {},
    faq: [{ q: "Q1", a: "A1" }],
  },
  identity: {
    name: "Band",
    bio: "Bio",
    logoUrl: null,
    socials: { instagram: null, tiktok: null, youtube: null },
  },
} as unknown as Site;

describe("siteChanges", () => {
  it("lists edited fields and the ones the config leaves out", () => {
    const lines = siteChanges(SITE, {
      config: { version: 1, modules: { shows: false }, hero: { title: "Hi" } },
    });
    expect(lines).toEqual([
      "config.modules.shows: true -> false",
      "config.modules.tienda: true -> (left out: removed or back to its default)",
      'config.faq[0].q: "Q1" -> (left out: removed or back to its default)',
      'config.faq[0].a: "A1" -> (left out: removed or back to its default)',
    ]);
  });

  it("treats identity as partial and an empty text as cleared", () => {
    expect(
      siteChanges(SITE, { identity: { bio: "", socials: { tiktok: "" } } }),
    ).toEqual(['identity.bio: "Bio" -> null']);
  });
});

describe("ft site update", () => {
  const tty = process.stdin.isTTY;
  let err: string;

  beforeEach(() => {
    Object.defineProperty(process.stdin, "isTTY", {
      value: false,
      configurable: true,
    });
    err = "";
    vi.spyOn(console, "error").mockImplementation((s) => {
      err += `${s}\n`;
    });
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("exited");
    }) as never);
    sdk.getSite.mockResolvedValue({
      data: { data: SITE },
      response: new Response(),
    });
    sdk.putSite.mockResolvedValue({
      data: { data: SITE },
      response: new Response(),
    });
  });
  afterEach(() => {
    Object.defineProperty(process.stdin, "isTTY", {
      value: tty,
      configurable: true,
    });
    vi.restoreAllMocks();
    sdk.getSite.mockReset();
    sdk.putSite.mockReset();
  });

  function run(data: unknown, ...flags: string[]) {
    const program = new Command();
    registerSite(program);
    return program.parseAsync(
      ["site", "update", "--data", JSON.stringify(data), ...flags],
      { from: "user" },
    );
  }

  const edited = {
    ...SITE,
    config: { ...SITE.config, hero: { title: "Bye" } },
  };

  it("shows the changes and refuses without a TTY or --yes", async () => {
    await expect(run(edited)).rejects.toThrow("exited");
    expect(err).toContain('config.hero.title: "Hi" -> "Bye"');
    expect(err).toMatch(/Refusing: .*no TTY to confirm/);
    expect(sdk.putSite).not.toHaveBeenCalled();
  });

  it("--yes saves the edited output of `site get`, without its read-only fields", async () => {
    await run(edited, "--yes");
    expect(err).toContain('config.hero.title: "Hi" -> "Bye"');
    expect(sdk.putSite).toHaveBeenCalledWith({
      body: {
        config: edited.config,
        identity: { bio: "Bio", socials: SITE.identity.socials },
      },
    });
  });

  it("saves nothing when nothing changes", async () => {
    await run(SITE, "--yes");
    expect(err).toContain("No changes");
    expect(sdk.putSite).not.toHaveBeenCalled();
  });

  it("stops on an edited read-only field", async () => {
    await expect(run({ ...edited, domain: "x.com" }, "--yes")).rejects.toThrow(
      "exited",
    );
    expect(err).toContain("Cannot be changed here: domain");
    expect(sdk.putSite).not.toHaveBeenCalled();
  });

  it("saves nothing when the current site cannot be read", async () => {
    sdk.getSite.mockResolvedValue({
      error: { error: { code: "NOT_FOUND", message: "No site" } },
      response: new Response(null, { status: 404 }),
    });
    await expect(run(edited, "--yes")).rejects.toThrow("exited");
    expect(sdk.putSite).not.toHaveBeenCalled();
  });
});
