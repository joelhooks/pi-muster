import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentLaunchForeground as agentLaunch, laneOpen, projectOpen } from "./ops.ts";
import { load, mutate } from "./store.ts";
import { FakeHerdr, harness, makeRepo, runWith } from "./test-support.ts";
import { MusterEnv, Proc, type EnvShape, type ProcShape } from "./runtime.ts";
import { snapshotRestartSession } from "./herdr.ts";

// fleet desk, 2026-11-30: on pennywise a restart's replacement Pi started (its session file and pi-until entries were on
// disk 10 s in), but Herdr had not registered it and the pane showed the forked history, not Pi's start line. Muster read
// only Herdr and local files, called the replacement missing and closed its pane at 11 s. Remote restore failed the
// same way: its session file predates the start, so the remote probe never counted it.
beforeEach(() => { vi.stubEnv("MUSTER_FLEET_COMPUTE", "off"); vi.stubEnv("MUSTER_PROJECT", ""); vi.stubEnv("MUSTER_MACHINE", ""); });
const stand_ins: ChildProcess[] = [];
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); for (const child of stand_ins.splice(0)) child.kill(); });

/** A real process carrying the launcher's session argv, as the remote's Pi would while Herdr has yet to register it. */
function standIn(script: string) {
  const flag = /'--session-id' '([^']+)'/.exec(script) ? "--session-id" : "--session";
  const value = new RegExp(`'${flag}' '([^']+)'`).exec(script)?.[1];
  if (!value) throw new Error("launcher names no session");
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)", "--", flag, value], { stdio: "ignore" });
  stand_ins.push(child);
  return child;
}

const FORKED_HISTORY = "assistant: landed the earlier packet\nuser: carry on\nassistant: checking the gate";

/** remoteLoad: the remote reports this load, and no test seam fixes the budget, so it is chosen as in production. */
async function setup(options: { remoteLoad?: { load: number; cpus: number } } = {}) {
  const setupOptions = options;
  const h = harness();
  const dir = makeRepo(join(h.root, "repo"));
  await runWith(h, projectOpen({ dir, slug: "probe", outcome: "remote start", reviewTrigger: "weekly", nextAction: "test", criticalPath: [], space: "w1", sidebar: false, ephemeral: true }));
  await runWith(h, laneOpen(dir, { slug: "work", label: "work", goal: "restart" }));
  const host = new FakeHerdr(h.home);
  const proc: ProcShape = { run: (command, args, options) => {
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
      const ran = h.proc.run("sh", ["-c", script], { ...options, cwd: dir });
      const remoteLoad = setupOptions.remoteLoad;
      return remoteLoad && script.includes("muster start probe")
        ? ran.pipe(Effect.map(out => ({ ...out, stdout: JSON.stringify({ ...JSON.parse(out.stdout), ...remoteLoad }) })))
        : ran;
    }
    if (command === "pi") return Effect.succeed({ code: 0, stdout: "", stderr: "" });
    return h.proc.run(command, args, options);
  } };
  let ids = 0;
  const env: EnvShape = { home: h.home, now: () => h.now, sessionId: h.sessionId, paneId: undefined, musterRoot: dir, workerWorktree: h.workerWorktree,
    createId: () => `receipt-${++ids}`, sleep: ms => Effect.sync(() => h.sleep(ms)), emitPaneClose: h.emitPaneClose, ...(setupOptions.remoteLoad ? {} : { startupLoad: () => ({ load: 0, cpus: 8 }) }),
    machines: { remote: { comms: { config: "/private/network.json" }, herdr: "remote", ssh: "remote", paths: { [dir]: dir }, musterExtension: dir, workerWorktree: h.workerWorktree, env: { MUSTER_FLEET_COMPUTE: "off", HOME: h.home }, wrap: [] } },
    remoteHerdr: () => Effect.succeed(host.client()),
  };
  const run = <A, E>(effect: Effect.Effect<A, E, MusterEnv | Proc | import("./runtime.ts").Herdr | import("./runtime.ts").Comms>) =>
    runWith(h, effect.pipe(Effect.provideService(MusterEnv, { ...env, sessionId: h.sessionId }), Effect.provideService(Proc, proc)));
  const launch = await run(agentLaunch(dir, { action: "launch", machine: "remote", name: "worker", role: "worker", lane: "work", label: "worker", cwd: dir, noSkills: true, prompt: "Initial work." }));
  return { h, dir, host, run, launch };
}

/** The next launch's Pi starts, but Herdr learns of it only after registerMs and its journal lands after journalMs. */
function slowRegistration(s: Awaited<ReturnType<typeof setup>>, options: { registerMs: number; journalMs?: number; process?: boolean }) {
  const original = s.host.handle.bind(s.host);
  let started: { paneId: string; agent: string | undefined; session: unknown; pi: ChildProcess | null } | null = null;
  let elapsed = 0;
  let closedAt: number | null = null;
  s.host.paneTail = FORKED_HISTORY;
  if (options.journalMs !== undefined) s.host.lazyJournal = true;
  s.host.handle = (method, params) => {
    if (method === "pane.close" && started && String(params.pane_id) === started.paneId) closedAt = elapsed;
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
    if (options.journalMs !== undefined && elapsed >= options.journalMs) s.host.flushJournals();
    const pane = s.host.panes.get(started.paneId);
    if (pane && elapsed >= options.registerMs && !pane.agent_session) {
      pane.agent = started.agent;
      pane.agent_session = started.session as typeof pane.agent_session;
    }
  };
  return { closedAt: () => closedAt, elapsed: () => elapsed };
}

describe("remote start evidence", () => {
  it("restart binds a replacement Herdr registers only after 15 s while the pane shows forked history", async () => {
    const s = await setup();
    const slow = slowRegistration(s, { registerMs: 15_000 });
    const result = await s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }));
    expect(result.row.sessionId).not.toBe(s.launch.row.sessionId);
    expect(result.row.sessionFile).toContain(result.row.sessionId);
    expect(result.row.state).toBe("running");
    expect(slow.closedAt()).toBeNull();
    expect(slow.elapsed()).toBeGreaterThanOrEqual(10_000);
  });

  it("restart binds the replacement from its session file on the remote when Herdr never registers it", async () => {
    const s = await setup();
    slowRegistration(s, { registerMs: Number.POSITIVE_INFINITY, journalMs: 12_000 });
    const result = await s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }));
    expect(result.row.sessionFile).toContain(`_${result.row.sessionId}.jsonl`);
    expect(result.row.state).toBe("running");
  });

  it("restart still fails with the old agent untouched when no replacement starts", async () => {
    const s = await setup();
    s.host.autoLaunch = false;
    s.host.paneTail = FORKED_HISTORY;
    // No Pi process, no session file, no Herdr registration.
    const original = s.host.handle.bind(s.host);
    s.host.handle = (method, params) => method === "pane.send_input" && String(params.text).startsWith("exec sh ") ? { type: "ok" } : original(method, params);
    await expect(s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }))).rejects.toThrow("restart failed before rebind: discovery timeout: replacement session missing; old agent untouched");
    const row = (await s.run(load(s.dir))).agents[0]!;
    expect(row.sessionId).toBe(s.launch.row.sessionId);
  });

  it("budgets a remote restart by the remote host's load, not the owner's", async () => {
    // The owner's host is idle enough for the 10 s floor; the remote reports load 64 on 8 cpus, a 60 s budget.
    const s = await setup({ remoteLoad: { load: 64, cpus: 8 } });
    // No process or journal evidence: only the budget can wait for Herdr.
    const slow = slowRegistration(s, { registerMs: 30_000, journalMs: 30_000, process: false });
    const result = await s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }));
    expect(result.row.sessionId).not.toBe(s.launch.row.sessionId);
    expect(slow.elapsed()).toBeGreaterThanOrEqual(30_000);
    expect(result.notes.join("\n")).not.toContain("discovery timeout");
  });

  it("restore binds a resumed session Herdr registers only after 15 s", async () => {
    const s = await setup();
    const pane = s.host.panes.get(s.launch.row.pane!.paneId)!;
    delete pane.agent;
    delete pane.agent_session;
    await s.run(mutate(s.dir, p => Effect.succeed([{ ...p, agents: p.agents.map(row => ({ ...row, state: "interrupted" as const })) }, undefined] as const)));
    slowRegistration(s, { registerMs: 15_000 });
    const result = await s.run(agentLaunch(s.dir, { action: "restore", name: "worker", noSkills: true }));
    expect(result.row.sessionId).toBe(s.launch.row.sessionId);
    expect(result.row.sessionFile).toBe(s.launch.row.sessionFile);
    expect(result.row.state).toBe("running");
  });
});
