import { afterEach, expect, it, vi } from "vitest";

const sdk = vi.hoisted(() => ({
  getStaffIdAccess: vi.fn(),
  putStaffIdAccess: vi.fn(),
}));

vi.mock("./client/sdk.gen", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./client/sdk.gen")>()),
  getStaffIdAccess: sdk.getStaffIdAccess,
  putStaffIdAccess: sdk.putStaffIdAccess,
}));
vi.mock("./lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./lib/api")>()),
  configureClient: vi.fn(),
}));

const { program } = await import("./program");
const { hintFor } = await import("./lib/api");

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

it("staff set-access sends the body with its revision untouched", async () => {
  const body = {
    accessType: "validador",
    validatorEventIds: ["evt_1"],
    expiresAt: "2027-01-31",
    revision: "a".repeat(64),
  };
  sdk.putStaffIdAccess.mockResolvedValue({
    data: { data: {} },
    response: new Response(null, { status: 200 }),
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  await program.parseAsync(
    [
      "staff",
      "set-access",
      "usr_1",
      "--data",
      JSON.stringify(body),
      "--yes",
      "--json",
    ],
    { from: "user" },
  );
  expect(sdk.putStaffIdAccess).toHaveBeenCalledWith({
    path: { id: "usr_1" },
    body,
  });
});

it("the new error codes say what to do next", () => {
  expect(hintFor(409, "ACCESS_CHANGED")).toContain("get-access");
  expect(hintFor(400, "INVALID_SOCIAL_URL")).toContain("Spotify");
});
