import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { vi } from "vitest";

/**
 * Runs before every test file. No test may see the developer's real
 * ~/.freeticket: it holds live credentials, and a test that wrote to it once
 * wiped them. homedir() ignores a HOME changed at runtime, so node:os itself is
 * mocked. Tests that need their own directory mock it again on top of this.
 */
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  const home = mkdtempSync(join(actual.tmpdir(), "ft-home-"));
  return { ...actual, homedir: () => home };
});
