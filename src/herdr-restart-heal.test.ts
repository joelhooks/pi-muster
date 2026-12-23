import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { HerdrApiError } from "@joelhooks/pi-bellwether/herdr-client";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentRow } from "./domain.ts";
import { agentClose, agentLaunchForeground as agentLaunch, finishRestart, laneOpen, packetReport, projectOpen, projectStatus } from "./ops.ts";
import { load, mutate } from "./store.ts";
import { MusterEnv } from "./runtime.ts";
import { harness, makeRepo, runWith } from "./test-support.ts";

beforeEach(() => { vi.stubEnv("MUSTER_FLEET_COMPUTE", "off"); vi.stubEnv("MUSTER_MACHINE", ""); vi.stubEnv("MUSTER_PROJECT", ""); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

async function setup(state: AgentRow["state"] = "landed", stale = false) {
  const h = harness();
  const dir = makeRepo(join(h.root, "source"));
  await runWith(h, projectOpen({ dir, slug: "probe", outcome: "repair identity", reviewTrigger: "weekly", nextAction: "heal", criticalPath: [], space: "w1", ephemeral: true, deskExtension: null }));
  await runWith(h, laneOpen(dir, { slug: "work", label: "work", goal: "heal", repo: dir }));
  const { row } = await runWith(h, agentLaunch(dir, { action: "launch", name: "worker", role: "desk", lane: "work", label: "worker", cwd: dir, noSkills: true }));
  h.herdr.panes.delete(row.pane!.paneId);
  const pane = h.herdr.addPane("w1", "new-tab", dir);
  pane.agent = "pi";
  pane.agent_session = { source: "pi", agent: "pi", kind: "path", value: row.sessionFile! };
  const patch = (change: Partial<AgentRow>) => runWith(h, mutate(dir, project => {
    const next = { ...project.agents[0]!, ...change };
    return Effect.succeed([{ ...project, agents: [next, ...project.agents.slice(1)] }, next] as const);
  }));
  await patch({ state, pane: stale ? row.pane : null });
  h.herdr.calls.length = 0;
  const saved = async () => (await runWith(h, load(dir))).agents[0]!;
  const untouched = () => expect(h.herdr.calls.filter(call => ["agent.start", "agent.prompt", "pane.send_keys", "pane.send_input", "pane.close"].includes(call.method))).toEqual([]);
  return { h, dir, row, pane, patch, saved, untouched };
}

it.each(["planned", "launching", "failed", "running", "reported", "verified", "landed"] as const)("rebinds %s without lifecycle change", async state => {
  const s = await setup(state);
  const result = await runWith(s.h, projectStatus(s.dir, { act: true }));
  expect(await s.saved()).toMatchObject({ state, sessionId: s.row.sessionId, pane: { paneId: s.pane.pane_id, terminalId: s.pane.terminal_id, openedByMuster: false } });
  expect(result.agents[0]!.action).toBe(`rebound worker → ${s.pane.pane_id} (identity: session path match)`);
  s.untouched();
});

it("rebinds a stale terminal and is idempotent", async () => {
  const s = await setup("landed", true);
  await runWith(s.h, projectStatus(s.dir, { act: true }));
  const before = await s.saved();
  await runWith(s.h, projectStatus(s.dir, { act: true }));
  expect(await s.saved()).toEqual(before);
  s.untouched();
});

it.each(["reported", "verified", "landed"] as const)("explicit adopt preserves %s", async state => {
  const s = await setup(state);
  const result = await runWith(s.h, agentLaunch(s.dir, { action: "adopt", name: "worker", pane: s.pane.pane_id }));
  expect(result.row.state).toBe(state);
  s.untouched();
});

it("a rebound reported worker can report again", async () => {
  const s = await setup("reported");
  await runWith(s.h, projectStatus(s.dir, { act: true }));
  const result = await runWith(s.h, packetReport({ dir: s.dir, cwd: s.dir, agent: "worker", owner: s.row.owner, commit: "HEAD", summary: "recovered report", checks: [] }));
  expect(result.packet.state).toBe("reported");
});

it.each(["ambiguous", "held", "closed", "preview", "not pi"])("refuses or leaves untouched: %s", async kind => {
  const s = await setup(kind === "closed" ? "closed" : "landed");
  if (kind === "ambiguous") {
    const duplicate = s.h.herdr.addPane("w1", "other-tab", s.dir);
    duplicate.agent = "pi"; duplicate.agent_session = { ...s.pane.agent_session! };
  }
  if (kind === "held") await runWith(s.h, mutate(s.dir, project => Effect.succeed([{ ...project, agents: [...project.agents, { ...s.row, name: "holder", owner: "other", state: "landed", pane: { paneId: s.pane.pane_id, tabId: s.pane.tab_id, terminalId: s.pane.terminal_id, openedByMuster: true } }] }, undefined] as const)));
  if (kind === "not pi") s.pane.agent = "claude";
  const before = await s.saved();
  const result = await runWith(s.h, projectStatus(s.dir, { act: kind !== "preview" }));
  expect(await s.saved()).toEqual(before);
  if (kind === "ambiguous" || kind === "held") {
    expect(result.agents[0]!.action).toContain(kind === "ambiguous" ? "duplicate session" : "rebind refused");
    await expect(runWith(s.h, agentLaunch(s.dir, { action: "adopt", name: "worker", pane: s.pane.pane_id }))).rejects.toThrow(kind === "ambiguous" ? "duplicate session" : "rebind refused");
  }
  s.untouched();
});

it.each(["foreign owner", "session id filename", "unrelated old terminal", "missing old workspace"])('rebinds by session evidence: %s', async kind => {
  const s = await setup("running", true);
  if (kind === "foreign owner") await s.patch({ owner: "other" });
  if (kind === "session id filename") s.pane.agent_session!.value = join(s.h.root, `elsewhere_${s.row.sessionId}.jsonl`);
  if (kind === "unrelated old terminal") {
    const shell = s.h.herdr.addPane("w1", "old-tab", s.dir);
    await s.patch({ pane: { paneId: shell.pane_id, terminalId: shell.terminal_id, tabId: shell.tab_id, openedByMuster: true } });
  }
  if (kind === "missing old workspace") {
    s.h.herdr.workspaces.delete("w1"); s.pane.workspace_id = "moved-workspace";
  }
  const owner = (await s.saved()).owner;
  const result = await runWith(s.h, projectStatus(s.dir, { act: true }));
  expect(await s.saved()).toMatchObject({ owner, state: "running", pane: { paneId: s.pane.pane_id, terminalId: s.pane.terminal_id, openedByMuster: false } });
  expect(result.board).toContain(`rebound worker → ${s.pane.pane_id}`);
  s.untouched();
});

it("duplicates keep the bound row and ask the other pane to fork", async () => {
  const s = await setup("running");
  await s.patch({ pane: { paneId: s.pane.pane_id, terminalId: s.pane.terminal_id, tabId: s.pane.tab_id, openedByMuster: false } });
  const duplicate = s.h.herdr.addPane("w1", "duplicate", s.dir);
  duplicate.agent = "pi"; duplicate.agent_session = { ...s.pane.agent_session! };
  const before = await s.saved();
  const result = await runWith(s.h, projectStatus(s.dir, { act: true }));
  expect(await s.saved()).toEqual(before);
  expect(result.board).toContain("unbound panes must /fork");
  s.untouched();
});

it("reports identity separately from unknown resumed capability and watch recovery", async () => {
  const s = await setup("running");
  const result = await runWith(s.h, projectStatus(s.dir, { act: true }));
  expect(result.agents[0]).toMatchObject({ identity: "proven (session path match)", capability: "unknown (resumed outside Muster)" });
  expect(result.agents[0]!.recovery).toContain('agent_launch action:"restart" name:worker');
  expect(result.board).toContain("until list and herdr_watch list");
  expect(result.board).not.toContain("healthy");
});

it("reports a launch-profile receipt only for its original Muster terminal", async () => {
  const s = await setup("running");
  await s.patch({ pane: { paneId: s.pane.pane_id, terminalId: s.pane.terminal_id, tabId: s.pane.tab_id, openedByMuster: true } });
  const result = await runWith(s.h, projectStatus(s.dir, { act: true }));
  expect(result.agents[0]!.capability).toContain("launch-profile receipt");
  expect(result.agents[0]!.recovery).toBeUndefined();
  await s.patch({ restore: null });
  const unknown = await runWith(s.h, projectStatus(s.dir, { act: false }));
  expect(unknown.agents[0]!.capability).toBe("unknown (resumed outside Muster)");
});

it.each([false, true])("reconciles a same-pane lane root conservatively (act=%s)", async act => {
  const s = await setup("running", true);
  const before = await runWith(s.h, load(s.dir));
  const lane = before.lanes.find(lane => lane.slug === "work")!;
  const root = lane.root!;
  s.h.herdr.panes.delete(s.pane.pane_id);
  s.pane.pane_id = root.paneId;
  s.pane.tab_id = lane.tabId!;
  s.h.herdr.panes.set(s.pane.pane_id, s.pane);
  const status = await runWith(s.h, projectStatus(s.dir, { act }));
  expect(status.notes.join("\n")).toContain("rebound lane work root");
  const saved = await runWith(s.h, load(s.dir));
  if (act) {
    expect(saved.lanes.find(lane => lane.slug === "work")!.root).toMatchObject({ terminalId: s.pane.terminal_id, openedByMuster: false });
    await runWith(s.h, projectStatus(s.dir, { act: true }));
    expect(await runWith(s.h, load(s.dir))).toEqual(saved);
  } else {
    expect(saved).toEqual(before);
    expect(s.h.herdr.calls.some(call => call.method === "workspace.report_metadata")).toBe(false);
  }
  s.untouched();
});

it("explicit takeover with preview changes only owners, not bindings or lifecycle", async () => {
  const s = await setup("running", true);
  await s.patch({ owner: "former-owner" });
  const before = await runWith(s.h, load(s.dir));
  await runWith(s.h, projectStatus(s.dir, { act: false, takeover: true }));
  const after = await runWith(s.h, load(s.dir));
  expect(after.agents).toEqual(before.agents.map(row => ({ ...row, owner: s.h.sessionId })));
  expect(after.lanes).toEqual(before.lanes);
  expect(after.packets).toEqual(before.packets);
  expect(s.h.herdr.calls.some(call => call.method === "workspace.report_metadata")).toBe(false);
  s.untouched();
});

it("preview does not interrupt a missing pane or write the catalog", async () => {
  const s = await setup("running", true);
  s.h.herdr.panes.delete(s.pane.pane_id);
  const before = await runWith(s.h, load(s.dir));
  await runWith(s.h, projectStatus(s.dir, { act: false }));
  expect(await runWith(s.h, load(s.dir))).toEqual(before);
  s.untouched();
});

it("a missing workspace gets one diagnostic and marks its gone pane crashed without rebuilding", async () => {
  const s = await setup("running", true);
  s.h.herdr.workspaces.delete("w1");
  s.h.herdr.panes.delete(s.pane.pane_id);
  const before = await runWith(s.h, load(s.dir));
  const result = await runWith(s.h, projectStatus(s.dir, { act: true }));
  expect(result.notes.filter(note => note.includes("workspace w1 is missing"))).toEqual(["project probe: workspace w1 is missing; space not rebuilt"]);
  expect(await runWith(s.h, load(s.dir))).toEqual({ ...before, agents: before.agents.map(row => ({ ...row, state: "crashed", pane: null,
    events: [...(row.events ?? []), expect.objectContaining({ type: "CRASH", detail: expect.stringContaining("pane gone") })] })) });
  expect(s.h.herdr.calls.some(call => ["workspace.create", "tab.create", "pane.split"].includes(call.method))).toBe(false);
});

async function restartSetup() {
  const s = await setup("running");
  await runWith(s.h, projectStatus(s.dir, { act: true }));
  const run = <A, E>(effect: Parameters<typeof runWith<A, E>>[1]) => runWith(s.h, effect.pipe(Effect.provideService(MusterEnv, {
    home: s.h.home, now: () => s.h.now, sessionId: s.h.sessionId, paneId: undefined,
    musterRoot: s.dir, workerWorktree: s.h.workerWorktree, createId: () => "restart-receipt",
    sleep: ms => Effect.sync(() => s.h.sleep(ms)), startupLoad: () => ({ load: 0, cpus: 1 }), emitPaneClose: s.h.emitPaneClose,
  })));
  return { ...s, run };
}

it("retries a name collision without typing into the adopted old pane", async () => {
  const s = await restartSetup();
  const handle = s.h.herdr.handle.bind(s.h.herdr);
  let attempts = 0;
  vi.spyOn(s.h.herdr, "handle").mockImplementation((method, params) => {
    if (method === "pane.send_input" && params.text === "/quit") { delete s.pane.agent; s.pane.name = null; }
    if (method === "agent.rename" && ++attempts < 3) throw new HerdrApiError({ operation: method, code: "agent_name_taken", message: "old Pi name not released" });
    return handle(method, params);
  });
  const result = await s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }));
  expect(attempts).toBe(3);
  expect(s.h.herdr.panes.has(s.pane.pane_id)).toBe(true);
  expect(s.h.herdr.calls.some(call => call.method === "pane.send_input" && call.params.pane_id === s.pane.pane_id)).toBe(false);
  expect(s.h.herdr.panes.get(result.row.pane!.paneId)!.name).toBe("worker");
});

it.each(["live agent", "changed terminal", "quit failed"])("does not close an adopted old pane with %s", async kind => {
  const s = await restartSetup();
  const handle = s.h.herdr.handle.bind(s.h.herdr);
  vi.spyOn(s.h.herdr, "handle").mockImplementation((method, params) => {
    if (method === "pane.send_input" && params.text === "/quit") {
      if (kind === "quit failed") throw new HerdrApiError({ operation: method, code: "agent_not_ready", message: "quit refused" });
      if (kind === "changed terminal") { delete s.pane.agent; s.pane.terminal_id = "replacement-terminal"; }
    }
    return handle(method, params);
  });
  const result = await s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }));
  expect(s.h.herdr.panes.has(s.pane.pane_id)).toBe(true);
  expect(result.notes.join("\n")).toContain(`adopted shell ${s.pane.pane_id}/`);
  expect(s.h.herdr.calls.some(call => call.method === "pane.send_input" && call.params.pane_id === s.pane.pane_id)).toBe(false);
  expect(s.h.herdr.calls.some(call => call.method === "pane.close" && call.params.pane_id === s.pane.pane_id)).toBe(false);
});

it("self restart renames without closing the old pane in shutdown", async () => {
  const s = await restartSetup();
  await s.patch({ sessionId: s.h.sessionId, pane: { paneId: s.pane.pane_id, terminalId: s.pane.terminal_id, tabId: s.pane.tab_id, openedByMuster: true } });
  const result = await s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }));
  expect(s.h.herdr.calls.some(call => call.method === "agent.rename")).toBe(false);
  if (!("endSession" in result) || !result.endSession) throw Error("missing exit receipt");
  const start = vi.fn(() => ({ on: vi.fn(), unref: vi.fn() }));
  await s.run(finishRestart(s.dir, result.endSession, start as never));
  expect(start).toHaveBeenCalledOnce();
  expect(s.h.herdr.calls.some(call => call.method === "pane.close")).toBe(false);
  expect(s.h.herdr.calls.some(call => call.method === "agent.rename")).toBe(true);
});

it("a self adopted restart leaves its shell with the exact guarded cleanup note", async () => {
  const s = await restartSetup();
  await s.patch({ sessionId: s.h.sessionId });
  const result = await s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }));
  expect(result.notes.join("\n")).toContain(`close after its agent is gone: herdr_pane close ${s.pane.pane_id} once herdr pane get shows no agent on terminal ${s.pane.terminal_id}`);
  expect(result.row.pane!.openedByMuster).toBe(true);
  if (!("endSession" in result) || !result.endSession) throw Error("missing exit receipt");
  await s.run(finishRestart(s.dir, result.endSession));
  expect(s.h.herdr.panes.has(s.pane.pane_id)).toBe(true);
  expect(s.h.herdr.calls.some(call => call.method === "pane.close" && call.params.pane_id === s.pane.pane_id)).toBe(false);
});

it("rename retries are bounded and leave the proven replacement intact", async () => {
  const s = await restartSetup();
  const handle = s.h.herdr.handle.bind(s.h.herdr);
  let attempts = 0;
  vi.spyOn(s.h.herdr, "handle").mockImplementation((method, params) => {
    if (method === "agent.rename") { attempts++; throw new HerdrApiError({ operation: method, code: "agent_name_taken", message: "name still held" }); }
    return handle(method, params);
  });
  const result = await s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }));
  expect(attempts).toBe(12);
  expect(result.notes.join("\n")).toContain("rename pending: ");
  expect(s.h.herdr.panes.has(result.row.pane!.paneId)).toBe(true);
});

it("an unrelated exec line cannot buy additional fork startup time", async () => {
  const s = await restartSetup();
  s.h.herdr.autoLaunch = false;
  s.h.herdr.paneTail = "exec sh '/tmp/unrelated.sh'";
  let elapsed = 0;
  s.h.sleep = ms => { elapsed += ms; };
  await expect(s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }))).rejects.toThrow("replacement session missing");
  expect(elapsed).toBe(10_000);
  expect(s.h.herdr.panes.has(s.pane.pane_id)).toBe(true);
});

it("a slow fork extends startup on its own launch exec line before Pi prints a banner", async () => {
  const s = await restartSetup();
  const handle = s.h.herdr.handle.bind(s.h.herdr);
  let elapsed = 0;
  let delayed: { file: string; pane: typeof s.pane } | undefined;
  vi.spyOn(s.h.herdr, "handle").mockImplementation((method, params) => {
    const result = handle(method, params);
    if (method === "pane.send_input" && String(params.text).startsWith("exec sh")) {
      const pane = s.h.herdr.panes.get(String(params.pane_id))!;
      delayed = { file: pane.agent_session!.value, pane };
      renameSync(delayed.file, `${delayed.file}.pending`);
      delete pane.agent_session;
      s.h.herdr.paneTail = String(params.text);
    }
    return result;
  });
  s.h.sleep = ms => {
    elapsed += ms;
    if (elapsed >= 22_000 && delayed) {
      renameSync(`${delayed.file}.pending`, delayed.file);
      delayed.pane.agent_session = { source: "pi", agent: "pi", kind: "path", value: delayed.file };
      delayed = undefined;
    }
  };
  const result = await s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }));
  expect(elapsed).toBeGreaterThanOrEqual(22_000);
  expect(result.proof?.state).toBe("proven");
});

it("keeps interrupted lifecycle recovery", async () => {
  const s = await setup("interrupted");
  await runWith(s.h, projectStatus(s.dir, { act: true }));
  expect((await s.saved()).state).toBe("running");
  s.untouched();
});

// Ernestine, 2026-10-12: Joel made an unrelated live Pi (Socrates) the tokenmaxx desk; adopt only took the row's own session or fork parent.
it("adopts an unrelated live session only when named explicitly with a reason, and records it on the row", async () => {
  const s = await setup("interrupted");
  const foreign = "01a0ff19-c75d-74c5-85d6-c269a2c1e18e";
  const file = join(s.h.root, `2026-10-12T00-00-00-000Z_${foreign}.jsonl`);
  writeFileSync(file, JSON.stringify({ type: "session", version: 3, id: foreign, timestamp: "2026-10-12T00:00:00.000Z", cwd: s.dir }) + "\n");
  s.pane.agent_session = { source: "pi", agent: "pi", kind: "path", value: file };
  const adopt = (extra: object) => runWith(s.h, agentLaunch(s.dir, { action: "adopt", name: "worker", pane: s.pane.pane_id, ...extra }));
  await expect(adopt({})).rejects.toThrow("does not match the row or its fork parent");
  await expect(adopt({ session: foreign })).rejects.toThrow("needs a reason");
  await expect(adopt({ session: "01a0ff19-0000-0000-0000-000000000000", reason: "Joel" })).rejects.toThrow(`is not a Pi whose live session is 01a0ff19-0000`);
  expect((await s.saved()).sessionId).toBe(s.row.sessionId);
  const result = await adopt({ session: foreign, reason: "Joel: you are the desk now" });
  const saved = await s.saved();
  expect(saved).toMatchObject({ sessionId: foreign, sessionFile: file, pane: { paneId: s.pane.pane_id, openedByMuster: false } });
  expect(saved.events?.at(-1)).toMatchObject({ type: "ADOPT_FOREIGN", detail: `${s.row.sessionId} -> ${foreign}: Joel: you are the desk now` });
  expect(saved.restore?.argv).toContain(file);
  expect(result.notes.join("\n")).toContain('agent_launch action:"restart" name:"worker"');
  s.untouched();
});

// Rats Nest, 2026-12-04 (3n3ufn2i5pu26): a foreign adopt over a row whose reader journal names another session lost its mail.
it("refuses a foreign adopt before the catalog moves when the row's reader journal names another session", async () => {
  const s = await setup("running");
  await s.patch({ pane: { paneId: s.pane.pane_id, terminalId: s.pane.terminal_id, tabId: s.pane.tab_id, openedByMuster: true } });
  const next = "01a1a9e6-e962-70d5-8a03-3e3106885c8b";
  const file = join(s.h.root, `2026-11-05T00-00-00-000Z_${next}.jsonl`);
  writeFileSync(file, JSON.stringify({ type: "session", version: 3, id: next, timestamp: "2026-11-05T00:00:00.000Z", cwd: s.dir }) + "\n");
  s.pane.agent_session = { source: "pi", agent: "pi", kind: "path", value: file };
  const project = await runWith(s.h, load(s.dir));
  const journals = join(s.h.home, ".local/state/rat-king/pi/reader-journals");
  mkdirSync(journals, { recursive: true });
  writeFileSync(join(journals, `${project.slug}.worker.json`), JSON.stringify({ session: s.row.sessionId }));
  await expect(runWith(s.h, agentLaunch(s.dir, { action: "adopt", name: "worker", pane: s.pane.pane_id, session: next, reason: "x" })))
    .rejects.toThrow(`reader journal belongs to session ${s.row.sessionId}, not ${next}`);
  expect((await s.saved()).sessionId).toBe(s.row.sessionId);
});

// Rats Nest, 2026-12-04 (3n3v5til6bmlw): Magellan's pane closed with its Pi, the row could only become crashed, and crashed took no adopt.
describe("foreign adopt over a crashed row", () => {
  const NEXT = "01a1a9e6-e962-70d5-8a03-3e3106885c8b";
  const crashed = async () => {
    const s = await setup("crashed");
    const file = join(s.h.root, `2026-11-05T00-00-00-000Z_${NEXT}.jsonl`);
    writeFileSync(file, JSON.stringify({ type: "session", version: 3, id: NEXT, timestamp: "2026-11-05T00:00:00.000Z", cwd: s.dir }) + "\n");
    s.pane.agent_session = { source: "pi", agent: "pi", kind: "path", value: file };
    const adopt = (session = NEXT) => runWith(s.h, agentLaunch(s.dir, { action: "adopt", name: "worker", pane: s.pane.pane_id, session, reason: "original-session recovery" }));
    const unchanged = async () => expect(await s.saved()).toMatchObject({ state: "crashed", sessionId: s.row.sessionId, pane: null });
    return { ...s, file, adopt, unchanged };
  };
  // A real process named pi with the row's environment: sh blocked in its builtin read. Not sleep (uutils' multicall
  // sleep exits when invoked as pi) and not node (it renames its main thread).
  const fakePi = async (root: string, env: Record<string, string>) => {
    const bin = join(root, "bin");
    mkdirSync(bin, { recursive: true });
    if (!existsSync(join(bin, "pi"))) symlinkSync("/bin/sh", join(bin, "pi"));
    const child = spawn(join(bin, "pi"), ["-c", "read line"], { env, stdio: ["pipe", "ignore", "ignore"] });
    for (let i = 0; i < 100; i++) {
      try { if (readFileSync(`/proc/${child.pid}/comm`, "utf8").trim() === "pi" && readFileSync(`/proc/${child.pid}/environ`, "utf8").includes("MUSTER_AGENT=")) return child; } catch { /* not yet */ }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    child.kill();
    throw new Error("fake pi never became visible");
  };

  it("binds the new session when the old pane is gone and no Pi carries the row", async () => {
    const s = await crashed();
    await s.adopt();
    const saved = await s.saved();
    expect(saved).toMatchObject({ state: "running", sessionId: NEXT, sessionFile: s.file, pane: { paneId: s.pane.pane_id, terminalId: s.pane.terminal_id, openedByMuster: false } });
    expect(saved.events?.at(-1)).toMatchObject({ type: "ADOPT_FOREIGN", detail: `${s.row.sessionId} -> ${NEXT}: original-session recovery` });
    s.untouched();
  });

  it("refuses while the crashed row's old pane still exists", async () => {
    const s = await crashed();
    const old = s.h.herdr.addPane("w1", "new-tab", s.dir);
    await s.patch({ pane: { paneId: old.pane_id, terminalId: old.terminal_id, tabId: old.tab_id, openedByMuster: true } });
    await expect(s.adopt()).rejects.toThrow(`its pane ${old.pane_id} still exists`);
    expect(await s.saved()).toMatchObject({ state: "crashed", sessionId: s.row.sessionId });
  });

  it("refuses when the pane is not a Pi on the named session", async () => {
    const s = await crashed();
    await expect(s.adopt("01a0ff19-0000-0000-0000-000000000000")).rejects.toThrow("is not a Pi whose live session is");
    await s.unchanged();
  });

  it("refuses when another owner holds the row", async () => {
    const s = await crashed();
    await s.patch({ owner: "someone-else" });
    await expect(s.adopt()).rejects.toThrow();
    expect(await s.saved()).toMatchObject({ state: "crashed", owner: "someone-else", sessionId: s.row.sessionId });
  });

  it.each([
    ["names another session", JSON.stringify({ session: "old-session" }), "belongs to session old-session"],
    ["cannot be read", "{", "cannot be read"],
  ])("refuses when the reader journal %s", async (_label, body, said) => {
    const s = await crashed();
    const project = await runWith(s.h, load(s.dir));
    const journals = join(s.h.home, ".local/state/rat-king/pi/reader-journals");
    mkdirSync(journals, { recursive: true });
    writeFileSync(join(journals, `${project.slug}.worker.json`), body);
    await expect(s.adopt()).rejects.toThrow(said);
    await s.unchanged();
  });

  it.runIf(process.platform === "linux")("refuses while a Pi carrying the row's identity still runs outside the adopted pane", async () => {
    const s = await crashed();
    const prior = await fakePi(s.h.root, { MUSTER_PROJECT: s.dir, MUSTER_AGENT: "worker", HERDR_PANE_ID: "w1:gone" });
    try {
      await expect(s.adopt()).rejects.toThrow("prior Pi is still running outside");
      await s.unchanged();
    } finally { prior.kill(); }
  });

  it.runIf(process.platform === "linux")("accepts when the only Pi carrying the row's identity is the adopted pane's", async () => {
    const s = await crashed();
    const adopted = await fakePi(s.h.root, { MUSTER_PROJECT: s.dir, MUSTER_AGENT: "worker", HERDR_PANE_ID: s.pane.pane_id });
    try {
      await s.adopt();
      expect(await s.saved()).toMatchObject({ state: "running", sessionId: NEXT });
    } finally { adopted.kill(); }
  });
});

it("refuses to adopt a foreign session over a live row from another terminal", async () => {
  const s = await setup("running");
  s.pane.terminal_id = "term_other";
  await expect(runWith(s.h, agentLaunch(s.dir, { action: "adopt", name: "worker", pane: s.pane.pane_id, session: "01a0ff19-c75d-74c5-85d6-c269a2c1e18e", reason: "x" })))
    .rejects.toThrow("adopt a foreign session only over a row that is not live");
  expect((await s.saved()).sessionId).toBe(s.row.sessionId);
});

// fleet desk, 2026-11-07: a remote desk's pane ran a continuation of its recorded session; restart and adopt both refused.
it("adopts a named session over a live row in the row's own terminal", async () => {
  const s = await setup("running");
  // The live row is bound to this pane; its terminal now runs a later continuation of the recorded session.
  await s.patch({ pane: { paneId: s.pane.pane_id, terminalId: s.pane.terminal_id, tabId: s.pane.tab_id, openedByMuster: true } });
  s.h.herdr.calls.length = 0;
  const next = "01a1a9e6-e962-70d5-8a03-3e3106885c8b";
  const file = join(s.h.root, `2026-11-05T00-00-00-000Z_${next}.jsonl`);
  writeFileSync(file, JSON.stringify({ type: "session", version: 3, id: next, timestamp: "2026-11-05T00:00:00.000Z", cwd: s.dir }) + "\n");
  s.pane.agent_session = { source: "pi", agent: "pi", kind: "path", value: file };
  await runWith(s.h, agentLaunch(s.dir, { action: "adopt", name: "worker", pane: s.pane.pane_id, session: next, reason: "continuation in its own pane" }));
  const saved = await s.saved();
  expect(saved).toMatchObject({ sessionId: next, sessionFile: file });
  expect(saved.events?.at(-1)).toMatchObject({ type: "ADOPT_FOREIGN" });
  s.untouched();
});

it("refuses to adopt a named session over a launching row even in its own terminal", async () => {
  const s = await setup("launching");
  await s.patch({ pane: { paneId: s.pane.pane_id, terminalId: s.pane.terminal_id, tabId: s.pane.tab_id, openedByMuster: true } });
  await expect(runWith(s.h, agentLaunch(s.dir, { action: "adopt", name: "worker", pane: s.pane.pane_id, session: "01a1a9e6-e962-70d5-8a03-3e3106885c8b", reason: "x" })))
    .rejects.toThrow("adopt a foreign session only over a row that is not live");
  expect((await s.saved()).sessionId).toBe(s.row.sessionId);
});

// drovr, 2026-10-12: agent_close on a landed row killed Quartermaster's armed release watch with the pane.
describe("agent_close and armed pi-until watches", () => {
  const started = (id: string, label: string) => JSON.stringify({ type: "custom", customType: "pi-until-started", id: `e-${id}`, parentId: null, timestamp: "2026-10-12T16:00:00.000Z",
    data: { receipt: { id, label, kind: "until", intervalMs: 30_000, expiresAt: "2099-01-01T00:00:00.000Z" }, snapshot: { quickRef: "r1073 window" } } });
  it("refuses while a watch is armed, names it, and closes nothing", async () => {
    const s = await setup("landed");
    appendFileSync(s.row.sessionFile!, started("w1073", "r1073 gated-plan window 16:31") + "\n");
    await expect(runWith(s.h, agentClose(s.dir, { name: "worker" }))).rejects.toThrow('worker has 1 pi-until watch(es) armed: w1073 "r1073 gated-plan window 16:31"');
    expect((await s.saved()).state).toBe("landed");
    s.untouched();
  });
  it("closes once the watch has finished in pi-until telemetry", async () => {
    const s = await setup("landed");
    appendFileSync(s.row.sessionFile!, started("w1073", "r1073") + "\n");
    const telemetry = join(s.h.home, ".pi/agent/pi-until/events.jsonl");
    mkdirSync(dirname(telemetry), { recursive: true });
    writeFileSync(telemetry, JSON.stringify({ event: "finished", id: "w1073", status: "succeeded" }) + "\n");
    expect((await runWith(s.h, agentClose(s.dir, { name: "worker" }))).row.state).toBe("closed");
  });
  it("closes over an armed watch only with dropWatches", async () => {
    const s = await setup("landed");
    appendFileSync(s.row.sessionFile!, started("w1073", "r1073") + "\n");
    expect((await runWith(s.h, agentClose(s.dir, { name: "worker", dropWatches: true }))).row.state).toBe("closed");
  });
  it("does not check a row whose Pi is gone", async () => {
    const s = await setup("interrupted");
    appendFileSync(s.row.sessionFile!, started("w1073", "r1073") + "\n");
    expect((await runWith(s.h, agentClose(s.dir, { name: "worker" }))).row.state).toBe("closed");
  });
});

// MacLeod, 2026-12-23: Dream reads a row's history to decide which sessions hold Joel's words, and these moves left no trace.
describe("a row that changes session without a restart records it", () => {
  const OTHER = "01a0ff19-c75d-74c5-85d6-c269a2c1e18e";
  const journal = (s: Awaited<ReturnType<typeof setup>>, extra: object = {}) => {
    const file = join(s.h.root, `2026-12-23T00-00-00-000Z_${OTHER}.jsonl`);
    writeFileSync(file, JSON.stringify({ type: "session", version: 3, id: OTHER, timestamp: "2026-12-23T00:00:00.000Z", cwd: s.dir, ...extra }) + "\n");
    s.pane.agent_session = { source: "pi", agent: "pi", kind: "path", value: file };
    return file;
  };
  const moves = (row: AgentRow) => (row.events ?? []).filter(event => event.type === "SESSION_REBOUND");

  it("when a status pass finds another session in the row's own pane", async () => {
    const s = await setup("running");
    await runWith(s.h, projectStatus(s.dir, { act: true }));
    expect(moves(await s.saved())).toEqual([]);
    await s.patch({ events: [{ type: "RESTARTED", at: "2026-12-22T00:00:00.000Z", detail: `older -> ${s.row.sessionId} onto abc` }] });
    const file = journal(s);
    await runWith(s.h, projectStatus(s.dir, { act: false }));
    expect((await s.saved()).sessionId).toBe(s.row.sessionId);
    await runWith(s.h, projectStatus(s.dir, { act: true }));
    await runWith(s.h, projectStatus(s.dir, { act: true }));
    const saved = await s.saved();
    expect(saved).toMatchObject({ sessionId: OTHER, sessionFile: file });
    expect(saved.events?.map(event => event.type)).toEqual(["RESTARTED", "SESSION_REBOUND"]);
    expect(moves(saved)[0]!.detail).toBe(`${s.row.sessionId} -> ${OTHER}: a status pass found this session in the row's pane ${s.pane.pane_id}`);
    s.untouched();
  });

  it("when a pass re-adopts a fork of the row's own session", async () => {
    const s = await setup("interrupted");
    journal(s, { parentSession: s.row.sessionFile });
    await runWith(s.h, projectStatus(s.dir, { act: true }));
    const saved = await s.saved();
    expect(saved.sessionId).toBe(OTHER);
    expect(moves(saved).map(event => event.detail)).toEqual([`${s.row.sessionId} -> ${OTHER}: adopted a fork of the row's own session in pane ${s.pane.pane_id}`]);
  });

  it("but not when the pane moves and the session stays", async () => {
    const s = await setup("interrupted");
    await runWith(s.h, projectStatus(s.dir, { act: true }));
    const saved = await s.saved();
    expect(saved).toMatchObject({ state: "running", sessionId: s.row.sessionId });
    expect(moves(saved)).toEqual([]);
  });
});
