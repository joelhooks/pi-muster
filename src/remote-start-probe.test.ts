import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentLaunchForeground as agentLaunch, freshSessionFile, laneOpen, projectOpen } from "./ops.ts";
import { load, mutate } from "./store.ts";
import { sessionDirFor } from "./argv.ts";
import { FakeHerdr, harness, makeRepo, runWith } from "./test-support.ts";
import { MusterEnv, Proc, type EnvShape, type ProcShape } from "./runtime.ts";
import { snapshotRestartSession } from "./herdr.ts";

// fleet desk, 2026-11-30: on pennywise a restart's replacement Pi started (its session file and pi-until entries were on
// disk 10 s in), but Herdr had not registered it and the pane showed the forked history, not Pi's start line. Muster read
// only Herdr and local files, called the replacement missing and closed its pane at 11 s. Remote restore failed the
// same way: its session file predates the start, so the remote probe never counted it.
beforeEach(() => { vi.stubEnv("MUSTER_FLEET_COMPUTE", "off"); vi.stubEnv("MUSTER_PROJECT", ""); vi.stubEnv("MUSTER_MACHINE", ""); });
const standIns: ChildProcess[] = [];
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); for (const child of standIns.splice(0)) child.kill("SIGKILL"); });

/** A real process shaped like the remote's Pi: titled "pi" (its argv overwritten) and carrying the launcher's MUSTER_START. */
function standIn(script: string) {
  const nonce = /export MUSTER_START='([^']+)'/.exec(script)?.[1];
  if (!nonce) throw new Error("launcher sets no MUSTER_START");
  const child = spawn(process.execPath, ["-e", "process.title = 'pi'; setTimeout(() => {}, 60000)"], { stdio: "ignore", env: { ...process.env, MUSTER_START: nonce } });
  standIns.push(child);
  // The title lands when the child's script runs; wait for it so the probe never races the stand-in.
  const deadline = Date.now() + 5_000;
  while (readComm(child.pid!) !== "pi") {
    if (Date.now() > deadline) throw new Error("stand-in never took the pi title");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  return child;
}
const readComm = (pid: number) => { try { return readFileSync(`/proc/${pid}/comm`, "utf8").trim(); } catch { return null; } };

const FORKED_HISTORY = "assistant: landed the earlier packet\nuser: carry on\nassistant: checking the gate";
type ProbeRequest = { dirs: string[]; id: string; nonce: string; log: string };

/**
 * remoteLoad: the remote reports this load, and no test seam fixes the budget, so it is chosen as in production.
 * shellHome: after the first launch the machine config drops HOME, so restart must ask the remote shell, which answers this.
 */
async function setup(options: { remoteLoad?: { load: number; cpus: number }; shellHome?: (home: string) => string } = {}) {
  const h = harness();
  const dir = makeRepo(join(h.root, "repo"));
  await runWith(h, projectOpen({ dir, slug: "probe", outcome: "remote start", reviewTrigger: "weekly", nextAction: "test", criticalPath: [], space: "w1", sidebar: false, ephemeral: true }));
  await runWith(h, laneOpen(dir, { slug: "work", label: "work", goal: "restart" }));
  const host = new FakeHerdr(h.home);
  const probes: ProbeRequest[] = [];
  const homeLookups: string[] = [];
  const proc: ProcShape = { run: (command, args, runOptions) => {
    if (command === "sh" && args[1] === "command -v muster-heavy") return Effect.succeed({ code: 1, stdout: "", stderr: "" });
    if (command === "ssh") {
      const script = args.at(-1) ?? "";
      if (script.includes("snapshotRestartSession")) return Effect.sync(() => {
        const quoted = [...script.matchAll(/'([^']*)'/g)].map(match => match[1]!);
        const at = quoted.map(arg => arg.endsWith(".jsonl")).lastIndexOf(true);
        snapshotRestartSession(quoted[at - 1]!, quoted[at]!, quoted[at + 1] || undefined);
        return { code: 0, stdout: "", stderr: "" };
      });
      if (script.includes("'muster-prerequisites'") || script.includes(" 'test'") || script.includes(" 'pi'")) return Effect.succeed({ code: 0, stdout: "", stderr: "" });
      if (options.shellHome !== undefined && script.includes(`'printf %s "$HOME"'`)) {
        homeLookups.push(script);
        return Effect.succeed({ code: 0, stdout: options.shellHome(h.home), stderr: "" });
      }
      if (script.includes("muster start probe")) {
        const encoded = [...script.matchAll(/'([A-Za-z0-9+/=]{16,})'/g)].at(-1)?.[1];
        if (encoded) probes.push(JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) as ProbeRequest);
      }
      const ran = h.proc.run("sh", ["-c", script], { ...runOptions, cwd: dir });
      const remoteLoad = options.remoteLoad;
      return remoteLoad && script.includes("muster start probe")
        ? ran.pipe(Effect.map(out => ({ ...out, stdout: JSON.stringify({ ...JSON.parse(out.stdout), ...remoteLoad }) })))
        : ran;
    }
    if (command === "pi") return Effect.succeed({ code: 0, stdout: "", stderr: "" });
    return h.proc.run(command, args, runOptions);
  } };
  let ids = 0;
  const machineEnv: Record<string, string> = { MUSTER_FLEET_COMPUTE: "off", HOME: h.home };
  const env: EnvShape = { home: h.home, now: () => h.now, sessionId: h.sessionId, paneId: undefined, musterRoot: dir, workerWorktree: h.workerWorktree,
    createId: () => `receipt-${++ids}`, sleep: ms => Effect.sync(() => h.sleep(ms)), emitPaneClose: h.emitPaneClose, ...(options.remoteLoad ? {} : { startupLoad: () => ({ load: 0, cpus: 8 }) }),
    machines: { remote: { comms: { config: "/private/network.json" }, herdr: "remote", ssh: "remote", paths: { [dir]: dir }, musterExtension: dir, workerWorktree: h.workerWorktree, env: machineEnv, wrap: [] } },
    remoteHerdr: () => Effect.succeed(host.client()),
  };
  const run = <A, E>(effect: Effect.Effect<A, E, MusterEnv | Proc | import("./runtime.ts").Herdr | import("./runtime.ts").Comms>) =>
    runWith(h, effect.pipe(Effect.provideService(MusterEnv, { ...env, sessionId: h.sessionId }), Effect.provideService(Proc, proc)));
  const launch = await run(agentLaunch(dir, { action: "launch", machine: "remote", name: "worker", role: "worker", lane: "work", label: "worker", cwd: dir, noSkills: true, prompt: "Initial work." }));
  if (options.shellHome !== undefined) delete machineEnv.HOME;
  return { h, dir, host, run, launch, probes, homeLookups };
}
type Setup = Awaited<ReturnType<typeof setup>>;

/**
 * The next launch's Pi starts, but Herdr learns of it only after registerMs and its journal lands after journalMs.
 * process: false starts no Pi-shaped process; dieMs kills it then, as a Pi that exits during the extended wait.
 */
function slowRegistration(s: Setup, options: { registerMs: number; journalMs?: number; process?: boolean; dieMs?: number }) {
  const original = s.host.handle.bind(s.host);
  let started: { paneId: string; agent: string | undefined; session: unknown; pi: ChildProcess | null } | null = null;
  let elapsed = 0;
  let closed: string | null = null;
  s.host.paneTail = FORKED_HISTORY;
  if (options.journalMs !== undefined) s.host.lazyJournal = true;
  s.host.handle = (method, params) => {
    if (method === "pane.close" && started && String(params.pane_id) === started.paneId) closed = started.paneId;
    const result = original(method, params);
    if (method === "pane.send_input" && String(params.text).startsWith("exec sh ") && !started) {
      const pane = s.host.panes.get(String(params.pane_id))!;
      started = { paneId: pane.pane_id, agent: pane.agent, session: pane.agent_session, pi: options.process === false ? null : standIn(s.host.launcherScripts.at(-1)!) };
      delete pane.agent;
      delete pane.agent_session;
    }
    return result;
  };
  s.h.sleep = ms => {
    s.h.now = new Date(s.h.now.getTime() + ms);
    if (!started) return;
    elapsed += ms;
    if (options.dieMs !== undefined && elapsed >= options.dieMs && started.pi?.exitCode === null) started.pi.kill("SIGKILL");
    if (options.journalMs !== undefined && elapsed >= options.journalMs) s.host.flushJournals();
    const pane = s.host.panes.get(started.paneId);
    if (pane && elapsed >= options.registerMs && !pane.agent_session) {
      pane.agent = started.agent;
      pane.agent_session = started.session as typeof pane.agent_session;
    }
  };
  return { closed: () => closed, elapsed: () => elapsed, paneId: () => started?.paneId ?? null };
}

/** The old agent is untouched: its pane is still open and still proves its own session, and the catalog still points at it. */
async function expectOldAgentUntouched(s: Setup) {
  const old = s.launch.row;
  const pane = s.host.panes.get(old.pane!.paneId);
  expect(pane).toBeDefined();
  expect(pane!.terminal_id).toBe(old.pane!.terminalId);
  expect(pane!.agent_session?.value).toBe(old.sessionFile);
  const row = (await s.run(load(s.dir))).agents.find(agent => agent.name === old.name)!;
  expect(row.sessionId).toBe(old.sessionId);
  expect(row.pane?.paneId).toBe(old.pane!.paneId);
}

const interrupted = (s: Setup) => {
  const pane = s.host.panes.get(s.launch.row.pane!.paneId)!;
  delete pane.agent;
  delete pane.agent_session;
  return s.run(mutate(s.dir, p => Effect.succeed([{ ...p, agents: p.agents.map(row => ({ ...row, state: "interrupted" as const })) }, undefined] as const)));
};

describe.skipIf(!existsSync("/proc/self/environ"))("remote start evidence", () => {
  it("restart binds a replacement Herdr registers only after 15 s while the pane shows forked history", async () => {
    const s = await setup();
    const slow = slowRegistration(s, { registerMs: 15_000 });
    const result = await s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }));
    expect(result.row.sessionId).not.toBe(s.launch.row.sessionId);
    expect(result.row.sessionFile).toContain(result.row.sessionId);
    expect(result.row.state).toBe("running");
    expect(slow.closed()).toBeNull();
    expect(slow.elapsed()).toBeGreaterThanOrEqual(10_000);
  });

  it("restart binds the replacement from its session file on the remote when Herdr never registers it", async () => {
    const s = await setup();
    slowRegistration(s, { registerMs: Number.POSITIVE_INFINITY, journalMs: 12_000 });
    const result = await s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }));
    expect(result.row.sessionFile).toContain(`_${result.row.sessionId}.jsonl`);
    expect(result.row.state).toBe("running");
  });

  it("budgets a remote restart by the remote host's load, not the owner's", async () => {
    // The owner's host is idle enough for the 10 s floor; the remote reports load 64 on 8 cpus, a 60 s budget.
    const s = await setup({ remoteLoad: { load: 64, cpus: 8 } });
    // No process or journal evidence: only the budget can wait for Herdr.
    const slow = slowRegistration(s, { registerMs: 30_000, journalMs: 30_000, process: false });
    const result = await s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }));
    expect(result.row.sessionId).not.toBe(s.launch.row.sessionId);
    expect(slow.elapsed()).toBeGreaterThanOrEqual(30_000);
  });

  it("restart fails before rebind, closes only the new pane and leaves the old agent running when no replacement starts", async () => {
    const s = await setup();
    const slow = slowRegistration(s, { registerMs: Number.POSITIVE_INFINITY, journalMs: Number.POSITIVE_INFINITY, process: false });
    await expect(s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }))).rejects.toThrow("restart failed before rebind: discovery timeout: replacement session missing; old agent untouched");
    expect(slow.closed()).toBe(slow.paneId());
    expect(s.host.panes.has(slow.paneId()!)).toBe(false);
    await expectOldAgentUntouched(s);
  });

  it("restart fails cleanly when the replacement starts and then dies during the extended wait", async () => {
    const s = await setup();
    // The live Pi buys time past the 10 s budget; it dies at 12 s with no journal, so the 20 s probe finds nothing.
    const slow = slowRegistration(s, { registerMs: Number.POSITIVE_INFINITY, journalMs: Number.POSITIVE_INFINITY, dieMs: 12_000 });
    await expect(s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }))).rejects.toThrow("restart failed before rebind: discovery timeout: replacement session missing; old agent untouched");
    expect(slow.elapsed()).toBeGreaterThanOrEqual(20_000);
    expect(slow.elapsed()).toBeLessThan(120_000);
    expect(slow.closed()).toBe(slow.paneId());
    await expectOldAgentUntouched(s);
  });

  it("asks the remote shell for HOME when the machine config sets none, and reads sessions there", async () => {
    const s = await setup({ shellHome: home => home });
    slowRegistration(s, { registerMs: Number.POSITIVE_INFINITY, journalMs: 12_000 });
    const result = await s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }));
    expect(s.homeLookups).toHaveLength(1);
    const probe = s.probes.at(-1)!;
    expect(probe.id).toBe(result.row.sessionId);
    expect(probe.dirs[0]).toBe(sessionDirFor(s.launch.row.cwd, s.h.home));
    expect(result.row.state).toBe("running");
  });

  it("refuses a restart when the remote HOME is not absolute, before opening a pane", async () => {
    const s = await setup({ shellHome: () => "relative/home" });
    const panes = s.host.panes.size;
    await expect(s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }))).rejects.toThrow("machine remote: remote HOME is not absolute");
    expect(s.homeLookups).toHaveLength(1);
    expect(s.host.panes.size).toBe(panes);
    expect(s.host.launcherScripts).toHaveLength(1);
  });

  // muster/desk, ef79076 review: the probe reads dirname of the old journal, so a row without one must refuse first.
  it.each(["running", "closed"] as const)("refuses a remote restart of a %s row with no session file before any probe or pane", async state => {
    const s = await setup();
    await s.run(mutate(s.dir, p => Effect.succeed([{ ...p, agents: p.agents.map(row => ({ ...row, state, sessionFile: null })) }, undefined] as const)));
    const panes = s.host.panes.size;
    const probes = s.probes.length;
    await expect(s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }))).rejects.toThrow("machine remote: InputError: restart needs a live pane and current session file");
    expect(s.host.panes.size).toBe(panes);
    expect(s.probes).toHaveLength(probes);
    expect(s.host.launcherScripts).toHaveLength(1);
  });

  it("restore binds a resumed session Herdr registers only after 15 s", async () => {
    const s = await setup();
    await interrupted(s);
    slowRegistration(s, { registerMs: 15_000 });
    const result = await s.run(agentLaunch(s.dir, { action: "restore", name: "worker", noSkills: true }));
    expect(result.row.sessionId).toBe(s.launch.row.sessionId);
    expect(result.row.sessionFile).toBe(s.launch.row.sessionFile);
    expect(result.row.state).toBe("running");
  });

  it("restore binds on journal growth alone when Herdr never registers the resumed Pi", async () => {
    const s = await setup();
    await interrupted(s);
    const bytes = readFileSync(s.launch.row.sessionFile!).length;
    // No Pi-shaped process and no Herdr registration: only the resumed Pi's append to its own journal is evidence.
    slowRegistration(s, { registerMs: Number.POSITIVE_INFINITY, process: false });
    const result = await s.run(agentLaunch(s.dir, { action: "restore", name: "worker", noSkills: true, prompt: "Resume where you left off." }));
    expect(readFileSync(s.launch.row.sessionFile!).length).toBeGreaterThan(bytes);
    expect(result.row.sessionFile).toBe(s.launch.row.sessionFile);
    expect(result.row.state).toBe("running");
  });
});

describe("freshSessionFile", () => {
  const file = (path: string, size: number, mtimeMs: number) => ({ path, size, mtimeMs });
  it("never lets an unchanged duplicate that sorts later hide the file this start grew", () => {
    const before = [file("/a/2026-01-01_x.jsonl", 10, 1), file("/b/2026-12-31_x.jsonl", 50, 1)];
    const now = [file("/a/2026-01-01_x.jsonl", 40, 5), file("/b/2026-12-31_x.jsonl", 50, 1)];
    expect(freshSessionFile(before, now)).toBe("/a/2026-01-01_x.jsonl");
  });
  it("takes a file absent from the baseline", () => {
    expect(freshSessionFile([file("/a/old_x.jsonl", 10, 1)], [file("/a/old_x.jsonl", 10, 1), file("/a/new_x.jsonl", 1, 2)])).toBe("/a/new_x.jsonl");
  });
  it("takes the newest mtime when several grew", () => {
    expect(freshSessionFile([], [file("/a/1_x.jsonl", 5, 9), file("/b/2_x.jsonl", 5, 3)])).toBe("/a/1_x.jsonl");
  });
  it("finds nothing when no file is new or grew", () => {
    expect(freshSessionFile([file("/a/1_x.jsonl", 5, 1)], [file("/a/1_x.jsonl", 5, 7)])).toBeNull();
  });
});
