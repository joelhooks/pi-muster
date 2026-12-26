import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { Effect } from "effect";
import { beforeEach, describe, expect, it, vi } from "vitest";

const spawned = vi.hoisted(() => ({
  calls: [] as unknown[][], fail: false, observe: undefined as undefined | ((args: unknown[]) => void),
  afterSpawn: undefined as undefined | ((child: EventEmitter & { exitCode: number | null }, args: unknown[]) => void),
  unref: vi.fn(),
}));
vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  spawn: (...args: unknown[]) => {
    spawned.calls.push(args);
    spawned.observe?.(args);
    const child = Object.assign(new EventEmitter(), { pid: process.pid, exitCode: null, signalCode: null, unref: spawned.unref });
    queueMicrotask(() => {
      if (spawned.fail) child.emit("error", new Error("fake spawn refusal"));
      else { child.emit("spawn"); spawned.afterSpawn?.(child, args); }
    });
    return child;
  },
}));
import { agentClose, agentLaunch as launch, agentLaunchForeground, failedOnModel, laneOpen, launchResultText, projectOpen, projectStatus, readLaunchJob, runLaunchJob } from "./ops.ts";
import { guardCatalogWriter, load, mutate, projectPath } from "./store.ts";
import { MusterEnv } from "./runtime.ts";
const agentLaunch = (dir: string, request: Parameters<typeof launch>[1], startupWindowMs = 10) => launch(dir, request, { startupWindowMs }).pipe(Effect.map(result => { if (!("jobId" in result)) throw new Error("expected asynchronous admission"); return result; }));
import { failWith, harness, makeRepo, runWith } from "./test-support.ts";

async function setup() {
  const h = harness();
  const dir = makeRepo(join(h.root, "repo"));
  await runWith(h, projectOpen({ dir, slug: "async", outcome: "launch without waiting", reviewTrigger: "weekly", nextAction: "launch", criticalPath: ["work"], space: "w1", ephemeral: true, musterExtension: dir, deskExtension: null }));
  await runWith(h, laneOpen(dir, { slug: "work", label: "work", goal: "launch" }));
  const request = { action: "launch" as const, name: "worker", role: "worker" as const, lane: "work", label: "worker", cwd: dir, prompt: "Do the work." };
  return { h, dir, request };
}
beforeEach(() => { spawned.calls.splice(0); spawned.fail = false; spawned.observe = undefined; spawned.afterSpawn = undefined; spawned.unref.mockClear(); });

describe("asynchronous launch admission", () => {
  it("returns a background receipt when the helper survives the window, without probing model or pane", async () => {
    const { h, dir, request } = await setup();
    h.proc = { run: () => Effect.promise(() => new Promise(() => {})) };
    const before = h.herdr.calls.length;
    spawned.observe = () => {
      const catalog = JSON.parse(readFileSync(join(dir, ".brain/data/muster/project.json"), "utf8"));
      expect(catalog.agents[0].state).toBe("launching");
      expect(catalog.agents[0]).not.toHaveProperty("launchJob");
      const args = spawned.calls.at(-1)?.[1] as string[];
      expect(readLaunchJob(h.home, args.at(-1)!)).toMatchObject({ state: "queued", pid: null });
    };
    spawned.afterSpawn = () => expect(spawned.unref).not.toHaveBeenCalled();
    const start = performance.now();
    const result = await runWith(h, agentLaunch(dir, request));
    expect(performance.now() - start).toBeLessThan(1000);
    expect(result.row.state).toBe("launching");
    expect(result.job).toMatchObject({ id: result.jobId, pid: process.pid, owner: h.sessionId, project: "async", name: "worker", sessionId: result.row.sessionId });
    expect(result.row).not.toHaveProperty("launchJob");
    expect(result.proof).toBeNull();
    expect(h.herdr.calls).toHaveLength(before);
    expect(spawned.calls).toHaveLength(1);
    expect(spawned.calls[0]?.[2]).toMatchObject({ detached: true, cwd: dir });
    expect(spawned.unref).toHaveBeenCalledOnce();
    expect(readLaunchJob(h.home, result.jobId).id).toBe(result.jobId);
  });

  it.each([
    { name: "illegal name" }, { role: "invalid" }, { lane: "missing" }, { model: "fable" },
    { thinking: "bogus" }, { machine: "unknown" }, { cwd: "/not/a/cwd" }, { brief: "/not/a/brief" },
  ])("rejects invalid admission before spawning: %j", async patch => {
    const { h, dir, request } = await setup();
    const before = h.herdr.calls.length;
    const error = await failWith(h, agentLaunch(dir, { ...request, ...patch } as typeof request));
    expect(error._tag).toBe("InputError");
    expect(spawned.calls).toHaveLength(0);
    expect(h.herdr.calls).toHaveLength(before);
    expect((await runWith(h, load(dir))).agents).toHaveLength(0);
  });

  it.each([
    { role: "hawk", end: "time" }, { role: "boss", end: "event" }, { role: "judge", end: "omitted" },
  ] as const)("keeps a $role's $end end condition through launch and only alarms in status", async ({ role, end }) => {
    const { h, dir, request } = await setup();
    const until = end === "time" ? new Date(h.now.getTime() + 60_000).toISOString() : end === "event" ? "Dec 7 train lands" : undefined;
    const risk = "shared release files";
    const launch = await runWith(h, agentLaunch(dir, { ...request, role, risk, until }));
    expect(launch.row.risk).toBe(risk);
    expect(launch.row.until).toBe(until);
    expect(readLaunchJob(h.home, launch.jobId).request.risk).toBe(risk);
    expect(readLaunchJob(h.home, launch.jobId).request.until).toBe(until);
    expect((await runWith(h, runLaunchJob(dir, launch.jobId))).kind).toBe("action");
    const before = await runWith(h, projectStatus(dir, { act: false }));
    expect(before.board).toContain(`standing: worker ${role}, risk "${risk}", open 0d, until ${until ?? "not recorded"}`);
    expect(before.board).not.toContain("past its end");
    h.now = new Date(h.now.getTime() + (end === "time" ? 60_000 : 72 * 3_600_000));
    const after = await runWith(h, projectStatus(dir, { act: true }));
    expect(after.board.includes("past its end")).toBe(end !== "event");
    const { agents, writerSchemaVersion } = await runWith(h, load(dir));
    expect(agents[0]).toMatchObject({ state: "running", risk, ...(until ? { until } : {}) });
    expect(writerSchemaVersion).toBe(9);
    expect((await failWith(h, guardCatalogWriter(projectPath(dir), writerSchemaVersion ?? 0, 8))).message).toContain("schema 9 > 8");
  });

  it("refuses standing metadata on worker launches before spawning", async () => {
    const { h, dir, request } = await setup();
    expect((await failWith(h, agentLaunch(dir, { ...request, risk: "release" }))).message).toContain("hawk, boss, or judge");
    expect(spawned.calls).toHaveLength(0);
  });

  it("refuses duplicate names, including another launch in flight", async () => {
    const { h, dir, request } = await setup();
    await runWith(h, agentLaunch(dir, request));
    expect((await failWith(h, agentLaunch(dir, request)))._tag).toBe("InputError");
    expect(spawned.calls).toHaveLength(1);
  });

  it("runs the existing path, and an unsent result shows on the owner's project_status instead of a queue", async () => {
    const { h, dir, request } = await setup();
    const receipt = await runWith(h, agentLaunch(dir, request));
    const result = await runWith(h, runLaunchJob(dir, receipt.jobId!));
    expect(result.kind).toBe("action");
    const row = (await runWith(h, load(dir))).agents[0]!;
    expect(row.state).toBe("running");
    expect(row.delivery).toBe("proven");
    // No Rat King CLI runs here, so the mail to the row's ownerName fails; the job records why (slice 5).
    expect(readLaunchJob(h.home, receipt.jobId)).toMatchObject({ outcome: "action", undelivered: expect.any(String) });
    const status = await runWith(h, projectStatus(dir, { act: false }));
    expect(status.board).toContain(`launch worker finished, but its result mail did not go out (`);
    expect(status.board).toContain(`read ${receipt.log}`);
    // rats-nest, 2026-10-13: the owner queue gets a short 🐑 receipt; argv and routine prose stay in the launch log.
    expect(result.body.split("\n")[0]).toMatch(new RegExp(`^🐑 launched ${row.name} · `));
    expect(result.body).toContain("delivery proven");
    expect(result.body).not.toContain("argv: pi");
    expect(result.body).toContain(`full launch receipt: ${receipt.log}`);
    expect(readFileSync(receipt.log!, "utf8")).toContain("argv: pi");
    await failWith(h, runLaunchJob(dir, receipt.jobId!));
  });

  it("fails the row and posts a blocked item containing the log tail", async () => {
    const { h, dir, request } = await setup();
    const receipt = await runWith(h, agentLaunch(dir, request));
    writeFileSync(receipt.log!, "slow path diagnostic\n");
    const proc = h.proc;
    h.proc = { run: (command, args, options) => command === "pi" ? Effect.succeed({ code: 0, stdout: "provider model context max-out thinking images\nclaude-bridge claude-opus-5-5 1M 128K yes yes\n", stderr: "" }) : proc.run(command, args, options) };
    const result = await runWith(h, runLaunchJob(dir, receipt.jobId!));
    expect(result.kind).toBe("blocked");
    expect((await runWith(h, load(dir))).agents[0]?.state).toBe("failed");
    expect(result.body).toContain("slow path diagnostic");
    expect(readLaunchJob(h.home, receipt.jobId)).toMatchObject({ outcome: "blocked", undelivered: expect.any(String) });
  });

  it("a background launch whose model fails still counts as a model failure", async () => {
    const { h, dir, request } = await setup();
    const receipt = await runWith(h, agentLaunch(dir, request));
    h.herdr.startSessions = false;
    const handle = h.herdr.handle.bind(h.herdr);
    vi.spyOn(h.herdr, "handle").mockImplementation((method, params) => method === "pane.read"
      ? { type: "pane_read", read: { text: "Error: Unknown model bad" } } : handle(method, params));
    expect((await runWith(h, runLaunchJob(dir, receipt.jobId!))).kind).toBe("blocked");
    const row = (await runWith(h, load(dir))).agents[0]!;
    expect(row.state).toBe("failed");
    expect(failedOnModel(row)).toBe(true);
  });

  it("a background relaunch that fails for another reason is not an old model failure, and records one LAUNCH_FAILED", async () => {
    const { h, dir, request } = await setup();
    const at = "2020-01-01T00:00:00.000Z";
    const first = (await runWith(h, agentLaunchForeground(dir, request))).row;
    rmSync(first.sessionFile!);
    await runWith(h, mutate(dir, p => Effect.succeed([{ ...p, agents: p.agents.map(row => ({ ...row, state: "failed" as const, pane: null, sessionFile: null, delivery: "unproven" as const,
      events: [...(row.events ?? []), { type: "MODEL_ERROR", at, detail: "Error: Unknown model bad" }] })) }, undefined] as const)));
    const receipt = await runWith(h, agentLaunch(dir, request));
    h.herdr.autoLaunch = false;
    const result = await runWith(h, runLaunchJob(dir, receipt.jobId!));
    expect(result.kind).toBe("blocked");
    const row = (await runWith(h, load(dir))).agents[0]!;
    expect(row.state).toBe("failed");
    expect(failedOnModel(row)).toBe(false);
    expect(row.events?.filter(event => event.at !== at && event.type === "LAUNCH_FAILED")).toHaveLength(1);
  });

  it("fails the row, never crediting a Pi, when the fresh pane already hosts a foreign agent", async () => {
    const { h, dir, request } = await setup();
    const receipt = await runWith(h, agentLaunch(dir, request));
    const addPane = h.herdr.addPane.bind(h.herdr);
    // The row moves on (an adopt race) before the refusal can fail it, so only the typed guard keeps the Pi uncredited.
    const path = join(dir, ".brain/data/muster/project.json");
    h.herdr.addPane = (...args) => {
      const pane = addPane(...args);
      pane.agent = "claude"; pane.name = "outsider";
      const catalog = JSON.parse(readFileSync(path, "utf8"));
      writeFileSync(path, JSON.stringify({ ...catalog, agents: catalog.agents.map((row: object) => ({ ...row, state: "running" })) }));
      return pane;
    };
    const result = await runWith(h, runLaunchJob(dir, receipt.jobId!));
    expect(result.kind).toBe("blocked");
    expect(result.body).toContain("still hosts agent claude");
    expect((await runWith(h, load(dir))).agents[0]?.state).toBe("failed");
    expect(result.title).not.toContain("errored after its Pi started");
    expect(readLaunchJob(h.home, receipt.jobId)).toMatchObject({ state: "failed", outcome: "blocked" });
  });

  it("keeps a pre-typing refusal uncredited when the remote layer remaps the error", async () => {
    const { h, dir, request } = await setup();
    // onRemote rebuilds every launch error as a ProcError, so only a mark that travels with the error survives it.
    const remote = { herdr: "remote", ssh: "remote", paths: { [dir]: dir }, musterExtension: "/muster", workerWorktree: h.workerWorktree, env: { MUSTER_FLEET_COMPUTE: "off", HOME: h.home }, wrap: [] };
    const env = (): typeof MusterEnv.Service => ({
      home: h.home, now: () => h.now, sessionId: h.sessionId, paneId: undefined, musterRoot: "/muster", workerWorktree: h.workerWorktree,
      createId: () => "remote-id", sleep: () => Effect.void, emitPaneClose: h.emitPaneClose,
      machines: { remote },
      remoteHerdr: () => Effect.succeed(h.herdr.client()),
    });
    mkdirSync(join(h.home, ".config/muster"), { recursive: true });
    writeFileSync(join(h.home, ".config/muster/machines.json"), JSON.stringify({ remote }));
    const proc = h.proc;
    h.proc = { run: (command, args, options) => command === "ssh" ? (args.at(-1)!.includes("muster-prerequisites") ? Effect.succeed({ code: 0, stdout: "", stderr: "" }) : proc.run("sh", ["-c", args.at(-1)!], { ...options, cwd: h.home })) : proc.run(command, args, options) };
    const receipt = await runWith(h, agentLaunch(dir, { ...request, machine: "remote" }));
    const addPane = h.herdr.addPane.bind(h.herdr);
    const handle = h.herdr.handle.bind(h.herdr);
    const path = join(dir, ".brain/data/muster/project.json");
    let foreign: string | undefined;
    h.herdr.addPane = (...args) => {
      const pane = addPane(...args);
      pane.agent = "claude"; pane.name = "outsider";
      foreign = pane.pane_id;
      return pane;
    };
    // The row moves on (an adopt race) just before the shell guard refuses, so only the mark keeps the Pi uncredited.
    h.herdr.handle = (method, params) => {
      if (method === "pane.get" && params.pane_id === foreign) {
        const catalog = JSON.parse(readFileSync(path, "utf8"));
        writeFileSync(path, JSON.stringify({ ...catalog, agents: catalog.agents.map((row: object) => ({ ...row, state: "running" })) }));
      }
      return handle(method, params);
    };
    const result = await runWith(h, runLaunchJob(dir, receipt.jobId!).pipe(Effect.provideService(MusterEnv, env())));
    expect(result.kind).toBe("blocked");
    expect(result.body).toContain("still hosts agent claude");
    expect((await runWith(h, load(dir))).agents[0]?.state).toBe("failed");
    expect(result.title).not.toContain("errored after its Pi started");
  });

  it("still tells the owner to adopt a Pi that started before a later launch error", async () => {
    const { h, dir, request } = await setup();
    const receipt = await runWith(h, agentLaunch(dir, request));
    const handle = h.herdr.handle.bind(h.herdr);
    let typed = false;
    h.herdr.handle = (method, params) => {
      if (typed && method === "agent.get") throw new Error("herdr dropped after the Pi started");
      const result = handle(method, params);
      if (method === "pane.send_input") typed = true;
      return result;
    };
    const result = await runWith(h, runLaunchJob(dir, receipt.jobId!));
    expect(result.kind).toBe("blocked");
    expect(result.title).toContain("errored after its Pi started; adopt it");
    expect((await runWith(h, load(dir))).agents[0]?.state).not.toBe("failed");
  });

  it("recovers a dead pid through project_status without re-spawning", async () => {
    const { h, dir, request } = await setup();
    const receipt = await runWith(h, agentLaunch(dir, request));
    writeFileSync(join(h.home, ".local/state/muster/launches", `${receipt.jobId}.json`), JSON.stringify({ ...receipt.job, pid: 2147483647 }));
    await runWith(h, projectStatus(dir));
    const row = (await runWith(h, load(dir))).agents[0]!;
    expect(row.state).toBe("failed");
    expect(row.events?.at(-1)?.detail).toContain(receipt.log);
    expect(spawned.calls).toHaveLength(1);
  });

  it.each(["dead pid", "finished job", "terminal job without outcome", "missing job", "missing job with shell"])("restoring with a dead job settles to failed, then closes: %s", async kind => {
    const { h, dir, request } = await setup();
    const receipt = await runWith(h, agentLaunch(dir, request));
    const pane = kind === "missing job with shell" ? h.herdr.addPane("w1", receipt.tab!, dir) : undefined;
    await runWith(h, mutate(dir, project => Effect.succeed([{ ...project, agents: project.agents.map(row => ({ ...row, state: "restoring" as const,
      pane: pane ? { paneId: pane.pane_id, terminalId: pane.terminal_id, tabId: pane.tab_id, openedByMuster: true } : null })) }, undefined] as const)));
    const file = join(h.home, ".local/state/muster/launches", `${receipt.jobId}.json`);
    if (kind.startsWith("missing job")) rmSync(file);
    else writeFileSync(file, JSON.stringify({ ...receipt.job, pid: 2147483647,
      ...(kind === "finished job" ? { state: "failed", outcome: "blocked" } : kind === "terminal job without outcome" ? { state: "succeeded" } : {}) }));
    h.now = new Date(h.now.getTime() + 120_000);
    const status = await runWith(h, projectStatus(dir));
    const row = (await runWith(h, load(dir))).agents[0]!;
    expect(row.state).toBe("failed");
    expect(row.events?.at(-1)?.type).toBe("LAUNCH_FAILED");
    expect(status.agents[0]?.action).toMatch(/worker|launch job/);
    expect(status.agents[0]?.action).toMatch(/died|finished|timeout/);
    expect((await runWith(h, agentClose(dir, { name: "worker" }))).row.state).toBe("closed");
    expect(spawned.calls).toHaveLength(1);
  });

  it.each(["live job", "within timeout", "live pane", "preview", "other owner"])("leaves a restoring row alone: %s", async kind => {
    const { h, dir, request } = await setup();
    const receipt = await runWith(h, agentLaunch(dir, request));
    const pane = kind === "live pane" ? h.herdr.addPane("w1", receipt.tab!, dir) : undefined;
    if (pane) pane.agent = "pi";
    await runWith(h, mutate(dir, project => Effect.succeed([{ ...project, agents: project.agents.map(row => ({ ...row, state: "restoring" as const,
      owner: kind === "other owner" ? "another-owner" : row.owner,
      pane: pane ? { paneId: pane.pane_id, terminalId: pane.terminal_id, tabId: pane.tab_id, openedByMuster: true } : null })) }, undefined] as const)));
    if (kind !== "live job") rmSync(join(h.home, ".local/state/muster/launches", `${receipt.jobId}.json`));
    if (kind !== "within timeout") h.now = new Date(h.now.getTime() + 120_000);
    await runWith(h, projectStatus(dir, { act: kind !== "preview" }));
    expect((await runWith(h, load(dir))).agents[0]?.state).toBe("restoring");
    expect(spawned.calls).toHaveLength(1);
  });

  // Tin-Tin, #41: runLaunchJob records SUCCEED for a slow start ("started slowly; not proven yet"), so a restore can
  // hold a finished job while its Pi is still booting; settling it then could start a second Pi on the session.
  it("leaves a restoring row with a succeeded job alone within the launch timeout, even when no agent shows yet", async () => {
    const { h, dir, request } = await setup();
    const receipt = await runWith(h, agentLaunch(dir, request));
    await runWith(h, mutate(dir, project => Effect.succeed([{ ...project, agents: project.agents.map(row => ({ ...row, state: "restoring" as const, pane: null, updatedAt: h.now.toISOString() })) }, undefined] as const)));
    writeFileSync(join(h.home, ".local/state/muster/launches", `${receipt.jobId}.json`), JSON.stringify({ ...receipt.job, pid: 2147483647, state: "succeeded", outcome: "action" }));
    h.now = new Date(h.now.getTime() + 60_000);
    await runWith(h, projectStatus(dir));
    expect((await runWith(h, load(dir))).agents[0]?.state).toBe("restoring");
    h.now = new Date(h.now.getTime() + 60_000);
    await runWith(h, projectStatus(dir));
    expect((await runWith(h, load(dir))).agents[0]?.state).toBe("failed");
  });

  it("times a missing restore job from the restoring row, not the original launch", async () => {
    const { h, dir, request } = await setup();
    const receipt = await runWith(h, agentLaunch(dir, request));
    rmSync(join(h.home, ".local/state/muster/launches", `${receipt.jobId}.json`));
    h.now = new Date(h.now.getTime() + 300_000);
    await runWith(h, mutate(dir, project => Effect.succeed([{ ...project, agents: project.agents.map(row => ({ ...row, state: "restoring" as const, updatedAt: h.now.toISOString() })) }, undefined] as const)));
    h.now = new Date(h.now.getTime() + 119_999);
    await runWith(h, projectStatus(dir));
    expect((await runWith(h, load(dir))).agents[0]?.state).toBe("restoring");
    h.now = new Date(h.now.getTime() + 1);
    await runWith(h, projectStatus(dir));
    expect((await runWith(h, load(dir))).agents[0]?.state).toBe("failed");
  });

  it("refuses to close a launching row while its launch job has no outcome", async () => {
    const { h, dir, request } = await setup();
    await runWith(h, agentLaunch(dir, request));
    const error = await failWith(h, agentClose(dir, { name: "worker" }));
    expect(error.message).toContain("no outcome yet");
    expect(error.message).toContain("project_status");
    expect((await runWith(h, load(dir))).agents[0]?.state).toBe("launching");
  });

  it.each(["orphaned job", "missing job record"])("closes a launching row whose launch is over: %s", async kind => {
    const { h, dir, request } = await setup();
    const receipt = await runWith(h, agentLaunch(dir, request));
    const file = join(h.home, ".local/state/muster/launches", `${receipt.jobId}.json`);
    if (kind === "orphaned job") writeFileSync(file, JSON.stringify({ ...receipt.job, outcome: "action" }));
    else rmSync(file);
    const closed = await runWith(h, agentClose(dir, { name: "worker" }));
    expect(closed.row.state).toBe("closed");
    expect((await runWith(h, load(dir))).agents[0]?.state).toBe("closed");
  });

  it("preserves two concurrent reservations and completion patches", async () => {
    const { h, dir, request } = await setup();
    const receipts = await Promise.all(["one", "two"].map(name => runWith(h, agentLaunch(dir, { ...request, name }))));
    expect((await runWith(h, load(dir))).agents.map(row => row.name).sort()).toEqual(["one", "two"]);
    await Promise.all(receipts.map(receipt => runWith(h, runLaunchJob(dir, receipt.jobId!))));
    expect((await runWith(h, load(dir))).agents.map(row => row.state)).toEqual(["running", "running"]);
    expect(receipts.map(receipt => readLaunchJob(h.home, receipt.jobId).outcome)).toEqual(["action", "action"]);
  });

  it.each(["fork", "restore"] as const)("admits and completes %s through the same job path", async action => {
    const { h, dir, request } = await setup();
    await runWith(h, agentLaunchForeground(dir, request));
    if (action === "restore") await runWith(h, agentClose(dir, { name: "worker" }));
    const receipt = await runWith(h, agentLaunch(dir, { action, name: action === "fork" ? "child" : "worker", from: "worker" }));
    expect(receipt.row.state).toBe("launching");
    expect(receipt.job.priorState).toBe(action === "fork" ? "planned" : "closed");
    const result = await runWith(h, runLaunchJob(dir, receipt.jobId));
    expect(result.kind).toBe("action");
    expect((await runWith(h, load(dir))).agents.find(row => row.name === receipt.row.name)?.state).toBe("running");
  });

  it("marks a refused spawn failed and returns InputError immediately", async () => {
    const { h, dir, request } = await setup();
    spawned.fail = true;
    expect((await failWith(h, agentLaunch(dir, request)))._tag).toBe("InputError");
    expect((await runWith(h, load(dir))).agents[0]?.state).toBe("failed");
  });

  it.each([0, 1])("fails an early exit (%i) without an outcome and quotes the log tail", async code => {
    const { h, dir, request } = await setup();
    let id = "";
    spawned.afterSpawn = (child, args) => {
      id = (args[1] as string[]).at(-1)!;
      const job = readLaunchJob(h.home, id);
      writeFileSync(job.log, "old log line\n" + "context\n".repeat(19) + "Error: ENOENT: uv_cwd\n");
      child.exitCode = code;
      child.emit("exit", code, null);
    };
    const error = await failWith(h, agentLaunch(dir, request, 100));
    expect(error._tag).toBe("InputError");
    expect(error.message).toContain(`exit code ${code}`);
    expect(error.message).toContain("Error: ENOENT: uv_cwd");
    expect(error.message).toContain("restart this session");
    expect(error.message).not.toContain("old log line");
    expect(readLaunchJob(h.home, id)).toMatchObject({ pid: process.pid, state: "failed", outcome: "blocked" });
    const row = (await runWith(h, load(dir))).agents[0];
    expect(row?.state).toBe("failed");
    expect(row?.events?.at(-1)).toMatchObject({ type: "LAUNCH_FAILED", detail: error.message });
  });

  it("boots the real background helper even when the caller's cwd was deleted", async () => {
    const { h, dir, request } = await setup();
    const root = fileURLToPath(new URL("..", import.meta.url));
    const deleted = mkdtempSync(join(root, ".launch-cwd-"));
    try {
      const result = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), "--input-type=module", "-e", `
        import { rmdirSync } from "node:fs";
        import { Effect } from "effect";
        import { agentLaunch } from "./src/ops.ts";
        import { MusterEnv } from "./src/runtime.ts";
        import { harness, runWith } from "./src/test-support.ts";
        const [deleted, dir, home, root, request] = process.argv.slice(1);
        const h = harness();
        const env = { home, now: () => h.now, sessionId: h.sessionId, musterRoot: root,
          workerWorktree: h.workerWorktree, createId: () => "unused", sleep: Effect.sleep, emitPaneClose: h.emitPaneClose };
        process.chdir(deleted);
        rmdirSync(deleted);
        try { process.cwd(); throw new Error("fixture cwd is still readable"); }
        catch (error) { if (error.code !== "ENOENT") throw error; }
        const result = await runWith(h, agentLaunch(dir, JSON.parse(request), { startupWindowMs: 10_000 }).pipe(Effect.provideService(MusterEnv, env)));
        console.log(JSON.stringify(result.job));
      `, deleted, dir, h.home, root, JSON.stringify(request)], {
        cwd: root, encoding: "utf8", timeout: 15_000,
        env: { ...process.env, MUSTER_FLEET_COMPUTE: "off", HERDR_SOCKET_PATH: join(h.root, "no-herdr.sock") },
      });
      expect(result.status, result.stderr).toBe(0);
      const job = readLaunchJob(h.home, JSON.parse(result.stdout).id);
      // Herdr is deliberately unavailable. This is the real helper's normal report, not an unreported death.
      expect(job).toMatchObject({ outcome: "blocked", state: "failed" });
      const log = readFileSync(job.log, "utf8");
      expect(log).toContain("Launch worker failed:");
      expect(log).not.toContain("uv_cwd");
    } finally { rmSync(deleted, { force: true, recursive: true }); }
  }, 20_000);

  it("admits clone: true on a lane without its own repo, falling back to the project dir", async () => {
    const { h, dir, request } = await setup();
    const { cwd: _cwd, ...rest } = request;
    const result = await runWith(h, agentLaunch(dir, { ...rest, clone: true }));
    expect(result.jobId).toBeTruthy();
    expect(spawned.calls).toHaveLength(1);
  });

  it("refuses closed lanes before recording or spawning", async () => {
    const { h, dir, request } = await setup();
    await runWith(h, mutate(dir, project => Effect.succeed([{ ...project, lanes: project.lanes.map(lane => ({ ...lane, state: "closed" as const })) }, null] as const)));
    expect((await failWith(h, agentLaunch(dir, request)))._tag).toBe("InputError");
    expect(spawned.calls).toHaveLength(0);
  });

  it("validates a known remote machine locally and maps its reserved cwd without SSH", async () => {
    const { h, dir, request } = await setup();
    mkdirSync(join(h.home, ".config/muster"), { recursive: true });
    writeFileSync(join(h.home, ".config/muster/machines.json"), JSON.stringify({ remote: { herdr: "remote", ssh: "remote", paths: { [dir]: "/remote/source" }, musterExtension: "/remote/muster", workerWorktree: "/remote/worktree", env: {}, wrap: [] } }));
    h.proc = { run: () => Effect.promise(() => new Promise(() => {})) };
    const receipt = await runWith(h, agentLaunch(dir, { ...request, machine: "remote" }));
    expect(receipt.row).toMatchObject({ machine: "remote", cwd: "/remote/source", state: "launching" });
    expect(spawned.calls).toHaveLength(1);
  });

  it("keeps jobs across a stale-writer catalog rewrite without raising schema 4", async () => {
    const { h, dir, request } = await setup();
    const receipt = await runWith(h, agentLaunch(dir, request));
    const path = join(dir, ".brain/data/muster/project.json");
    const oldWriter = JSON.parse(readFileSync(path, "utf8"));
    expect(oldWriter.writerSchemaVersion).toBeLessThanOrEqual(4);
    expect(oldWriter.agents[0]).not.toHaveProperty("launchJob");
    writeFileSync(path, JSON.stringify(oldWriter));
    expect(readLaunchJob(h.home, receipt.jobId).pid).toBe(process.pid);
    expect((await runWith(h, runLaunchJob(dir, receipt.jobId))).kind).toBe("action");
    expect(readLaunchJob(h.home, receipt.jobId)).toMatchObject({ state: "succeeded", outcome: "action" });
  });

  it("boots the real CLI through its symlink from an unrelated cwd", () => {
    const h = harness();
    const link = join(h.root, "muster-launch");
    symlinkSync(fileURLToPath(new URL("../bin/muster-launch", import.meta.url)), link);
    const result = spawnSync(link, [], { cwd: h.root, encoding: "utf8" });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("usage: MUSTER_OWNER=");
    expect(result.stderr).not.toContain("ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING");
  });

  it("uses the shared foreground renderer for queued output", async () => {
    const { h, dir, request } = await setup();
    const result = await runWith(h, agentLaunchForeground(dir, request));
    const renderer = readFileSync(new URL("./extension-main.ts", import.meta.url), "utf8");
    expect(renderer).toContain("return launchResultText(result);");
    expect(launchResultText(result)).toContain("delivery: proven");
    // Nicodemus, 2026-10-11: an owner kept sending to a relaunched row's old name; the receipt names the mailbox.
    expect(launchResultText(result)).toContain(`Rat King name: async/${result.row.name} (send to this name`);
  });
});
