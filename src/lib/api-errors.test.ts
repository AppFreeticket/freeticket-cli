import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { detailLines, hintFor, unwrap } from "./api";

describe("detailLines", () => {
  it("prints field errors, objects and lists of something else", () => {
    expect(detailLines([{ path: "name", message: "Required" }])).toEqual([
      "  · name: Required",
    ]);
    expect(
      detailLines({ signableFrom: "2026-12-01T10:00:00Z", zones: [{ n: 1 }] }),
    ).toEqual([
      "  · signableFrom: 2026-12-01T10:00:00Z",
      '  · zones: [{"n":1}]',
    ]);
    expect(detailLines([{ variantId: "v1", available: 0 }])).toEqual([
      '  · {"variantId":"v1","available":0}',
    ]);
    expect(detailLines(undefined)).toEqual([]);
  });
});

describe("hintFor", () => {
  it("goes by error.code first, then by status", () => {
    // Logging in again does not bring a deleted workspace back.
    expect(hintFor(401, "WORKSPACE_DELETED")).toContain("ft workspace list");
    expect(hintFor(401, "UNAUTHORIZED")).toContain("ft login");
    expect(hintFor(403, "toString")).toContain("Your role");
    expect(hintFor(429, "RATE_LIMITED", "12")).toContain("Wait 12s");
  });

  it("only knows codes the contract has", () => {
    const contract = readFileSync("openapi.json", "utf8");
    const source = readFileSync("src/lib/api.ts", "utf8");
    const codes = [...source.matchAll(/^ {2}([A-Z_]+):/gm)].map((m) => m[1]);
    expect(codes.length).toBeGreaterThan(10);
    // Sent by the API for a read-only key, not documented in the contract yet.
    const undocumented = ["READ_ONLY_KEY"];
    expect(
      codes.filter((c) => !new RegExp(`\\b${c}\\b`).test(contract)),
    ).toEqual(undocumented);
  });
});

describe("unwrap", () => {
  let err: string;
  beforeEach(() => {
    err = "";
    vi.spyOn(console, "error").mockImplementation((s) => {
      err += `${s}\n`;
    });
    vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("exited");
    }) as never);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("shows object details and the hint of the code", () => {
    expect(() =>
      unwrap({
        error: {
          error: {
            code: "SEAT_NOT_AVAILABLE",
            message: "Taken",
            details: { seat: "A-1" },
          },
        },
        response: new Response(null, { status: 409 }),
      }),
    ).toThrow("exited");
    expect(err).toContain("Error 409 [SEAT_NOT_AVAILABLE]: Taken");
    expect(err).toContain("· seat: A-1");
    expect(err).toContain("Choose other seats");
  });
});
