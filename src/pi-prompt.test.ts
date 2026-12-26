import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { profileFor } from "./argv.ts";
import { decodeAgentRow, decodeTurnRecord } from "./domain.ts";
import { RATKING_SEND, RATKING_SEND_RESULT, registeredCatalogs } from "./comms-ratking.ts";
import { projectOpen } from "./ops.ts";
import { registerPiPrompt, type PiPromptResult } from "./pi-prompt.ts";
import { registryPath } from "./registry.ts";
import { projectPath } from "./store.ts";
import { harness, runWith } from "./test-support.ts";
import { TurnLog } from "./turn-wake.ts";
import muster from "./extension-main.ts";

afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

async function setup(patch: Record<string, unknown> = {}, answer = { status: "delivered", id: "real-mail-42" }, extension = false, otherCatalog = false) {
  const h = harness();
  const dir = join(h.home, "prompt-project"); mkdirSync(dir);
  await runWith(h, projectOpen({ dir, slug: "pilot", outcome: "mail", reviewTrigger: "review", nextAction: "prompt", ephemeral: true }));
  const rowDir = otherCatalog ? join(h.home, "other") : dir;
  if (otherCatalog) {
    mkdirSync(rowDir);
    await runWith(h, projectOpen({ dir: rowDir, slug: "other", outcome: "mail", reviewTrigger: "review", nextAction: "prompt" }));
  }
  const at = new Date().toISOString();
  const row = decodeAgentRow({ name: "worker", role: "worker", lane: "work", cwd: dir, clone: null,
    profile: { ...profileFor("worker", { label: "worker" }), env: { RATKING_TURN_RECORDS: "1" } },
    sessionId: "worker-session", sessionFile: null, parentSessionFile: null,
    pane: { paneId: "pane-1", terminalId: "terminal-1", tabId: "tab-1", openedByMuster: true }, owner: "owner-session", brief: null,
    state: "running", delivery: "proven", restarts: 0, restore: null, createdAt: at, updatedAt: at, events: [], ...patch });
  const project = JSON.parse(readFileSync(projectPath(rowDir), "utf8"));
  project.agents = [row]; writeFileSync(projectPath(rowDir), JSON.stringify(project));
  const events = createEventBus(); const turns = new TurnLog();
  const requests: Array<Record<string, unknown>> = [];
  events.on(RATKING_SEND, payload => {
    const request = payload as Record<string, unknown>; requests.push(request);
    events.emit(RATKING_SEND_RESULT, { requestId: request.requestId, ...answer });
  });
  let shutdown = async () => {};
  if (extension) {
    vi.stubEnv("HOME", h.home);
    const previous = process.env.MUSTER_PROJECT;
    process.env.MUSTER_PROJECT = dir;
    const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const pi = {
      registerTool() {}, registerFlag() {}, registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {}, sendMessage() {}, appendEntry() {},
      getFlag: () => undefined, getThinkingLevel: () => "medium", setThinkingLevel() {}, getAllTools: () => [{ name: "ratking" }], sendUserMessage() {},
      on: (name: string, fn: (...args: unknown[]) => unknown) => hooks.set(name, [...(hooks.get(name) ?? []), fn]), events,
    };
    const ctx = { cwd: dir, isIdle: () => false, hasUI: false,
      sessionManager: { getSessionId: () => "owner-session", getBranch: () => [], getEntries: () => [], getHeader: () => null },
      ui: { setStatus() {}, setWidget() {} } };
    muster(pi as never);
    for (const hook of hooks.get("session_start") ?? []) await hook({}, ctx);
    // The extension's TurnLog is process-wide; start each fixture with an idle row.
    events.emit("ratking/record", { record: {
      $type: "sh.mschf.agentgraph.turn", agent: `${project.slug}/${row.name}`, at: new Date().toISOString(), state: "idle",
      session: row.sessionId, turnId: `${row.sessionId}:0`, version: "0.1",
    } });
    shutdown = async () => {
      for (const hook of hooks.get("session_shutdown") ?? []) await hook({}, ctx);
      if (previous === undefined) delete process.env.MUSTER_PROJECT; else process.env.MUSTER_PROJECT = previous;
    };
  } else registerPiPrompt(events, { project: dir, session: "owner-session", turns, catalogs: () => registeredCatalogs(h.home, dir) });
  const claim = vi.fn<(result: Promise<PiPromptResult>) => void>();
  const prompt = (patch: Record<string, unknown> = {}) => {
    events.emit("bellwether/pi-prompt/v1", { paneId: "pane-1", terminalId: "terminal-1", target: "worker", text: "Do this exact work", claim, ...patch });
    return claim.mock.calls.at(-1)?.[0];
  };
  const record = (state: "working" | "idle" | "done" | "blocked", at = new Date().toISOString(), agent = "pilot/worker", reason?: string) => turns.record(decodeTurnRecord({
    $type: "sh.mschf.agentgraph.turn", agent, at, state, session: row.sessionId, turnId: `${row.sessionId}:1`, version: "0.1", ...(reason ? { reason } : {}),
  }));
  return { prompt, claim, requests, record, turns, events, shutdown, dir, rowDir, home: h.home };
}

it("the real extension claims an owned row in another registered catalog and proves it from a turn record", async () => {
  const s = await setup({}, undefined, true, true);
  try {
    vi.useFakeTimers();
    const result = s.prompt();
    expect(s.claim).toHaveBeenCalledTimes(1);
    expect(s.requests).toEqual([]);
    await vi.advanceTimersByTimeAsync(10);
    expect(s.requests).toHaveLength(1);
    expect(s.requests[0]).toMatchObject({ to: "other/worker", kind: "data" });
    s.events.emit("ratking/record", { record: {
      $type: "sh.mschf.agentgraph.turn", agent: "other/worker", at: new Date().toISOString(), state: "working",
      session: "worker-session", turnId: "worker-session:1", version: "0.1",
    } });
    await expect(result).resolves.toEqual({ outcome: "working", row: "worker", receipt: "real-mail-42" });
  } finally { await s.shutdown(); }
});

it.each([{ owner: "someone-else" }, { state: "closed" }, { pane: null }, { pane: { paneId: "pane-1", terminalId: "other", tabId: "tab-1", openedByMuster: true } }])(
  "the real extension does not claim an ineligible row in another catalog: %j", async patch => {
    const s = await setup(patch, undefined, true, true);
    try { s.prompt(); expect(s.claim).not.toHaveBeenCalled(); expect(s.requests).toEqual([]); }
    finally { await s.shutdown(); }
  });

it("tries its own catalog first and claims only once when two catalogs match", async () => {
  const s = await setup({}, undefined, false, true);
  const own = JSON.parse(readFileSync(projectPath(s.dir), "utf8"));
  const other = JSON.parse(readFileSync(projectPath(s.rowDir), "utf8"));
  own.agents = other.agents;
  writeFileSync(projectPath(s.dir), JSON.stringify(own));
  vi.useFakeTimers();
  const result = s.prompt();
  expect(s.claim).toHaveBeenCalledTimes(1); expect(s.requests).toEqual([]);
  await vi.advanceTimersByTimeAsync(10);
  expect(s.requests).toHaveLength(1); expect(s.requests[0]).toMatchObject({ to: "pilot/worker" });
  s.record("working");
  await expect(result).resolves.toMatchObject({ outcome: "working" });
});

it("the real extension keeps looking past missing and unreadable catalogs, including its own", async () => {
  const s = await setup({}, undefined, true, true);
  try {
    const broken = join(s.home, "broken"); mkdirSync(broken);
    writeFileSync(projectPath(s.dir), "not json");
    mkdirSync(dirname(projectPath(broken)), { recursive: true });
    writeFileSync(projectPath(broken), "not json");
    const registry = registryPath(s.home);
    writeFileSync(registry, [
      JSON.stringify({ slug: "missing", dir: join(s.home, "missing") }),
      JSON.stringify({ slug: "broken", dir: broken }),
      readFileSync(registry, "utf8"),
    ].join("\n"));
    vi.useFakeTimers();
    const result = s.prompt();
    expect(s.claim).toHaveBeenCalledTimes(1); expect(s.requests).toEqual([]);
    await vi.advanceTimersByTimeAsync(10);
    expect(s.requests).toHaveLength(1); expect(s.requests[0]).toMatchObject({ to: "other/worker" });
    s.events.emit("ratking/record", { record: {
      $type: "sh.mschf.agentgraph.turn", agent: "other/worker", at: new Date().toISOString(), state: "working",
      session: "worker-session", turnId: "worker-session:1", version: "0.1",
    } });
    await expect(result).resolves.toMatchObject({ outcome: "working" });
  } finally { await s.shutdown(); }
});

it("does not consult catalogs or claim without MUSTER_PROJECT", () => {
  const events = createEventBus(); const catalogs = vi.fn(() => []); const claim = vi.fn();
  registerPiPrompt(events, { project: undefined, session: "owner-session", turns: new TurnLog(), catalogs });
  events.emit("bellwether/pi-prompt/v1", { paneId: "pane-1", terminalId: "terminal-1", target: "worker", text: "work", claim });
  expect(catalogs).not.toHaveBeenCalled(); expect(claim).not.toHaveBeenCalled();
});

it.each([{ owner: "someone-else" }, { state: "closed" }, { pane: null }])("does not claim an unowned, closed or unbound row: %j", async patch => {
  const s = await setup(patch); s.prompt(); expect(s.claim).not.toHaveBeenCalled(); expect(s.requests).toEqual([]);
});
it.each([{ paneId: "unknown" }, { terminalId: "other" }, { text: 42 }, { claim: null }, { target: null }, { terminalId: null }])("ignores unmatched or malformed requests: %j", async patch => {
  const s = await setup(); s.prompt(patch); expect(s.claim).not.toHaveBeenCalled(); expect(s.requests).toEqual([]);
});
it.each([{}, { terminalId: undefined }])("claims synchronously, sends exact text and returns only the send's receipt: %j", async patch => {
  const s = await setup(); vi.useFakeTimers();
  const result = s.prompt(patch)!; expect(s.claim).toHaveBeenCalledTimes(1); expect(s.requests).toEqual([]);
  await vi.advanceTimersByTimeAsync(10);
  expect(s.requests).toHaveLength(1);
  expect(s.requests[0]).toMatchObject({ to: "pilot/worker", kind: "data" });
  expect(JSON.parse(s.requests[0]!.body as string)).toEqual({ type: "message", recipient: "worker-session", author: "owner-session", body: "Do this exact work" });
  s.record("working");
  await expect(result).resolves.toEqual({ outcome: "working", row: "worker", receipt: "real-mail-42" });
});
it("queues mail when only an older working record remains after 30 seconds", async () => {
  const s = await setup(); vi.useFakeTimers(); s.record("working", new Date(Date.now() - 5000).toISOString());
  const result = s.prompt()!; await vi.advanceTimersByTimeAsync(30_000);
  await expect(result).resolves.toEqual({ outcome: "queued", row: "worker", receipt: "real-mail-42" });
});
// S4 live proof, 2026-10-13: mail to a busy Pi ran as a follow-up inside the same run; only its done record followed.
it("mail to a busy row is queued when the running turn's done record follows the send", async () => {
  const s = await setup(); vi.useFakeTimers(); s.record("working", new Date(Date.now() - 5000).toISOString());
  const result = s.prompt()!; await vi.advanceTimersByTimeAsync(5000); s.record("done");
  await vi.advanceTimersByTimeAsync(10);
  await expect(result).resolves.toEqual({ outcome: "queued", row: "worker", receipt: "real-mail-42" });
});
it.each([["error: Request blocked.", "queued"], ["length: the reply hit the output limit", "queued"], ["Pi is waiting for approval", "refused"]] as const)(
  "mail to a busy row whose run then reports blocked, %s, is %s", async (reason, outcome) => {
    const s = await setup(); vi.useFakeTimers(); s.record("working", new Date(Date.now() - 5000).toISOString());
    const result = s.prompt()!; await vi.advanceTimersByTimeAsync(5000); s.record("blocked", undefined, undefined, reason);
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(result).resolves.toMatchObject({ outcome, receipt: "real-mail-42" });
  });
it("an idle row's done record alone does not prove a prompt", async () => {
  const s = await setup(); vi.useFakeTimers(); s.record("done", new Date(Date.now() - 5000).toISOString());
  const result = s.prompt()!; await vi.advanceTimersByTimeAsync(1000); s.record("done");
  await vi.advanceTimersByTimeAsync(30_000);
  await expect(result).resolves.toMatchObject({ outcome: "refused", reason: expect.stringContaining("PromptUnproven") });
});
it("refuses unproven mail with the real row and receipt, not another agent's working record", async () => {
  const s = await setup(); vi.useFakeTimers(); const result = s.prompt()!;
  s.record("working", new Date().toISOString(), "pilot/other"); s.record("idle");
  await vi.advanceTimersByTimeAsync(30_000);
  await expect(result).resolves.toEqual({ outcome: "refused", row: "worker", receipt: "real-mail-42",
    reason: 'PromptUnproven: worker showed no working turn within 30 s of mail real-mail-42. Debug: comms_doctor row:"worker"' });
});
it("refuses a failed send immediately without waiting", async () => {
  const s = await setup({}, { status: "failed", id: "not-a-receipt" });
  const wait = vi.spyOn(s.turns, "waitWorking");
  await expect(s.prompt()).resolves.toMatchObject({ outcome: "refused", reason: expect.stringContaining("NOT DELIVERED") });
  expect(wait).not.toHaveBeenCalled();
});
it("refuses an unsupported launch before sending", async () => {
  const s = await setup({ restore: { cwd: "/work", argv: [], env: {} } });
  const wait = vi.spyOn(s.turns, "waitWorking");
  await expect(s.prompt()).resolves.toMatchObject({ outcome: "refused", reason: expect.stringContaining("TurnUnsupported: worker") });
  expect(s.requests).toEqual([]); expect(wait).not.toHaveBeenCalled();
});
it("the real extension logs working and idle records without delivery ids and releases its prompt hook", async () => {
  const s = await setup({}, undefined, true);
  try {
    vi.useFakeTimers();
    const wire = (state: "working" | "idle", at = new Date().toISOString()) => s.events.emit("ratking/record", { record: {
      $type: "sh.mschf.agentgraph.turn", agent: "pilot/worker", at, state,
      session: "worker-session", turnId: "worker-session:1", version: "0.1",
    } });
    const first = s.prompt()!; await vi.advanceTimersByTimeAsync(10); wire("working");
    await expect(first).resolves.toEqual({ outcome: "working", row: "worker", receipt: "real-mail-42" });
    await vi.advanceTimersByTimeAsync(3000); wire("idle");
    const second = s.prompt()!; await vi.advanceTimersByTimeAsync(30_000);
    await expect(second).resolves.toMatchObject({ outcome: "refused", reason: expect.stringContaining("PromptUnproven") });
  } finally { await s.shutdown(); }
  s.claim.mockClear(); s.prompt(); expect(s.claim).not.toHaveBeenCalled();
});
it("a delivered result without a message id refuses rather than fabricating a receipt", async () => {
  const s = await setup({}, { status: "delivered", id: "" });
  const wait = vi.spyOn(s.turns, "waitWorking");
  const result = await s.prompt();
  expect(result).toMatchObject({ outcome: "refused" }); expect(result).not.toHaveProperty("receipt");
  expect(s.requests).toHaveLength(1); expect(wait).not.toHaveBeenCalled();
});
it("TurnLog accepts working at the two-second tolerance and rejects older and idle records", async () => {
  const s = await setup(); vi.useFakeTimers(); const since = Date.now();
  s.record("working", new Date(since - 2000).toISOString());
  await expect(s.turns.waitWorking("pilot/worker", since, 30_000)).resolves.toBe(true);
  s.record("idle"); const wait = s.turns.waitWorking("pilot/worker", since, 30_000);
  s.record("working", new Date(since - 2001).toISOString());
  await vi.advanceTimersByTimeAsync(30_000); await expect(wait).resolves.toBe(false);
  expect(s.turns.latest("pilot/worker")?.state).toBe("idle");
});
