import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decodeMachines } from "./domain.ts";
import { agentLaunchForeground as agentLaunch, laneOpen, projectOpen, projectStatus } from "./ops.ts";
import { PI_PROCESS_SCRIPT } from "./pane-crash.ts";
import { Comms, Herdr, MusterEnv, Proc, liveProc, noEmitPaneClose, type EnvShape, type ProcShape } from "./runtime.ts";
import { FakeHerdr, harness, makeRepo, sh } from "./test-support.ts";
import { load, mutate } from "./store.ts";

beforeEach(() => { vi.stubEnv("MUSTER_FLEET_COMPUTE", "off"); vi.stubEnv("MUSTER_MACHINE", ""); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

async function setup(options: { error?: string; paneTail?: string; readyAfterWaits?: number; logUnreadable?: boolean; failProcessProbe?: boolean; env?: Record<string, string> } = {}) {
  const h = harness();
  const dir = makeRepo(join(h.root, "source"));
  const bin = join(h.root, "bin"); mkdirSync(bin);
  const pi = join(bin, "pi");
  writeFileSync(pi, `#!/bin/sh\nprintf '%s\\n' '${(options.error ?? "Error: unknown option --bogus").replaceAll("'", "'\\''")}' >&2\nexit 1\n`);
  chmodSync(pi, 0o700);
  const remote = new FakeHerdr(h.home);
  remote.autoLaunch = false;
  const original = remote.handle.bind(remote);
  let command = "";
  let launchedPane: string | undefined;
  let readinessWaits = 0;
  remote.paneTail = options.paneTail ?? "(pane unreadable)";
  remote.handle = (method, params) => {
    const result = original(method, params);
    if (method === "pane.send_input" && String(params.text).startsWith("exec sh ")) {
      command = String(params.text); launchedPane = String(params.pane_id);
      if (options.readyAfterWaits === undefined && options.paneTail === undefined) {
        // A real failing executable and real redirection; the terminal vanishes after exec.
        try { execFileSync("sh", ["-c", command], { stdio: "pipe" }); } catch { /* expected Pi exit */ }
        remote.panes.delete(launchedPane);
      }
    }
    return result;
  };
  const proc: ProcShape = { run: (name, args, opts) => {
    if (name !== "ssh") return h.proc.run(name, args, opts);
    const script = args.at(-1)!;
    if (script.includes("muster-prerequisites")) return Effect.succeed({ code: 0, stdout: "", stderr: "" });
    if (options.failProcessProbe && script.includes("muster Pi process probe")) return Effect.succeed({ code: 255, stdout: "", stderr: "SSH unavailable" });
    if (options.logUnreadable && script.includes("'tail'")) return Effect.succeed({ code: 1, stdout: "", stderr: "unreadable" });
    return liveProc.run("sh", ["-c", script], { cwd: h.home, timeoutMs: opts.timeoutMs, input: opts.input });
  } };
  const env: EnvShape = { home: h.home, now: () => h.now, sessionId: h.sessionId, paneId: undefined, musterRoot: "/muster", workerWorktree: h.workerWorktree,
    createId: () => "remote-id", emitPaneClose: noEmitPaneClose, startupLoad: () => ({ load: 0, cpus: 1 }),
    machines: decodeMachines({ remote: { herdr: "remote", ssh: "remote", paths: {}, musterExtension: "/remote/muster", workerWorktree: h.workerWorktree,
      env: { MUSTER_FLEET_COMPUTE: "off", HOME: h.home, PATH: `${bin}:${process.env.PATH}`, PRIVATE_REMOTE_TOKEN: "private-launch-value", ...options.env }, wrap: [] } }),
    remoteHerdr: () => Effect.succeed(remote.client()),
    sleep: ms => Effect.sync(() => {
      h.now = new Date(h.now.getTime() + ms);
      // Advance readiness on an observed wait event; host load cannot move this boundary.
      if (options.readyAfterWaits !== undefined && launchedPane && ++readinessWaits >= options.readyAfterWaits) {
        remote.autoLaunch = true;
        original("pane.send_input", { pane_id: launchedPane, text: command });
        launchedPane = undefined;
      }
    }),
  };
  const run = <A, E>(effect: Effect.Effect<A, E, Herdr | MusterEnv | Proc | Comms>) => Effect.runPromise(effect.pipe(
    Effect.provideService(MusterEnv, env), Effect.provideService(Proc, proc), Effect.provide(h.layer)));
  await run(projectOpen({ dir, slug: "probe", outcome: "remote launch evidence", reviewTrigger: "weekly", nextAction: "launch", criticalPath: [],
    space: "w1", sidebar: false, ephemeral: true, cadenceMinutes: 15, musterExtension: "/muster", deskExtension: null }));
  await run(laneOpen(dir, { slug: "work", label: "remote work", goal: "evidence", repo: dir }));
  const launch = () => run(agentLaunch(dir, { action: "launch", machine: "remote", name: "remote-w", role: "worker", lane: "work", label: "remote worker", cwd: dir, noSkills: true }));
  return { h, dir, remote, run, launch, readinessWaits: () => readinessWaits, command: () => command, row: async () => (await run(load(dir))).agents[0]! };
}

it.each([{ sessionId: "" }, {}])("requires pane evidence when the probe's session id is empty (binding %j)", binding => {
  const probe = (paneId: string) => {
    const log = vi.fn();
    const fs = {
      readdirSync: () => ["123"],
      statSync: () => ({ uid: 1000 }),
      readFileSync: (file: string) => file.endsWith("/comm") ? "pi\n"
        : `HERDR_PANE_ID=${paneId}\0MUSTER_REMOTE_ROW=${JSON.stringify(binding)}\0`,
    };
    runInNewContext(PI_PROCESS_SCRIPT, {
      require: (id: string) => id === "node:fs" ? fs : {},
      process: { platform: "linux", pid: 456, getuid: () => 1000, argv: ["node", "", "p-target"] },
      console: { log },
    });
    return log.mock.calls;
  };
  expect(probe("p-unrelated")).toEqual([['"absent"']]);
  expect(probe("p-target")).toEqual([['"live"']]);
});

describe("remote launch failure evidence", () => {
  it("quotes stderr after Pi exits and the pane disappears, and records the same evidence", async () => {
    const s = await setup({ error: "\u001b[31mError: unknown option --bogus\u001b[0m" });
    const before = sh(s.dir, "status", "--porcelain");
    await expect(s.launch()).rejects.toThrow("Error: unknown option --bogus");
    const row = await s.row(); expect(row.state).toBe("failed");
    expect(s.remote.panes.has(row.pane!.paneId)).toBe(false);
    const detail = row.events?.find(event => event.type === "LAUNCH_FAILED")?.detail;
    expect(detail).toContain("Error: unknown option --bogus"); expect(detail).not.toContain("\u001b");
    expect(detail).not.toContain("MUSTER_REMOTE_ROW"); expect(detail).not.toContain("private-launch-value");
    const logDir = sh(s.dir, "rev-parse", "--path-format=absolute", "--git-path", "muster-launch").trim();
    const logs = readdirSync(logDir).filter(file => file.startsWith("launch-"));
    expect(logs).toHaveLength(1);
    expect(readFileSync(join(logDir, logs[0]!), "utf8")).toContain("--bogus");
    expect(statSync(join(logDir, logs[0]!)).mode & 0o777).toBe(0o600);
    expect(sh(s.dir, "status", "--porcelain")).toBe(before);
  });

  it.each(["missing-model", "worker"])("classifies a model-error log for %s as model-proof and preserves MODEL_ERROR", async model => {
    const error = `Error: Unknown model ${model}`;
    const s = await setup({ error });
    const result = await s.run(agentLaunch(s.dir, { action: "launch", machine: "remote", name: "remote-w", role: "worker", lane: "work", label: "remote worker", cwd: s.dir, noSkills: true }).pipe(Effect.result));
    expect(result).toMatchObject({ failure: { _tag: "GuardFailed", guard: "model-proof", message: expect.stringContaining(error) } });
    const row = await s.row(); expect(row.state).toBe("failed"); expect(row.delivery).toBe("unproven");
    expect(row.events).toContainEqual(expect.objectContaining({ type: "MODEL_ERROR", detail: error }));
  });

  it("classifies auth errors before redacting short custom env values", async () => {
    const s = await setup({ error: "Error: HTTP 401 Unauthorized private-launch-value", env: { CUDA_VISIBLE_DEVICES: "1" } });
    const result = await s.run(agentLaunch(s.dir, { action: "launch", machine: "remote", name: "remote-w", role: "worker", lane: "work", label: "remote worker", cwd: s.dir, noSkills: true }).pipe(Effect.result));
    expect(result).toMatchObject({ failure: { _tag: "GuardFailed", guard: "model-proof", message: expect.stringContaining("Error: HTTP") } });
    const detail = (await s.row()).events?.find(event => event.type === "MODEL_ERROR")?.detail;
    expect(detail).toContain("Unauthorized"); expect(detail).not.toContain("private-launch-value");
  });

  it("keeps only the last 12 log lines", async () => {
    const s = await setup({ error: ["old evidence", ...Array.from({ length: 12 }, (_, i) => `line ${i}`)].join("\n") });
    await expect(s.launch()).rejects.toThrow("line 11");
    expect((await s.row()).events?.find(event => event.type === "LAUNCH_FAILED")?.detail).not.toContain("old evidence");
  });

  it("keeps a slow healthy launch ready, then reads crash evidence on the remote worker host", async () => {
    const probeHome = harness().home;
    const s = await setup({ readyAfterWaits: 2, paneTail: "Creating a new session...", env: { PI_CODING_AGENT_DIR: probeHome } });
    const launched = await s.launch(); expect(launched.row.state).toBe("running");
    expect(s.readinessWaits()).toBe(2);
    expect(launched.row.events?.some(event => event.type === "LAUNCH_FAILED")).not.toBe(true);
    expect(s.command()).toMatch(/^exec sh '/);
    writeFileSync(join(probeHome, "crashes.json"), JSON.stringify([{ timestamp: new Date(s.h.now.getTime() + 1).toISOString(), kind: "fatal_error", sessionFile: launched.row.sessionFile }]));
    s.remote.panes.delete(launched.row.pane!.paneId);
    await s.run(projectStatus(s.dir, { act: true }));
    expect(await s.row()).toMatchObject({ state: "crashed", pane: null, events: expect.arrayContaining([
      expect.objectContaining({ type: "CRASH", detail: expect.stringContaining("Pi crash log matched (fatal_error)") }),
    ]) });
  });

  it.each(["pane", "session"])("keeps a wrapped Pi live by %s even without reliable Herdr identity", async evidence => {
    const s = await setup({ readyAfterWaits: 2, paneTail: "Creating a new session..." });
    const { row } = await s.launch();
    const bound = row.pane!;
    const pane = s.remote.panes.get(bound.paneId)!;
    const paneId = `p-wrap-${process.pid}`;
    s.remote.panes.delete(bound.paneId);
    pane.pane_id = paneId;
    delete pane.agent_session;
    if (evidence === "pane") delete pane.agent;
    else pane.agent = "claude";
    s.remote.panes.set(paneId, pane);
    await s.run(mutate(s.dir, p => Effect.succeed([{ ...p, agents: p.agents.map(a => ({ ...a, pane: { ...bound, paneId } })) }, null] as const)));
    const env = { ...process.env, HERDR_PANE_ID: evidence === "pane" ? `${pane.workspace_id}:${paneId}` : "",
      MUSTER_REMOTE_ROW: evidence === "session" ? JSON.stringify({ sessionId: row.sessionId }) : "" };
    // The child rewrites argv, as Pi does. The probe runs over the fixture's SSH path on the worker side.
    const child = spawn(process.execPath, ["-e", "process.title='pi'; console.log('ready'); setInterval(()=>{},1000)"], { env, stdio: ["ignore", "pipe", "inherit"] });
    try {
      await once(child.stdout!, "data");
      const status = await s.run(projectStatus(s.dir));
      expect(status.agents[0]).toMatchObject({ state: "running", action: "Pi process live (not identified by Herdr)" });
      expect((await s.row()).sessionId).toBe(row.sessionId);
      expect(s.h.sent.some(mail => mail.message.includes("crashed"))).toBe(false);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const ended = once(child, "exit"); child.kill(); await ended;
      }
    }
  });

  it("does not declare a crash when the worker's process probe cannot run over SSH", async () => {
    const s = await setup({ readyAfterWaits: 2, paneTail: "Creating a new session...", failProcessProbe: true });
    const { row } = await s.launch();
    delete s.remote.panes.get(row.pane!.paneId)!.agent;
    const status = await s.run(projectStatus(s.dir));
    expect(status.agents[0]).toMatchObject({ state: "running", action: "Pi process unverified; row unchanged" });
    expect((await s.row()).state).toBe("running");
    expect(s.h.sent.some(mail => mail.message.includes("crashed"))).toBe(false);
  });

  // Barnum and KITT, 2026-10-20: a start still pending after its budget is a delay, not a failure.
  it("keeps a remote start still pending after its budget launching, with an adopt note", async () => {
    const s = await setup({ paneTail: "Creating a new session..." });
    const result = await s.launch();
    expect(result.notes.join("\n")).toContain("slow start: Pi still starting");
    expect((await s.row()).state).toBe("launching");
    expect((await s.row()).events?.some(event => event.type === "LAUNCH_FAILED")).toBe(false);
  });

  it("falls back to pane evidence when the log cannot be read", async () => {
    const s = await setup({ paneTail: "Error: unknown option --pane-only", logUnreadable: true });
    await expect(s.launch()).rejects.toThrow("Error: unknown option --pane-only");
  });

  it("never reports the echoed remote environment", async () => {
    const s = await setup({ paneTail: "export MUSTER_REMOTE_ROW='{private-launch-value}'\nError: unknown option --bogus", logUnreadable: true });
    await expect(s.launch()).rejects.toThrow("Error: unknown option --bogus");
    const detail = (await s.row()).events?.find(event => event.type === "LAUNCH_FAILED")?.detail;
    expect(detail).not.toContain("MUSTER_REMOTE_ROW"); expect(detail).not.toContain("private-launch-value");
  });
});
