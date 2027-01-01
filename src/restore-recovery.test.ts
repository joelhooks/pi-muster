import { join } from "node:path";
import { EventEmitter } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { Effect } from "effect";
import { HerdrApiError } from "@joelhooks/pi-bellwether/herdr-client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { agentClose, agentLaunch, agentLaunchForeground, laneOpen, projectOpen, projectStatus } from "./ops.ts";
import { PI_ROW_SCRIPT } from "./pane-crash.ts";
import { liveProc } from "./runtime.ts";
import { load, mutate } from "./store.ts";
import { failWith, harness, makeRepo, runWith } from "./test-support.ts";

vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  spawn: () => {
    const child = Object.assign(new EventEmitter(), { pid: process.pid, unref: vi.fn() });
    queueMicrotask(() => child.emit("spawn"));
    return child;
  },
}));

beforeEach(() => {
  vi.stubEnv("MUSTER_MACHINE", ""); vi.stubEnv("MUSTER_PROJECT", "");
  vi.stubEnv("MUSTER_FLEET_COMPUTE", "off");
  const run = liveProc.run;
  vi.spyOn(liveProc, "run").mockImplementation((command, args, options) => command === "pi"
    ? Effect.succeed({ code: 0, stdout: "provider model context max-out thinking images\nopenai-codex gpt-6.1-sol 272K 128K yes yes\nclaude-bridge claude-opus-5-6 1M 128K yes yes\n", stderr: "" })
    : run(command, args, options));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

async function setup() {
  const h = harness(); h.proc = liveProc;
  const dir = makeRepo(join(h.root, "repo"));
  await runWith(h, projectOpen({ dir, slug: "probe", outcome: "restore", reviewTrigger: "weekly", nextAction: "test", space: "w1", ephemeral: true }));
  await runWith(h, laneOpen(dir, { slug: "work", label: "work", goal: "test" }));
  const launched = await runWith(h, agentLaunchForeground(dir, { action: "launch", name: "worker", role: "worker", lane: "work", label: "worker", cwd: dir, model: "openai-codex/gpt-6.1-sol", prompt: "start" }));
  return { h, dir, row: launched.row };
}

it.each([true, false])("non-owner status only records the crash of a gone pane with act:%s", async act => {
  const { h, dir, row } = await setup();
  h.herdr.panes.delete(row.pane!.paneId); h.sessionId = "other-owner";
  const boundary = h.herdr.calls.length;
  await runWith(h, projectStatus(dir, { act }));
  const current = (await runWith(h, load(dir))).agents[0]!;
  expect(current.state).toBe(act ? "crashed" : "running");
  expect(current.pane).toEqual(act ? null : row.pane);
  expect(current.owner).toBe(row.owner);
  expect(h.herdr.calls.slice(boundary).some(call => ["pane.close", "pane.send_input", "agent.prompt"].includes(call.method))).toBe(false);
});

it("records a shell-left-behind crash and sends its owner one wake with bounded journal evidence", async () => {
  const { h, dir, row } = await setup();
  const journal = row.sessionFile!;
  const agentDir = join(h.home, ".pi", "agent");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "crashes.json"), JSON.stringify([
    { timestamp: new Date(h.now.getTime() + 1).toISOString(), kind: "uncaught_exception", sessionFile: journal, message: "private crash detail" },
  ]));
  writeFileSync(journal, JSON.stringify({ type: "message", id: "entry-abcd", timestamp: h.now.toISOString(), message: "private transcript" }) + '\n{"partial":');
  // A journal record alone is history; the same session can already be live again.
  expect((await runWith(h, projectStatus(dir))).agents[0]?.state).toBe("running");
  const pane = h.herdr.panes.get(row.pane!.paneId)!;
  delete pane.agent;
  h.sessionId = "other-owner";
  const command = `agent_launch ${JSON.stringify({ project: dir, action: "restore", name: row.name })}`;
  const preview = await runWith(h, projectStatus(dir, { act: false }));
  expect(preview.agents[0]?.action).toContain("Pi crash log matched (uncaught_exception)");
  expect((await runWith(h, load(dir))).agents[0]?.state).toBe("running");
  expect(h.sent.filter(mail => mail.message.includes("crashed"))).toHaveLength(0);
  const boundary = h.herdr.calls.length;
  for (let pass = 0; pass < 2; pass++) {
    const status = await runWith(h, projectStatus(dir));
    expect(status.agents[0]).toMatchObject({ state: "crashed", pane: pane.pane_id, action: expect.stringContaining(command) });
  }
  const mails = h.sent.filter(mail => mail.message.includes("worker crashed"));
  expect(mails).toEqual([{ to: row.owner, message: `worker crashed\nPi exited; shell remains; Pi crash log matched (uncaught_exception); last session entry: message id=entry-abcd ${h.now.toISOString()}\nRestore: ${command}` }]);
  expect(h.herdr.calls.slice(boundary).some(call => ["pane.close", "pane.send_input", "agent.prompt"].includes(call.method))).toBe(false);
  h.sessionId = row.owner;
  expect((await runWith(h, agentLaunchForeground(dir, { action: "restore", name: row.name }))).row.state).toBe("running");
});

it("another live pane proving the session vetoes interruption and duplicate restore", async () => {
  const { h, dir, row } = await setup();
  const old = h.herdr.panes.get(row.pane!.paneId)!;
  h.herdr.panes.delete(old.pane_id);
  const replacement = h.herdr.addPane("w1", old.tab_id, dir);
  Object.assign(replacement, { agent: "pi", agent_session: old.agent_session });
  h.sessionId = "other-owner";
  // Restore must refuse before launching a duplicate, even without status reconciliation.
  const boundary = h.herdr.calls.length;
  expect((await failWith(h, agentLaunchForeground(dir, { action: "restore", name: "worker" }))).message).toContain(`session still runs in pane ${replacement.pane_id}`);
  expect(h.herdr.calls.slice(boundary).some(call => call.method === "pane.send_input")).toBe(false);
  await runWith(h, projectStatus(dir, { act: true }));
  const current = (await runWith(h, load(dir))).agents[0]!;
  expect(current.state).toBe("running"); expect(current.pane?.paneId).toBe(replacement.pane_id);
});

it("restore interrupts a running row with a gone pane and preserves its owner", async () => {
  const { h, dir, row } = await setup();
  h.herdr.panes.delete(row.pane!.paneId); h.sessionId = "other-owner";
  const result = await runWith(h, agentLaunchForeground(dir, { action: "restore", name: "worker" }));
  expect(result.row.state).toBe("running"); expect(result.row.owner).toBe(row.owner);
  expect(result.row.pane?.paneId).not.toBe(row.pane!.paneId);
  expect(result.notes.join("\n")).toContain("gone; interrupted before restore");
  expect(result.row.events?.some(event => event.type === "PANE_GONE")).toBe(true);
});

it("async restore reserves the recovered state rather than refusing a running row", async () => {
  const { h, dir, row } = await setup();
  h.herdr.panes.delete(row.pane!.paneId);
  // No child process in this test: reservation is the proof under test.
  const result = await runWith(h, agentLaunch(dir, { action: "restore", name: "worker" }));
  expect(result.row.state).toBe("launching"); expect(result.row.pane).toBeNull();
  expect(result.row.events?.some(event => event.type === "PANE_GONE")).toBe(true);
});

it("restore reopens a missing lane root through lane_open without closing another pane", async () => {
  const { h, dir, row } = await setup();
  const lane = (await runWith(h, load(dir))).lanes.find(lane => lane.slug === "work")!;
  h.herdr.panes.delete(row.pane!.paneId); h.herdr.panes.delete(lane.root!.paneId); h.herdr.tabs.delete(lane.tabId!);
  const foreign = h.herdr.addPane("w1", "foreign-tab", dir);
  const boundary = h.herdr.calls.length;
  const result = await runWith(h, agentLaunchForeground(dir, { action: "restore", name: "worker" }));
  const reopened = (await runWith(h, load(dir))).lanes.find(lane => lane.slug === "work")!;
  expect(reopened.tabId).not.toBe(lane.tabId); expect(reopened.root?.openedByMuster).toBe(true);
  expect(result.row.pane?.tabId).toBe(reopened.tabId);
  expect(result.notes.join("\n")).toContain("lane work reopened");
  expect(h.herdr.panes.has(foreign.pane_id)).toBe(true);
  expect(h.herdr.calls.slice(boundary).some(call => call.method === "pane.close")).toBe(false);
});

it.each(["late", "timeout"] as const)("restore rename waits for Herdr registration: %s", async kind => {
  const { h, dir, row } = await setup();
  h.herdr.panes.delete(row.pane!.paneId);
  const handle = h.herdr.handle.bind(h.herdr);
  let gets = 0; let renamed = false;
  vi.spyOn(h.herdr, "handle").mockImplementation((method, params) => {
    if (method === "agent.get") {
      gets++;
      if (kind === "timeout" || gets < 4) throw new HerdrApiError({ operation: method, code: "agent_not_found", message: "not registered yet" });
    }
    if (method === "agent.rename") { expect(gets).toBeGreaterThanOrEqual(4); renamed = true; }
    return handle(method, params);
  });
  const result = await runWith(h, agentLaunchForeground(dir, { action: "restore", name: "worker" }));
  expect(result.row.state).toBe("running");
  if (kind === "late") {
    expect(renamed).toBe(true); expect(h.herdr.panes.get(result.row.pane!.paneId)?.name).toBe("worker");
  } else {
    expect(renamed).toBe(false); expect(gets).toBe(61);
    const notes = result.notes.filter(note => note.includes("agent registration not proven"));
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain(`herdr agent rename '${result.row.pane!.paneId}' 'worker'`);
  }
});

it("non-owner status recovers a launching row too", async () => {
  const { h, dir, row } = await setup();
  await runWith(h, mutate(dir, project => Effect.succeed([{ ...project, agents: project.agents.map(agent => ({ ...agent, state: "launching" as const })) }, undefined] as const)));
  h.herdr.panes.delete(row.pane!.paneId); h.sessionId = "other-owner";
  await runWith(h, projectStatus(dir, { act: true }));
  expect((await runWith(h, load(dir))).agents[0]?.state).toBe("interrupted");
});

it("launch into an open lane whose root pane is gone reopens it instead of refusing", async () => {
  const { h, dir } = await setup();
  const lane = (await runWith(h, load(dir))).lanes.find(lane => lane.slug === "work")!;
  h.herdr.panes.delete(lane.root!.paneId); h.herdr.tabs.delete(lane.tabId!);
  const result = await runWith(h, agentLaunchForeground(dir, { action: "launch", name: "boss", role: "boss", lane: "work", label: "boss", cwd: dir, model: "opus", prompt: "start" }));
  const reopened = (await runWith(h, load(dir))).lanes.find(lane => lane.slug === "work")!;
  expect(reopened.tabId).not.toBe(lane.tabId);
  expect(result.row.pane?.tabId).toBe(reopened.tabId);
  expect(result.notes.join("\n")).toContain("launch: lane work reopened");
});

it.each(["reported", "verified", "landed"] as const)("restore of a %s row whose pane died interrupts it and restores", async state => {
  const { h, dir, row } = await setup();
  await runWith(h, mutate(dir, project => Effect.succeed([{ ...project, agents: project.agents.map(agent => ({ ...agent, state })) }, undefined] as const)));
  h.herdr.panes.delete(row.pane!.paneId);
  const result = await runWith(h, agentLaunchForeground(dir, { action: "restore", name: "worker" }));
  expect(result.row.state).toBe("running"); expect(result.row.owner).toBe(row.owner);
  expect(result.notes.join("\n")).toContain("gone; interrupted before restore");
});

// Rats Nest, 2027-01-01: after a whole-machine stop finished rows kept their state, their panes came back as bare
// shells, and an owner pass dropped the binding of some. Both shapes refused every restore.
const finished = ["reported", "verified", "landed"] as const;
const settle = (h: ReturnType<typeof harness>, dir: string, patch: Record<string, unknown>) =>
  runWith(h, mutate(dir, project => Effect.succeed([{ ...project, agents: project.agents.map(agent => ({ ...agent, ...patch })) }, undefined] as const)));

it.each(finished)("restore of a stopped %s row reuses the bare shell its pane came back as", async state => {
  const { h, dir, row } = await setup();
  await settle(h, dir, { state });
  const pane = h.herdr.panes.get(row.pane!.paneId)!;
  delete pane.agent; delete pane.agent_session;
  const result = await runWith(h, agentLaunchForeground(dir, { action: "restore", name: "worker" }));
  expect(result.row.state).toBe("running"); expect(result.row.owner).toBe(row.owner);
  expect(result.row.pane?.paneId).toBe(row.pane!.paneId);
  expect(result.notes.join("\n")).toContain("no longer hosts Pi; interrupted before restore");
});

it.each(finished)("restore of a stopped %s row works after an owner pass dropped its pane", async state => {
  const { h, dir, row } = await setup();
  await settle(h, dir, { state, pane: null });
  h.herdr.panes.delete(row.pane!.paneId);
  const result = await runWith(h, agentLaunchForeground(dir, { action: "restore", name: "worker" }));
  expect(result.row.state).toBe("running"); expect(result.row.pane).not.toBeNull();
  expect(result.notes.join("\n")).toContain("no pane bound and no live session; interrupted before restore");
});

it("async restore of a stopped verified row reserves it instead of refusing", async () => {
  const { h, dir, row } = await setup();
  await settle(h, dir, { state: "verified" });
  const pane = h.herdr.panes.get(row.pane!.paneId)!;
  delete pane.agent; delete pane.agent_session;
  expect((await runWith(h, agentLaunch(dir, { action: "restore", name: "worker" }))).row.state).toBe("launching");
});

it("a verified row whose Pi still runs is never restored, bound or not", async () => {
  const { h, dir } = await setup();
  await settle(h, dir, { state: "verified" });
  expect((await failWith(h, agentLaunchForeground(dir, { action: "restore", name: "worker" }))).message).toBeTruthy();
  await settle(h, dir, { state: "verified", pane: null });
  const boundary = h.herdr.calls.length;
  expect((await failWith(h, agentLaunchForeground(dir, { action: "restore", name: "worker" }))).message).toBeTruthy();
  expect(h.herdr.calls.slice(boundary).some(call => call.method === "pane.send_input")).toBe(false);
});

it.each(["live", "unverified"] as const)("a process table that says %s keeps a finished row without a pane from a second Pi", async verdict => {
  const { h, dir, row } = await setup();
  await settle(h, dir, { state: "verified", pane: null });
  h.herdr.panes.delete(row.pane!.paneId);
  const run = h.proc.run;
  h.proc = { run: (command, args, options) => args[1] === PI_ROW_SCRIPT && args[2] === dir && args[3] === "worker"
    ? Effect.succeed({ code: 0, stdout: JSON.stringify(verdict), stderr: "" }) : run(command, args, options) };
  const boundary = h.herdr.calls.length;
  expect((await failWith(h, agentLaunchForeground(dir, { action: "restore", name: "worker" }))).message).toContain(verdict === "live" ? "still running; quit it" : "call restore again");
  expect(h.herdr.calls.slice(boundary).some(call => call.method === "pane.send_input")).toBe(false);
  expect((await runWith(h, load(dir))).agents[0]?.state).toBe("verified");
});

it("a shell Muster did not open is left alone", async () => {
  const { h, dir, row } = await setup();
  await settle(h, dir, { state: "verified", pane: { ...row.pane!, openedByMuster: false } });
  const pane = h.herdr.panes.get(row.pane!.paneId)!;
  delete pane.agent; delete pane.agent_session;
  const boundary = h.herdr.calls.length;
  expect((await failWith(h, agentLaunchForeground(dir, { action: "restore", name: "worker" }))).message).toBeTruthy();
  expect(h.herdr.calls.slice(boundary).some(call => call.method === "pane.send_input")).toBe(false);
});

it("a launch in flight has no pane yet and is never taken for a stopped row", async () => {
  const { h, dir } = await setup();
  await settle(h, dir, { state: "launching", pane: null });
  expect((await failWith(h, agentLaunchForeground(dir, { action: "restore", name: "worker" }))).message).toBeTruthy();
  expect((await runWith(h, load(dir))).agents[0]?.state).toBe("launching");
});

// Bastion, 2026-10-28: close left a Pi in a pane Muster did not open running on the session, a restore would have put
// a second Pi on it, and a restore naming the old pane failed with a bare "no pane" after that Pi quit.
it("close names a Pi it may not stop, restore refuses while it runs, and a gone pane gets a plain next step", async () => {
  const { h, dir, row } = await setup();
  await runWith(h, mutate(dir, project => Effect.succeed([{ ...project, agents: project.agents.map(agent => ({ ...agent, pane: agent.pane ? { ...agent.pane, openedByMuster: false } : null })) }, undefined] as const)));
  const closed = await runWith(h, agentClose(dir, { name: "worker" }));
  expect(closed.notes.join("\n")).toContain(`⚠ Pi still runs session ${row.sessionId} in pane ${row.pane!.paneId}, which Muster did not open`);
  expect(h.herdr.panes.has(row.pane!.paneId)).toBe(true);
  expect((await failWith(h, agentLaunchForeground(dir, { action: "restore", name: "worker" }))).message).toContain(`session still runs in pane ${row.pane!.paneId}; restoring would put two Pis on one session file`);
  h.herdr.panes.delete(row.pane!.paneId);
  expect((await failWith(h, agentLaunchForeground(dir, { action: "restore", name: "worker", pane: row.pane!.paneId }))).message).toContain("it is gone (Herdr closes a pane when its Pi quits). Call again without pane");
  expect((await runWith(h, agentLaunchForeground(dir, { action: "restore", name: "worker" }))).row.state).toBe("running");
});
