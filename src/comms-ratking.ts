import { createHash } from "node:crypto";
import { POST_NSID } from "./owner-lexicon.ts";
import { closeSync, constants, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { commsAddress } from "./comms.ts";

import { decodeDeskRouteReceipt, decodeNetworkPayload, decodeOwnerItem, decodeProject, type NetworkPayload, type OwnerItem, type Project } from "./domain.ts";
import { readRegistry } from "./registry.ts";
import { readRemoteBinding } from "./remote.ts";
import { projectPath } from "./store.ts";
import { CommsError, Unsupported, type CommsDelivery, type CommsShape, type CommsTarget } from "./runtime.ts";

/**
 * Muster over pi-ratking. pi-ratking owns the network: names, keys, leases and the reader.
 * Muster only turns a row or owner into a name and puts its payload in an ordinary message body.
 */
export const RATKING_SEND = "ratking/send";
export const RATKING_SEND_RESULT = "ratking/send:result";
export const RATKING_MESSAGE = "ratking/message";
/**
 * Muster's JSON payloads ride as pi-ratking kind "data" (rat-king cfade48): they reach `ratking/message`
 * listeners only, never the model, and Muster's inbound hook turns them into queue items or follow-ups.
 * pi-ratking decodes kind as "message", "ask" or "data"; an older pi-ratking refuses "data".
 * Owner items are plain mail (quiet for fyi, progress and done); the data-kind {type:"owner"} body is decoded inbound for older senders only.
 */
export const RATKING_KIND = "data";
/**
 * `send` crosses projects (desk_send, row messages, Switchboard nudges). It was "message" while desks on
 * Muster older than d3d8d03 (no data hook) could receive it; after the 2026-10-10 waves every live desk runs
 * the hook, and "message" made each send arrive twice (pi-ratking's raw copy plus Muster's follow-up).
 */
export const RATKING_SEND_KIND = "data";
const SEND_TIMEOUT_MS = 30_000;
// Never echo thrown transport errors: they can contain request contents or credentials.
const SEND_BRIDGE_FAILURE = "NOT DELIVERED: TransportError: pi-ratking could not accept the send request";
import { ratkingStatus } from "./ratking-status.ts";

interface EventBus {
  emit(event: string, payload: unknown): void;
  on(event: string, listener: (payload: unknown) => void): (() => void) | void;
}

/** Send-only Rat King name for launch receipts. Its key lives on Flagg. */
export const LAUNCHER_NAME = "muster/launcher";

/** A row's Rat King name. pi-ratking claims it from RATKING_NAME. */
export const rowRatkingName = (project: Pick<Project, "slug">, row: { readonly name: string }) => `${project.slug}/${row.name}`;

/** Rowless owners with reserved Rat King names. */
export const OWNER_ALIASES: readonly string[] = ["switchboard", "servo", "titan"];

type LoadedTool = { readonly name: string; readonly source?: string; readonly sourceInfo?: { readonly path?: string; readonly source?: string } };
const fromRatking = (tool: LoadedTool) => /pi-ratking/.test(`${tool.sourceInfo?.path ?? ""} ${tool.sourceInfo?.source ?? ""}`);

/**
 * pi-ratking registers its tool as `ratking`, or as `intercom` once pi-intercom is gone; either way its source names the
 * package. Pi's `--tools` allowlist hides an unlisted tool from getAllTools, so a lean row would look Rat King-less and
 * lose its mail and its sends (Nicodemus, 2026-10-23): pi-ratking's commands, which `--tools` never filters, count too.
 * Only extension commands: getCommands also lists prompts and `skill:*`, and pi-ratking ships the ratking-tui skill, which
 * a Pi can load without the extension (Tin-Tin, #25 review).
 */
export function ratkingLoaded(tools: readonly LoadedTool[], toolName = "ratking", commands: readonly LoadedTool[] = []): boolean {
  return tools.some(tool => tool.name === toolName || fromRatking(tool)) || commands.some(command => command.source === "extension" && fromRatking(command));
}



/** pi-ratking's config file, the same lookup pi-ratking makes. */
export const ratkingConfigPath = (home: string, env: Readonly<Record<string, string | undefined>> = process.env) => env.RATKING_CONFIG || join(home, ".config/rat-king/pi.json");



/**
 * The owner session's Rat King name. This very process answers to its own RATKING_NAME. A live row in any
 * catalog is `<project>/<row>`; a rowless owner is the name recorded at launch, from its own RATKING_NAME or
 * MUSTER_AGENT, then a subscribed Switchboard's recorded name, then any row's recorded ownerName; last, the alias table.
 */
export function ownerName(owner: string, sources: { readonly catalogs: readonly Project[]; readonly recorded?: string | undefined; readonly aliases?: Readonly<Record<string, string>>; readonly self?: OwnerSelf; readonly switchboards?: Readonly<Record<string, string>> }): string | undefined {
  if (sources.self?.name && owner === sources.self.session) return sources.self.name;
  for (const project of sources.catalogs) {
    const row = project.agents.find(row => row.sessionId === owner && row.state !== "closed");
    if (row) return rowRatkingName(project, row);
  }
  if (sources.recorded) return sources.recorded;
  if (sources.switchboards?.[owner]) return sources.switchboards[owner];
  for (const project of sources.catalogs) {
    const row = project.agents.find(row => row.owner === owner && row.ownerName);
    if (row?.ownerName) return row.ownerName;
  }
  const alias = sources.aliases?.[owner];
  return alias !== undefined && OWNER_ALIASES.includes(alias) ? alias : undefined;
}

/** Subscribed Switchboards, one file per session id. A file holds that Switchboard's Rat King name, or nothing. */
export const switchboardSessionsDir = (home: string) => join(home, ".local", "state", "muster", "switchboards");

/** Session id → the Rat King name each subscribed Switchboard recorded. Unnamed subscriptions are left out. */
export function subscribedSwitchboards(home: string): Record<string, string> {
  const names: Record<string, string> = {};
  const dir = switchboardSessionsDir(home);
  let files: string[] = [];
  try { files = readdirSync(dir); } catch { return names; }
  for (const file of files) {
    try { const name = readFileSync(join(dir, file), "utf8").trim(); if (name) names[decodeURIComponent(file)] = name; } catch { /* removed meanwhile */ }
  }
  return names;
}

/** This process: its session and the RATKING_NAME it was started with. */
export type OwnerSelf = { readonly session: string; readonly name?: string | undefined };

/** The name this process answers to, recorded on rows it launches. */
export function ownerSelfName(env: Readonly<Record<string, string | undefined>>): string | undefined {
  if (env.RATKING_NAME) return env.RATKING_NAME;
  if (env.MUSTER_AGENT) return env.MUSTER_PROJECT_SLUG ? `${env.MUSTER_PROJECT_SLUG}/${env.MUSTER_AGENT}` : env.MUSTER_AGENT;
  return env.MUSTER_SWITCHBOARD === "1" ? "switchboard" : undefined;
}

/** This catalog first, then every registered one. An unreadable catalog has no rows to offer. */
export function registeredCatalogs(home: string, dir?: string): Project[] {
  const catalogs: Project[] = [];
  const add = (path: string, slug?: string) => {
    try {
      const project = decodeProject(JSON.parse(readFileSync(projectPath(path), "utf8")));
      if ((slug === undefined || project.slug === slug) && !catalogs.some(known => known.slug === project.slug)) catalogs.push(project);
    } catch { /* unreadable */ }
  };
  if (dir) add(dir);
  try { for (const entry of readRegistry(home).values()) add(entry.dir, entry.slug); } catch { /* no registry */ }
  return catalogs;
}



export interface RatkingTarget { readonly name: string; readonly session: string }

/** desk_send validates orchestration roles, not leases or network identities. */
export function resolveDeskRoute(home: string, dir: string, to: string) {
  const address = commsAddress(to);
  if (address.kind !== "alias") throw new CommsError("desk_send requires a project/row alias");
  const project = registeredCatalogs(home, dir).find(project => project.slug === address.project);
  const row = project?.agents.find(row => row.name === address.row && row.state !== "closed");
  if (!project || !row || row.role === "worker" || (row.role !== "desk" && project.lanes.find(lane => lane.slug === row.lane)?.kind !== "role")) throw new CommsError("desk_send target must be a live desk or role row");
  return { project, row };
}

/** A Muster target as a Rat King name, plus the session the payload names. A DID is pi-ratking's business. */
export function ratkingTarget(to: CommsTarget, options: { readonly catalogs: readonly Project[]; readonly env: Readonly<Record<string, string | undefined>>; readonly aliases?: Readonly<Record<string, string>>; readonly self?: OwnerSelf; readonly switchboards?: Readonly<Record<string, string>> }): RatkingTarget {
  const address = commsAddress(to);
  if (address.kind === "did") throw new Unsupported("Muster sends to Rat King names, not DIDs");
  if (address.kind === "alias") {
    const project = options.catalogs.find(project => project.slug === address.project);
    const row = project?.agents.find(row => row.name === address.row && row.state !== "closed");
    if (!project || !row) throw new CommsError(`no open row ${address.project}/${address.row}`);
    return { name: rowRatkingName(project, row), session: row.sessionId };
  }
  // A reserved rowless name (`switchboard`) is its own address.
  if (OWNER_ALIASES.includes(address.id)) return { name: address.id, session: address.id };
  const binding = readRemoteBinding(options.env);
  const recorded = binding?.owner === address.id ? binding.ownerName : address.id === options.env.MUSTER_OWNER ? options.env.MUSTER_OWNER_NAME : undefined;
  const name = ownerName(address.id, { catalogs: options.catalogs, recorded, ...(options.aliases ? { aliases: options.aliases } : {}), ...(options.self ? { self: options.self } : {}), ...(options.switchboards ? { switchboards: options.switchboards } : {}) });
  if (!name) throw new CommsError(`no Rat King name for session ${address.id}: not a live row, no recorded owner name, no alias; set RATKING_NAME on that Pi and relaunch its rows`);
  return { name, session: address.id };
}

type SendRequest = ({ readonly to: string } | { readonly replyTo: string }) &
  ({ readonly body: string; readonly kind?: string; readonly record?: never } | { readonly record: { readonly $type: string }; readonly body?: never }) & { readonly encrypt?: boolean; readonly summary?: string; readonly quiet?: boolean };

/** Owner kinds that ride as quiet mail when they are not replies: they land in the queue without waking the owner. */
const QUIET_OWNER_KINDS: readonly string[] = ["fyi", "progress", "done"];

/** One request, one result by requestId. Not delivered is a failed delivery with pi-ratking's code; there is no fallback. */
export function ratkingSend(events: EventBus, createId: () => string, request: SendRequest, timeoutMs = SEND_TIMEOUT_MS): Effect.Effect<CommsDelivery> {
  return Effect.callback<CommsDelivery>((resume) => {
    const requestId = `muster-${createId()}`;
    let done = false;
    const finish = (delivery: CommsDelivery) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (typeof off === "function") off();
      resume(Effect.succeed(delivery));
    };
    const off = events.on(RATKING_SEND_RESULT, (payload) => {
      const result = payload as { requestId?: unknown; status?: unknown; id?: unknown; seq?: unknown; to?: unknown; code?: unknown; reason?: unknown } | null;
      if (result?.requestId !== requestId) return;
      if (result.status === "delivered") {
        finish({ status: "delivered", detail: `ratking → ${typeof result.to === "string" ? result.to : "to" in request ? request.to : "reply"}`,
          ...(typeof result.id === "string" ? { id: result.id } : {}), ...(typeof result.seq === "number" && Number.isInteger(result.seq) && result.seq >= 1 ? { seq: result.seq } : {}) });
        return;
      }
      const code = typeof result.code === "string" ? result.code : "Unknown";
      finish({ status: "failed", detail: `NOT DELIVERED: ${code}${typeof result.reason === "string" && result.reason ? `: ${result.reason}` : ""} (ratking; no fallback)` });
    });
    const timer = setTimeout(() => finish({ status: "failed", detail: `NOT DELIVERED: Timeout: no ratking/send:result in ${Math.round(timeoutMs / 1000)} s; is pi-ratking loaded? (no fallback)` }), timeoutMs);
    timer.unref?.();
    try { events.emit(RATKING_SEND, { requestId, ...request }); }
    catch { finish({ status: "failed", detail: SEND_BRIDGE_FAILURE }); }
    return Effect.sync(() => finish({ status: "failed", detail: "interrupted" }));
  }).pipe(Effect.catchDefect(() => Effect.succeed<CommsDelivery>({ status: "failed", detail: SEND_BRIDGE_FAILURE })));
}

/**
 * Rat King failures worth one more try, by pi-ratking's not-delivered code (rats-nest, 3mz4f6q46qkyj): NotAttempted sent
 * nothing; Uncertain is the client giving up after ten same-envelope tries; Timeout is Muster's own wait for a result.
 * Rejected (the client already retries LeaseMismatch), Retired, UnknownName, Self and interrupts are final.
 */
export const TRANSIENT_SEND = /^NOT DELIVERED: (NotAttempted|Uncertain|Timeout)\b/;
/** Waits between the five attempts a live Pi makes. */
export const SEND_RETRY_DELAYS_MS: readonly number[] = [2000, 4000, 8000, 16000];

/**
 * Switchboard, 2026-10-30 (3mz4dicaynv6b), with Tin-Tin: once the JSONL owner queue is gone, a timed-out report must not
 * be lost. Retry a transient failure with the same bytes held in memory, then fail loudly naming the resend.
 * pi-ratking's send carries no idempotency key, so a slow first attempt can arrive twice; a duplicate beats a loss.
 */
export const withSendRetry = (attempt: () => Effect.Effect<CommsDelivery>, delaysMs: readonly number[]) => Effect.gen(function* () {
  let delivery = yield* attempt();
  for (const delay of delaysMs) {
    if (delivery.status === "delivered" || !TRANSIENT_SEND.test(delivery.detail ?? "")) return delivery;
    yield* Effect.sleep(delay);
    delivery = yield* attempt();
  }
  if (delivery.status === "delivered" || !delaysMs.length || !TRANSIENT_SEND.test(delivery.detail ?? "")) return delivery;
  return { ...delivery, detail: `${delivery.detail}; tried ${delaysMs.length + 1} times, so send it again with the same call` };
});

/** Ratking message ids by the owner post they carried: a threaded owner_note answers the message, not a guessed name. */
const repliesByUri = new Map<string, string>();
export const rememberRatkingMessage = (uri: string, id: string) => {
  repliesByUri.set(uri, id);
  if (repliesByUri.size > 1000) repliesByUri.delete(repliesByUri.keys().next().value!);
};

export function RatkingComms(options: {
  readonly events: EventBus;
  readonly createId: () => string;
  /** The session payloads name as their author. */
  readonly sender: () => string | undefined;
  readonly target: (to: CommsTarget) => RatkingTarget;
  readonly timeoutMs?: number;
  /** Waits between retries of a transient failure; none by default, the live extension passes SEND_RETRY_DELAYS_MS. */
  readonly retryDelaysMs?: readonly number[];
}): CommsShape {
  const send = (request: SendRequest) => withSendRetry(() => ratkingSend(options.events, options.createId, request, options.timeoutMs), options.retryDelaysMs ?? []);
  const target = (to: CommsTarget) => Effect.try({ try: () => options.target(to), catch: error => error instanceof CommsError ? error : new CommsError(String(error)) });
  const failed = (error: CommsError): CommsDelivery => ({ status: "failed", detail: `NOT DELIVERED: ${error.message} (ratking; no fallback)` });
  return {
    mode: () => Effect.succeed("ratking"),
    status: () => ratkingStatus(options.events, `muster-status-${options.createId()}`),
    sendRecord: (to, record, opts) => send({ to, record, encrypt: opts?.encrypt ?? true }),
    send: (to, message, delivery) => target(to).pipe(
      Effect.flatMap(({ name, session }) => {
        const author = options.sender();
        if (!author) return Effect.succeed<CommsDelivery>({ status: "failed", detail: "NOT DELIVERED: sender session missing (ratking)" });
        // The mailbox never wakes a reader for data or quiet mail. A queue nudge is one plain `to:` message.
        if (delivery?.wake) return ratkingSend(options.events, options.createId, { to: name, kind: "message", body: message, summary: delivery.summary ?? "Desk queue item waiting" }, options.timeoutMs);
        return send({ to: name, kind: RATKING_SEND_KIND, body: JSON.stringify({ type: "message", recipient: session, author, body: message }) });
      }),
      Effect.catch(error => Effect.succeed(failed(error)))),
    postOwner: (to, item) => {
      const author = options.sender();
      if (!author) return Effect.succeed<CommsDelivery>({ status: "failed", detail: "NOT DELIVERED: sender session missing (ratking)" });
      const quiet = QUIET_OWNER_KINDS.includes(item.kind) && !item.reply; // a reply answers someone waiting: it wakes
      return target(author).pipe(Effect.flatMap(party => {
        const title = item.text.split("\n")[0]?.replace(/^@\S+\s+/, "") ?? "";
        const mail = { kind: "message", summary: `${item.kind} ${party.name} · ${title}`.replace(/\s+/g, " ").slice(0, 280),
          body: `${item.text}\n\nlane ${item.lane ?? "-"} · refs ${(item.refs ?? []).join(" ")}`, ...(quiet ? { quiet: true } : {}) };
        const replyTo = item.reply ? repliesByUri.get(item.reply.parent.uri) : undefined;
        if (replyTo) return send({ replyTo, ...mail });
        return target(to).pipe(Effect.flatMap(({ name }) => send({ to: name, ...mail })));
      }), Effect.catch(error => Effect.succeed(failed(error))));
    },
    reply: (id, message) => send({ replyTo: id, body: message }),
    ask: () => Effect.fail(new Unsupported("Muster asks through owner_note; ratking ask is the tool's")),
    wake: () => Effect.succeed({ woke: false, reason: "ratking wakes by delivery" }),
    resolve: () => Effect.fail(new Unsupported("ratking leases are pi-ratking's")),
    sessions: () => Effect.succeed(undefined),
  };
}

const NOT_LOADED = "NOT DELIVERED: pi-ratking not loaded in this Pi (ratking; no fallback). Load @rat-king/pi-ratking and restart this Pi.";

/** Ratking selected but pi-ratking absent: every send fails at once and says why. Never the intercom adapter. */
export const RatkingMissing: CommsShape = {
  mode: () => Effect.succeed("ratking"),
  sendRecord: () => Effect.succeed({ status: "failed", detail: NOT_LOADED }),
  status: () => Effect.succeed(undefined),
  send: () => Effect.succeed({ status: "failed", detail: NOT_LOADED }),
  postOwner: () => Effect.succeed({ status: "failed", detail: NOT_LOADED }),
  reply: () => Effect.succeed({ status: "failed", detail: NOT_LOADED }),
  ask: () => Effect.fail(new CommsError(NOT_LOADED)),
  wake: () => Effect.succeed({ woke: false, reason: "pi-ratking not loaded" }),
  resolve: () => Effect.fail(new CommsError(NOT_LOADED)),
  sessions: () => Effect.succeed(undefined),
};

/** One inbound ratking message. Muster acts only on its own verified payloads; pi-ratking already shows the rest. */
export function ratkingInbound(message: unknown, handle: { readonly owner: (item: OwnerItem, id: string) => void; readonly message: (payload: Extract<NetworkPayload, { type: "message" }>) => void; readonly catalogs?: () => readonly Project[]; readonly session?: string; readonly rejected?: (reason: string) => void }): "owner" | "message" | "ignored" {
  if (typeof message !== "object" || message === null) return "ignored";
  const { body, verified, id } = message as { body?: unknown; verified?: unknown; id?: unknown };
  if (typeof body !== "string" || verified !== true || typeof id !== "string") return "ignored";
  let payload: NetworkPayload;
  try { payload = decodeNetworkPayload(JSON.parse(body)); } catch {
    const mail = message as { from?: unknown; summary?: unknown; kind?: unknown };
    if (mail.kind !== "message" || typeof mail.from !== "string" || typeof mail.summary !== "string") return "ignored";
    const heading = /^(question|blocked|action|fyi|progress|done) (\S+) · /.exec(mail.summary);
    const facts = /(?:^|\n)lane (\S+) · refs ([^\n]*)$/.exec(body);
    if (!heading || heading[2] !== mail.from || !facts) return "ignored";
    if (mail.from === LAUNCHER_NAME) {
      // The launcher is send-only and has no row; it speaks only the two launch receipts.
      if (heading[1] !== "action" && heading[1] !== "blocked") return "ignored";
      const own = handle.session ? handle.catalogs?.().find(project => project.agents.some(row => row.sessionId === handle.session)) : undefined;
      const text = `${mail.summary}\n${body.slice(0, facts.index).trimEnd()}`;
      const item = decodeOwnerItem({ $type: POST_NSID, uri: id,
        cid: createHash("sha256").update(`${id}\n${mail.from}\n${text}`).digest("hex").slice(0, 32),
        author: "muster-launcher", createdAt: new Date().toISOString(), text, kind: heading[1],
        ...(own ? { project: own.slug } : {}), renderedBy: "ratking", ...(facts[1] === "-" ? {} : { lane: facts[1] }),
        refs: facts[2]!.split(/\s+/).filter(Boolean) });
      rememberRatkingMessage(item.uri, id);
      handle.owner(item, id);
      return "owner";
    }
    const project = handle.catalogs?.().find(project => project.agents.some(row => rowRatkingName(project, row) === mail.from));
    const row = project?.agents.find(row => rowRatkingName(project, row) === mail.from);
    if (!project || !row || row.state === "closed" || !row.sessionId) {
      handle.rejected?.(`owner mail ${id} ignored: sender has no open row with a session in the registered catalogs`);
      return "ignored";
    }
    const text = `${mail.summary}\n${body.slice(0, facts.index).trimEnd()}`;
    const item = decodeOwnerItem({ $type: POST_NSID, uri: id,
      cid: createHash("sha256").update(`${id}\n${mail.from}\n${text}`).digest("hex").slice(0, 32),
      author: row.sessionId, createdAt: new Date().toISOString(), text, kind: heading[1], project: project.slug,
      renderedBy: "ratking", ...(facts[1] === "-" ? {} : { lane: facts[1] }),
      refs: facts[2]!.split(/\s+/).filter(Boolean) });
    rememberRatkingMessage(item.uri, id);
    handle.owner(item, id);
    return "owner";
  }
  if (payload.type === "owner") {
    rememberRatkingMessage(payload.item.uri, id);
    handle.owner(payload.item, id);
    return "owner";
  }
  handle.message(payload);
  return "message";
}

const undelivered = (delivery: CommsDelivery) => delivery.status === "failed" || delivery.status === "expired";

/** The same private route receipt as the network path, marked ratking. */
export function ratkingReceipt(options: { readonly home: string; readonly id: string; readonly at: string; readonly to: string; readonly sender: string; readonly delivery: CommsDelivery }) {
  return Effect.try({
    try: () => {
      const record = decodeDeskRouteReceipt({ id: options.id, at: options.at, to: options.to, sender: options.sender, path: "ratking", network: options.delivery });
      const receipt = join(options.home, ".local/state/muster/ratking-receipts.jsonl");
      mkdirSync(dirname(receipt), { recursive: true, mode: 0o700 });
      const fd = openSync(receipt, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || stat.uid !== process.getuid?.()) throw new Error("unsafe receipt file");
        writeSync(fd, `${JSON.stringify(record)}\n`);
      } finally { closeSync(fd); }
      return { ...record, receipt, delivery: options.delivery, lost: undelivered(options.delivery) };
    },
    catch: () => new CommsError("ratking send finished but its receipt write failed; do not retry blindly"),
  });
}

/** desk_send over pi-ratking: the same desk fence, then one named send, no fallback. */
export function sendDeskRatking(options: { readonly home: string; readonly dir: string; readonly to: string; readonly text: string; readonly sender: string; readonly id: string; readonly at: string; readonly comms: CommsShape }) {
  return Effect.gen(function* () {
    const target = yield* Effect.try({ try: () => resolveDeskRoute(options.home, options.dir, options.to), catch: error => error instanceof CommsError ? error : new CommsError(`desk_send refused alias ${options.to}: unknown, foreign, or non-desk row`) });
    const delivery = yield* options.comms.send(`${target.project.slug}/${target.row.name}`, options.text);
    return yield* ratkingReceipt({ home: options.home, id: options.id, at: options.at, to: options.to, sender: options.sender, delivery });
  });
}
