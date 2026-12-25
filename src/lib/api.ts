import { client as adminClient } from "../admin-client/client.gen";
import { client } from "../client/client.gen";
import { getMe } from "../client/sdk.gen";
import { clientHeaders, withClientHeaders } from "./client-headers";
import { effectiveAccounts, loadConfig, type ResolvedAccount } from "./config";

// Every generated-client call says it comes from the CLI (X-FT-* headers).
withClientHeaders(client);
withClientHeaders(adminClient);

/**
 * `--account <name>` of the command being run. Set once by a preAction hook in
 * index.ts, so every command that takes `--workspace` honors it without each
 * one threading it through.
 */
let accountFlag: string | undefined;
export function setAccountFlag(name: string | undefined): void {
  accountFlag = name;
}

/** Every account the current command may use (see `resolveAccounts`). */
export function accountsInScope(): ResolvedAccount[] {
  try {
    return effectiveAccounts(accountFlag);
  } catch (err) {
    const message = (err as Error).message;
    fail(
      message,
      message.startsWith("No account named")
        ? "See them with `ft account list`; `ft account clear` unpins."
        : undefined,
    );
  }
}

/**
 * The one account a non-list command acts on. Several stored and none chosen
 * is a hard stop, never a guess: a `create` or a `refund` landing on the wrong
 * account is not something to find out afterwards.
 */
export function resolveAccount(): ResolvedAccount {
  const accounts = accountsInScope();
  if (accounts.length === 0) {
    fail(
      "Not logged in. Run `ft login` to sign in through your browser.",
      "CI / headless only: set FT_API_KEY (or `ft login --key`) with a backend-issued token.",
    );
  }
  if (accounts.length > 1) {
    fail(
      `Several accounts are stored (${accounts.map((a) => a.name).join(", ")}) and this command needs exactly one.`,
      "Pick one with --account <name>, or pin it with `ft account use <name>`.",
    );
  }
  return accounts[0] as ResolvedAccount;
}

/**
 * Configures the generated client with the base URL + auth headers.
 * Call once at the start of each command, with an optional workspace override.
 * The client is a singleton, so a fan-out calls this again before each target
 * and runs the targets one after another.
 */
export function configureClient(
  workspaceOverride?: string,
  account: ResolvedAccount = resolveAccount(),
): void {
  const workspaceId = workspaceOverride ?? account.workspaceId;
  client.setConfig({
    baseUrl: `${account.apiUrl.replace(/\/$/, "")}/api/v1`,
    headers: {
      Authorization: `Bearer ${account.apiKey}`,
      ...(workspaceId ? { "X-Workspace-Id": workspaceId } : {}),
    },
  });
}

/**
 * Configures the superadmin client (/api/admin). Two credentials, in order:
 *
 * 1. `FT_ADMIN_TOKEN` — a platform service token (PAT, minted with
 *    `ft admin tokens create`), sent as `Authorization: Bearer`. The headless
 *    path for CI and scripts. With a Bearer present the backend never falls
 *    back to the cookie, so a bad token is a 401, not a silent session.
 * 2. The SUPER_ADMIN better-auth session cookie (`FT_ADMIN_SESSION` or
 *    `ft admin login`).
 */
export function configureAdminClient(): void {
  const cfg = loadConfig();
  const baseUrl = `${cfg.apiUrl.replace(/\/$/, "")}/api/admin`;
  const token = process.env.FT_ADMIN_TOKEN?.trim();
  if (token) {
    adminClient.setConfig({
      baseUrl,
      // setConfig merges headers: null drops a credential left by an earlier call.
      headers: { Authorization: `Bearer ${token}`, Cookie: null },
    });
    return;
  }
  if (!cfg.adminSession) {
    fail(
      "No superadmin credential. Export FT_ADMIN_TOKEN with a service token, or FT_ADMIN_SESSION with a SUPER_ADMIN better-auth session token.",
      "Mint a token with `ft admin tokens create`, or log in to the admin panel and copy the `better-auth.session_token` cookie (`ft admin login --session <token>`).",
    );
  }
  adminClient.setConfig({
    baseUrl,
    headers: {
      Authorization: null,
      Cookie: `better-auth.session_token=${cfg.adminSession}`,
    },
  });
}

/**
 * Signed downloads (settlement PDF / payment proofs): the API answers **302**
 * to a 5-minute URL on private storage. `fetch` would follow the redirect and
 * pull the whole file into memory, so we stop at the 302 and hand over the
 * link. Uses the same config the generated client already holds.
 */
export async function signedDownload(
  path: string,
): Promise<{ url: string; expiresInMinutes: number }> {
  const cfg = client.getConfig();
  const res = await fetch(`${cfg.baseUrl}${path}`, {
    redirect: "manual",
    headers: {
      ...clientHeaders(),
      ...(cfg.headers as Record<string, string>),
    },
  });
  const url = res.headers.get("location");
  if (!url)
    fail(
      `The API did not return a signed URL (HTTP ${res.status}).`,
      res.status === 404
        ? "The settlement has no document yet, or it belongs to another workspace."
        : undefined,
    );
  return { url, expiresInMinutes: 5 };
}

type ApiError = {
  code?: string;
  message?: string;
  details?: unknown;
};

/**
 * `error.details` as printable lines. A 422 carries a list of field errors;
 * other codes carry an object (`{ signableFrom }`, `{ zones: [...] }`) or a
 * list of something else (`[{ variantId, requested, available }]`).
 */
export function detailLines(details: unknown): string[] {
  if (details === null || details === undefined) return [];
  if (typeof details !== "object") return [`  · ${details}`];
  if (Array.isArray(details))
    return details.map((d) => {
      if (typeof d?.message !== "string") return `  · ${JSON.stringify(d)}`;
      const path = Array.isArray(d.path) ? d.path.join(".") : (d.path ?? "");
      return `  · ${path}: ${d.message}`;
    });
  return Object.entries(details).map(
    ([k, v]) => `  · ${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`,
  );
}

/**
 * Unwraps the generated client response: returns `data` or aborts with a
 * readable message from the `{ error: { code, message } }` envelope.
 */
export function unwrap<T>(res: {
  data?: T;
  error?: unknown;
  response: Response;
}): T {
  if (res.data !== undefined) return res.data;
  const status = res.response?.status;
  const err = (res.error as { error?: ApiError })?.error;
  if (err) {
    const lines = [
      `Error ${status ?? ""} [${err.code ?? "?"}]: ${err.message ?? "unknown failure"}`.trim(),
    ];
    lines.push(...detailLines(err.details));
    fail(
      lines.join("\n"),
      hintFor(status, err.code, res.response?.headers?.get("retry-after")),
    );
  }
  fail(
    `The API responded with ${status ?? "an error"} without a readable body.`,
  );
}

/**
 * The same message `unwrap` would abort with, as a string. A fan-out across
 * workspaces needs to name what went wrong in one of them without killing the
 * command: the other workspaces still have rows to show.
 */
export function describeError(res: {
  error?: unknown;
  response?: Response;
}): string {
  const status = res.response?.status;
  const err = (res.error as { error?: ApiError })?.error;
  if (!err) return `HTTP ${status ?? "error"}`;
  return `${status ?? ""} ${err.code ?? "?"}: ${err.message ?? "unknown failure"}`.trim();
}

/**
 * Next step for the errors the contract names. The status alone misleads here:
 * a 401 `WORKSPACE_DELETED` is not fixed by logging in again, and a 403 can be
 * the role, the key, the section or an expired access.
 */
const CODE_HINTS: Record<string, string> = {
  WORKSPACE_DELETED:
    "That workspace was deleted. See the ones you still have with `ft workspace list`, then `ft workspace use <slug>` or `ft workspace clear`.",
  READ_ONLY_KEY:
    "This credential can only read. Log in with write access (`ft login`) or use a key with scope `write`.",
  SECTION_FORBIDDEN:
    "Your access to this workspace does not include this section. Ask an administrator for it.",
  ACCESS_EXPIRED:
    "Your access to this workspace has expired. Ask an administrator to renew it.",
  EVENT_SCOPE_FORBIDDEN:
    "This key is limited to specific events and this is outside them. Use another key.",
  IDENTITY_VERIFICATION_REQUIRED:
    "Paid tickets need the workspace's identity verification approved. Complete it in the dashboard, then check the event before repeating this.",
  SEAT_MAP_CATEGORIES_UNCOVERED:
    "Create a ticket type for each zone listed above, or block its seats, then retry.",
  SEATSIO_INVALID:
    "Every seated date needs its ticket types mapped to categories of its seat map. Fix the mapping and retry.",
  SEAT_NOT_AVAILABLE:
    "Another sale took that seat and nothing was created. Choose other seats.",
  MANUAL_REFUND_REQUIRED:
    "Nothing was refunded. Return the money by hand first, then repeat with `acknowledge_manual` and the items listed above.",
  TICKET_VOIDED:
    "The organizer voided this ticket: it does not open the door, and that cannot be undone. Do not retry.",
  SELF_ACCESS: "Nobody can change their own access. Ask another administrator.",
  ACCESS_CHANGED:
    "Someone changed this access after you read it and nothing was written. Read it again with `ft staff get-access <id>` and repeat with the new `revision`.",
  INVALID_SOCIAL_URL:
    "Send a handle (`boom`, `@boom`) or a URL of that same network. Spotify has no handles: send the artist URL or id.",
  ALREADY_HAS_ACCESS:
    "This user already belongs to a workspace. Ask an administrator of the other one to add them there instead.",
  SLUG_TAKEN: "That slug is already in use. Choose another one.",
  INVALID_CURSOR:
    "That cursor is not valid here. Start again without --cursor.",
  IDEMPOTENCY_KEY_REUSED:
    "That Idempotency-Key was already used for a different request. Use a new key only if you mean a new operation.",
};

/**
 * One line telling the caller what to do next: by `error.code` when it has its
 * own answer, else by status. The split that matters is retryable vs not: an
 * agent burning a tool budget needs to tell "wait and try again" apart from
 * "this will never work".
 */
export function hintFor(
  status?: number,
  code?: string,
  retryAfter?: string | null,
): string | undefined {
  if (code && Object.hasOwn(CODE_HINTS, code)) return CODE_HINTS[code];
  switch (status) {
    case 401:
      return "Your session is invalid, revoked, or expired. Run `ft login`.";
    case 403:
      return "Your role or workspace does not allow this action.";
    case 404:
      return "The resource does not exist or belongs to another workspace.";
    case 409:
      return "The current state does not allow this. Read the resource again before repeating it.";
    case 422:
      return "Validation failed. Fix what is described above and retry.";
    case 429:
      return `Rate limit reached. Wait${retryAfter ? ` ${retryAfter}s` : ""} and retry with backoff - this one is worth retrying.`;
    case 500:
      return "Server error. Retry once; if it persists, report it.";
    case 501:
      return "The backend has not implemented this operation yet.";
    case 503:
      return "The service is temporarily unavailable. Retry with backoff.";
  }
}

/** Prints the error (+ optional hint) and exits with code 1. */
export function fail(message: string, hint?: string): never {
  console.error(message);
  if (hint) console.error(`\n${hint}`);
  process.exit(1);
}

/** One workspace of a fan-out, as `GET /me` describes it. */
export interface WorkspaceTarget {
  id: string;
  name: string;
  /** The account it is read through. */
  account: ResolvedAccount;
}

type MeWorkspace = {
  id: string;
  name: string;
  sections: string[] | null;
};

/**
 * The fan-out set from what each account's /me returned: every reachable
 * workspace of every account, in account order. A workspace two accounts both
 * reach is read once, through the first of them. An account pinned to a
 * workspace contributes only that one; `--workspace` keeps only that one.
 */
export function expandTargets(
  perAccount: { account: ResolvedAccount; workspaces: MeWorkspace[] }[],
  workspaceFlag?: string,
): WorkspaceTarget[] {
  const seen = new Set<string>();
  const out: WorkspaceTarget[] = [];
  for (const { account, workspaces } of perAccount) {
    const only = workspaceFlag ?? account.workspaceId;
    for (const w of workspaces) {
      // `sections: []` = access revoked or expired in that workspace; `null` =
      // unrestricted. Querying a revoked one only buys a 403.
      if (w.sections !== null && w.sections.length === 0) continue;
      if (only && w.id !== only) continue;
      if (seen.has(w.id)) continue;
      seen.add(w.id);
      out.push({ id: w.id, name: w.name, account });
    }
  }
  return out;
}

/**
 * The workspaces a list command should read.
 *
 * `null` means "just call the API once": the client is left configured for
 * that call. That is a single account narrowed to one workspace (`--workspace`,
 * `ft workspace use`, `FT_WORKSPACE_ID`) or reaching only one anyway, or
 * several accounts of which exactly one reaches the workspace asked for.
 * Anything else is the set to fan out across, every account × every workspace
 * it reaches: belonging to five workspaces and being shown one of them,
 * silently, is how people never learn the other four exist.
 *
 * With one account, a /me that cannot be read returns `null` too: falling back
 * to the single call is honest, printing an empty list because discovery
 * failed is not. With several, the account whose /me fails is named on stderr
 * and the others still answer.
 */
export async function listTargets(
  override?: string,
): Promise<WorkspaceTarget[] | null> {
  const accounts = accountsInScope();
  if (accounts.length <= 1) {
    const account = resolveAccount();
    if (!override && !account.workspaceId) {
      configureClient(undefined, account);
      const res = await getMe({});
      const targets = expandTargets([
        { account, workspaces: res.data?.data.workspaces ?? [] },
      ]);
      if (targets.length > 1) return targets;
    }
    configureClient(override, account);
    return null;
  }
  const perAccount = [];
  const errors: string[] = [];
  for (const account of accounts) {
    configureClient(undefined, account);
    const res = await getMe({});
    if (!res.data) {
      errors.push(`account ${account.name}: ${describeError(res)}`);
      continue;
    }
    perAccount.push({ account, workspaces: res.data.data.workspaces });
  }
  failIfNoneAnswered(perAccount.length, errors);
  const targets = expandTargets(perAccount, override);
  if (override && targets.length === 0) {
    fail(
      `No stored account reaches workspace ${override}.`,
      "See what each one reaches with `ft workspace list`.",
    );
  }
  const [only] = targets;
  if (only && targets.length === 1) {
    configureClient(only.id, only.account);
    return null;
  }
  return targets;
}

/**
 * Fan-out bookkeeping across accounts: the ones that failed are named on
 * stderr, and if none answered the command fails. An empty table with exit 0
 * would read as "you have nothing", when every login is in fact expired.
 */
export function failIfNoneAnswered(answered: number, errors: string[]): void {
  if (answered === 0 && errors.length > 0)
    fail(
      `No account could be read:\n${errors.map((e) => `  · ${e}`).join("\n")}`,
      "Run `ft login` again for the expired ones, or remove them with `ft account remove <name>`.",
    );
  for (const e of errors) console.error(`(${e})`);
}

/** True when the targets span more than one account (show an `account` column). */
export function spansAccounts(targets: WorkspaceTarget[]): boolean {
  return new Set(targets.map((t) => t.account.name)).size > 1;
}

/** Tags a fan-out row with where it came from. */
export function tagRow(
  ws: WorkspaceTarget,
  row: object,
  withAccount: boolean,
): Record<string, unknown> {
  return {
    ...(withAccount ? { account: ws.account.name } : {}),
    workspaceId: ws.id,
    workspaceName: ws.name,
    ...row,
  };
}

/**
 * Spreads `limit` across the workspaces about to be queried, so `--limit 20`
 * over five workspaces is 20 rows and not 100. Rounds up, and the surplus is
 * trimmed off the aggregate by the caller.
 */
export function splitLimit(limit: number, targets: number): number {
  if (!Number.isFinite(limit) || limit <= 0 || targets <= 1) return limit;
  return Math.max(1, Math.ceil(limit / targets));
}
