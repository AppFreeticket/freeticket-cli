import chalk from "chalk";
import type { Command } from "commander";
import { client as adminClient } from "../admin-client/client.gen";
import {
  deleteCrmSuppressions,
  getCrmCampaigns,
  getCrmCampaignsId,
  getCrmEventDates,
  getCrmEvents,
  getCrmOptions,
  getCrmOrganizations,
  getCrmQuota,
  getCrmSuppressions,
  postCrmAudiencePreview,
  postCrmCampaigns,
  postCrmCampaignsIdBatchesNext,
  postCrmCampaignsIdBatchesStop,
  postCrmCampaignsIdCancel,
  postCrmPeopleSearch,
  postCrmSuppressions,
  postCrmTestSend,
} from "../admin-client/sdk.gen";
import type {
  AdminCrmAudienceFilter,
  AdminCrmAudiencePreview,
  AdminCrmCampaignDetail,
  AdminCrmLaunchInput,
  AdminCrmPeopleSearchInput,
  AdminCrmSender,
  AdminCrmTestSendInput,
} from "../admin-client/types.gen";
import { configureAdminClient, detailLines, fail, unwrap } from "../lib/api";
import { confirmOrExit, parseData } from "../lib/input";
import { print, resolveColumns, toCsv } from "../lib/output";

/**
 * `ft admin crm …` — the master CRM (/api/admin/crm) for the internal team.
 *
 * Every write sends real messages to real customers, so:
 * - each one shows what it is about to touch (audience preview for `launch`,
 *   the campaign for `cancel` / `batches`) and then goes through
 *   `confirmWrite` — it names the server, and no TTY and no `--yes` is a hard
 *   stop. `launch --yes` also needs `--expect-count`;
 * - each one goes through `writeOnce`: one request, never retried. When the
 *   answer does not say what happened, the command says so and asks to check
 *   first. The backend's DUPLICATE_CAMPAIGN guard only covers `launch`, for
 *   10 minutes.
 */

const CAMPAIGN_COLUMNS = [
  "id",
  "subject",
  "channel",
  "status",
  "senderName",
  "recipientCount",
  "sentCount",
  "failedCount",
  "scheduledAt",
  "nextBatchAt",
  "createdAt",
];

const EVENT_COLUMNS = [
  "id",
  "name",
  "orgName",
  "status",
  "city",
  "dateCount",
  "nextAt",
  "lastAt",
];

const DATE_COLUMNS = [
  "id",
  "eventId",
  "startsAt",
  "label",
  "status",
  "venueName",
  "city",
  "past",
  "buyers",
];

const SUPPRESSION_COLUMNS = [
  "emailMasked",
  "reason",
  "isGlobal",
  "workspaceId",
  "createdAt",
];

const ORGANIZATION_COLUMNS = ["id", "name", "slug"];

const PERSON_COLUMNS = ["email", "name", "phoneMasked"];

type SdkResult<T> = { data?: T; error?: unknown; response: Response };

type CrmError = {
  code?: string;
  message?: string;
  retryable?: boolean;
  details?: unknown;
};

/** `Retry-After` (seconds) of a response, if the backend sent one. */
function retryAfterSeconds(res: Response | undefined): number | undefined {
  const raw = res?.headers.get("retry-after");
  if (!raw) return undefined;
  const n = Number(raw);
  if (Number.isFinite(n)) return n;
  const at = Date.parse(raw);
  return Number.isNaN(at)
    ? undefined
    : Math.max(0, Math.round((at - Date.now()) / 1000));
}

/** "Nov 3, 7:00 PM (Bogotá), in 2h 15m" for a delay in seconds. */
export function describeWhen(seconds: number, now = Date.now()): string {
  const at = new Date(now + seconds * 1000);
  const local = at.toLocaleString("en-US", {
    timeZone: "America/Bogota",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  const mins = Math.ceil(seconds / 60);
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  const rel = h > 0 ? `${h}h ${m}m` : `${m}m`;
  return `${local} (Bogotá), in ${rel} — ${at.toISOString()}`;
}

const PAYLOAD_HINT =
  "The request body is over the backend limit (256 KB). Trim the JSON: long `people` email lists, a huge `body`, or ids that could be a scope instead.";

/**
 * The error message + next step for the CRM's named errors. `null` when the
 * code is not one of them (the generic `unwrap` handles it).
 */
export function crmErrorHint(
  err: CrmError,
  retryAfter: number | undefined,
): string | null {
  switch (err.code) {
    case "OUTSIDE_SEND_WINDOW":
      return [
        retryAfter !== undefined
          ? `The WhatsApp send window (9:00-20:00 Bogotá) opens ${describeWhen(retryAfter)}.`
          : "The WhatsApp send window (9:00-20:00 Bogotá) is closed.",
        "Retry then, or pass --ignore-window to send now.",
      ].join("\n");
    case "DUPLICATE_CAMPAIGN": {
      const id = (err.details as { existingId?: string } | undefined)
        ?.existingId;
      return id
        ? `A campaign with the same channel, sender and subject was launched less than 10 minutes ago: ${id}\nSee it with \`ft admin crm campaigns get ${id}\`. Change the subject if this one is really different.`
        : "A campaign with the same channel, sender and subject was launched less than 10 minutes ago. Check `ft admin crm campaigns list`.";
    }
    case "QUOTA_EXHAUSTED":
      return retryAfter !== undefined
        ? `The daily WhatsApp quota is used up. It frees up ${describeWhen(retryAfter)}. See \`ft admin crm quota\`.`
        : "The daily WhatsApp quota is used up. See `ft admin crm quota`.";
    case "INVALID_STATE":
      return "The campaign does not allow this right now (already sent, a batch is going out, or nothing is pending). Check it with `ft admin crm campaigns get <id>`.";
    case "EMPTY_AUDIENCE":
      return "The filter matches nobody. Adjust it and check with `ft admin crm preview`.";
    case "WHATSAPP_BLOCKED":
      return "WhatsApp sending is blocked for this template or sender. See `whatsappBlockedReason` in `ft admin crm options`.";
    case "PAYLOAD_TOO_LARGE":
      return PAYLOAD_HINT;
    case "CONFIRMATION_REQUIRED":
      return "The backend wants an explicit confirmation. The CLI sends `confirm: true` after you answer yes or pass --yes; if you built the body by hand, add it.";
    case "SEND_FAILED":
      return "The provider rejected the test message. Check the template, the sender and your profile's email/phone; nothing went to any customer.";
    case "RATE_LIMITED":
      return retryAfter !== undefined
        ? `Too many requests. Wait ${retryAfter}s and run it again (the CLI never retries a write on its own).`
        : "Too many requests. Wait a moment and run it again (the CLI never retries a write on its own).";
    case "WHATSAPP_UNAVAILABLE":
      return "The WhatsApp provider did not answer. Safe to retry by hand in a moment - the CLI never retries a write on its own.";
    default:
      return null;
  }
}

export type ErrorHint = (
  err: CrmError,
  retryAfter: number | undefined,
) => string | null;

/**
 * `unwrap` plus the named errors of a superadmin surface (CRM by default;
 * settlements pass their own `hint`).
 */
export function crmUnwrap<T>(
  res: SdkResult<T>,
  hint: ErrorHint = crmErrorHint,
): T {
  if (res.data !== undefined) return res.data;
  const err = (res.error as { error?: CrmError } | undefined)?.error;
  const status = res.response?.status;
  if (!err && status === 413)
    fail(
      "Error 413 [PAYLOAD_TOO_LARGE]: request body too large.",
      PAYLOAD_HINT,
    );
  if (!err) return unwrap(res);
  const lines = [
    `Error ${status ?? ""} [${err.code ?? "?"}]: ${err.message ?? "unknown failure"}`,
  ];
  lines.push(...detailLines(err.details));
  const next = hint(err, retryAfterSeconds(res.response));
  if (next) fail(lines.join("\n"), next);
  return unwrap(res);
}

/** The reason of a failed request: `fetch` hides it in `cause`. */
function requestFailure(err: unknown): string {
  const { message, cause } = err as Error & { cause?: Error };
  return cause?.message ? `${message}: ${cause.message}` : message;
}

/**
 * Runs one superadmin write, once. If the answer does not say whether the
 * backend acted (a dropped connection, a 5xx the contract does not name, a 2xx
 * without the documented body), it says exactly that and exits 1, with `check`
 * as the way to find out. The generic hints ("retry with backoff") would send a
 * campaign twice.
 */
export async function writeOnce<T extends { data?: unknown }>(
  call: () => Promise<SdkResult<T>>,
  check: string,
  hint: ErrorHint = crmErrorHint,
): Promise<T> {
  const unknown = (what: string): never =>
    fail(
      `UNKNOWN RESULT: ${what}`,
      `It may have gone through. The CLI sent it once and did not retry. Do not run it again before checking: ${check}.`,
    );
  let res: SdkResult<T>;
  try {
    res = await call();
  } catch (err) {
    return unknown(`the request did not complete (${requestFailure(err)}).`);
  }
  const status = res.response?.status;
  if (res.data !== undefined)
    return res.data?.data == null
      ? unknown(`the server answered ${status} without the expected body.`)
      : res.data;
  const err = (res.error as { error?: CrmError } | undefined)?.error;
  const named = err && hint(err, undefined) !== null;
  if (!named && (!status || status >= 500 || status === 408))
    return unknown(
      `the server answered ${status ?? "nothing"}${err ? ` [${err.code ?? "?"}]: ${err.message ?? "unknown failure"}` : ""}.`,
    );
  return crmUnwrap(res, hint);
}

/**
 * `confirmOrExit` for a CRM write, naming the server it goes to: a token and
 * an API URL of different environments are easy to mix up. With `--yes` nobody
 * is asked, so the same line is left on stderr.
 */
async function confirmWrite(
  question: string,
  yes: boolean | undefined,
): Promise<void> {
  const line = `On ${new URL(adminClient.getConfig().baseUrl ?? "").host}: ${question}`;
  if (yes) console.error(`${line} (--yes)`);
  await confirmOrExit(line, yes);
}

/** `--expect-count <n>`: a whole number of people, or a hard stop. */
export function parseExpectCount(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  const raw = String(value).trim();
  if (!/^\d+$/.test(raw))
    fail(`Invalid --expect-count: ${raw}. Use a whole number of people.`);
  return Number(raw);
}

const checkCampaign = (id: string) => `\`ft admin crm campaigns get ${id}\``;

/** `--sender freeticket|<workspaceId>` → the contract's `sender`. */
export function parseSender(value: string): AdminCrmSender {
  const v = value.trim();
  if (!v) fail("Empty --sender. Use `freeticket` or a workspace id.");
  return v.toLowerCase() === "freeticket"
    ? { kind: "freeticket" }
    : { kind: "organization", workspaceId: v };
}

function senderLabel(sender: AdminCrmSender | undefined): string {
  if (!sender) return "(not set)";
  return sender.kind === "freeticket"
    ? "FreeTicket"
    : `organization ${sender.workspaceId}`;
}

/**
 * Human summary of a preview, on stderr so `--json` stays clean on stdout.
 * Exported for tests.
 */
export function previewSummary(
  p: AdminCrmAudiencePreview,
  channel?: string,
): string[] {
  const c = p.counts;
  const lines = [
    `${chalk.bold("Audience")}: ${c.total} people`,
    `  matched ${c.matched} · excluded by "except" ${c.excludedByExcept} · by frequency ${c.excludedByFrequency} · unsubscribed ${c.suppressed}`,
    `  with email: ${c.total} · reachable by WhatsApp: ${c.reachableWhatsapp} · without phone: ${c.withoutPhone}`,
  ];
  if (p.whatsappEstimate && channel !== "EMAIL") {
    const e = p.whatsappEstimate;
    lines.push(
      `  WhatsApp: ~${e.days} day(s) to reach everyone (cap ${e.dailyCap}/day, ${e.remainingToday} left today)`,
    );
  }
  if (p.senderChoice?.forced) {
    lines.push(
      "  sender: must be FreeTicket (the scope spans several organizations)",
    );
  } else if (p.senderChoice && "organization" in p.senderChoice) {
    const o = p.senderChoice.organization;
    lines.push(`  sender: can sign as FreeTicket or ${o.name} (${o.id})`);
  }
  return lines;
}

/** Shows a campaign before a write on it, and returns it. */
async function showCampaign(id: string): Promise<AdminCrmCampaignDetail> {
  const c = crmUnwrap(await getCrmCampaignsId({ path: { id } })).data;
  console.error(
    [
      `${chalk.bold(c.subject)} (${c.id})`,
      `  ${c.channel} · ${c.status} · sender ${c.senderName}`,
      `  recipients ${c.recipientCount ?? "?"} · sent ${c.sentCount ?? 0} · failed ${c.failedCount ?? 0}`,
      c.scheduledAt ? `  scheduled at ${c.scheduledAt}` : null,
      c.nextBatchAt ? `  next batch at ${c.nextBatchAt}` : null,
    ]
      .filter(Boolean)
      .join("\n"),
  );
  return c;
}

type TableOpts = {
  json?: boolean;
  csv?: boolean;
  columns?: string;
  full?: boolean;
};

function printRows(rows: unknown[], opts: TableOpts, fallback: string[]): void {
  const columns = resolveColumns(opts, fallback);
  if (opts.csv) {
    process.stdout.write(`${toCsv(rows, columns)}\n`);
    return;
  }
  print(rows, {
    json: opts.json,
    columns,
    columnsExplicit: Boolean(opts.columns),
  });
}

function tableOptions(cmd: Command): Command {
  return cmd
    .option("--columns <list>", "comma-separated columns to display")
    .option("--full", "show every field instead of the curated columns")
    .option("--csv", "CSV output")
    .option("--json", "raw JSON output");
}

export function registerAdminCrm(admin: Command): void {
  const crm = admin
    .command("crm")
    .description(
      "Master CRM: email / WhatsApp campaigns to buyers (writes send real messages)",
    );

  // ---------------------------------------------------------------- campaigns
  const campaigns = crm.command("campaigns").description("CRM campaigns");

  tableOptions(
    campaigns
      .command("list")
      .description("List campaigns, newest first")
      .option("--channel <c>", "EMAIL | WHATSAPP")
      .option(
        "--status <s>",
        "SENT | FAILED | DENIED | PROCESSING | APPROVED | SCHEDULED | CANCELLED",
      )
      .option("--limit <n>", "max results (server default 50)"),
  ).action(async (opts) => {
    configureAdminClient();
    const query: Record<string, unknown> = {};
    if (opts.channel) query.channel = String(opts.channel).toUpperCase();
    if (opts.status) query.status = String(opts.status).toUpperCase();
    if (opts.limit !== undefined) query.limit = Number(opts.limit);
    const body = crmUnwrap(await getCrmCampaigns({ query: query as never }));
    printRows(body.data, opts, CAMPAIGN_COLUMNS);
  });

  campaigns
    .command("get <id>")
    .description("Campaign detail: deliveries, errors, conversions")
    .option("--json", "raw JSON output")
    .action(async (id, opts) => {
      configureAdminClient();
      const body = crmUnwrap(await getCrmCampaignsId({ path: { id } }));
      print(body.data, { json: opts.json });
    });

  campaigns
    .command("cancel <id>")
    .description("Cancel a SCHEDULED campaign so it never goes out")
    .option("--yes", "skip confirmation")
    .option("--json", "raw JSON output")
    .action(async (id, opts) => {
      configureAdminClient();
      await showCampaign(id);
      await confirmWrite(
        `Cancel campaign ${id}? It will not be sent`,
        opts.yes,
      );
      const body = await writeOnce(
        () => postCrmCampaignsIdCancel({ path: { id } }),
        checkCampaign(id),
      );
      print(body.data, { json: opts.json });
    });

  // ------------------------------------------------------------------ batches
  const batches = crm
    .command("batches")
    .description("WhatsApp batch sending of a campaign");

  batches
    .command("next <id>")
    .description("Send the next batch of pending recipients now")
    .option("--ignore-window", "send even outside the 9:00-20:00 Bogotá window")
    .option("--yes", "skip confirmation")
    .option("--json", "raw JSON output")
    .action(async (id, opts) => {
      configureAdminClient();
      await showCampaign(id);
      await confirmWrite(
        `Send the next batch of campaign ${id}${opts.ignoreWindow ? " (ignoring the send window)" : ""}?`,
        opts.yes,
      );
      const body = await writeOnce(
        () =>
          postCrmCampaignsIdBatchesNext({
            path: { id },
            ...(opts.ignoreWindow ? { body: { ignoreSendWindow: true } } : {}),
          }),
        checkCampaign(id),
      );
      print(body.data, { json: opts.json });
    });

  batches
    .command("stop <id>")
    .description(
      "Stop batch sending: pending recipients are skipped (irreversible)",
    )
    .option("--yes", "skip confirmation")
    .option("--json", "raw JSON output")
    .action(async (id, opts) => {
      configureAdminClient();
      await showCampaign(id);
      await confirmWrite(
        `Stop campaign ${id}? Pending recipients will never be sent (irreversible)`,
        opts.yes,
      );
      const body = await writeOnce(
        () => postCrmCampaignsIdBatchesStop({ path: { id } }),
        checkCampaign(id),
      );
      print(body.data, { json: opts.json });
    });

  // ------------------------------------------------------------------- events
  const events = crm
    .command("events")
    .description("Find shows and dates for a filter");

  tableOptions(
    events
      .command("search <query>")
      .description("Search shows by name")
      .option(
        "--purpose <p>",
        "scope | promote | except (promote = published shows only)",
        "scope",
      )
      .option(
        "--sender <workspaceId>",
        "with --purpose promote: only shows of this organization",
      ),
  ).action(async (query, opts) => {
    configureAdminClient();
    const purpose = String(opts.purpose);
    if (!["scope", "promote", "except"].includes(purpose))
      fail(`Invalid --purpose: ${purpose}. Use scope, promote or except.`);
    const body = crmUnwrap(
      await getCrmEvents({
        query: {
          query,
          purpose: purpose as "scope" | "promote" | "except",
          ...(opts.sender ? { senderWorkspaceId: opts.sender } : {}),
        },
      }),
    );
    printRows(body.data, opts, EVENT_COLUMNS);
  });

  tableOptions(
    events
      .command("dates <eventId...>")
      .description("Dates (functions) of one or more shows, with buyer counts"),
  ).action(async (eventIds: string[], opts) => {
    configureAdminClient();
    const ids = eventIds
      .flatMap((v) => v.split(","))
      .map((v) => v.trim())
      .filter(Boolean);
    const body = crmUnwrap(
      await getCrmEventDates({ query: { eventIds: ids.join(",") } }),
    );
    printRows(body.data, opts, DATE_COLUMNS);
  });

  // ------------------------------------------------------------ options/quota
  crm
    .command("options")
    .description("Cities, genres/formats, plans and WhatsApp templates")
    .option("--json", "raw JSON output")
    .action(async (opts) => {
      configureAdminClient();
      print(crmUnwrap(await getCrmOptions({})).data, { json: opts.json });
    });

  crm
    .command("quota")
    .description("WhatsApp daily quota: used, remaining, committed batches")
    .option("--json", "raw JSON output")
    .action(async (opts) => {
      configureAdminClient();
      print(crmUnwrap(await getCrmQuota({})).data, { json: opts.json });
    });

  // ------------------------------------------------------------- suppressions
  // Admin 1.9: the master CRM's unsubscribe list. `add` only stops messages
  // (idempotent, safe direction), so it does not ask; `remove` re-enables
  // sending to that person and the backend wants `confirm: true`.
  const suppressions = crm
    .command("suppressions")
    .description("Unsubscribed people: the master CRM never writes to them");

  tableOptions(
    suppressions
      .command("list")
      .description("Unsubscribes, newest first (emails masked)")
      .option("--query <text>", "full email or part of it")
      .option(
        "--scope <s>",
        "global (platform only, default) | all (plus each organization's)",
      )
      .option("--limit <n>", "max results 1-500 (server default 100)"),
  ).action(async (opts) => {
    configureAdminClient();
    const query: Record<string, unknown> = {};
    if (opts.query) query.query = opts.query;
    if (opts.scope) {
      const scope = String(opts.scope).toLowerCase();
      if (scope !== "global" && scope !== "all")
        fail(`Invalid --scope: ${opts.scope}. Use global or all.`);
      query.scope = scope;
    }
    if (opts.limit !== undefined) {
      const n = Number(opts.limit);
      if (!Number.isInteger(n) || n < 1 || n > 500)
        fail(`Invalid --limit: ${opts.limit}. Use an integer from 1 to 500.`);
      query.limit = n;
    }
    const body = crmUnwrap(await getCrmSuppressions({ query: query as never }));
    printRows(body.data, opts, SUPPRESSION_COLUMNS);
  });

  suppressions
    .command("add <email>")
    .description(
      "Unsubscribe a person from master CRM campaigns (idempotent; organizers' own campaigns are not affected)",
    )
    .option("--json", "raw JSON output")
    .action(async (email, opts) => {
      configureAdminClient();
      const body = await writeOnce(
        () => postCrmSuppressions({ body: { email: String(email).trim() } }),
        "`ft admin crm suppressions list`",
      );
      print(body.data, { json: opts.json });
    });

  suppressions
    .command("remove <email>")
    .description(
      "Remove a team-added unsubscribe: the person receives CRM campaigns again",
    )
    .option("--yes", "skip confirmation")
    .option("--json", "raw JSON output")
    .action(async (email, opts) => {
      configureAdminClient();
      const value = String(email).trim();
      await confirmWrite(
        `Remove the unsubscribe of ${value}? Master CRM campaigns will reach them again`,
        opts.yes,
      );
      const body = await writeOnce(
        () => deleteCrmSuppressions({ body: { email: value, confirm: true } }),
        "`ft admin crm suppressions list`",
      );
      print(body.data, { json: opts.json });
    });

  // ---------------------------------------------------------------- test-send
  crm
    .command("test-send")
    .description(
      "Send the composed message to YOURSELF as [Prueba] (your email, or your staff phone by WhatsApp)",
    )
    .requiredOption(
      "--data <json>",
      "message JSON: channel, sender, subject, body, templateName (WhatsApp), imageUrl, promotedEventId",
    )
    .option("--sender <s>", "freeticket | <workspaceId> (overrides --data)")
    .option("--yes", "skip confirmation")
    .option("--json", "raw JSON output")
    .action(async (opts) => {
      configureAdminClient();
      const raw = parseData(opts.data);
      if (!raw || typeof raw !== "object" || Array.isArray(raw))
        fail("--data must be a JSON object (channel, sender, subject, body).");
      const input = { ...(raw as Record<string, unknown>) };
      if (opts.sender) input.sender = parseSender(opts.sender);
      const channel = String(input.channel ?? "?");
      await confirmWrite(
        `Send a [Prueba] of "${String(input.subject ?? "(no subject)")}" by ${channel} to yourself${channel === "WHATSAPP" ? " (uses 1 of the daily WhatsApp quota)" : ""}?`,
        opts.yes,
      );
      const body = await writeOnce(
        () =>
          postCrmTestSend({
            body: { ...input, confirm: true } as AdminCrmTestSendInput,
          }),
        "look for the [Prueba] in your own email or WhatsApp",
      );
      print(body.data, { json: opts.json });
    });

  // ------------------------------------------------------------ organizations
  tableOptions(
    crm
      .command("organizations [query]")
      .description(
        "Active organizations by name or slug (for scope.level orgs or sender.workspaceId)",
      ),
  ).action(async (query, opts) => {
    configureAdminClient();
    const body = crmUnwrap(
      await getCrmOrganizations({ query: query ? { query } : {} }),
    );
    printRows(body.data, opts, ORGANIZATION_COLUMNS);
  });

  // ------------------------------------------------------------------- people
  const people = crm
    .command("people")
    .description("People inside an audience scope");

  tableOptions(
    people
      .command("search <query>")
      .description(
        "Find people of a scope by email or name (full email: what the `people` filter condition takes)",
      )
      .option(
        "--scope <json>",
        "the filter's scope object (inline JSON or @scope.json); default: the whole platform",
      ),
  ).action(async (query, opts) => {
    configureAdminClient();
    const input: AdminCrmPeopleSearchInput = { query: String(query) };
    if (opts.scope)
      input.scope = parseData(opts.scope) as AdminCrmPeopleSearchInput["scope"];
    const body = crmUnwrap(await postCrmPeopleSearch({ body: input }));
    printRows(body.data, opts, PERSON_COLUMNS);
  });

  // ------------------------------------------------------------------ preview
  crm
    .command("preview")
    .description("Count an audience without creating anything")
    .requiredOption(
      "--filter <json>",
      "audience filter v2 (inline JSON or @filter.json)",
    )
    .option("--sender <s>", "freeticket | <workspaceId>")
    .option("--json", "raw JSON output")
    .action(async (opts) => {
      configureAdminClient();
      const filter = parseData(opts.filter) as AdminCrmAudienceFilter;
      const body = crmUnwrap(
        await postCrmAudiencePreview({
          body: {
            filter,
            ...(opts.sender ? { sender: parseSender(opts.sender) } : {}),
          },
        }),
      );
      if (opts.json) {
        print(body.data, { json: true });
        return;
      }
      console.log(previewSummary(body.data).join("\n"));
      if (body.data.sample.length > 0) {
        console.log(chalk.dim("\nSample (masked):"));
        print(body.data.sample, {});
      }
    });

  // ------------------------------------------------------------------- launch
  crm
    .command("launch")
    .description(
      "Create an approved campaign (timing.mode now sends right away). Previews the audience first",
    )
    .requiredOption(
      "--data <json>",
      "campaign JSON: channel, sender, subject, body, filter, timing (inline or @campaign.json)",
    )
    .option(
      "--ignore-window",
      "WhatsApp with timing.mode now: send even outside the 9:00-20:00 Bogotá window",
    )
    .option(
      "--expect-count <n>",
      "people the audience must reach (by WhatsApp or email, as `preview` counts them); any other number stops the launch. Required with --yes",
    )
    .option("--yes", "skip confirmation (needs --expect-count)")
    .option("--json", "raw JSON output")
    .action(async (opts) => {
      configureAdminClient();
      const expected = parseExpectCount(opts.expectCount);
      if (opts.yes && expected === undefined)
        fail(
          "Refusing: launch --yes needs --expect-count <n>. Nothing was sent.",
          "Size the audience with `ft admin crm preview` and pass how many people it reaches: by WhatsApp for WHATSAPP, the total for EMAIL.",
        );
      const input = parseData(opts.data) as AdminCrmLaunchInput;
      // The flag wins over the file, so the confirmation below tells the truth.
      if (opts.ignoreWindow && input && typeof input === "object")
        input.ignoreSendWindow = true;
      if (!input || typeof input !== "object" || !input.filter)
        fail(
          "--data needs a `filter` (and channel, sender, subject, body, timing).",
          "See the `ft admin crm` section of the README for a campaign.json example.",
        );
      const timing = input.timing;
      if (
        timing?.mode === "single_batch" &&
        !Number.isInteger(timing.batchSize)
      )
        fail("timing.mode single_batch needs `batchSize`. Nothing was sent.");
      // Same filter and sender the launch will use: what you confirm is what
      // the backend resolves.
      const preview = crmUnwrap(
        await postCrmAudiencePreview({
          body: {
            filter: input.filter,
            ...(input.sender ? { sender: input.sender } : {}),
          },
        }),
      ).data;
      console.error(
        [
          `${chalk.bold(input.subject ?? "(no subject)")} · ${input.channel ?? "?"} · sender ${senderLabel(input.sender)} · timing ${input.timing?.mode ?? "?"}`,
          ...previewSummary(preview, input.channel),
        ].join("\n"),
      );
      if (preview.counts.total === 0)
        fail("The audience is empty: nothing to launch.");
      const reach =
        input.channel === "WHATSAPP"
          ? preview.counts.reachableWhatsapp
          : preview.counts.total;
      if (expected !== undefined && expected !== reach)
        fail(
          `Refusing: the audience reaches ${reach} people and --expect-count says ${expected}. Nothing was sent.`,
          "The audience changed, or the filter is not the one you sized. Check it with `ft admin crm preview`.",
        );
      const channel = input.channel ?? "?";
      const ignoring = input.ignoreSendWindow
        ? " (ignoring the send window)"
        : "";
      const when =
        timing?.mode === "now"
          ? "right now"
          : timing?.mode === "batches"
            ? "in batches"
            : "on schedule";
      await confirmWrite(
        // The preview does not size the batch, so this is the requested cap,
        // never a figure worked out here.
        timing?.mode === "single_batch"
          ? `Launch ONE batch by ${channel}${ignoring}? At most ${timing.batchSize} people get it, out of ${reach} in total. ${timing.batchSize} is the size you asked for: the server does not say how many will really go out. The rest wait for \`ft admin crm batches next\``
          : `Launch to ${reach} people by ${channel}, sending ${when}${ignoring}?`,
        opts.yes,
      );
      const body = await writeOnce(
        () => postCrmCampaigns({ body: input }),
        "`ft admin crm campaigns list`",
      );
      print(body.data, { json: opts.json });
      if (!opts.json)
        console.error(
          chalk.dim(
            `\nFollow it with \`ft admin crm campaigns get ${body.data.id}\``,
          ),
        );
    });
}
