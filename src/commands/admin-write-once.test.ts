import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Command } from "commander";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { registerAdmin } from "./admin";

/**
 * Superadmin writes against a real local HTTP server: the generated SDK, the
 * fetch client and Node's own `fetch` are the ones that ship, so a retry added
 * at any layer shows up as a second request. The other admin tests mock the SDK
 * and cannot see that.
 */
const PREVIEW = {
  counts: {
    matched: 12,
    excludedByExcept: 1,
    excludedByFrequency: 0,
    suppressed: 1,
    total: 10,
    reachableWhatsapp: 7,
    withoutPhone: 3,
  },
  sample: [],
  involvedWorkspaceIds: ["ws_1"],
  senderChoice: { forced: true },
  whatsappEstimate: { days: 1, dailyCap: 150, remainingToday: 150 },
};
const CAMPAIGN = {
  id: "cmp_1",
  subject: "Hello",
  channel: "WHATSAPP",
  status: "PROCESSING",
  senderName: "FreeTicket",
  recipientCount: 10,
};
const SETTLEMENT = {
  id: "stl_1",
  reference: "LQ-1",
  label: "F1",
  status: "GENERATED",
  amount: 1000,
  currency: "COP",
  organization: { id: "org_1", name: "Teatro", taxId: null },
  event: null,
  eventDate: null,
};
const READS: Record<string, unknown> = {
  "POST /api/admin/crm/audience/preview": PREVIEW,
  "GET /api/admin/crm/campaigns/cmp_1": CAMPAIGN,
  "GET /api/admin/settlements/stl_1": SETTLEMENT,
};

type Answer = "drop" | { status: number; body: string; type?: string };
let writeAnswer: Answer;
let readAnswer: Answer | undefined;
let calls: string[];
let server: Server;

beforeAll(async () => {
  server = createServer((req, res) => {
    // The whole body is in before answering: a "drop" is a request the server
    // did receive.
    req.resume().on("end", () => {
      const call = `${req.method} ${req.url}`;
      calls.push(call);
      const answer: Answer =
        call in READS
          ? (readAnswer ?? {
              status: 200,
              body: JSON.stringify({ data: READS[call] }),
            })
          : writeAnswer;
      if (answer === "drop") {
        req.socket.destroy();
        return;
      }
      res.writeHead(answer.status, {
        "Content-Type": answer.type ?? "application/json",
      });
      res.end(answer.body);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

const tty = process.stdin.isTTY;
let stderr: string[];
let host: string;

beforeEach(() => {
  host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  vi.stubEnv("FT_ADMIN_TOKEN", "test");
  vi.stubEnv("FT_API_URL", `http://${host}`);
  Object.defineProperty(process.stdin, "isTTY", {
    value: false,
    configurable: true,
  });
  calls = [];
  stderr = [];
  readAnswer = undefined;
  writeAnswer = "drop";
  vi.spyOn(console, "error").mockImplementation((...a) => {
    stderr.push(a.join(" "));
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.spyOn(process, "exit").mockImplementation(((code: number) => {
    throw new Error(`exit ${code}`);
  }) as never);
});
afterEach(() => {
  vi.unstubAllEnvs();
  Object.defineProperty(process.stdin, "isTTY", {
    value: tty,
    configurable: true,
  });
  vi.restoreAllMocks();
});

const run = (args: string[]) => {
  // A new tree each time: commander keeps the options of the previous parse.
  const program = new Command();
  registerAdmin(program);
  return program.parseAsync(["node", "ft", "admin", ...args]);
};

const campaign = (timing: object = { mode: "now" }) =>
  JSON.stringify({
    channel: "WHATSAPP",
    sender: { kind: "freeticket" },
    templateName: "promo",
    subject: "Hello",
    body: "Hi",
    filter: { version: 2, include: [], except: [] },
    timing,
  });

const LAUNCH = [
  "crm",
  "launch",
  "--data",
  campaign(),
  "--expect-count",
  "7",
  "--yes",
];

/** Every CRM and settlement write, its request and where to check it. */
const WRITES: [string[], string, string][] = [
  [LAUNCH, "POST /api/admin/crm/campaigns", "ft admin crm campaigns list"],
  [
    ["crm", "batches", "next", "cmp_1", "--yes"],
    "POST /api/admin/crm/campaigns/cmp_1/batches/next",
    "ft admin crm campaigns get cmp_1",
  ],
  [
    ["crm", "batches", "stop", "cmp_1", "--yes"],
    "POST /api/admin/crm/campaigns/cmp_1/batches/stop",
    "ft admin crm campaigns get cmp_1",
  ],
  [
    ["crm", "campaigns", "cancel", "cmp_1", "--yes"],
    "POST /api/admin/crm/campaigns/cmp_1/cancel",
    "ft admin crm campaigns get cmp_1",
  ],
  [
    ["crm", "test-send", "--data", '{"channel":"EMAIL"}', "--yes"],
    "POST /api/admin/crm/test-send",
    "[Prueba]",
  ],
  [
    ["crm", "suppressions", "add", "a@example.com"],
    "POST /api/admin/crm/suppressions",
    "ft admin crm suppressions list",
  ],
  [
    ["crm", "suppressions", "remove", "a@example.com", "--yes"],
    "DELETE /api/admin/crm/suppressions",
    "ft admin crm suppressions list",
  ],
  [
    [
      "settlements",
      "create",
      "--data",
      '{"mode":"auto","eventDateId":"ed_1"}',
      "--yes",
    ],
    "POST /api/admin/settlements",
    "ft admin settlements list",
  ],
  [
    ["settlements", "regenerate", "stl_1", "--yes"],
    "POST /api/admin/settlements/stl_1/regenerate",
    "ft admin settlements get stl_1",
  ],
  [
    [
      "settlements",
      "attach",
      "stl_1",
      "--storage-path",
      "p",
      "--file-name",
      "f.pdf",
      "--yes",
    ],
    "POST /api/admin/settlements/stl_1/proofs",
    "ft admin settlements get stl_1",
  ],
  [
    ["settlements", "send", "stl_1", "--yes"],
    "POST /api/admin/settlements/stl_1/send",
    "ft admin settlements get stl_1",
  ],
  [
    [
      "settlements",
      "mark-paid",
      "stl_1",
      "--proofs",
      '[{"storagePath":"p","fileName":"f.pdf"}]',
      "--yes",
    ],
    "POST /api/admin/settlements/stl_1/mark-paid",
    "ft admin settlements get stl_1",
  ],
  [
    ["settlements", "delete", "stl_1", "--yes"],
    "DELETE /api/admin/settlements/stl_1",
    "ft admin settlements get stl_1",
  ],
];

const UNCLEAR: [string, Answer][] = [
  ["a dropped connection", "drop"],
  ["a proxy's 503", { status: 503, body: "busy", type: "text/plain" }],
  [
    "a 500 with an envelope",
    { status: 500, body: '{"error":{"code":"INTERNAL_ERROR","message":"x"}}' },
  ],
  ["a 200 page", { status: 200, body: "<html></html>", type: "text/html" }],
  ["a 201 cut short", { status: 201, body: '{"data":{"id":"cmp' }],
];

describe.each(UNCLEAR)("%s on a write is reported, never repeated", (_, a) => {
  it.each(WRITES)("ft admin %j", async (args, write, check) => {
    writeAnswer = a;
    await expect(run(args)).rejects.toThrow("exit 1");
    expect(calls.filter((c) => !(c in READS))).toEqual([write]);
    const err = stderr.join("\n");
    expect(err).toContain("UNKNOWN RESULT");
    expect(err).toContain(check);
    expect(err).not.toMatch(/retry once|retry with backoff/i);
  });
});

it("an error the backend names keeps its own message", async () => {
  writeAnswer = {
    status: 503,
    body: '{"error":{"code":"WHATSAPP_UNAVAILABLE","message":"x"}}',
  };
  await expect(run(LAUNCH)).rejects.toThrow("exit 1");
  expect(calls).toHaveLength(2);
  expect(stderr.join("\n")).toContain("[WHATSAPP_UNAVAILABLE]");
  expect(stderr.join("\n")).not.toContain("UNKNOWN RESULT");
});

describe("ft admin crm launch stops before sending", () => {
  const PREVIEW_ONLY = ["POST /api/admin/crm/audience/preview"];

  it("when the preview fails", async () => {
    readAnswer = "drop";
    await expect(run(LAUNCH)).rejects.toThrow();
    expect(calls).toEqual(PREVIEW_ONLY);
  });

  it.each([
    ["8", ["--yes"]],
    ["10", ["--yes"]], // the total, but WhatsApp reaches 7
    ["8", []], // optional without --yes, but checked when given
  ])("when --expect-count is %s and it reaches 7 (%j)", async (n, yes) => {
    await expect(
      run([...LAUNCH.slice(0, 4), "--expect-count", n, ...yes]),
    ).rejects.toThrow("exit 1");
    expect(calls).toEqual(PREVIEW_ONLY);
    expect(stderr.join("\n")).toContain(
      `reaches 7 people and --expect-count says ${n}`,
    );
  });

  it.each([
    ["--yes has no --expect-count", [campaign(), "--yes"]],
    [
      "--expect-count is not a number",
      [campaign(), "--expect-count", "7x", "--yes"],
    ],
    [
      "single_batch has no batchSize",
      [campaign({ mode: "single_batch" }), "--expect-count", "7", "--yes"],
    ],
  ])("without any request when %s", async (_, rest) => {
    await expect(run(["crm", "launch", "--data", ...rest])).rejects.toThrow(
      "exit 1",
    );
    expect(calls).toEqual([]);
  });
});

describe("the confirmation of a CRM write", () => {
  const refusal = () => stderr.find((l) => l.startsWith("Refusing: "));

  it("single_batch: this send, the total, and whose figure it is", async () => {
    const timing = {
      mode: "single_batch",
      firstAt: "2027-01-05T10:00:00-05:00",
      batchSize: 5,
    };
    await expect(
      run(["crm", "launch", "--data", campaign(timing)]),
    ).rejects.toThrow("exit 1");
    expect(refusal()).toContain("Launch ONE batch by WHATSAPP");
    expect(refusal()).toContain("At most 5 people get it, out of 7 in total");
    expect(refusal()).toContain("the server does not say how many");
    expect(calls).toHaveLength(1);
  });

  const asked = WRITES.map(([args]) => args).filter(
    (args) => args[0] === "crm" && args.includes("--yes"),
  );

  it.each(asked)("names the server: ft admin %s %s %s", async (...args) => {
    const noYes = args.filter((a) => a !== "--yes");
    await expect(run(noYes)).rejects.toThrow("exit 1");
    expect(refusal()).toContain(`On ${host}: `);
    expect(calls.filter((c) => !(c in READS))).toEqual([]);
  });

  it("--yes leaves the same line on stderr", async () => {
    writeAnswer = {
      status: 201,
      body: '{"data":{"id":"cmp_9","status":"APPROVED","scheduledAt":null}}',
    };
    await run(LAUNCH);
    expect(stderr.join("\n")).toContain(`On ${host}: Launch to 7 people`);
    expect(calls).toHaveLength(2);
  });
});
