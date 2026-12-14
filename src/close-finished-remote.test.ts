import { readFileSync, readdirSync, statSync, utimesSync, writeFileSync, appendFileSync, mkdirSync } from "node:fs";
import type { Dirent } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { decodeMachines, type MachineConfig } from "./domain.ts";
import { Comms, Herdr, MusterEnv, Proc, liveProc, noEmitPaneClose, type EnvShape, type ProcShape } from "./runtime.ts";
import { FINISHED_WORKER_IDLE_MS, agentLaunchForeground, finishedWorkerCandidateHold, laneOpen, packetLand, packetReport, packetVerify, projectOpen, projectStatus } from "./ops.ts";
import { FakeHerdr, forkHarness, harness, makeRepo, sh, type Harness } from "./test-support.ts";
import { load, mutate } from "./store.ts";

// Clone-lifecycle brief, 2026-12-14 (Joel: "i don't know why we need that any sitting around"): pennywise held 31
// rubicon-fitness clones because the owner pass closed only local rows. A remote row now closes on the same guards,
// read on its own host. The fake ssh runs each remote script locally, as in remote.test.ts.
const config = (patch: Partial<MachineConfig> = {}): MachineConfig => decodeMachines({ remote: { herdr: "remote", ssh: "remote", paths: {}, musterExtension: "/remote/muster", workerWorktree: "/remote/worker-worktree.sh", env: { CUDA_VISIBLE_DEVICES: "", MUSTER_FLEET_COMPUTE: "off" }, wrap: [], ...patch } }).remote!;
beforeEach(() => { vi.stubEnv("MUSTER_FLEET_COMPUTE", "off"); vi.stubEnv("MUSTER_MACHINE", ""); vi.stubEnv("MUSTER_PROJECT", ""); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

type Fork = { h: Harness; dir: string; remote: FakeHerdr };
function setup(fork?: Fork) {
  const h = fork?.h ?? harness();
  const remote = fork?.remote ?? new FakeHerdr(h.home);
  const base = h.proc;
  /** When set, every ssh call fails as an unreachable host would. */
  let down = false;
  const proc: ProcShape = { run: (command, args, options) => {
    if (command === "ssh") {
      if (down) return Effect.succeed({ code: 255, stdout: "", stderr: "ssh: connect to host remote port 22: Connection refused" });
      const script = args.at(-1)!;
      if (script.includes("muster-prerequisites")) return Effect.succeed({ code: 0, stdout: "", stderr: "" });
      return liveProc.run("sh", ["-c", script], { cwd: h.home, timeoutMs: options.timeoutMs, ...(options.input === undefined ? {} : { input: options.input }) });
    }
    if (command === "git" && args.includes("fetch")) return base.run(command, args.map(arg => arg.startsWith("ssh://remote/") ? `file:///${arg.slice("ssh://remote/".length)}` : arg), options);
    return base.run(command, args, options);
  } };
  const machines: unknown = { remote: config({ workerWorktree: h.workerWorktree, env: { CUDA_VISIBLE_DEVICES: "", MUSTER_FLEET_COMPUTE: "off", HOME: h.home }, wrap: ["/wrapper", "--name", "{name}", "--"] }) };
  const env: EnvShape = { home: h.home, now: () => h.now, sessionId: h.sessionId, paneId: undefined, musterRoot: "/muster", workerWorktree: h.workerWorktree,
    createId: () => "remote-id", sleep: ms => Effect.sync(() => { h.now = new Date(h.now.getTime() + ms); }), emitPaneClose: noEmitPaneClose,
    get machines() { return machines; }, remoteHerdr: () => Effect.succeed(remote.client()) };
  const run = <A, E>(effect: Effect.Effect<A, E, Herdr | MusterEnv | Proc | Comms>) => Effect.runPromise(effect.pipe(Effect.provideService(MusterEnv, env), Effect.provideService(Proc, proc), Effect.provide(h.layer)));
  const dir = fork?.dir ?? makeRepo(join(h.root, "source"));
  return { h, remote, dir, env, run, setDown: (value: boolean) => { down = value; } };
}

let template: Promise<{ s: ReturnType<typeof setup> }> | undefined;
const buildTemplate = () => template ??= (async () => {
  const s = setup();
  await s.run(projectOpen({ dir: s.dir, slug: "probe", outcome: "remote lanes", reviewTrigger: "weekly", nextAction: "launch", criticalPath: [], space: "w1", sidebar: false, ephemeral: true, cadenceMinutes: 15, musterExtension: s.dir, deskExtension: null }));
  await s.run(laneOpen(s.dir, { slug: "work", label: "remote work", goal: "packet", repo: s.dir }));
  await s.run(agentLaunchForeground(s.dir, { action: "launch", machine: "remote", name: "remote-w", role: "worker", lane: "work", label: "remote worker", clone: true, noSkills: true }));
  return { s };
})();
beforeAll(async () => { vi.stubEnv("MUSTER_FLEET_COMPUTE", "off"); vi.stubEnv("MUSTER_MACHINE", ""); await buildTemplate(); vi.unstubAllEnvs(); });

/** A copy of the launched remote worker, with its packet reported, verified and landed. */
async function landedRemote({ land = true } = {}) {
  const { s: t } = await buildTemplate();
  const { h, dir, relocate } = forkHarness(t.h, t.dir);
  const walk = (path: string) => {
    for (const entry of readdirSync(path, { withFileTypes: true }) as Dirent[]) {
      const full = join(path, entry.name);
      if (entry.isDirectory()) { if (entry.name !== "objects") walk(full); continue; }
      if (!entry.isFile() || statSync(full).size > 1_000_000) continue;
      const text = readFileSync(full, "utf8");
      if (text.includes(t.h.root)) writeFileSync(full, relocate(text));
    }
  };
  walk(h.root);
  const remote = new FakeHerdr(h.home);
  for (const [id, pane] of t.remote.panes) remote.panes.set(id, { ...pane, cwd: relocate(pane.cwd), ...(pane.agent_session ? { agent_session: { ...pane.agent_session, value: relocate(pane.agent_session.value) } } : {}) });
  for (const [id, tab] of t.remote.tabs) remote.tabs.set(id, { ...tab });
  for (const [id, workspace] of t.remote.workspaces) remote.workspaces.set(id, { ...workspace });
  remote.seq = t.remote.seq; h.herdr.seq = t.h.herdr.seq;
  const s = setup({ h, dir, remote });
  const row = (await s.run(load(dir))).agents.find(agent => agent.name === "remote-w")!;
  if (land) {
    writeFileSync(join(row.cwd, "work.txt"), "packet\n"); sh(row.cwd, "add", "work.txt"); sh(row.cwd, "commit", "-qm", "work");
    const commit = sh(row.cwd, "rev-parse", "HEAD").trim();
    vi.stubEnv("MUSTER_MACHINE", "remote"); vi.stubEnv("MUSTER_REMOTE_ROW", JSON.stringify(row)); vi.stubEnv("MUSTER_PROJECT_SLUG", "probe");
    await s.run(packetReport({ dir: "/not-on-remote", agent: row.name, owner: row.owner, cwd: row.cwd, commit, summary: "remote work", checks: [] }).pipe(Effect.provideService(MusterEnv, { ...s.env, sessionId: row.sessionId, home: join(h.root, "remote-home") })));
    vi.stubEnv("MUSTER_MACHINE", ""); vi.stubEnv("MUSTER_REMOTE_ROW", ""); vi.stubEnv("MUSTER_PROJECT_SLUG", "");
    await s.run(packetVerify(dir, commit));
    await s.run(packetLand(dir, { id: commit, outcome: "committed" }));
  }
  const pane = () => [...remote.panes.values()].find(candidate => candidate.terminal_id === row.pane!.terminalId)!;
  const idle = (ms = FINISHED_WORKER_IDLE_MS + 60_000) => { const at = new Date(h.now.getTime() - ms); utimesSync(row.sessionFile!, at, at); };
  const status = (act = true) => s.run(projectStatus(dir, { act }));
  const current = async () => (await s.run(load(dir))).agents.find(agent => agent.name === row.name)!;
  const text = (result: Awaited<ReturnType<typeof status>>) => [result.board, ...result.notes].join("\n");
  return { s, h, dir, row, pane, idle, status, current, text };
}

describe("owner pass closes finished remote workers", () => {
  it("closes a landed, idle remote worker on an act pass after a preview that changes nothing", async () => {
    const f = await landedRemote();
    expect((await f.current()).state).toBe("landed");
    f.pane().agent_status = "idle"; f.idle();
    const preview = await f.status(false);
    expect(f.text(preview)).toContain("would close finished worker remote-w on remote");
    expect((await f.current()).state).toBe("landed");
    const result = await f.status();
    expect(f.text(result)).toContain("closed finished worker remote-w on remote");
    const row = await f.current();
    expect(row.state).toBe("closed");
    expect(row.restore?.argv.length).toBeGreaterThan(0);
  });

  it("leaves a remote worker whose journal was active under the limit, without an alarm", async () => {
    const f = await landedRemote();
    f.pane().agent_status = "idle"; f.idle(60_000);
    const result = await f.status();
    expect((await f.current()).state).toBe("landed");
    expect(f.text(result)).not.toMatch(/auto-close refused|closed finished worker/);
  });

  it("leaves a remote worker whose pane on its host is working", async () => {
    const f = await landedRemote();
    f.pane().agent_status = "working"; f.idle();
    const result = await f.status();
    expect((await f.current()).state).toBe("landed");
    expect(f.text(result)).not.toMatch(/auto-close refused|closed finished worker/);
  });

  it("refuses once when the remote journal has a tool call with no result", async () => {
    const f = await landedRemote();
    f.pane().agent_status = "idle";
    appendFileSync(f.row.sessionFile!, `${JSON.stringify({ type: "message", id: "x1", parentId: null, timestamp: f.h.now.toISOString(), message: { role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "bash", arguments: {} }] } })}\n`);
    f.idle();
    const first = await f.status();
    expect(f.text(first)).toContain("auto-close refused: remote-w is a finished worker but stays open: its journal has a tool call with no result");
    f.idle();
    expect(f.text(await f.status())).not.toContain("auto-close refused");
    expect((await f.current()).state).toBe("landed");
  });

  it("refuses once when Muster did not open the remote pane", async () => {
    const f = await landedRemote();
    f.pane().agent_status = "idle"; f.idle();
    await f.s.run(mutate(f.dir, project => Effect.succeed([{ ...project, agents: project.agents.map(agent => agent.name === "remote-w" ? { ...agent, pane: { ...agent.pane!, openedByMuster: false } } : agent) }, null] as const)));
    expect(f.text(await f.status())).toContain("its pane was not opened by Muster");
    f.idle();
    expect(f.text(await f.status())).not.toContain("auto-close refused");
    expect((await f.current()).state).toBe("landed");
  });

  it("holds the row with one alarm when its host gives no evidence, and does not repeat a new error text of the same kind", async () => {
    const f = await landedRemote();
    f.pane().agent_status = "idle"; f.idle();
    f.s.setDown(true);
    const first = await f.status();
    expect(f.text(first)).toContain("auto-close refused: remote-w is a finished worker but stays open: no remote evidence from remote");
    expect((await f.current()).state).toBe("landed");
    f.h.now = new Date(f.h.now.getTime() + 15 * 60_000);
    expect(f.text(await f.status())).not.toContain("auto-close refused");
    f.s.setDown(false); f.idle();
    expect(f.text(await f.status())).toContain("closed finished worker remote-w on remote");
  });

  it("keeps a remote clone with no harvest proof and says why once", async () => {
    const f = await landedRemote();
    f.pane().agent_status = "idle"; f.idle();
    mkdirSync(join(f.row.cwd, "notes"), { recursive: true });
    writeFileSync(join(f.row.cwd, "notes/unharvested.md"), "work nobody landed\n");
    const result = await f.status();
    expect(f.text(result)).toContain("clone has no harvest proof");
    expect((await f.current()).state).toBe("landed");
    expect(readFileSync(join(f.row.cwd, "notes/unharvested.md"), "utf8")).toBe("work nobody landed\n");
  });

  it("never touches a remote row another session owns, or one that has not landed", async () => {
    const f = await landedRemote();
    f.pane().agent_status = "idle"; f.idle();
    await f.s.run(mutate(f.dir, project => Effect.succeed([{ ...project, agents: project.agents.map(agent => ({ ...agent, owner: "other-session" })) }, null] as const)));
    expect(f.text(await f.status())).not.toMatch(/auto-close refused|closed finished worker/);
    const g = await landedRemote({ land: false });
    g.pane().agent_status = "idle"; g.idle();
    expect(g.text(await g.status())).not.toMatch(/auto-close refused|closed finished worker/);
    expect((await g.current()).state).not.toBe("closed");
  });
});

describe("finishedWorkerCandidateHold", () => {
  it("no longer refuses a remote row for being remote, and keeps the launch and packet guards", async () => {
    const f = await landedRemote();
    const project = await f.s.run(load(f.dir));
    const row = project.agents.find(agent => agent.name === "remote-w")!;
    expect(row.machine).toBe("remote");
    expect(finishedWorkerCandidateHold(project, row, f.h.sessionId, false)).toBeNull();
    expect(finishedWorkerCandidateHold(project, row, f.h.sessionId, true)).toBe("launch in flight");
    const open = { ...project, packets: project.packets.map(packet => ({ ...packet, state: "verified" as const })) };
    expect(finishedWorkerCandidateHold(open, row, f.h.sessionId, false)).toBe("open packet");
    expect(finishedWorkerCandidateHold(project, row, "someone-else", false)).toBe("owned by another session");
  });
});
