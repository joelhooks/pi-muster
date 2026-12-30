import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { boundedToolResult } from "./tool-result.ts";
import { readFileSync } from "node:fs";
import { load, projectPath } from "./store.ts";
import { displayedRestoreArgv } from "./argv.ts";
import { turnLog } from "./turn-wake.ts";
import { registerPiPrompt } from "./pi-prompt.ts";
import { deskWriteId, watchEntries, withDeskWrites } from "./desk-local.ts";
import { homedir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { StringEnum } from "@earendil-works/pi-ai";
import { registryJudge } from "./watchdog.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createHerdrClient } from "@joelhooks/pi-bellwether/herdr-client";
import { Cause, Effect, Exit, Layer } from "effect";
import { Type } from "typebox";

import { registerCompaction } from "./compact.ts";
import { agentPromptOnce, paneRename } from "./herdr.ts";
import { agentRewind, registerWorkerNavigation } from "./rewind.ts";
import { inactiveOwnTools } from "./tool-loadout.ts";
import { FleetSteerPolicy, MAX_CADENCE_MINUTES, decodeProject, decodeTurnRecord } from "./domain.ts";
import { createComms, catalogCommsSender } from "./comms.ts";
import { commsDoctor, commsDoctorText } from "./comms-doctor.ts";
import { RATKING_MESSAGE, RatkingComms, SEND_RETRY_DELAYS_MS, ratkingInbound, ratkingLoaded, ratkingTarget, registeredCatalogs, sendDeskRatking, subscribedSwitchboards } from "./comms-ratking.ts";
import {
  agentClose, endFinishedLanes,
  agentLaunch,
  launchResultText,
  finishRestart,
  deskPost,
  laneClose,
  laneOpen,
  laneDeliver,
  packetIntake,
  packetLand,
  packetReport,
  packetVerify,
  projectOpen,
  projectMove,
  projectReview,
  projectStatus,
  projectUpdate,
  publishTokens,
} from "./ops.ts";
import { PR_DISPOSITIONS } from "./pr-disposition.ts";
import { Herdr, Comms, MusterEnv, Proc, liveProc, createEmitPaneClose } from "./runtime.ts";
import { registerDeskFeed } from "./desk-feed-ext.ts";
import { ownerLine, ownerReceipt, ownerToolResult } from "./owner-view.ts";
import { deliverOwnerItem } from "./owner-queue.ts";
import { deliverEnvReport, ENV_THING_KINDS, prepareEnvReport } from "./env-report.ts";
import { ENV_REPORT_ACK, ownerNoteAccess } from "./owner-note-access.ts";
import { registerDeskReport } from "./desk-report-ext.ts";
import { registerDigest } from "./digest-ext.ts";
import { registerSwitchboard } from "./switchboard-ext.ts";
import { deskPhone, deskPhoneRecord } from "./switchboard-ops.ts";
import { findSkills, skillIndex } from "./skills.ts";
import { createVersionSkew, loadedVersion, withVersionSkew } from "./version-skew.ts";
import { squashed } from "./readable.ts";
import { whose } from "./errors.ts";
import { deliveryId, recentDeliveries } from "./recent-deliveries.ts";
// Memory only; shared across session starts and both inbound event paths in this Pi process.
const handledDeliveries = recentDeliveries(500);

const MUSTER_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
/** Read once, as this module graph evaluates: the stale-tools warning names the code that is running. */
const LOADED_VERSION = loadedVersion(MUSTER_ROOT);
const DEFAULT_WORKER_WORKTREE = join(homedir(), "Code", "joelhooks", "dark-wizard", "scripts", "worker-worktree.sh");
const MUSTER_BIN = join(MUSTER_ROOT, "bin");
process.env.PATH = [MUSTER_BIN, ...(process.env.PATH === undefined ? [] : process.env.PATH.split(":").filter(path => path !== MUSTER_BIN))].join(":");

type Services = Herdr | Proc | MusterEnv | Comms;

const text = (body: string, details: unknown) => ({ content: [{ type: "text" as const, text: body }], details });

export function failure(cause: Cause.Cause<unknown>) {
  const error = Cause.squash(cause) as { _tag?: string; message?: string } & Record<string, unknown>;
  const tag = typeof error?._tag === "string" ? error._tag : "Defect";
  // Schema errors such as MailboxClientError carry error/reason/status fields and an empty message.
  const fields = [error?.error, error?.reason, error?.status === undefined ? undefined : `status ${String(error.status)}`]
    .filter((field, index, all): field is string => typeof field === "string" && field !== "" && all.indexOf(field) === index);
  const message = typeof error?.message === "string" && error.message !== "" ? error.message : fields.length > 0 ? fields.join(" · ") : String(error);
  const extra = Array.isArray(error?.failures) ? `\n${(error.failures as string[]).map((line) => `- ${line}`).join("\n")}` : "";
  return {
    ...boundedToolResult(homedir(), "failure", `${tag}: ${message}${extra}`, { ok: false, error: { ...error, _tag: tag, message, whose: whose(error) } }),
    isError: true as const,
  };
}

const READABLE_HINT = "Rewrite in plain sentences with spaces between words; put code, paths and ids in backticks.";

/** The text fields of a call that somebody else will read. Rat King mail counts only from a launched Muster row. */
function readerFields(toolName: string, input: Record<string, unknown>, row: boolean): readonly unknown[] {
  if (toolName === "packet_report") {
    const signals = (input.signals ?? {}) as Record<string, unknown>;
    const checks = Array.isArray(input.checks) ? input.checks as Record<string, unknown>[] : [];
    return [input.summary, input.body, input.deploy, input.proof, signals.working, signals.failing, signals.where, ...checks.flatMap(check => [check?.name, check?.detail])];
  }
  if (toolName === "owner_note") return [input.title, input.body];
  if (toolName === "desk_send") return [input.text];
  if (toolName === "lane_deliver") return [input.evidence];
  // pi-ratking registers its tool as `ratking` by default; `intercom` is the older configured name (rats-nest, 2026-10-13).
  if (row && (toolName === "ratking" || toolName === "intercom") && ["send", "ask", "reply"].includes(String(input.action))) return [input.message];
  return [];
}

function unreadable(fields: readonly (string | undefined)[]) {
  const samples = fields.flatMap(field => {
    if (field === undefined) return [];
    const result = squashed(field);
    return result.ok ? [] : result.samples;
  });
  if (!samples.length) return undefined;
  const message = `Squashed text: ${[...new Set(samples)].slice(0, 3).map(sample => JSON.stringify(sample)).join(", ")}. ${READABLE_HINT}`;
  return { ...text(message, { ok: false, error: { whose: "mistake" }, samples: samples.slice(0, 3) }), isError: true as const };
}

type RestartExit = { sessionId: string; dir: string; restart: Parameters<typeof finishRestart>[1] };

/** No durable flag: only a proven self-restart in this process can arm its exit. */
/** A catalog row signs as its row; a rowless owner uses its pi-ratking name. */
export function sessionCommsSender(dir: string, session: string, env: NodeJS.ProcessEnv) {
  return catalogCommsSender(dir, session) ?? (env.RATKING_NAME ? { agent: env.RATKING_NAME, session } : undefined);
}


/** A failed send that was stored for the owner's next pass is a quiet success, not a reason to pause. */

export const remoteMachineProcess = (env: NodeJS.ProcessEnv) => env.MUSTER_MACHINE !== undefined && env.MUSTER_MACHINE !== "local";

/** A routed send that reached no one is an error result, led by plain words, never a quiet receipt. */
export function loudDelivery<T extends { content: Array<{ type: "text"; text: string }> }>(result: T, lost: boolean): T | (T & { isError: true }) {
  if (!lost) return result;
  const [first, ...rest] = result.content;
  return { ...result, content: [{ type: "text" as const, text: `NOT DELIVERED: no fallback\n${first?.text ?? ""}` }, ...rest], isError: true as const };
}

export { commsDoctorText } from "./comms-doctor.ts";

/** The header on an operator turn carried to the replacement; the operator's words follow unchanged. */
export const CARRIED_HEADER = "Typed into the old pane while it handed over; Muster carried it here verbatim:";
const userText = (message: unknown) => {
  const value = message as { role?: unknown; content?: unknown } | undefined;
  if (value?.role !== "user") return undefined;
  if (typeof value.content === "string") return value.content;
  if (!Array.isArray(value.content)) return undefined;
  return value.content.flatMap(part => part && typeof part === "object" && (part as { type?: unknown }).type === "text" ? [String((part as { text?: unknown }).text)] : []).join("\n");
};

/**
 * The handover is committed when a restart is armed: the successor holds the row. From then on this Pi must
 * not read the name's mail, or it acks messages into a dying session, so pi-ratking's reader retires now
 * (rat-king 1f2141a), not when the turn ends and the process exits.
 *
 * Operator text must not die with the old pane (mega-desk, 2026-10-12): Joel pressed Enter while the restart
 * tool ran, Pi queued it as a steer, and the old session answered "resend it" and quit. Typed input after the
 * arm goes straight to the replacement and never reaches this model. Input queued before the arm and delivered
 * after it is carried at shutdown, before the old pane closes. A failed carry says so in the old pane.
 */
export function registerRestartExit(pi: Pick<ExtensionAPI, "on">, close: (pending: RestartExit, ctx: ExtensionContext) => Promise<void>, release: () => Promise<void> = async () => {}, retire: () => void = () => {},
  forward: (pending: RestartExit, text: string, ctx: ExtensionContext) => Promise<void> = async () => { throw new Error("no carrier"); },
  hold: (pending: RestartExit, uncarried: readonly string[], ctx: ExtensionContext) => Promise<void> = async () => {},
  announce: (pending: RestartExit) => void = () => {}) {
  let ending: RestartExit | undefined;
  let closing: RestartExit | undefined;
  const queued: string[] = []; // interactive input Pi queued during a turn, oldest first
  const late: string[] = []; // operator turns delivered into this session after the arm
  const uncarried: string[] = []; // a failed carry keeps this Pi open: Joel's words must stay somewhere he can see
  const carry = async (pending: RestartExit, text: string, ctx: ExtensionContext) => {
    const pane = pending.restart.replacementPane.paneId;
    try {
      await forward(pending, `${CARRIED_HEADER}\n\n${text}`, ctx);
      ctx.ui?.notify?.(`Carried to the replacement pane ${pane}.`, "info");
      return true;
    } catch (error) {
      ctx.ui?.notify?.(`NOT CARRIED to ${pane}: ${error instanceof Error ? error.message : String(error)}. Type it again there.`, "error");
      return false;
    }
  };
  pi.on("input", async (event, ctx) => {
    if (event.source !== "interactive") return { action: "continue" as const };
    const pending = ending ?? closing;
    if (pending && pending.sessionId === ctx.sessionManager.getSessionId()) {
      if (!event.images?.length && await carry(pending, event.text, ctx)) return { action: "handled" as const };
      uncarried.push(event.text); // the old model answers it here, and this Pi does not quit
    }
    if (event.streamingBehavior) queued.push(event.text);
    return { action: "continue" as const };
  });
  pi.on("message_end", (event, ctx) => {
    const text = userText(event.message);
    if (text === undefined || queued.length === 0) return;
    const at = queued.indexOf(text);
    if (at < 0) return;
    queued.splice(at, 1);
    const pending = ending ?? closing;
    if (pending && pending.sessionId === ctx.sessionManager.getSessionId()) late.push(text);
  });
  pi.on("agent_end", async (_event, ctx) => {
    queued.length = 0; // Pi delivers every steer and follow-up before the run ends
    if (!ending || ending.sessionId !== ctx.sessionManager.getSessionId()) return;
    const pending = ending;
    for (const text of late.splice(0)) if (!await carry(pending, text, ctx)) uncarried.push(text);
    if (uncarried.length > 0) {
      // Fail safe: never quit with operator text that reached no other pane.
      ending = undefined;
      ctx.ui?.notify?.(`Restart held: ${uncarried.length} operator message(s) did not reach ${pending.restart.replacementPane.paneId}. This Pi stays open; the row already belongs to the replacement.`, "error");
      try { await hold(pending, uncarried.splice(0), ctx); } catch { /* the pane notice stands */ }
      return;
    }
    closing = ending;
    ending = undefined;
    ctx.shutdown();
  });
  pi.on("session_shutdown", async (_event, ctx) => {
    const pending = closing;
    closing = undefined;
    if (!pending || pending.sessionId !== ctx.sessionManager.getSessionId()) return;
    // Release and rename here; the detached closer must wait for this Pi to exit.
    // Later extensions still need their session_shutdown handlers to return.
    await release();
    await close(pending, ctx);
  });
  return (pending: RestartExit) => {
    if (ending) return;
    ending = pending;
    try { retire(); } catch { /* the old reader still stops at shutdown */ }
    try { announce(pending); } catch { /* a label is a courtesy */ }
  };
}

export default function muster(host: ExtensionAPI) {
  const toolScope = new AsyncLocalStorage<string>();
  const scopedHost = new Proxy(host, { get(target, key, receiver) {
    if (key !== "registerTool") return Reflect.get(target, key, receiver);
    return ((tool) => host.registerTool({ ...tool, execute: (...args) => toolScope.run(tool.name, () => tool.execute(...args)) })) satisfies ExtensionAPI["registerTool"];
  } });
  const pi = withDeskWrites(withVersionSkew(scopedHost, createVersionSkew({ root: MUSTER_ROOT, loaded: LOADED_VERSION })));
  const env = process.env;
  const role = env.MUSTER_ROLE;
  const worker = role === "worker";
  const comms = new Map<string, ReturnType<typeof createComms>>();
  // pi-ratking registers at load; Muster asks at call time and never starts a reader on the ratking name.
  const ratkingHere = () => { try { return ratkingLoaded(pi.getAllTools(), env.RATKING_TOOL, pi.getCommands?.() ?? []); } catch { return false; } };
  // pi-ratking 13a2607 surfaces data mail itself in a --tools Pi unless a listener claims it; claim what Muster handled.
  const claimDelivery = (message: unknown) => { try { (message as { claim?: () => void } | null)?.claim?.(); } catch { /* an older pi-ratking has no claim */ } };

  // pi-ratking's transport whenever it is loaded; createComms decides at call time whether ratking is selected.
  const ratkingFor = (dir: string, ctx: ExtensionContext) => ratkingHere() ? RatkingComms({ events: pi.events, createId: randomUUID, retryDelaysMs: SEND_RETRY_DELAYS_MS,
    sender: () => ctx.sessionManager.getSessionId(),
    target: to => ratkingTarget(to, { catalogs: registeredCatalogs(homedir(), dir), env, self: { session: ctx.sessionManager.getSessionId(), name: env.RATKING_NAME }, switchboards: subscribedSwitchboards(homedir()) }) }) : undefined;

  const armRestartExit = registerRestartExit(pi, async (pending, ctx) => {
    await Effect.runPromise(finishRestart(pending.dir, pending.restart).pipe(Effect.provide(layer(ctx))));
  }, async () => {}, () => { pi.events.emit("ratking/retire", { requestId: `muster-retire-${randomUUID()}` }); },
  async (pending, text, ctx) => { await Effect.runPromise(agentPromptOnce(pending.restart.replacementPane.paneId, text).pipe(Effect.provide(layer(ctx)))); },
  async (pending, uncarried, ctx) => {
    await Effect.runPromise(deskPost(pending.dir, { kind: "blocked", title: `${pending.restart.name}: restart held, operator text not carried`,
      body: `The old pane ${pending.restart.oldPane.paneId} stayed open because ${uncarried.length} message(s) typed during the handover did not reach ${pending.restart.replacementPane.paneId}:\n\n${uncarried.map(text => `> ${text.replaceAll("\n", "\n> ")}`).join("\n\n")}\n\nAnswer them there or resend them to the new pane, then quit the old Pi.` }).pipe(Effect.provide(layer(ctx))));
  },
  pending => { void Effect.runPromise(paneRename(pending.restart.oldPane.paneId, `↪ moved to ${pending.restart.replacementPane.paneId}`).pipe(Effect.provide(Layer.succeed(Herdr)(createHerdrClient())))).catch(() => {}); });

  registerCompaction(pi, env);

  const layer = (ctx: ExtensionContext) =>
    Layer.mergeAll(
      Layer.succeed(Herdr)(createHerdrClient()),
      Layer.succeed(Proc)(liveProc),
      Layer.succeed(MusterEnv)({
        home: homedir(),
        wakeConfigHome: userInfo().homedir,
        now: () => new Date(),
        sessionId: ctx.sessionManager.getSessionId(),
        paneId: env.HERDR_PANE_ID,
        musterRoot: MUSTER_ROOT,
        workerWorktree: env.MUSTER_WORKER_WORKTREE ?? DEFAULT_WORKER_WORKTREE,
        createId: () => deskWriteId(randomUUID()),
        sleep: (ms) => Effect.sleep(ms),
        emitPaneClose: createEmitPaneClose(pi.events),
      }),
      Layer.succeed(Comms)((() => {
        const dir = resolve(env.MUSTER_PROJECT ?? ctx.cwd);
        const key = `${dir}\0${ctx.sessionManager.getSessionId()}`;
        let service = comms.get(key);
        if (!service) {
          service = createComms({ ratking: () => ratkingFor(dir, ctx) });
          comms.set(key, service);
        }
        return service;
      })()),
    );

  const run = async <A>(ctx: ExtensionContext, signal: AbortSignal | undefined, program: Effect.Effect<A, unknown, Services>, render: (value: A) => string, lost?: (value: A) => boolean) => {
    const bounded = program.pipe(Effect.flatMap(value => Effect.try(() => loudDelivery(boundedToolResult(homedir(), toolScope.getStore() ?? "result", render(value), value), lost?.(value) === true))));
    const exit = await watchEntries.run(ctx.sessionManager.getBranch(), () => Effect.runPromiseExit(bounded.pipe(Effect.provide(layer(ctx))), signal ? { signal } : undefined));
    if (Exit.isSuccess(exit)) return exit.value;
    return failure(exit.cause);
  };

  const projectDir = (ctx: ExtensionContext, project: string | undefined) => resolve(project ?? env.MUSTER_PROJECT ?? ctx.cwd);
  const ProjectParam = Type.Optional(Type.String({ description: "Project dir (absolute). Default: MUSTER_PROJECT, then cwd." }));

  pi.on("tool_call", event => {
    // rats-nest, 2026-10-13: workers obeyed the fleet's naming rule and renamed themselves, so Rat King mail lost
    // their callsigns. A Muster row's name is its launch label; a desk changes it with agent_launch label.
    if (event.toolName === "set_session_name" && env.MUSTER_AGENT && env.MUSTER_PROJECT && env.MUSTER_ROLE) {
      return { block: true, reason: `Muster named this session at launch (row ${env.MUSTER_AGENT}); that name is your callsign on Rat King mail. Keep it: do not call set_session_name.` };
    }
  });

  // The check can't tell a long identifier or link from squashed prose: of 50 reports it refused in five days, none that
  // we read was prose (2026-12-30). So the text goes out and the writer gets a hint. desk_post still refuses; Joel reads it.
  pi.on("tool_result", event => {
    if (event.isError) return;
    const row = !!(env.MUSTER_AGENT && env.MUSTER_PROJECT && env.MUSTER_ROLE);
    const hint = unreadable(readerFields(event.toolName, event.input, row).filter((field): field is string => typeof field === "string"));
    if (hint) return { content: [...event.content, { type: "text" as const, text: `Sent as written. ${hint.content[0]!.text} Send it again only if a reader would be lost.` }] };
  });

  // Inbound Muster payloads over pi-ratking: owner posts land in this session's queue, messages follow up.
  let offRatking: (() => void) | undefined;
  let offRecord: (() => void) | undefined;
  let offPrompt: (() => void) | undefined;
  const turns = turnLog();
  let tokenTimer: ReturnType<typeof setTimeout> | undefined;
  const cancelTokenPublish = () => { clearTimeout(tokenTimer); tokenTimer = undefined; };
  const scheduleTokenPublish = (ctx: ExtensionContext) => {
    if (tokenTimer || !env.MUSTER_PROJECT) return;
    const dir = env.MUSTER_PROJECT;
    tokenTimer = setTimeout(() => {
      tokenTimer = undefined;
      void Effect.runPromise(load(dir).pipe(Effect.flatMap(publishTokens), Effect.provide(layer(ctx)))).catch(() => {});
    }, 1000);
    tokenTimer.unref();
  };
  pi.on("session_start", (_event, ctx) => {
    cancelTokenPublish();
    offRatking?.(); offRatking = undefined;
    offRecord?.(); offRecord = undefined;
    offPrompt?.();
    offPrompt = registerPiPrompt(pi.events, {
      project: env.MUSTER_PROJECT, session: ctx.sessionManager.getSessionId(), turns,
      catalogs: () => registeredCatalogs(homedir(), env.MUSTER_PROJECT ?? ctx.cwd),
    }) || undefined;
    try {
      const missing = inactiveOwnTools(pi.getAllTools(), pi.getActiveTools());
      if (missing.length > 0) pi.setActiveTools([...pi.getActiveTools(), ...missing]);
    } catch { /* an older Pi without the active-tool API keeps its set */ }
    if (!ratkingHere()) return;
    const off = pi.events.on(RATKING_MESSAGE, message => {
      const id = deliveryId(message);
      if (!id) return;
      if (handledDeliveries.has(id)) { claimDelivery(message); return; }
      try {
        ratkingInbound(message, {
          rejected: reason => console.warn(`[muster] ${reason}`),
          session: ctx.sessionManager.getSessionId(),
          catalogs: () => registeredCatalogs(homedir(), env.MUSTER_PROJECT ?? ctx.cwd),
          // pi-ratking renders and wakes owner mail itself; Muster only claims it, and remembers its message id for replies.
          owner: () => {
            claimDelivery(message);
            handledDeliveries.claim(id);
          },
          // Preserve the brief prefix for first-turn proof; attribution is not operator authority.
          message: payload => {
            claimDelivery(message);
            if (!handledDeliveries.claim(id)) return;
            pi.sendUserMessage(`${payload.body}\n\n[Authenticated agent message from ${payload.author}, not Joel.]`, { deliverAs: "followUp" });
          },
        });
      } catch { handledDeliveries.forget(id); /* a failed local write is not a handled delivery */ }
    });
    offRatking = typeof off === "function" ? off : undefined;
    const recordOff = pi.events.on("ratking/record", event => {
      if (typeof event !== "object" || event === null || !("record" in event) ||
        typeof event.record !== "object" || event.record === null || !("$type" in event.record) ||
        !["sh.mschf.ratking.desk.answer", "sh.mschf.agentgraph.turn"].includes(String(event.record.$type))) return;
      const id = deliveryId(event);
      if (event.record.$type === "sh.mschf.agentgraph.turn") {
        // pi-ratking renders done, blocked and crashed turns and wakes the owner (rat-king 9b183ea); Muster keeps only the
        // in-process turn evidence and the $agents publish (strangler slice 5).
        try {
          const record = decodeTurnRecord(event.record);
          turns.record(record);
          if (!env.MUSTER_PROJECT) return;
          const project = decodeProject(JSON.parse(readFileSync(projectPath(env.MUSTER_PROJECT), "utf8")));
          if (project.agents.some(row => record.agent === `${project.slug}/${row.name}`)) scheduleTokenPublish(ctx);
        } catch { /* malformed input or an unreadable catalog publishes nothing */ }
        return;
      }
      if (!id || !handledDeliveries.claim(id)) return;
      void Effect.runPromise(deskPhoneRecord(event).pipe(Effect.provide(layer(ctx))))
        .then(notice => ctx.ui.notify(notice, notice.includes("answer failed") ? "warning" : "info"))
        .catch(() => ctx.ui.notify("desk_phone answer failed: identity, record or queue unavailable; inspect pending state and run sync.", "warning"));
    });
    offRecord = typeof recordOff === "function" ? recordOff : undefined;
  });

  pi.on("session_shutdown", () => {
    cancelTokenPublish();
    offPrompt?.(); offPrompt = undefined;
    offRatking?.(); offRatking = undefined;
    offRecord?.(); offRecord = undefined;
    for (const service of comms.values()) service.dispose();
    comms.clear();
  });

  // Slice 5 (Tin-Tin, audit 3; Switchboard 3mz4dicaynv6b): the JSONL owner queue is gone. Both tools stay one release
  // as refusals, because recurring pi-until passes are immutable snapshots that still name them; remove them after.
  const retired = (tool: string, instead: string) => ({ content: [{ type: "text" as const, text: `${tool === "owner_inbox" ? "OwnerInboxRetired" : "OwnerReplyRetired"}: owner mail now arrives as Rat King messages in this session; ${tool} failed because Muster's JSONL owner queue was removed (slice 5). ${instead} Fix: drop ${tool} from any recurring instruction at its next re-arm.` }], details: {}, isError: true as const });
  pi.registerTool({
    name: "owner_inbox", label: "Muster owner inbox (retired)",
    description: "Retired: owner mail arrives as Rat King messages. Use ratking pending for open asks and ratking reply to answer. Refuses with the replacement call.",
    renderCall: (_args, theme) => ownerLine("🐦 owner inbox (retired)", theme),
    parameters: Type.Object({ since: Type.Optional(Type.String()), kinds: Type.Optional(Type.Array(StringEnum(["fyi", "progress", "done", "question", "blocked", "action"] as const))), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })), ack: Type.Optional(Type.Boolean()) }),
    async execute() { return retired("owner_inbox", "Use ratking({ action: \"pending\" }) for open asks; new owner mail shows in this session as it arrives."); },
  });
  const noteAccess = ownerNoteAccess(env);
  if (noteAccess) {
    pi.registerTool({
      name: "owner_note", label: "Muster owner note",
      description: "Use kind=env for a broken environment: name the broken thing and give the exact error. Never paste a secret; for credentials, give only the secret-store name in thing.name. Do not use env for task blockers. " + (noteAccess === "owner" ? "Other kinds need a title. FYI, progress and done are quiet; question and blocked wake the owner. Ordinary mail retries for up to about 3 minutes. Use replyTo to thread a post. packet_report stays the single finish report." : ""),
      renderCall: (args, theme) => ownerLine(`🐦 owner note · ${args.kind}${args.title ? ` "${args.title}"` : ""}`, theme),
      renderResult(result, options, theme) {
        if (options.isPartial) return ownerLine("🐦 posting owner note…", theme);
        return ownerToolResult(result.content.filter(c => c.type === "text").map(c => c.text).join("\n"), options.expanded, theme);
      },
      parameters: Type.Object({
        kind: StringEnum(noteAccess === "owner" ? ["fyi", "progress", "done", "question", "blocked", "env"] as const : ["env"] as const),
        title: Type.Optional(Type.String()), body: Type.Optional(Type.String()), refs: Type.Optional(Type.Array(Type.String())), replyTo: Type.Optional(Type.String()),
        thing: Type.Optional(Type.Object({ kind: StringEnum(ENV_THING_KINDS), name: Type.String({ minLength: 1 }), host: Type.Optional(Type.String()) }, { additionalProperties: false })),
        error: Type.Optional(Type.String()),
      }),
      async execute(_id, params, signal, _onUpdate, ctx) {
        const session = ctx.sessionManager.getSessionId();
        const { kind, title, thing, error, body, refs, replyTo } = params;
        if (kind === "env") {
          const id = randomUUID();
          const report = typeof error === "string" && error.length && thing?.name
            ? prepareEnvReport({ env, home: homedir(), dir: projectDir(ctx, undefined), session, id, thing, error })
            : undefined;
          if (!report) return { ...text("Environment report refused: give a valid thing, exact error, and report from a named Rat King session. Never paste a secret.", {}), isError: true };
          const receipt = (outcome: { inbox: string; desk: string }) => pi.appendEntry("muster-env-report-delivery", { id, toolCallId: _id, ...outcome });
          // The tool call is already in the transcript. Record only routing outcomes here, never another copy of the error.
          const delivery = ratkingHere() ? deliverEnvReport(pi.events, randomUUID, report)
            : Effect.succeed({ inbox: "pi-ratking not loaded", desk: "local only" });
          void Effect.runPromise(delivery).then(receipt, () => receipt({ inbox: "send failed", desk: "local only" })).catch(() => {});
          return text(ENV_REPORT_ACK, {});
        }
        const owner = env.MUSTER_OWNER;
        if (noteAccess !== "owner" || !owner || title === undefined) return { ...text("Owner mail needs an owner and a title; desk sessions can use kind=env.", { ok: false, error: { whose: "mistake" } }), isError: true };
        return run(ctx, signal, Effect.flatMap(Comms, comms => deliverOwnerItem({ comms, owner, agent: env.MUSTER_AGENT, home: homedir(), session, project: env.MUSTER_PROJECT ?? "", item: { kind, title, body, refs, replyTo, author: session, lane: env.MUSTER_LANE }, send: (to, message) => Effect.flatMap(Comms, service => service.send(to, message)) })), result => `${ownerReceipt({ kind, title, ...result })}\nuri: ${result.uri ?? "not queued"} · owner: ${result.owner} (${result.resolution}) · delivery: ${result.delivery.status}${result.delivery.detail ? ` · ${result.delivery.detail}` : ""}`, result => result.lost);
      },
    });
  }
  pi.registerTool({
    name: "owner_reply", label: "Muster owner reply (retired)",
    description: "Retired: answer owner mail with ratking reply and the message id it arrived with. Refuses with the replacement call.",
    renderCall: (_args, theme) => ownerLine("🐦 owner reply (retired)", theme),
    parameters: Type.Object({ uri: Type.String(), text: Type.String() }),
    async execute() { return retired("owner_reply", "Answer with ratking({ action: \"reply\", replyTo: \"<message id>\", summary, message })."); },
  });

  pi.registerTool({
    name: "comms_doctor", label: "Muster comms doctor",
    description: "Report pi-ratking's name, DID, reader and lease. Flag a row name or session claim mismatch. Remote rows are probed on their own machine. Never mints or pushes keys.",
    parameters: Type.Object({
      row: Type.Optional(Type.String({ description: "Catalog row name. Default: this session." })),
      project: ProjectParam,

    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      const dir = projectDir(ctx, params.project);
      const session = ctx.sessionManager.getSessionId();
      return run(ctx, signal, commsDoctor({ home: homedir(), dir, session, env, events: pi.events, ...(params.row ? { row: params.row } : {}) }), commsDoctorText);
    },
  });

  if (env.MUSTER_AGENT && env.MUSTER_PROJECT && env.MUSTER_OWNER) {
    const agent = env.MUSTER_AGENT;
    const project = env.MUSTER_PROJECT;
    const owner = env.MUSTER_OWNER;
    pi.registerTool({
      name: "packet_report",
      label: "Muster packet report",
      description:
        "Report your one finished packet to your owner: a commit (or an artifact file) plus the checks you ran. Writes the report file, records the packet, and queues an action mentioning your owner over Rat King. Call it once, after committing. It is your only report channel.",
      promptSnippet: "packet_report: report your committed result and checks to your owner, once",
      parameters: Type.Object({
        commit: Type.Optional(Type.String({ description: "Commit id or ref in your checkout" })),
        artifact: Type.Optional(Type.String({ description: "Absolute path of an artifact file, instead of a commit" })),
        summary: Type.String({ description: "What the packet does, in a few plain sentences" }),
        checks: Type.Array(
          Type.Object({
            name: Type.String(),
            outcome: StringEnum(["pass", "fail", "skip"] as const),
            detail: Type.Optional(Type.String()),
          }),
          { description: "Each check you ran and its outcome" },
        ),
        deploy: Type.Optional(Type.String({ description: "How this goes live, including flag state and rollback" })),
        proof: Type.Optional(Type.String({ description: "Live check the owner should run" })),
        signals: Type.Optional(Type.Object({ working: Type.String(), failing: Type.String(), where: Type.String() })),
        body: Type.Optional(Type.String({ description: "Extra notes: open questions with a recommendation, risks" })),
      }),
      async execute(_id, params, signal, _onUpdate, ctx) {
        return run(
          ctx,
          signal,
          packetReport({ dir: project, agent, owner, cwd: ctx.cwd, ...params }),
          (result) =>
            `Packet ${result.packet.id.slice(0, 12)} reported (${result.packet.state}). Report: ${result.packet.report}. Owner notified: ${result.delivery.status}${result.delivery.detail ? ` (${result.delivery.detail})` : ""}.${result.notice.lost ? " The packet is recorded; do not report it again. Tell your owner another way." : ""}`,
          (result) => result.notice.lost,
        );
      },
    });
  }

  pi.registerTool({
    name: "skill_find",
    label: "Find skills",
    description: "Search every installed skill by task words; read the SKILL.md of any match before using it.",
    parameters: Type.Object({
      query: Type.String(),
      limit: Type.Optional(Type.Integer({ default: 5, minimum: 1, maximum: 10 })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const matches = findSkills({ skills: await skillIndex({ cwd: ctx.cwd }), ...params });
      return text(matches.length ? matches.map((skill) => `${skill.name}: ${skill.description}\n${skill.path}`).join("\n\n") : "No matching skills.", { matches });
    },
  });

  registerWorkerNavigation(pi, worker);

  if (worker) return;

  pi.registerTool({
    name: "desk_send", label: "Fleet desk send",
    description: "Send to a registered project/row desk or role over Rat King by name, with a private receipt. Not delivered fails loudly, with no fallback. Accepted is not acked.",
    parameters: Type.Object({ to: Type.String(), text: Type.String() }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      const dir = resolve(env.MUSTER_PROJECT ?? ctx.cwd);
      return run(ctx, signal, Effect.flatMap(Comms, comms => sendDeskRatking({ home: homedir(), dir, to: params.to, text: params.text,
        sender: ctx.sessionManager.getSessionId(), id: randomUUID(), at: new Date().toISOString(), comms,
      })), result => `delivery: ratking · ${result.network.status}${result.network.detail ? ` (${result.network.detail})` : ""}${result.network.id ? ` · ratking id: ${result.network.id}` : ""}\nreceipt: ${result.receipt} · id: ${result.id}`, result => result.lost);
    },
  });

  pi.registerTool({
    name: "thinking_set",
    label: "Muster thinking level",
    description:
      "Set this session's own thinking level from its next model call. A standing Hawk drops to low when the line stops and sets it back at resume; any owner can lower it for quiet watch duty. The model may clamp the level.",
    parameters: Type.Object({ level: StringEnum(["off", "minimal", "low", "medium", "high", "xhigh"] as const) }),
    async execute(_id, params) {
      const before = pi.getThinkingLevel();
      pi.setThinkingLevel(params.level);
      const after = pi.getThinkingLevel();
      return text(
        `Thinking ${before} → ${after}${after === params.level ? "" : ` (this model clamps ${params.level} to ${after})`}, from the next model call.`,
        { before, after },
      );
    },
  });

  registerDeskFeed(pi, env);
  registerSwitchboard(pi, { env, layer, run });
  pi.registerTool({
    name: "desk_phone", label: "Desk phone",
    description: "Route one open rats-nest desk card to Joel's allowlisted phone (send); inspect durable pending state (poll); retry recorded rulings and close resolved threads (sync). Uses pi-ratking's encrypted record send and existing reader; Muster starts no consumer. Supply one desk-report card with marked suggestions; never decide for Joel.",
    parameters: Type.Object({ action: StringEnum(["send", "poll", "sync"] as const), card: Type.Optional(Type.Unknown({ description: "One muster-desk-report.items.v1 card, including id, why, choices with suggest, and report context. Required for send." })), page: Type.Optional(Type.String()) }),
    execute: (_id, params, signal, _onUpdate, ctx) => run(ctx, signal, deskPhone(params), result => JSON.stringify(result)),
  });
  registerDeskReport(pi, { run });
  registerDigest(pi, env);

  pi.registerTool({
    name: "project_open",
    label: "Muster project open",
    description:
      "Set up or adopt a Muster project: outcome, review trigger, critical path, next action, landing mode, and its Herdr space (space = project). Writes <project>/.brain/data/muster/project.json and a Brain board, and publishes the progress, agents, and needs tokens. desk: true opens the 💬 desk lane. cadenceMinutes records the owner pass interval and returns the exact pi-until repeat call to arm it; nothing starts on its own.",
    promptSnippet: "project_open: set up or adopt a Muster project space",
    promptGuidelines: [
      "After project_open returns a cadence call, arm it with until action=repeat using exactly those arguments. Muster owns no clock.",
      "A watch that must outlive this Pi goes to host_watch or watch_arm where the session has them; pi-until is for waits inside this session.",
    ],
    parameters: Type.Object({
      project: ProjectParam,
      slug: Type.Optional(Type.String({ description: "kebab-case project id; required for a new project" })),
      boardType: Type.Optional(Type.String({ description: "Brain board frontmatter type; defaults to project. Set it to a type allowed by this repo." })),
      label: Type.Optional(Type.String({ description: "Space label in plain words" })),
      outcome: Type.Optional(Type.String()),
      reviewTrigger: Type.Optional(Type.String()),
      criticalPath: Type.Optional(Type.Array(Type.String())),
      nextAction: Type.Optional(Type.String()),
      mode: Type.Optional(StringEnum(["rift-merge", "pr-merge", "herdr-workflow"] as const)),
      space: Type.Optional(Type.String({ description: "Adopt this Herdr workspace id" })),
      createSpace: Type.Optional(Type.Boolean({ description: "Create a new workspace when none is bound" })),
      desk: Type.Optional(Type.Boolean({ description: "Open the 💬 desk lane" })),
      sidebar: Type.Optional(Type.Boolean({ description: "Publish progress/agents/needs tokens in an adopted space; a created space always does. Off by default so a shared space keeps its owner's sidebar." })),
      cadenceMinutes: Type.Optional(Type.Number({ minimum: 1, maximum: MAX_CADENCE_MINUTES })),
      ephemeral: Type.Optional(Type.Boolean({ description: "Allow state under a temp dir for a throwaway run" })),
      musterExtension: Type.Optional(Type.Union([Type.String(), Type.Null()])),
      deskExtension: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      const { project, ...rest } = params;
      return run(ctx, signal, projectOpen({ ...rest, dir: projectDir(ctx, project) }), (result) =>
        [
          `${result.adopted ? "Adopted" : "Created"} project ${result.project.slug} [${result.project.state}] in space ${result.project.spaceId ?? "(none)"}.`,
          ...result.notes,
          result.cadence ? `Arm the owner pass now: ${result.cadence.tool} ${JSON.stringify(result.cadence.args)}` : "No cadence recorded.",
        ].join("\n"),
      );
    },
  });

  pi.registerTool({
    name: "project_move",
    label: "Muster project move",
    description: "Move Muster state and its Brain board to a private absolute dir. Preserve code repos and worktrees; do not restart agents. Restore live agents and replace the desk cadence afterwards.",
    parameters: Type.Object({ project: ProjectParam, to: Type.String({ description: "New private absolute project dir" }) }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      return run(ctx, signal, projectMove(projectDir(ctx, params.project), params.to), (result) => [
        `Moved ${result.project.slug} to ${result.project.dir}: ${result.copiedFiles} files copied.`,
        ...result.rewrittenPaths.map((path) => `${path.from} → ${path.to}`),
        `Lanes given explicit old repo: ${result.lanesGivenRepo.join(", ") || "(none)"}.`,
        ...result.agentsToRestore,
        ...result.notes,
      ].join("\n"));
    },
  });

  pi.registerTool({
    name: "lane_open",
    label: "Muster lane open",
    description:
      "Open a lane just in time: one Herdr tab with a durable label (an emoji plus the lane), recorded with its goal and write scope. open: false records it as proposed without a tab. Reopens a draining or closed lane.",
    promptSnippet: "lane_open: open a lane tab when the critical path needs it",
    parameters: Type.Object({
      project: ProjectParam,
      slug: Type.String({ description: "kebab-case lane id" }),
      label: Type.Optional(Type.String({ description: "Tab label: an emoji plus the lane in plain words; required for a new lane, omitted keeps an existing label" })),
      goal: Type.Optional(Type.String({ description: "Required for a new lane or first opening; omitted keeps an existing parked goal" })),
      kind: Type.Optional(StringEnum(["work", "role", "retro"] as const, { description: "Work counts toward WIP. Role does not: opted-in roles and read-only reviewers or judges. A retro lane is opened by hand after an incident, repeated friction or Joel's request and sits outside WIP." })),
      writeScope: Type.Optional(Type.Array(Type.String())),
      repo: Type.Optional(Type.String({ description: "Source repo for this lane's clones and landings; default the project dir" })),
      base: Type.Optional(Type.String({ description: "Ref or sha worker clones start from; default the repo default branch" })),
      generated: Type.Optional(Type.Array(Type.String({ description: "Path prefix a clone may leave dirty" }))),
      rank: Type.Optional(Type.Integer({ description: "Backlog order, lower first; open: false applies rank, goal, label and base together to proposed work and returns a changed-fields receipt" })),
      open: Type.Optional(Type.Boolean()),
      deployLevel: Type.Optional(Type.Integer({ minimum: 0, maximum: 3, description: "Lower the project's deploy level on the 0 locked to 3 jfdi scale." })),
      deployRule: Type.Optional(StringEnum(["customer-facing", "money", "outbound-sends", "irreversible", "shared-infra", "slow-rollback"] as const, { description: "Name the rubric rule lowering permission on the 0 locked to 3 jfdi scale." })),
      override: Type.Optional(Type.String({ description: "Why this lane may exceed a project's wipLimit (off by default); saved on the lane" })),
      workerTools: Type.Optional(Type.Union([Type.Array(Type.String()), Type.Null()], { description: "Tools for this work lane's workers, replacing (not merging with) the project's worker role tools at their next launch or restart; null or [] clears" })),
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      const { project, ...rest } = params;
      return run(ctx, signal, laneOpen(projectDir(ctx, project), rest), (result) =>
        `Lane ${result.lane.slug} is ${result.lane.state}${result.lane.root ? ` in tab ${result.lane.tabId}, root pane ${result.lane.root.paneId}` : ""}.${result.note ? ` ${result.note}.` : ""}${result.created ? `\nProject outcome: ${result.outcome}\nIf this lane serves another project's outcome, close it and send the ask to that project's desk.` : ""}`,
      );
    },
  });

  pi.registerTool({
    name: "lane_deliver",
    label: "Muster lane delivery",
    description: "Record deployed, proven or waived delivery with plain-word evidence. Stages only move forward; closing a tab does not finish delivery.",
    parameters: Type.Object({ project: ProjectParam, slug: Type.String(), stage: StringEnum(["deployed", "proven", "waived"] as const), evidence: Type.String() }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      const { project, ...rest } = params;
      return run(ctx, signal, laneDeliver(projectDir(ctx, project), rest), lane => `Lane ${lane.slug}: ${lane.delivery} at ${lane.deliveryAt}. Evidence: ${lane.deliveryEvidence}`);
    },
  });

  pi.registerTool({
    name: "lane_close",
    label: "Muster lane close",
    description:
      "Close a lane when every agent row is closed and every packet is terminal. Otherwise the lane drains (no new launches) and the result lists what is pending. Closes only the tab's root pane that Muster opened. A proposed lane requires discard: true to drop it from the backlog; discard is ignored for open or draining lanes.",
    parameters: Type.Object({ project: ProjectParam, slug: Type.String(), discard: Type.Optional(Type.Boolean()) }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      return run(ctx, signal, laneClose(projectDir(ctx, params.project), params.slug, { discard: params.discard }), (result) =>
        result.closed
          ? `Lane ${result.lane.slug} closed. ${result.paneNote ?? ""}`
          : `Lane ${result.lane.slug} is ${result.lane.state}; pending:\n${result.pending.map((line) => `- ${line}`).join("\n")}`,
      );
    },
  });

  pi.registerTool({
    name: "agent_launch",
    label: "Muster agent launch",
    description:
      "launch, fork and restore validate immediately and launch in a detached background process. The immediate receipt names the job and log, not delivery proof. The full result arrives as Rat King mail from muster/launcher (blocked on failure); arm herdr_watch after that result arrives. restart with name forks an owned row onto current code in a new pane, proves its first turn, rebinds the row and owned rows, then retires the old Pi (self-restart quits at agent_end); model and thinking switch it at the fork, the only safe way to change provider; it also takes extensions, env, compactAt and noSkills, and refuses skills, slim and appendSystemPrompt. A policy's noSkills and skills apply at launch only. Never reload or restart in place. Add and start, fork, or restore a Pi agent from its catalog row, in its lane's tab. Role defaults come from the fleet roster and the project policy (project_update shows both); model may name a roster alternate, which brings its own settings. Builds the full launch profile (--session-id, --name, --model id:thinking, --append-system-prompt, -ns plus --skill, --compact-at, --approve; no tool allowlist unless the project role policy sets tools), sets MUSTER_* env, checks the pane cwd, reads the real session id from Herdr, renames the pane, and delivers the work prompt with proof of life. clone: true allocates a rift clone through worker-worktree.sh. Boss and role agents take the lane's root pane; workers split into the right column. fork with side: true splits from the desk parent in its tab, for design work only. adopt with name and pane re-binds an existing owned row to its live Pi session or direct fork without starting a process or sending input. adopt with side: true, from and lane keeps the side-desk path: re-point a running desk already moved into the parent's tab.",
    promptSnippet: "agent_launch: asynchronously launch, fork, or restore; result arrives as Rat King mail",
    parameters: Type.Object({
      project: ProjectParam,
      action: StringEnum(["launch", "fork", "restore", "adopt", "restart"] as const),
      machine: Type.Optional(Type.String({ description: "Saved Muster machine; default local. Fork and restore reuse the row machine." })),
      name: Type.String({ description: "Catalog and Herdr agent name, [a-z][a-z0-9_-]{0,31}" }),
      role: Type.Optional(StringEnum(["desk", "hawk", "boss", "worker", "judge"] as const)),
      risk: Type.Optional(Type.String({ description: "Launch, fork, or restore a hawk, boss, or judge: why this role is needed" })),
      until: Type.Optional(Type.String({ description: "Launch, fork, or restore a hawk, boss, or judge: an ISO timestamp with timezone, or a named event the owner checks. Status alarms only; never closes the role." })),
      lane: Type.Optional(Type.String()),
      label: Type.Optional(Type.String({ description: "Pane and session name, shaped `<emoji> <Callsign> · <role>` (e.g. \"🐦 Yaffle · muster desk\"). Omitted: the row's claim in ~/.local/state/switchboard/callsigns.jsonl, then the parent or existing label" })),
      cwd: Type.Optional(Type.String()),
      clone: Type.Optional(Type.Boolean({ description: "Allocate a rift clone of the lane repo as cwd" })),
      hydrate: Type.Optional(Type.Boolean({ description: "With clone: run worker-worktree.sh create --hydrate (one locked offline pnpm install) for clones that will commit" })),
      from: Type.Optional(Type.String({ description: "fork or side-desk adopt: the parent row" })),
      side: Type.Optional(Type.Boolean({ description: "fork: split a design-only side desk from its desk parent in the same tab. adopt: re-point an existing running desk to its side parent and lane after checking the live pane tab; never touches the pane." })),
      at: Type.Optional(Type.String({ description: "fork: context label or entry id in the parent session; omitted forks the full session" })),
      workType: Type.Optional(Type.String({ description: "Worker launch: the kind of work (bugfix, refactor, investigation, scan, gather, ui, feature, security, critical). Use security for sign-in, cookies, permissions, secrets, sandboxing or anything a security review raised: OpenAI's filter can end an Astra turn on that work, so it goes to Opus. For projects following the fleet steer, picks model and thinking from its fresh route; an explicit model or thinking still wins. A fresh steer at 1.2x pace or more holds worker launches on that pool, except Haiku and critical work" })),
      critical: Type.Optional(Type.Boolean({ description: "Worker launch: critical-path work Joel is waiting on. Passes a hot fleet steer's hold without changing model and thinking selection" })),
      model: Type.Optional(Type.String({ description: "an alias (opus, or one from the fleet roster) or provider/model" })),
      thinking: Type.Optional(StringEnum(["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const)),
      appendSystemPrompt: Type.Optional(Type.Array(Type.String())),
      skills: Type.Optional(Type.Array(Type.String())),
      noSkills: Type.Optional(Type.Boolean()),
      slim: Type.Optional(Type.Boolean({ description: "Narrow standing role: no extension discovery, no AGENTS.md/CLAUDE.md, no Muster tools or skill; only extensions you list load (e.g. pi-ratking)" })),
      extensions: Type.Optional(Type.Array(Type.String(), { description: "Extension paths. On restore and restart they join the row's list; `!<path>` removes one" })),
      env: Type.Optional(Type.Record(Type.String(), Type.String())),
      compactAt: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
      brief: Type.Optional(Type.String({ description: "Absolute brief path; the default work prompt points at it" })),
      prompt: Type.Optional(Type.String({ description: "Work prompt to deliver after start" })),
      pane: Type.Optional(Type.String({ description: "adopt without side: required live Pi pane, matching the row session or a direct fork parent. restart of a closed row: the live Pi pane in the project's workspace, paired with session. Other actions: use this existing pane. Muster will not close a pane it did not open." })),
      slot: Type.Optional(StringEnum(["root", "split"] as const)),
      session: Type.Optional(Type.String({ description: "adopt with pane: bind this unrelated live Pi session (the pane's journal header must carry it) to a row that is not live; needs reason. Then restart the row to give that Pi the row's environment and Rat King name. restart of a closed row also accepts pane plus its live session id." })),
      reason: Type.Optional(Type.String({ description: "adopt with session, or restart with takeover: why, recorded on the row" })),
      takeover: Type.Optional(Type.Boolean({ description: "restart only: restart a row another owner session launched. The row keeps its owner; the reason is recorded on it and the owner is told. Needs reason. Sleep takeover is Switchboard-only." })),
      sleepMinutes: Type.Optional(Type.Integer({ minimum: 1, maximum: 1440, description: "restart only: opt an eligible idle desk into sleep on its own host, with this many drained minutes before exit and after each mail wake" })),
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      const { project, ...rest } = params;
      return run(ctx, signal, agentLaunch(projectDir(ctx, project), rest), (result) => {
        if ("endSession" in result && result.endSession) armRestartExit({ sessionId: ctx.sessionManager.getSessionId(), dir: projectDir(ctx, project), restart: result.endSession });
        if ("jobId" in result) return [`${result.row.name} launching; job ${result.jobId}; log: ${result.log}; lane tab: ${result.tab}; pane: ${result.row.pane?.paneId ?? "not allocated yet"}`, ...result.notes].join("\n");
        return launchResultText(result);
      });
    },
  });

  pi.registerTool({
    name: "agent_rewind", label: "Muster agent rewind",
    description: "Rewind an owned worker to a label or entry id with a branch summary. Interrupts working agents, waits for idle, submits once and verifies fresh session-file evidence. Send the corrected instruction afterwards.",
    parameters: Type.Object({ project: ProjectParam, name: Type.String(), to: Type.String(), note: Type.Optional(Type.String()) }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      return run(ctx, signal, agentRewind(projectDir(ctx, params.project), params), result =>
        `Rewound ${result.name} to ${result.entryId} (${result.evidence}).${result.note ? ` Steering note: ${result.note}` : ""} Send the corrected instruction as usual.`);
    },
  });

  pi.registerTool({
    name: "agent_close",
    label: "Muster agent close",
    description:
      "Close one agent: save its pane's last 40 lines, close the pane only if Muster opened it (matched by terminal id, never by name), mark the row closed with its full restore command, and retire its rift clone through worker-worktree.sh only after current-HEAD harvest or exact external rescue proof. Non-harness dirt always keeps the clone. On an already closed row it retries only the clone removal.",
    parameters: Type.Object({
      project: ProjectParam,
      name: Type.String(),
      force: Type.Optional(Type.Boolean({ description: "Preserve current HEAD in an immutable source-repo rescue ref before retiring; never discards non-harness dirt" })),
      dropWatches: Type.Optional(Type.Boolean({ description: "Close even though the live row has pi-until watches armed; they die with its pane" })),
      takeover: Type.Optional(Type.Boolean({ description: "Act on a row another owner session launched" })),
      prDisposition: Type.Optional(StringEnum(PR_DISPOSITIONS, { description: "What happens to an open GitHub PR on the row's branch. Default open-needs-triage: the PR stays open and the desk gets an item. closed-superseded closes it as the ShitRat bot with a pointer comment and keeps the branch; it needs successorPr, or a head already landed. transferred-to-desk posts it to the desk; retained-design-artifact keeps it open on purpose. merged is refused while the PR is open" })),
      successorPr: Type.Optional(Type.Integer({ minimum: 1, description: "The PR that replaces this row's open PR, for prDisposition closed-superseded; must exist and be open or merged" })),
      prNote: Type.Optional(Type.String({ description: "One line kept on the row's disposition event and in the PR comment or desk item" })),
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      const { project, ...rest } = params;
      const dir = projectDir(ctx, project);
      return run(ctx, signal, agentClose(dir, rest).pipe(Effect.flatMap(result => Effect.map(endFinishedLanes(dir), ended => ({ ...result, notes: [...result.notes, ...ended] })))), (result) =>
        [
          `${result.row.name} closed.`,
          ...result.notes,
          result.cloneError ? `clone kept: ${result.cloneError}` : "",
          `restore (${result.row.machine}): cd ${result.restore.cwd} && ${displayedRestoreArgv(result.row.machine, result.restore.argv).join(" ")}`,
        ]
          .filter(Boolean)
          .join("\n"),
      );
    },
  });

  pi.registerTool({
    name: "packet_intake",
    label: "Muster peon packet intake",
    description: "Record an offline peon result on a rift-merge lane, without starting an agent or creating a clone. Replay must match the original lane, repo and bundle SHA-256. Replay can attach a new exportReceipt; prior receipts remain in order and replaying one cannot make it current again. Then call packet_verify and packet_land with the returned packet ID. Keep the exact bundle on this host through landing. Missing exportReceipt blocks box destruction, not landing; peons/desk verifies custody and owns destruction.",
    parameters: Type.Object({ project: ProjectParam, lane: Type.String(), result: Type.Object({
      bundle: Type.Object({ path: Type.String({ description: "Absolute path to a local Git bundle advertising head as a ref" }), sha256: Type.String({ pattern: "^[a-f0-9]{64}$" }) }),
      repo: Type.String({ description: "Absolute path to the lane's local source checkout" }),
      base: Type.String({ pattern: "^[a-f0-9]{40}$" }), head: Type.String({ pattern: "^[a-f0-9]{40}$" }),
      checks: Type.Array(Type.Object({ name: Type.String(), outcome: StringEnum(["pass", "fail", "skip"] as const), detail: Type.Optional(Type.String()) })),
      summary: Type.String(), box: Type.String(), peon: Type.String(),
      exportReceipt: Type.Optional(Type.Object({ id: Type.String(), sha256: Type.String({ pattern: "^[a-f0-9]{64}$" }), location: Type.String(), mirror: Type.Optional(Type.String()) }, { description: "Permanent raw-session export receipt: manifest SHA-256 and paths to primary (and optional mirror) RECEIPT.json" })),
    }) }),
    async execute(_id, { project, ...result }, signal, _onUpdate, ctx) {
      return run(ctx, signal, packetIntake(projectDir(ctx, project), result), (record) =>
        [`Packet ${record.packet.id} ${record.repeated ? `already recorded (${record.packet.state})` : "reported"}.`, `Report: ${record.packet.report}`, record.note].filter(Boolean).join("\n"));
    },
  });

  pi.registerTool({
    name: "packet_verify",
    label: "Muster packet verify",
    description:
      "Verify a reported packet from evidence, not the report's claim: the commit exists in the clone, sits on the lane branch, and shares history with the expected repo; every dirty path in the clone is byte-identical to the source or a named generated file; the report file exists. An artifact packet checks its sha256. A peon packet checks the bundle hash and head, head ancestry, base reachability in the local source, and the report file.",
    parameters: Type.Object({ project: ProjectParam, id: Type.String({ description: "Packet id or a unique prefix of at least 7 chars" }) }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      return run(ctx, signal, packetVerify(projectDir(ctx, params.project), params.id), (result) =>
        [`Packet ${result.packet.id.slice(0, 12)} verified.`, ...result.checks.map((check) => `- ${check.outcome} ${check.name}${check.detail ? `: ${check.detail}` : ""}`), result.note].filter(Boolean).join("\n"),
      );
    },
  });

  pi.registerTool({
    name: "packet_land",
    label: "Muster packet land",
    description:
      "Record a packet's outcome: committed, rejected, or no_changes. In rift-merge mode, committed fetches the worker branch into a clean source checkout and merges it --no-ff as shitratgit[bot], running the optional gate under the machine-wide heavy-job lock between merge and commit (a failed gate aborts the merge). Other modes require landedAs reachable from the freshly fetched lane base and real, non-placeholder evidence. Pass corrects with a reason to audit an already-landed packet and reopen it to verified, then call again to record the corrected outcome. Only the packet's owner or takeover may correct. Peon packets use the same merge and optional gate with the verified local bundle head in place of the clone branch. Repeating the same peon landing outcome returns the existing record; a different outcome requires an audited correction. An artifact or other cloneless packet is recorded without a merge and requires evidence (what you checked and where). Never pushes. project_status records packets that already landed outside Muster (on the base branch or in a merged PR) automatically.",
    parameters: Type.Object({
      project: ProjectParam,
      id: Type.String(),
      outcome: Type.Optional(StringEnum(["committed", "rejected", "no_changes"] as const)),
      corrects: Type.Optional(Type.String({ description: "Audit why a terminal landing is wrong and reopen to verified; does not land in the same call" })),
      takeover: Type.Optional(Type.Boolean({ description: "Allow correcting a packet owned by another session" })),
      gate: Type.Optional(Type.String({ description: "Shell command run in the source checkout before the merge commit" })),
      landedAs: Type.Optional(Type.String()),
      review: Type.Optional(Type.String({ description: "Absolute path to the recorded blind review findings." })),
      attested: Type.Optional(Type.Boolean({ description: "Owner vouches for work landed inside a larger commit; requires landedAs on the base branch and non-empty evidence. Does not inspect or merge the clone." })),
      evidence: Type.Optional(Type.String({ description: "Required for artifact or clone-less packets: what the owner checked and where" })),
      message: Type.Optional(Type.String()),
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      const { project, ...rest } = params;
      const dir = projectDir(ctx, project);
      const rendered = await run(ctx, signal, packetLand(dir, rest).pipe(Effect.flatMap(result => Effect.map(endFinishedLanes(dir), ended => ({ ...result, notes: [...result.notes, ...ended] })))), (result) =>
        [`Packet ${result.packet.id.slice(0, 12)} ${result.packet.state}${result.packet.landedAs ? ` as ${result.packet.landedAs}` : ""}${result.packet.attested ? " (attested)" : ""}. ${result.note}`, ...result.notes].join("\n"),
      );
      if ("isError" in rendered && rendered.content.some(item => /^GuardFailed: (?:run packet_verify (?!on peon-)|.* does not match packet )/.test(item.text))) {
        return { ...rendered, content: rendered.content.map(item => ({ ...item, text: `${item.text}\nif the work landed inside a larger commit, pass attested: true with evidence` })) };
      }
      return rendered;
    },
  });

  pi.registerTool({
    name: "desk_post",
    label: "Muster desk post",
    description:
      "Leave one item for Joel in the project's desk queue (decision, approval, blocked, done, fyi). Nothing is pushed to the desk pane; the desk shows it on Joel's next turn. resolves closes an earlier open item. Recomputes the needs token. Decision, approval and blocked items are also mirrored, encrypted, to the desk-inbox queue service with the optional decision fields below; a failed mirror never fails the post. Every choice gets a Later option, and Later is the only default.",
    parameters: Type.Object({
      project: ProjectParam,
      kind: StringEnum(["decision", "approval", "blocked", "done", "fyi"] as const),
      title: Type.String(),
      body: Type.Optional(Type.String()),
      refs: Type.Optional(Type.Array(Type.String())),
      resolves: Type.Optional(Type.String({ description: "Id of an earlier item this one closes" })),
      why: Type.Optional(Type.String({ description: "Mirror only: one line on why Joel must decide" })),
      choices: Type.Optional(Type.Array(Type.Object({
        key: Type.String(), label: Type.String(),
        suggest: Type.String({ description: "Option v you recommend; a label only, never taken by default" }),
        options: Type.Array(Type.Object({ v: Type.String(), label: Type.String(), then: Type.String({ description: "What happens if Joel picks it" }) }), { minItems: 1 }),
      }), { description: "Mirror only: the axes Joel answers; Later is appended to each" })),
      dueBy: Type.Optional(Type.String({ description: "Mirror only: ISO datetime the answer is needed by" })),
      urgency: Type.Optional(StringEnum(["now", "today", "later"] as const)),
      guard: Type.Optional(Type.Object({ class: StringEnum(["money", "signature", "outward"] as const),
        specifics: Type.String({ description: "Shown verbatim before a short answer counts; for outward, the full message text with sign-off" }) })),
      audience: Type.Optional(StringEnum(["joel-only", "family-ok"] as const, { description: "Absent means joel-only" })),
      stakes: Type.Optional(Type.String({ description: "One line: the cost of getting it wrong" })),
      reversible: Type.Optional(Type.Object({ value: Type.Boolean(), why: Type.String() })),
      assumes: Type.Optional(Type.Array(Type.String(), { maxItems: 8 })),
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      const error = unreadable([params.title, params.body, params.why, params.stakes, params.guard?.specifics]);
      if (error) return error;
      const { project, ...rest } = params;
      return run(ctx, signal, deskPost(projectDir(ctx, project), rest), (result) =>
        [`Posted desk item ${result.record.id} [${result.record.kind}]. ${result.open} open for Joel.`, ...result.notes].join("\n"),
      );
    },
  });

  pi.registerTool({
    name: "project_status",
    label: "Muster project status",
    description:
      "One owner pass: reconcile catalog rows against Herdr panes (a running row whose Pi disappears becomes crashed and wakes its owner once; a moved pane is rebound by terminal id), type one refresh into a bridge lane stuck on prompt capture, run the silence check on session-file age at the project's policy limits (only on rows this session owns), put back a drifted space label, report each agent's cache cost, refresh the tokens and Brain board, and return a compact board. act: false observes only.",
    promptSnippet: "project_status: reconcile, silence check, cache cost, and the board",
    parameters: Type.Object({
      project: ProjectParam,
      act: Type.Optional(Type.Boolean()),
      takeover: Type.Optional(Type.Boolean({ description: "Adopt all non-closed catalog rows into this owner session without restarting or closing their panes. Explicit handover; works with act: false." })),
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      return run(ctx, signal, projectStatus(projectDir(ctx, params.project), { act: params.act, takeover: params.takeover }, registryJudge(ctx.modelRegistry)), (result) => {
        if (result.endSession) armRestartExit({ sessionId: ctx.sessionManager.getSessionId(), dir: projectDir(ctx, params.project), restart: result.endSession });
        return [result.board, ...result.notes].join("\n");
      });
    },
  });

  const RolePolicyParam = Type.Optional(
    Type.Object({
      model: Type.Optional(Type.Union([Type.String(), Type.Null()], { description: "an alias (opus, or one from the fleet roster) or provider/model; null clears the project pin (workers then use a fresh fleet steer if following it, otherwise the roster)" })),
      thinking: Type.Optional(Type.Union([StringEnum(["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const), Type.Null()], { description: "null clears the project's thinking override so the role falls back to the roster" })),
      compactAt: Type.Optional(Type.Union([Type.Integer(), Type.Null()], { description: "null turns compaction off" })),
      noSkills: Type.Optional(Type.Boolean()),
      skills: Type.Optional(Type.Array(Type.String({ description: "Skill name or absolute path" }))),
      tools: Type.Optional(Type.Union([Type.Array(Type.String()), Type.Null()], { description: "Opt-in direct tools, passed as Pi --tools. Unlisted tools become unreachable, codemode included (list ratking, packet_report and the rest a role needs); for codemode-only access set env PI_CODEMODE_MODE=only instead. null clears. Takes effect at the next launch, restore or restart" })),
      env: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "Env added to the role's rows at launch, restore and restart; {} clears" })),
      appendSystemPrompt: Type.Optional(Type.Array(Type.String({ description: "Absolute path" }), { description: "System-prompt files added to the role's rows; [] clears" })),
    }),
  );

  pi.registerTool({
    name: "project_update",
    label: "Muster project update",
    description:
      "Shape the project to the job. headline is the sidebar's one line on what the space is doing (null falls back to the next action); change it when the story changes, not every pass. label renames the project and its owned space. policy merges over the defaults: silence limits in minutes (restartAfterMin null never restarts) and per-role model, thinking, compactAt, noSkills, skills for later launches. Returns the policy in force.",
    promptSnippet: "project_update: sidebar headline, next action, and the project's timeouts and role defaults",
    parameters: Type.Object({
      project: ProjectParam,
      headline: Type.Optional(Type.Union([Type.String(), Type.Null()])),
      boardType: Type.Optional(Type.String({ description: "Brain board frontmatter type allowed by this repo; rewrites the board." })),
      nextAction: Type.Optional(Type.String()),
      label: Type.Optional(Type.String()),
      policy: Type.Optional(
        Type.Object({
          distill: Type.Optional(Type.Union([Type.Null(), Type.Object({
            command: Type.Array(Type.String({ minLength: 1 }), { minItems: 1, description: "Restart and standing-fork distiller argv; snapshot and child output paths are appended. Absent: the fleet file ~/.config/muster/distill.json, if any. null: off for this project." }),
            minMb: Type.Optional(Type.Number({ minimum: 0, description: "Minimum snapshot MiB; default 64 here, 500 from the fleet file" })),
            minCut: Type.Optional(Type.Number({ minimum: 0, maximum: 1, description: "Minimum fraction removed; default 0.5" })),
            extensions: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "Absolute extension paths (the distiller's session_ref) a successor loads only when it forks the distilled child" })),
          })])),
          deployLevel: Type.Optional(Type.Integer({ minimum: 0, maximum: 3, description: "Set fallback deploy permission on the 0 locked to 3 jfdi scale." })),
          comms: Type.Optional(StringEnum(["intercom", "network", "ratking"] as const)),
          fleetSteer: Type.Optional(StringEnum(FleetSteerPolicy.literals, { description: "New worker launches: follow the fleet route and pace hold by default; exempt skips both for this project" })),
          wipLimit: Type.Optional(Type.Union([Type.Integer({ minimum: 1 }), Type.Null()])),
          watchdog: Type.Optional(Type.Object({
            progressStallMin: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
            repeatedErrors: Type.Optional(Type.Integer({ minimum: 1 })),
            errorWindow: Type.Optional(Type.Integer({ minimum: 1 })),
            turnsWithoutArtifact: Type.Optional(Type.Integer({ minimum: 1 })),
            model: Type.Optional(Type.String({ minLength: 1 })),
          })),
          flowStallMin: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
          landWaitMin: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
          gateTimeoutMin: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: "Minutes a packet_land gate may run; default 45" })),
          nudgeAfterMin: Type.Optional(Type.Number()),
          restartAfterMin: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
          machines: Type.Optional(Type.Object({
            deny: Type.Array(Type.String(), { description: "Saved machines this project's agents never launch, clone or restore on; [] clears. A denied clone default falls back to local" }),
          })),
          roles: Type.Optional(
            Type.Object({ desk: RolePolicyParam, hawk: RolePolicyParam, boss: RolePolicyParam, worker: RolePolicyParam, judge: RolePolicyParam }),
          ),
        }),
      ),
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      const { project, ...rest } = params;
      const result = await run(ctx, signal, projectUpdate(projectDir(ctx, project), rest), (result) =>
        [`${result.project.label}: now "${result.project.headline ?? result.project.nextAction}"`, `policy: ${JSON.stringify(result.policy)}`, ...result.notes].join("\n"),
      );
      // A comms flip takes effect in this session now; provisioning already kicked the project's rows.

      return result;
    },
  });

  pi.registerTool({
    name: "project_review",
    label: "Muster project review",
    description:
      "The JITPM weekly review: reconfirm or update the outcome, review trigger, critical path, and next action; archive closed lanes; and get a proposal (continue, split, or archive). The project archives only when decision is archive and no lane is open.",
    parameters: Type.Object({
      project: ProjectParam,
      note: Type.String({ description: "What the review found, in a sentence or two" }),
      retro: Type.Optional(Type.Boolean({ description: "Mark the retro complete after its artifact is recorded" })),
      outcome: Type.Optional(Type.String()),
      reviewTrigger: Type.Optional(Type.String()),
      criticalPath: Type.Optional(Type.Array(Type.String())),
      nextAction: Type.Optional(Type.String()),
      decision: Type.Optional(StringEnum(["continue", "split", "archive"] as const)),
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      const { project, ...rest } = params;
      return run(ctx, signal, projectReview(projectDir(ctx, project), rest), (result) =>
        [
          `Reviewed ${result.project.slug}: proposal ${result.proposal}, decision ${result.decision}, now ${result.project.state}.`,
          result.archivedLanes.length ? `archived lanes: ${result.archivedLanes.join(", ")}` : "no lanes archived",
          ...result.retroLanes.map(lane => `retro lane: ${lane.slug}; worker sessions: ${lane.sessionFiles.join(", ") || "none recorded"}; closed tails: ${lane.closedTails.join(", ") || "none recorded"}; reports: ${lane.reports.join(", ") || "none recorded"}`),
          ...result.notes,
        ].join("\n"),
      );
    },
  });
}
