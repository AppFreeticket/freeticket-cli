import { afterEach, expect, it, vi } from "vitest";

const sdk = vi.hoisted(() => ({ getStaffIdAccess: vi.fn() }));

vi.mock("./client/sdk.gen", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./client/sdk.gen")>()),
  getStaffIdAccess: sdk.getStaffIdAccess,
}));
vi.mock("./lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./lib/api")>()),
  configureClient: vi.fn(),
}));

const { program } = await import("./program");

afterEach(() => vi.restoreAllMocks());

it("staff get-access prints the access with its revision", async () => {
  const access = {
    userId: "usr_1",
    accessType: "personalizado",
    sections: ["ventas"],
    revision: "rev_1",
  };
  sdk.getStaffIdAccess.mockResolvedValue({
    data: { data: access },
    response: new Response(null, { status: 200 }),
  });
  let out = "";
  vi.spyOn(console, "log").mockImplementation((s) => {
    out += s;
  });
  vi.spyOn(process.stdout, "write").mockImplementation((s) => {
    out += s;
    return true;
  });
  await program.parseAsync(["staff", "get-access", "usr_1", "--json"], {
    from: "user",
  });
  expect(sdk.getStaffIdAccess).toHaveBeenCalledWith({ path: { id: "usr_1" } });
  expect(JSON.parse(out)).toEqual(access);
});
