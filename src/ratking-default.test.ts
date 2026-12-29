import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createEventBus, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Effect, Layer, Schema } from "effect";
import { Main } from "./vendor/ratking-lexicon/env-report.ts";
import { Comms } from "./runtime.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createComms, selectComms } from "./comms.ts";
import { RATKING_SEND, RATKING_SEND_RESULT, RatkingComms, ratkingInbound, ratkingLoaded, ratkingTarget, registeredCatalogs, subscribedSwitchboards } from "./comms-ratking.ts";
import { decodeProject, roleDefaults } from "./domain.ts";
import muster from "./extension-main.ts";
const OUTBOX_REQUEST_EVENT = "intercom:outbox:request";
import type { OwnerItem } from "./domain.ts";
import { agentLaunchForeground as agentLaunch, laneOpen, projectOpen, projectStatus, projectUpdate } from "./ops.ts";
import { load, mutate, projectPath } from "./store.ts";
import { deskPost } from "./ops.ts";
import { registerSwitchboardSession } from "./switchboard-ops.ts";
import { harness, runWith } from "./test-support.ts";

const saved = { ...process.env };
beforeEach(() => { for (const key of Object.keys(process.env)) if (/^(MUSTER|RATKING|HERDR)_/.test(key)) delete process.env[key]; });
afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
});

const raw = (dir: string) => JSON.parse(readFileSync(projectPath(dir), "utf8")) as { policy?: Record<string, unknown> };
const writeRaw = (dir: string, value: unknown) => writeFileSync(projectPath(dir), JSON.stringify(value));

async function opened() {
  const h = harness(); const dir = join(h.home, "project"); mkdirSync(dir, { recursive: true });
  await runWith(h, projectOpen({ dir, slug: "pilot", outcome: "ratking by default", reviewTrigger: "review", nextAction: "launch", ephemeral: true, createSpace: true }));
  return { h, dir };
}

/** pi-ratking's half of the events contract, delivering every send. */
function fakeRatking(events = createEventBus()) {
  const requests: Array<Record<string, unknown>> = [];
  events.on(RATKING_SEND, data => {
    const request = data as Record<string, unknown>;
    requests.push(request);
    queueMicrotask(() => events.emit(RATKING_SEND_RESULT, { requestId: request.requestId, status: "delivered", id: `rk-${requests.length}`, seq: requests.length, to: request.to ?? "reply" }));
  });
  return { events, requests };
}

describe("ratking is the default", { timeout: 30_000 }, () => {
  it("a new project records ratking; an existing file is never given a comms value it lacks", async () => {
    const { h, dir } = await opened();
    expect(raw(dir).policy?.comms).toBe("ratking");
    // An older catalog: no comms key. Updates and status passes write it back without one.
    const { policy: _policy, ...older } = raw(dir) as Record<string, unknown>;
    writeRaw(dir, { ...older, policy: { roles: {} } });
    const updated = await runWith(h, projectUpdate(dir, { policy: { nudgeAfterMin: 20 } }));
    expect(updated.policy.comms).toBe("ratking");
    expect(raw(dir).policy).toEqual({ roles: {}, nudgeAfterMin: 20 });
    await runWith(h, projectStatus(dir, { act: false }));
    expect(raw(dir).policy).not.toHaveProperty("comms");
    expect(selectComms(undefined, (await runWith(h, load(dir))).policy)).toBe("ratking");
  });

  it("an unknown comms value decodes, is kept on write, runs as ratking, and says so", async () => {
    const { h, dir } = await opened();
    writeRaw(dir, { ...raw(dir), policy: { comms: "carrier-pigeon" } });
    expect(decodeProject(raw(dir)).policy?.comms).toBe("carrier-pigeon");
    expect(selectComms(undefined, (await runWith(h, load(dir))).policy)).toBe("ratking");
    // Routing still finds the project's rows.
    expect(registeredCatalogs(h.home, dir).map(project => project.slug)).toEqual(["pilot"]);
    const service = createComms({});
    expect(await Effect.runPromise(service.mode!())).toBe("ratking");
    const updated = await runWith(h, projectUpdate(dir, { policy: { nudgeAfterMin: 20 } }));
    expect(updated.policy.comms).toBe("ratking");
    expect(updated.notes.join("\n")).toContain('comms: "carrier-pigeon" is ignored by this Muster; it runs as ratking');
    expect(raw(dir).policy?.comms).toBe("carrier-pigeon");
    expect((await runWith(h, projectStatus(dir, { act: false }))).notes.join("\n")).toContain("carrier-pigeon");
  });

  it("an unknown role thinking level decodes and falls back to the role default", async () => {
    const { dir } = await opened();
    const project = decodeProject({ ...raw(dir), policy: { roles: { worker: { thinking: "ultra", model: "openai-codex/gpt-6.1-sol" } } } });
    expect(project.policy?.roles?.worker?.thinking).toBe("ultra");
    expect(roleDefaults(undefined, project.policy, "worker").thinking).toBe("high");
  });
});

describe("detection", () => {
  it("pi-ratking registered as intercom is pi-ratking, not pi-intercom", () => {
    const ratking = [{ name: "intercom", sourceInfo: { path: "/home/alice/Code/joelhooks/rat-king/packages/pi-ratking/src/extension.ts", source: "local" } }];
    expect(ratkingLoaded(ratking)).toBe(true);
    expect(ratkingLoaded(ratking, "intercom")).toBe(true);
    const intercom = [{ name: "intercom", sourceInfo: { path: "/n/pi-intercom/index.ts", source: "npm:pi-intercom" } }];
    expect(ratkingLoaded(intercom)).toBe(false);
  });
});

describe("no pi-intercom", { timeout: 30_000 }, () => {
  it("an intercom choice rides ratking when pi-intercom is absent, and fails loudly when pi-ratking is absent too", async () => {
    const { dir } = await opened();
    writeRaw(dir, { ...raw(dir), policy: { comms: "intercom" } });
    const fake = fakeRatking();
    const outbox: unknown[] = [];
    fake.events.on(OUTBOX_REQUEST_EVENT, request => outbox.push(request));
    const ratking = RatkingComms({ events: fake.events, createId: () => "id", sender: () => "me", target: to => ({ name: "pilot/desk", session: String(to) }) });
    const withRatking = createComms({ ratking: () => ratking });
    expect(await Effect.runPromise(withRatking.mode!())).toBe("ratking");
    expect(await Effect.runPromise(withRatking.send("desk-session", "hi"))).toMatchObject({ status: "delivered" });
    expect(fake.requests).toHaveLength(1);
    const neither = createComms({ ratking: () => undefined });
    expect(await Effect.runPromise(neither.send("desk-session", "hi"))).toMatchObject({ status: "failed", detail: expect.stringContaining("pi-ratking not loaded") });
    expect(outbox).toEqual([]);
  });

  it("a Muster Pi with no pi-intercom delivers an owner note, an owner reply, a desk_send and a Switchboard nudge over ratking", async () => {
    const { h, dir } = await opened();
    await runWith(h, laneOpen(dir, { slug: "desk", label: "desk", goal: "desk", repo: dir }));
    await runWith(h, agentLaunch(dir, { action: "launch", name: "desk", role: "desk", lane: "desk", label: "desk", cwd: dir }));
    await runWith(h, laneOpen(dir, { slug: "work", label: "work", goal: "work", repo: dir }));
    await runWith(h, agentLaunch(dir, { action: "launch", name: "worker", role: "worker", lane: "work", label: "worker", cwd: dir, noSkills: true }));
    // desk_post publishes no tokens through the real Herdr client.
    await runWith(h, mutate(dir, project => Effect.succeed([{ ...project, sidebar: "off" as const }, undefined] as const)));
    const project = await runWith(h, load(dir));
    const worker = project.agents.find(row => row.name === "worker")!;
    process.env.HOME = h.home;

    const fake = fakeRatking();
    const outbox: unknown[] = [];
    fake.events.on(OUTBOX_REQUEST_EVENT, request => outbox.push(request)); // pi-intercom is gone: nobody answers
    const piWith = (tools: readonly unknown[]) => {
      const registered = new Map<string, ToolDefinition>();
      const pi = {
        registerTool: (tool: ToolDefinition) => registered.set(tool.name, tool),
        registerFlag() {}, registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {}, sendMessage() {}, appendEntry() {}, sendUserMessage() {},
        getFlag: () => undefined, getThinkingLevel: () => "medium", setThinkingLevel() {}, getAllTools: () => tools, on() {}, events: fake.events,
      };
      muster(pi as never);
      return registered;
    };
    const ctx = (session: string) => ({ cwd: dir, hasUI: false, isIdle: () => true, ui: { setStatus() {}, setWidget() {} },
      sessionManager: { getSessionId: () => session, getBranch: () => [], getEntries: () => [], getHeader: () => null } }) as never;
    const text = (result: { content: Array<{ type: string; text?: string }> }) => result.content.map(item => item.text ?? "").join("\n");
    const piRatking = [{ name: "intercom", sourceInfo: { path: "/x/rat-king/packages/pi-ratking/src/extension.ts", source: "local" } }];

    // The worker: owner_note reaches its rowless owner by the name recorded at launch.
    Object.assign(process.env, { MUSTER_ROLE: "worker", MUSTER_PROJECT: dir, MUSTER_AGENT: "worker", MUSTER_LANE: "work", MUSTER_OWNER: h.sessionId, MUSTER_OWNER_NAME: "titan" });
    const note = await piWith(piRatking).get("owner_note")!.execute("id", { kind: "question", title: "which way?" }, undefined, undefined, ctx(worker.sessionId));
    expect(note).not.toHaveProperty("isError");
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests.at(-1)).toMatchObject({ to: "titan", kind: "message", summary: "question pilot/worker · which way?" });
    const uri = "rk-1";
    // The rowless owner's reader resolves the worker across its registered catalogs.
    const seen: OwnerItem[] = [];
    ratkingInbound({ ...fake.requests[0], id: uri, verified: true, from: "pilot/worker" }, {
      catalogs: () => [project], owner: item => { seen.push(item); }, message() {},
    });
    expect(seen).toMatchObject([{ uri, author: worker.sessionId, renderedBy: "ratking" }]);

    // Without pi-ratking the same note fails at once, never over intercom.
    const lost = await piWith([]).get("owner_note")!.execute("id", { kind: "fyi", title: "lost" }, undefined, undefined, ctx(worker.sessionId));
    expect(lost).toMatchObject({ isError: true });
    expect(text(lost)).toContain("NOT DELIVERED: no fallback");

    const blocked = await piWith(piRatking).get("owner_note")!.execute("id", { kind: "blocked", title: "task blocked" }, undefined, undefined, ctx(worker.sessionId));
    expect(blocked).not.toHaveProperty("isError");
    expect(fake.requests.at(-1)).toMatchObject({ to: "titan", kind: "message", summary: "blocked pilot/worker · task blocked" });
    expect(fake.requests.at(-1)).not.toHaveProperty("quiet");
    expect(fake.requests.at(-1)).not.toHaveProperty("record");

    // The owner: owner_reply is a retired stub (pi-ratking's reply answers mail now), then desk_send and the Switchboard
    // nudge from desk_post.
    for (const key of ["MUSTER_ROLE", "MUSTER_AGENT", "MUSTER_LANE", "MUSTER_OWNER", "MUSTER_OWNER_NAME"]) delete process.env[key];
    process.env.MUSTER_ROLE = "boss"; process.env.RATKING_NAME = "titan";
    const owner = piWith(piRatking);
    const before = fake.requests.length;
    const reply = await owner.get("owner_reply")!.execute("id", { uri, text: "left" }, undefined, undefined, ctx(h.sessionId));
    expect(reply).toMatchObject({ isError: true });
    expect(text(reply)).toContain("OwnerReplyRetired");
    expect(fake.requests).toHaveLength(before);
    const desk = await owner.get("desk_send")!.execute("id", { to: "pilot/desk", text: "hello desk" }, undefined, undefined, ctx(h.sessionId));
    expect(text(desk)).toContain("delivery: ratking · delivered");
    expect(fake.requests.at(-1)).toMatchObject({ to: "pilot/desk", kind: "data" });
    // The Switchboard rides its own Rat King name; `switchboard` stays the legacy desk_phone consumer's DID.
    registerSwitchboardSession(h.home, "switchboard-session", "ernestine");
    await owner.get("desk_post")!.execute("id", { kind: "decision", title: "pick one" }, undefined, undefined, ctx(h.sessionId));
    expect(fake.requests.at(-1)).toMatchObject({ to: "ernestine", kind: "data" });
    expect(String(fake.requests.at(-1)!.body)).toContain("Desk queue changed: [pilot#");
    expect(outbox).toEqual([]);
  });
});

describe("owner_note environment reports", () => {
  async function setup({ asDesk = false, rejectFleet = false } = {}) {
    const { h, dir } = await opened();
    await runWith(h, laneOpen(dir, { slug: "work", label: "work", goal: "work", repo: dir }));
    await runWith(h, agentLaunch(dir, { action: "launch", name: "worker", role: "worker", lane: "work", label: "worker", cwd: dir, noSkills: true }));
    Object.assign(process.env, { HOME: h.home, MUSTER_ROLE: "worker", MUSTER_PROJECT: dir, MUSTER_AGENT: "worker", MUSTER_LANE: "stale", MUSTER_OWNER: h.sessionId, MUSTER_OWNER_NAME: "titan" });
    if (asDesk) {
      for (const key of ["MUSTER_ROLE", "MUSTER_AGENT", "MUSTER_LANE", "MUSTER_OWNER", "MUSTER_OWNER_NAME"]) delete process.env[key];
      process.env.RATKING_NAME = "pilot/desk";
    }
    const events = createEventBus();
    const calls: Record<string, unknown>[] = [];
    const receipts: unknown[] = [];
    const tools = new Map<string, ToolDefinition>();
    events.on(RATKING_SEND, request => { calls.push(request as Record<string, unknown>); });
    const bridge = { ...events, emit(event: string, data: unknown) {
      events.emit(event, data);
      if (rejectFleet && event === RATKING_SEND && calls.at(-1)?.to === "fleet/env-reports") throw new Error("private transport exception");
    } };
    muster({ events: bridge, registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
      getAllTools: () => [{ name: "ratking" }], registerFlag() {}, registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {}, on() {},
      appendEntry: (kind: string, data: unknown) => { if (kind === "muster-env-report-delivery") receipts.push(data); },
    } as never);
    const session = asDesk ? h.sessionId : (await runWith(h, load(dir))).agents.find(row => row.name === "worker")!.sessionId;
    const ctx = { cwd: dir, sessionManager: { getSessionId: () => session, getBranch: () => [] } } as never;
    const note = (thing: unknown, error: string) => tools.get("owner_note")!.execute("env", { kind: "env", thing, error }, undefined, undefined, ctx);
    const respond = (request: Record<string, unknown>, code?: string) => events.emit(RATKING_SEND_RESULT, {
      requestId: request.requestId, to: request.to, ...(code ? { status: "not-delivered", code } : { status: "delivered", id: "sent" }),
    });
    return { calls, note, receipts, respond, session };
  }

  it.each([undefined, "UnknownName"])("acknowledges before the fleet receipt and quietly copies the report (%s)", async code => {
    const { calls, note, receipts, respond, session } = await setup();
    const result = await note({ kind: "tool", name: "build", host: "build-box" }, "😀".repeat(700));
    expect(result.content).toEqual([{ type: "text", text: "recorded; nobody will answer during this run. Carry on or stop as your brief says." }]);
    expect(result).not.toHaveProperty("isError");
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toMatchObject({ to: "fleet/env-reports", encrypt: true });
    const record = Schema.decodeUnknownSync(Main)(calls[0]!.record);
    expect(record).toMatchObject({ version: "0.1", reporter: "pilot/worker", lane: "work", project: "pilot", run: session, thing: { kind: "tool", name: "build", host: "build-box" } });
    expect(record.error).toBe("😀".repeat(506) + "…[truncated]");
    expect(receipts).toEqual([]);
    respond(calls[0]!, code);
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]).toMatchObject({ to: "titan", kind: "message", quiet: true, encrypt: true, ...(code ? { summary: expect.stringContaining(code) } : {}) });
    expect(JSON.parse(String(calls[1]!.body).split("\n\n")[1]!)).toEqual(record);
    respond(calls[1]!);
    await vi.waitFor(() => expect(receipts).toMatchObject([{ inbox: code ?? "delivered", desk: "delivered" }]));
  });

  it("quietly copies the report even if the primary send bridge throws", async () => {
    const { calls, note, receipts, respond } = await setup({ rejectFleet: true });
    const result = await note({ kind: "service", name: "build" }, "Connection timed out");
    expect(result.content).toEqual([{ type: "text", text: "recorded; nobody will answer during this run. Carry on or stop as your brief says." }]);
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]).toMatchObject({ to: "titan", quiet: true, encrypt: true, summary: expect.stringContaining("TransportError") });
    expect(calls[1]!.body).toContain("pi-ratking could not accept the fleet send request");
    expect(calls[1]!.body).toContain("Connection timed out");
    expect(calls[1]!.body).not.toContain("private transport exception");
    respond(calls[1]!);
    await vi.waitFor(() => expect(receipts).toMatchObject([{ inbox: "TransportError", desk: "delivered" }]));
  });

  it("does not copy a credential-shaped value refused by pi-ratking", async () => {
    const { calls, note, receipts, respond } = await setup();
    const fakeToken = ["ghp", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("_");
    await note({ kind: "credential", name: fakeToken }, "lookup failed");
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    respond(calls[0]!, "SecretInMessage");
    await vi.waitFor(() => expect(receipts).toMatchObject([{ inbox: "SecretInMessage", desk: "local only" }]));
    expect(calls).toHaveLength(1);
    expect(JSON.stringify(receipts)).not.toContain(fakeToken);
  });

  // Optional integration gate: the private workspace module is not a Muster dependency.
  const ratkingRoot = process.env.ENV_REPORT_GUARD_TEST_ROOT;
  it.skipIf(!ratkingRoot)("passes the wire record to Rat King's real credential guard before delivery", async () => {
    const resolve = createRequire(join(ratkingRoot!, "packages/pi-ratking/package.json")).resolve;
    const { guardOutbound } = await import(pathToFileURL(resolve("@rat-king/ratking-client/secret-guard")).href);
    const { calls, note, receipts, respond } = await setup();
    const fixture = ["ghp", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("_");
    await note({ kind: "credential", name: "example::build_token" }, `Provider error: ${fixture}`);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    const options = { record: calls[0]!.record, encrypt: calls[0]!.encrypt };
    expect(guardOutbound(options)).toMatchObject({ _tag: "Refused", found: { field: "record" } });
    respond(calls[0]!, "SecretInMessage");
    await vi.waitFor(() => expect(receipts).toMatchObject([{ inbox: "SecretInMessage", desk: "local only" }]));
    expect(calls).toHaveLength(1);
  });

  it("lets a rowless named desk report and keeps its own copy locally", async () => {
    const { calls, note, receipts, respond } = await setup({ asDesk: true });
    expect(await note({ kind: "service", name: "build" }, "Connection timed out")).not.toHaveProperty("isError");
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toMatchObject({ to: "fleet/env-reports", record: { reporter: "pilot/desk", project: "pilot" } });
    respond(calls[0]!, "UnknownName");
    await vi.waitFor(() => expect(receipts).toMatchObject([{ inbox: "UnknownName", desk: "local only" }]));
    expect(calls).toHaveLength(1);
  });

  it("refuses malformed input before asking pi-ratking to send", async () => {
    const { calls, note } = await setup();
    expect(await note({ kind: "tool", name: "build", extra: true }, "failed")).toMatchObject({ isError: true });
    expect(await note({ kind: "tool", name: "build" }, "")).toMatchObject({ isError: true });
    expect(calls).toEqual([]);
  });
});

describe("Switchboard nudge", { timeout: 30_000 }, () => {
  it("goes to the subscribed Switchboard's recorded Rat King name, and is skipped with a note when none is recorded", async () => {
    const { h, dir } = await opened();
    await runWith(h, mutate(dir, project => Effect.succeed([{ ...project, sidebar: "off" as const }, undefined] as const)));
    const fake = fakeRatking();
    const ratking = () => RatkingComms({ events: fake.events, createId: () => "id", sender: () => "me", target: to => ratkingTarget(to, { catalogs: [], env: {}, switchboards: subscribedSwitchboards(h.home) }) });
    const comms = createComms({ ratking });
    const post = (title: string) => Effect.runPromise(deskPost(dir, { kind: "decision", title }).pipe(Effect.provide(Layer.succeed(Comms)(comms)), Effect.provide(h.layer)));
    const unregister = registerSwitchboardSession(h.home, "switchboard-session");
    const skipped = await post("no name yet");
    // desk_post mirrors a decision to desk-inbox as well; count only the nudge.
    const nudges = () => fake.requests.filter(request => request.to !== "desk-inbox");
    expect(nudges()).toEqual([]);
    expect(skipped.notes.join("\n")).toContain("switchboard nudge skipped: no subscribed Switchboard recorded a Rat King name");
    unregister();
    registerSwitchboardSession(h.home, "switchboard-session", "ernestine");
    await post("named");
    expect(nudges().map(request => request.to)).toEqual(["ernestine"]);
  });
});

describe("rowless owners", { timeout: 30_000 }, () => {
  it("an owner pass records the owner's RATKING_NAME on its rows, and a worker's owner post resolves to it", async () => {
    const { h, dir } = await opened();
    await runWith(h, laneOpen(dir, { slug: "work", label: "work", goal: "work", repo: dir }));
    await runWith(h, agentLaunch(dir, { action: "launch", name: "worker", role: "worker", lane: "work", label: "worker", cwd: dir, noSkills: true }));
    await runWith(h, agentLaunch(dir, { action: "launch", name: "other", role: "worker", lane: "work", label: "other", cwd: dir, noSkills: true }));
    // Launched before d3d8d03: no ownerName; another row names a stale owner; a third belongs to someone else.
    await runWith(h, mutate(dir, project => Effect.succeed([{ ...project, agents: project.agents.map(({ ownerName: _, ...row }) =>
      row.name === "other" ? { ...row, ownerName: "old-owner" } : row.name === "worker" ? row : { ...row, owner: "someone-else" }) }, undefined] as const)));
    const workerTarget = () => ratkingTarget(h.sessionId, { catalogs: registeredCatalogs(h.home, dir), env: { MUSTER_OWNER: h.sessionId } });
    expect(workerTarget()).toEqual({ name: "old-owner", session: h.sessionId });
    process.env.RATKING_NAME = "remote1-owner";
    await runWith(h, projectStatus(dir));
    const rows = (await runWith(h, load(dir))).agents;
    expect(rows.filter(row => row.owner === h.sessionId).map(row => [row.name, row.ownerName])).toEqual([["worker", "remote1-owner"], ["other", "remote1-owner"]]);
    expect(rows.filter(row => row.owner !== h.sessionId).every(row => row.ownerName === undefined)).toBe(true);
    expect(workerTarget()).toEqual({ name: "remote1-owner", session: h.sessionId });
    // The next owner pass backfills again.
    await runWith(h, mutate(dir, project => Effect.succeed([{ ...project, agents: project.agents.map(({ ownerName: _, ...row }) => row) }, undefined] as const)));
    expect(workerTarget).toThrow("no Rat King name");
    await runWith(h, projectStatus(dir));
    expect(workerTarget()).toEqual({ name: "remote1-owner", session: h.sessionId });
  });

  it("the owner itself answers to its own RATKING_NAME first", () => {
    expect(ratkingTarget("titan-session", { catalogs: [], env: {}, self: { session: "titan-session", name: "titan" } })).toEqual({ name: "titan", session: "titan-session" });
    expect(() => ratkingTarget("titan-session", { catalogs: [], env: {}, self: { session: "other", name: "titan" } })).toThrow("no Rat King name");
  });
});
