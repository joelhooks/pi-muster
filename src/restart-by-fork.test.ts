import { appendFileSync, chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentLaunch as agentLaunchPublic, agentLaunchForeground as agentLaunch, finishRestart, laneOpen, packetReport, packetVerify, projectOpen, projectStatus, projectUpdate } from "./ops.ts";
import { load, mutate, projectPath } from "./store.ts";
import { FakeHerdr, harness, makeRepo, runWith, sh } from "./test-support.ts";
import { MusterEnv, Proc, type EnvShape, type ProcShape } from "./runtime.ts";
import muster, { CARRIED_HEADER, registerRestartExit } from "./extension-main.ts";
import * as ops from "./ops.ts";
import { InputError } from "./errors.ts";
const sessionSuccessorsPath = (home: string) => join(home, ".local/state/muster/session-successors.jsonl");
import { snapshotRestartSession } from "./herdr.ts";
import { existsSync } from "node:fs";

beforeEach(() => { vi.stubEnv("MUSTER_FLEET_COMPUTE", "off"); vi.stubEnv("MUSTER_PROJECT", ""); vi.stubEnv("MUSTER_MACHINE", ""); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
async function setup(remote = false, role: "worker" | "desk" | "judge" = "worker", cloneOrigin?: "url" | "github" | "none", localWrap?: readonly string[], standing?: { risk: string; until: string }) {
  const h = harness();
  const dir = makeRepo(join(h.root, "repo"));
  const source = cloneOrigin ? join(h.root, "remote-source") : dir;
  const bareUrl = `file://${join(h.root, "upstream.git")}`;
  const upstream = cloneOrigin === "github" ? "https://github.com/muster-test/clone-origin.git" : bareUrl;
  if (cloneOrigin) {
    sh(h.root, "clone", "-q", "--bare", dir, join(h.root, "upstream.git"));
    sh(h.root, "clone", "-q", bareUrl, source);
    if (cloneOrigin === "github") {
      // Route this GitHub-shaped origin to the local bare repo, never the network.
      sh(source, "config", `url.${bareUrl}.insteadOf`, upstream);
      sh(source, "remote", "set-url", "origin", upstream);
    }
    if (cloneOrigin === "none") sh(source, "remote", "remove", "origin");
    // rift copies the source's origin, unlike the generic harness's plain git clone.
    const original = readFileSync(h.workerWorktree, "utf8");
    writeFileSync(h.workerWorktree, original.replace('git clone -q "$2" "$target"', () => `git clone -q "$2" "$target"
    git -C "$target" remote remove origin
    upstream=$(git -C "$2" config --get remote.origin.url 2>/dev/null || true)
    if [ -n "$upstream" ]; then git -C "$target" remote add origin "$upstream"; fi
    rewrite=$(git -C "$2" config --get-regexp '^url\\..*\\.insteadof$' || true)
    if [ -n "$rewrite" ]; then git -C "$target" config "\${rewrite%% *}" "\${rewrite#* }"; fi`));
  }
  await runWith(h, projectOpen({ dir, slug: "probe", outcome: "restart", reviewTrigger: "weekly", nextAction: "test", criticalPath: [], space: "w1", sidebar: false, ephemeral: true }));
  await runWith(h, laneOpen(dir, { slug: "work", label: "work", goal: "restart" }));
  const host = remote ? new FakeHerdr(h.home) : h.herdr;
  const proc: ProcShape = { run: (command, args, options) => {
    if (command === "sh" && args[1] === "command -v muster-heavy") return Effect.succeed({ code: 1, stdout: "", stderr: "" });
    if (args[0]?.endsWith("distill.cjs") && args[1] === "timeout") return h.proc.run(command, args, { ...options, timeoutMs: 40 });
    if (command === "ssh") {
      const script = args.at(-1) ?? "";
      if (script.includes("snapshotRestartSession")) return Effect.sync(() => {
        const quoted = [...script.matchAll(/'([^']*)'/g)].map(match => match[1]!);
        const at = quoted.map(arg => arg.endsWith(".jsonl")).lastIndexOf(true);
        snapshotRestartSession(quoted[at - 1]!, quoted[at]!, quoted[at + 1] || undefined);
        return { code: 0, stdout: "", stderr: "" };
      });
      if (script.includes("'muster-prerequisites'") || script.includes(" 'test'") || script.includes(" 'pi'")) return Effect.succeed({ code: 0, stdout: "", stderr: "" });
      return h.proc.run("sh", ["-c", script], { ...options, cwd: dir });
    }
    if (command === "pi") return Effect.succeed({ code: 0, stdout: "", stderr: "" });
    return h.proc.run(command, args, options);
  } };
  if (localWrap) {
    const path = join(h.home, ".config/muster/local.json");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ wrap: localWrap }));
  }
  const env: EnvShape = { home: h.home, now: () => h.now, sessionId: h.sessionId, paneId: undefined, musterRoot: dir, workerWorktree: h.workerWorktree,
    createId: () => "receipt", sleep: ms => Effect.sync(() => h.sleep(ms)), emitPaneClose: h.emitPaneClose,
    machines: { remote: { comms: { config: "/private/network.json" }, herdr: "remote", ssh: "remote", paths: { [dir]: source }, musterExtension: dir, workerWorktree: h.workerWorktree, env: { MUSTER_FLEET_COMPUTE: "off", HOME: h.home }, wrap: [] } },
    remoteHerdr: () => Effect.succeed(host.client()),
  };
  const run = <A, E>(effect: Effect.Effect<A, E, MusterEnv | Proc | import("./runtime.ts").Herdr | import("./runtime.ts").Comms>) => runWith(h, effect.pipe(Effect.provideService(MusterEnv, { ...env, sessionId: h.sessionId }), Effect.provideService(Proc, proc)));
  const launch = await run(agentLaunch(dir, { action: "launch", machine: remote ? "remote" : "local", name: "worker", role, lane: "work", label: "worker", cwd: dir, noSkills: true, prompt: "Initial work.", ...(cloneOrigin ? { clone: true } : {}), ...standing }));
  return { h, dir, source, upstream, host, run, launch, env, proc };
}

describe("standing role catalog metadata", () => {
  it("retains the risk and deadline through remote launch, restore and restart", async () => {
    const standing = { risk: "shared release files", until: "2026-12-15T17:00:00Z" };
    const s = await setup(true, "judge", undefined, undefined, standing);
    const readStanding = async () => {
      const catalog = await s.run(load(s.dir));
      expect(catalog.writerSchemaVersion).toBe(9);
      expect(catalog.agents).toHaveLength(1);
      expect(catalog.agents[0]).toMatchObject({ ...standing, role: "judge", machine: "remote" });
    };
    expect(s.launch.row).toMatchObject(standing);
    await readStanding();

    // The old pane is gone. Restore the same journal on the same machine without repeating the metadata.
    expect(s.host.panes.delete(s.launch.row.pane!.paneId)).toBe(true);
    await s.run(mutate(s.dir, p => Effect.succeed([
      { ...p, agents: p.agents.map(row => ({ ...row, state: "interrupted" as const })) }, undefined,
    ] as const)));
    const restored = await s.run(agentLaunch(s.dir, { action: "restore", name: s.launch.row.name }));
    expect(restored.row).toMatchObject(standing);
    await readStanding();

    const restarted = await s.run(agentLaunchPublic(s.dir, { action: "restart", name: s.launch.row.name }));
    expect(restarted.row.sessionId).not.toBe(restored.row.sessionId);
    expect(restarted.row).toMatchObject(standing);
    await readStanding();
  });

  it("keeps the previous writer stamp when a standing role omits both fields", async () => {
    const s = await setup(true, "judge");
    const catalog = await s.run(load(s.dir));
    expect(catalog.agents[0]).toMatchObject({ role: "judge", machine: "remote" });
    expect(catalog.agents[0]).not.toHaveProperty("risk");
    expect(catalog.agents[0]).not.toHaveProperty("until");
    expect(catalog.writerSchemaVersion).toBe(1);
  });
});

const workerWrap = ["/test/wrapper with spaces", "--name", "{name}", "--"];
const wrappedArgv = [workerWrap[0], "--name", "worker", "--", "pi"];
const wrappedExec = "exec '/test/wrapper with spaces' '--name' 'worker' '--' 'pi'";

describe("local worker wrapping", () => {
  it("reads the worker argv prefix and stamps fresh launch, restore and restart", async () => {
    const s = await setup(false, "worker", undefined, workerWrap);
    expect(s.host.launcherScripts.at(-1)).toContain(wrappedExec);
    const check = (row: typeof s.launch.row) => {
      expect(row.restore?.argv.slice(0, 5)).toEqual(wrappedArgv);
      expect(row.restore?.env.MUSTER_PROJECT_SLUG).toBe("probe");
      expect(JSON.parse(row.restore!.env.MUSTER_REMOTE_ROW!)).toMatchObject({ name: row.name, sessionId: row.sessionId, machine: "local" });
      expect(row.restore?.env.MUSTER_MACHINE).toBeUndefined();
    };
    check(s.launch.row);
    const orig = s.proc.run;
    vi.spyOn(s.proc, "run").mockImplementation((command, args, opts) => args.at(-1)?.includes("const {row,project}=")
      ? Effect.succeed({ code: 0, stdout: "scope fixture", stderr: "" }) : orig(command, args, opts));
    const closed = await s.run(ops.agentClose(s.dir, { name: "worker" }));
    expect(closed.restore.argv.slice(0, 5)).toEqual(wrappedArgv);
    const restored = await s.run(agentLaunch(s.dir, { action: "restore", name: "worker" }));
    check(restored.row);
    expect(s.host.launcherScripts.at(-1)).toContain(`${wrappedExec} '--session'`);
    const restarted = await s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }));
    check(restarted.row);
    expect(s.host.launcherScripts.at(-1)).toContain(`${wrappedExec} '--fork'`);
    expect(s.host.launcherScripts.at(-1)).toContain(`"sessionId":"${restarted.row.sessionId}"`);
  });

  it.each([["desk", workerWrap], ["worker", undefined]] as const)("keeps %s unwrapped without an applicable local config", async (role, config) => {
    const s = await setup(false, role, undefined, config);
    const restarted = await s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }));
    expect(s.host.launcherScripts.every(script => script.includes("\nexec 'pi' ") && !script.includes("MUSTER_REMOTE_ROW"))).toBe(true);
    expect(restarted.row.restore?.argv[0]).toBe("--session");
  });
});

describe("replacement rename", () => {
  it.each([
    { remote: false, agent: undefined, verdict: "live", renamed: true },
    { remote: true, agent: "claude", verdict: "live", renamed: true },
    { remote: true, agent: undefined, verdict: "absent", renamed: false, pending: "is no longer the same live Pi" },
    { remote: true, agent: undefined, verdict: "offline", renamed: false, pending: "Pi process unverified" },
    { remote: false, agent: undefined, verdict: "changed", renamed: false, pending: "is no longer the same live Pi" },
    { remote: false, agent: undefined, verdict: "replaced-during-probe", renamed: false, pending: "is no longer the same live Pi" },
  ])("checks the replacement for rename ($remote / $agent / $verdict)", async ({ remote, agent, verdict, renamed, pending }) => {
    const s = await setup(remote, "worker", undefined, workerWrap);
    const old = s.launch.row;
    const handle = s.host.handle.bind(s.host);
    vi.spyOn(s.host, "handle").mockImplementation((method, params) => {
      const result = handle(method, params);
      if (method === "pane.send_input" && params.pane_id !== old.pane!.paneId && String(params.text).startsWith("exec sh ")) {
        const pane = s.host.panes.get(String(params.pane_id))!;
        if (agent) pane.agent = agent;
        else delete pane.agent;
        if (verdict === "changed") pane.terminal_id = "other-terminal";
      }
      return result;
    });
    const orig = s.proc.run;
    const probes: string[] = [];
    vi.spyOn(s.proc, "run").mockImplementation((command, args, opts) => {
      if (!args.some(arg => arg.includes("muster Pi process probe"))) return orig(command, args, opts);
      expect(command).toBe(remote ? "ssh" : "node");
      probes.push(args.join(" "));
      if (verdict === "offline") return Effect.succeed({ code: 255, stdout: "", stderr: "probe unavailable" });
      if (verdict === "replaced-during-probe") {
        s.host.panes.get(args[3]!)!.terminal_id = "other-terminal";
        return Effect.succeed({ code: 0, stdout: '"live"', stderr: "" });
      }
      return Effect.succeed({ code: 0, stdout: JSON.stringify(verdict), stderr: "" });
    });
    s.host.calls.length = 0;
    const result = await s.run(agentLaunch(s.dir, { action: "restart", name: old.name }));
    const replacement = result.row.pane!.paneId;
    expect(s.host.calls.some(call => call.method === "agent.rename" && call.params.target === replacement)).toBe(renamed);
    expect(probes).toHaveLength(verdict === "changed" ? 0 : 1);
    if (probes.length) expect(probes[0]).toContain(replacement);
    expect(result.notes.join("\n")).toContain(renamed ? `renamed ${replacement} to ${old.name}` : `rename pending: replacement ${replacement}/${result.row.pane!.terminalId} ${pending}`);
  });
});

describe("restart source proof", () => {
  it.each([false, true])("uses a wrapped source in its known terminal when Herdr misses Pi (remote %s)", async remote => {
    const s = await setup(remote, "worker", undefined, workerWrap);
    const old = s.launch.row;
    const pane = s.host.panes.get(old.pane!.paneId)!;
    delete pane.agent;
    pane.agent_session = { agent: "claude", kind: "id", source: "herdr:claude", value: "not-a-pi-session" };
    const orig = s.proc.run;
    const probes: unknown[] = [];
    vi.spyOn(s.proc, "run").mockImplementation((command, args, opts) => {
      if (!args.at(-1)?.includes("const {row,project}=")) return orig(command, args, opts);
      probes.push(JSON.parse(opts!.input!));
      expect(command).toBe(remote ? "ssh" : "node");
      return Effect.succeed({ code: 0, stdout: "proven", stderr: "" });
    });
    const result = await s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }));
    expect(result.row.sessionId).not.toBe(old.sessionId);
    expect(result.notes.join(" ")).toContain("restart source proven by worker scope and pane binding");
    expect(probes).toEqual([expect.objectContaining({ action: "restart", row: old }), expect.objectContaining({ action: "restart", row: old })]);
  });

  it("does not guess the live Pi for a stale closed row; restarts only the explicit pane and session", async () => {
    const s = await setup(false, "desk");
    const live = s.launch.row;
    await s.run(mutate(s.dir, project => Effect.succeed([{ ...project, agents: project.agents.map(row => row.name === live.name ? { ...row, state: "closed" as const, pane: null, sessionId: "old-session", sessionFile: "/unused_old-session.jsonl" } : row) }, undefined] as const)));
    await expect(s.run(agentLaunch(s.dir, { action: "restart", name: live.name }))).rejects.toThrow("supply pane and session");
    const opts = { action: "restart" as const, name: live.name, pane: live.pane!.paneId };
    await expect(s.run(agentLaunch(s.dir, { ...opts, session: "wrong-session" }))).rejects.toThrow("proven session id");
    const result = await s.run(agentLaunch(s.dir, { ...opts, session: live.sessionId }));
    expect(result.row.state).toBe("running");
    expect(result.row.parentSessionFile).toBe(live.sessionFile);
    expect(result.row.events?.filter(event => event.type !== "SCRATCH_OWNED").map(event => [event.type, event.detail.split(/:? (?:restart|onto) /)[0]])).toEqual([
      ["SESSION_REBOUND", `old-session -> ${live.sessionId}`], ["RESTARTED", `${live.sessionId} -> ${result.row.sessionId}`]]);
    expect(s.host.panes.get(live.pane!.paneId)?.terminal_id).toBe(live.pane!.terminalId);
  });
});

describe("distilled restart integration", () => {
  async function configured(mode = "ok", role: "desk" | "worker" = "desk", remote = false, where: "project" | "fleet" = "project", fleet: { minMb?: number | undefined; extension?: true } = {}) {
    const s = await setup(remote, role);
    const file = s.launch.row.sessionFile!;
    for (let i = 0; i < 12; i++) appendFileSync(file, JSON.stringify({ type: "message", id: `pad${i}`, parentId: null, message: { role: "user", content: [{ type: "text", text: "padding".repeat(200) }] } }) + "\n");
    appendFileSync(file, JSON.stringify({ type: "custom", customType: "pi-until-started", data: { receipt: { id: "parentOnly", label: "removed watch", kind: "recurring" } } }) + "\n");
    const script = join(s.h.root, "distill.cjs");
    writeFileSync(script, `const fs = require('node:fs'), crypto = require('node:crypto');
const [mode, parent, child] = process.argv.slice(2);
const bytes = fs.readFileSync(parent);
fs.writeFileSync(parent + '.called', bytes);
if (mode === 'exit') process.exit(7);
if (mode === 'timeout') { setInterval(() => {}, 1000); return; }
if (mode === 'json') { console.log('bad json'); return; }
const lines = bytes.toString().trim().split('\\n');
const kept = lines.filter((line, i) => i === 0 || line.includes('thinking_level_change') || line.includes('"role":"system"'));
kept.push(JSON.stringify({type: 'custom', customType: 'pi-until-started', data: {receipt: {id: 'childOnly', label: 'child watch', kind: 'recurring'}}}));
if (mode === 'newid') { const h = JSON.parse(kept[0]); h.id = 'fresh-' + h.id; kept[0] = JSON.stringify(h); }
const output = kept.join('\\n') + '\\n';
if (mode !== 'missing') fs.writeFileSync(child, output, {flag: 'wx'});
console.log(JSON.stringify({pivotAllowed: mode !== 'pivot', parentBytes: bytes.length, childBytes: mode === 'cut' ? bytes.length : Buffer.byteLength(output), child, parentSha256: crypto.createHash('sha256').update(bytes).digest('hex')}));`);
    const policy = { command: [process.execPath, script, mode], minMb: mode === "small" ? 64 : 0 };
    const { extension, ...settings } = fleet;
    const extensionPath = join(s.dir, "session-ref.ts");
    if (extension) writeFileSync(extensionPath, "");
    if (where === "project") await s.run(projectUpdate(s.dir, { policy: { distill: policy } }));
    else {
      mkdirSync(join(s.h.home, ".config/muster"), { recursive: true });
      writeFileSync(join(s.h.home, ".config/muster/distill.json"), JSON.stringify({ ...policy, ...settings, ...(extension ? { extensions: [extensionPath] } : {}) }));
    }
    return { ...s, oldBytes: readFileSync(file, "utf8"), file, extensionPath };
  }
  // Joel, 2026-11-11: "so lets fix it and remove dupes and other bullshit and gove it a clean hostory". One fleet file
  // turns distill on for every project without its own policy.distill; the child's session_ref loads with it.
  it("applies the fleet distill file to a project without its own policy, and loads its extensions only on the child", async () => {
    const s = await configured("ok", "desk", false, "fleet", { extension: true });
    const result = await s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }));
    expect(result.argv[result.argv.indexOf("--fork") + 1]).toContain("/distilled-");
    expect(result.argv.join(" ")).toContain(`-e ${s.extensionPath}`);
    expect(result.row.profile.extensions).toContain(s.extensionPath);
    expect(readFileSync(s.file, "utf8")).toBe(s.oldBytes);
    const fallback = await configured("pivot", "desk", false, "fleet", { extension: true });
    const kept = await fallback.run(agentLaunch(fallback.dir, { action: "restart", name: "worker" }));
    expect(kept.argv.join(" ")).not.toContain("session-ref");
    expect(kept.row.profile.extensions).not.toContain("/srv/distill/session-ref.ts");
  });
  it("keeps the row's Rat King succession when the distiller hands back a child with a fresh session id", async () => {
    const s = await configured("newid");
    const result = await s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }));
    expect(result.argv[result.argv.indexOf("--fork") + 1]).toContain("/restart-");
    expect(result.notes.join("\\n")).toContain("child session id differs");
  });
  it("defaults the fleet file to 500 MiB, and a project's distill: null opts out", async () => {
    const s = await configured("ok", "desk", false, "fleet", { minMb: undefined });
    const small = await s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }));
    expect(small.argv[small.argv.indexOf("--fork") + 1]).toContain("/restart-");
    expect(small.notes.join("\n")).toContain("< 500 MiB");
    const off = await configured("ok", "desk", false, "fleet");
    await off.run(projectUpdate(off.dir, { policy: { distill: null } }));
    const result = await off.run(agentLaunch(off.dir, { action: "restart", name: "worker" }));
    expect(result.argv[result.argv.indexOf("--fork") + 1]).toContain("/restart-");
    expect(result.notes.some(n => n.startsWith("distill skipped:"))).toBe(false);
  });
  it("says why a broken fleet file is off, and restarts as before", async () => {
    const s = await configured("ok", "desk", false, "fleet");
    writeFileSync(join(s.h.home, ".config/muster/distill.json"), "{ not json");
    const result = await s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }));
    expect(result.argv[result.argv.indexOf("--fork") + 1]).toContain("/restart-");
    expect(result.notes.join("\n")).toContain("fleet distill off:");
  });
  it("distills a standing fork's parent the same way, and never a worker fork's", async () => {
    const s = await configured("ok", "desk", false, "fleet", { extension: true });
    const fork = await s.run(agentLaunch(s.dir, { action: "fork", name: "side", from: "worker", role: "desk", lane: "work", label: "side", slot: "split" }));
    const source = fork.argv[fork.argv.indexOf("--fork") + 1]!;
    expect(source).toContain("/distilled-fork-side-");
    expect(fork.row.profile.extensions).toContain(s.extensionPath);
    expect(readFileSync(s.file, "utf8")).toBe(s.oldBytes);
    const worker = await s.run(agentLaunch(s.dir, { action: "fork", name: "copy", from: "worker", role: "worker", lane: "work", label: "copy", slot: "split" }));
    expect(worker.argv[worker.argv.indexOf("--fork") + 1]).toBe(s.file);
    const failed = await configured("pivot", "desk", false, "fleet");
    const plain = await failed.run(agentLaunch(failed.dir, { action: "fork", name: "side", from: "worker", role: "desk", lane: "work", label: "side", slot: "split" }));
    expect(plain.argv[plain.argv.indexOf("--fork") + 1]).toBe(failed.file);
    expect(plain.notes.join("\n")).toContain("pivotAllowed false");
    const { readdirSync } = await import("node:fs");
    expect(readdirSync(join(failed.h.home, ".local/state/muster/restart-snapshots")).filter(f => f.startsWith("fork-") && f.endsWith(".jsonl"))).toEqual([]);
  });
  it("forks the child, records byte detail, and proves the child's smaller first-turn/watch boundary", async () => {
    const s = await configured();
    const result = await s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }));
    const source = result.argv[result.argv.indexOf("--fork") + 1]!;
    expect(source).toContain("/distilled-");
    // The row's restore ancestry stays the original live session; the argv alone names the pivot input.
    expect(result.row.parentSessionFile).toBe(s.file);
    expect(result.row.delivery).toBe("proven");
    expect([...(result.row.events ?? [])].reverse().find(e => e.type === "RESTARTED")?.detail).toMatch(/; distilled \d+ -> \d+$/);
    expect(result.notes.join("\n")).toContain("childOnly");
    expect(result.notes.join("\n")).not.toContain("parentOnly");
    expect(readFileSync(s.file, "utf8")).toBe(s.oldBytes);
    const snapshots = join(s.h.home, ".local/state/muster/restart-snapshots");
    const { readdirSync } = await import("node:fs");
    const snapshot = join(snapshots, readdirSync(snapshots).find(f => f.startsWith("restart-") && f.endsWith(".jsonl"))!);
    // The snapshot is now the archive backing the child's stubs: it survives restart, byte-for-byte.
    expect(existsSync(snapshot)).toBe(true);
    expect(readFileSync(snapshot)).toEqual(readFileSync(snapshot + ".called"));
  });
  it.each([
    ["pivot", "pivotAllowed false"], ["cut", "cut 0 < 0.5"], ["missing", "ENOENT"], ["exit", "exited 7"],
    ["timeout", "timed out"], ["json", "SyntaxError"], ["small", "< 64 MiB"], ["idle", "not settled idle"],
  ])("%s forks the full snapshot with a skip note", async (mode, note) => {
    const s = await configured(mode);
    if (mode === "idle") s.host.panes.get(s.launch.row.pane!.paneId)!.agent_status = "working";
    const result = await s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }));
    const source = result.argv[result.argv.indexOf("--fork") + 1]!;
    expect(source).toContain("/restart-"); expect(source).not.toContain("/distilled-");
    expect(result.notes.filter(n => n.startsWith("distill skipped:"))).toHaveLength(1);
    expect(result.notes.join("\n")).toContain(note);
    expect([...(result.row.events ?? [])].reverse().find(e => e.type === "RESTARTED")?.detail).not.toContain("distilled");
    expect(readFileSync(s.file, "utf8")).toBe(s.oldBytes);
    // A busy host can kill the "timeout" distiller before it writes its receipt; the other modes prove the bytes.
    if (!["small", "idle", "timeout"].includes(mode)) expect(readFileSync(source)).toEqual(readFileSync(source + ".called"));
  });
  it("keeps the full snapshot when disabled, when a worker, or when remote", async () => {
    for (const mode of ["off", "worker", "remote"]) {
      const s = await configured("ok", mode === "worker" ? "worker" : "desk", mode === "remote");
      if (mode === "off") await s.run(projectUpdate(s.dir, { policy: { distill: null } }));
      const result = await s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }));
      const source = result.argv[result.argv.indexOf("--fork") + 1]!;
      expect(source).toContain("/restart-"); expect(source).not.toContain("/distilled-");
      expect(existsSync(source + ".called")).toBe(false);
      expect(readFileSync(s.file, "utf8")).toBe(s.oldBytes);
      if (mode === "remote") expect(result.notes.join("\n")).toContain("distill: local rows only");
      if (mode === "worker") expect(result.notes.join("\n")).toContain("not standing");
      if (mode === "off") expect(result.notes.some(n => n.startsWith("distill skipped:"))).toBe(false);
    }
  });
});

describe("remote clone origins", () => {
  it.each(["url", "github"] as const)("launch keeps the %s upstream URL and records the mapped source separately", async kind => {
    const s = await setup(true, "worker", kind);
    expect(sh(s.launch.row.cwd, "config", "--get", "remote.origin.url").trim()).toBe(s.upstream);
    expect(sh(s.launch.row.cwd, "remote", "get-url", "source").trim()).toBe(s.source);
    expect(s.source).not.toBe(s.dir);
  });

  it("launch and restart retain the mapped-path origin fallback for a bundle source", async () => {
    const s = await setup(true, "worker", "none");
    const cwd = s.launch.row.cwd;
    expect(sh(cwd, "remote", "get-url", "origin").trim()).toBe(s.source);
    expect(sh(cwd, "remote", "get-url", "source").trim()).toBe(s.source);
    sh(cwd, "remote", "remove", "origin");
    await s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }));
    expect(sh(cwd, "remote", "get-url", "origin").trim()).toBe(s.source);
  });

  it("restart heals an overwritten origin and resets source to the mapped path", async () => {
    const s = await setup(true, "worker", "url");
    const cwd = s.launch.row.cwd;
    sh(cwd, "remote", "set-url", "origin", s.source);
    sh(cwd, "remote", "set-url", "source", s.dir);
    await s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }));
    expect(sh(cwd, "remote", "get-url", "origin").trim()).toBe(s.upstream);
    expect(sh(cwd, "remote", "get-url", "source").trim()).toBe(s.source);
  });

  it("restart leaves a deliberate worker origin untouched and adds a missing source", async () => {
    const s = await setup(true, "worker", "url");
    const cwd = s.launch.row.cwd;
    const deliberate = `file://${join(s.h.root, "deliberate.git")}`;
    sh(cwd, "remote", "set-url", "origin", deliberate);
    sh(cwd, "remote", "remove", "source");
    await s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }));
    expect(sh(cwd, "remote", "get-url", "origin").trim()).toBe(deliberate);
    expect(sh(cwd, "remote", "get-url", "source").trim()).toBe(s.source);
  });

  it("restart does not heal from a path-valued source origin", async () => {
    const s = await setup(true, "worker", "url");
    const cwd = s.launch.row.cwd;
    sh(cwd, "remote", "set-url", "origin", s.source);
    sh(s.source, "remote", "set-url", "origin", join(s.h.root, "upstream.git"));
    await s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }));
    expect(sh(cwd, "remote", "get-url", "origin").trim()).toBe(s.source);
  });
});

describe("restart by fork", () => {
  it.each([false, true])("a non-owner restarts its own session from a moved pane (remote %s)", async remote => {
    const s = await setup(remote);
    const old = s.launch.row;
    s.h.sessionId = old.sessionId;
    await s.run(mutate(s.dir, p => Effect.succeed([{ ...p, agents: p.agents.map(row => ({ ...row, owner: "other-owner" })) }, undefined] as const)));
    s.host.panes.delete(old.pane!.paneId);
    const moved = s.host.addPane("w1", "moved-tab", s.dir);
    moved.agent = "pi"; moved.agent_session = { source: "pi", agent: "pi", kind: "path", value: old.sessionFile! };
    const result = await s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }));
    expect(result.row.owner).toBe("other-owner");
    expect(result.row.sessionId).not.toBe(old.sessionId);
    expect("endSession" in result ? result.endSession?.oldPane : undefined).toMatchObject({ paneId: moved.pane_id, terminalId: moved.terminal_id, openedByMuster: false });
    expect(s.host.calls.filter(call => ["pane.send_input", "pane.send_keys", "pane.close"].includes(call.method) && call.params.pane_id === moved.pane_id)).toEqual([]);
  });

  // Ernestine, 2026-10-17: rat-king 0b233bf renamed a restarted desk because a fork answering to its parent's name is a
  // sibling to pi-ratking. A restart says it succeeds the parent, for this launch only.
  it("restart keeps the row's Rat King name and names the session it succeeds, without saving that on the row", async () => {
    const s = await setup();
    const old = s.launch.row;
    const name = old.restore?.env.RATKING_NAME;
    expect(name).toMatch(/\/w1$|\//);
    const result = await s.run(agentLaunch(s.dir, { action: "restart", name: old.name }));
    const script = s.host.launcherScripts.at(-1)!;
    expect(script).toContain(`RATKING_SUCCEEDS='${old.sessionId}'`);
    expect(script).toContain(`RATKING_NAME='${name}'`);
    // pi-until hands watches only to the exact successor session, the --session-id this restart passes.
    expect(result.row.sessionId).not.toBe(old.sessionId);
    expect(script).toContain(`PI_UNTIL_SUCCESSOR_ID='${result.row.sessionId}'`);
    expect(script).toMatch(new RegExp(`--session-id'? '?${result.row.sessionId}`));
    expect(result.row.restore?.env.RATKING_NAME).toBe(name);
    expect(result.row.restore?.env).not.toHaveProperty("RATKING_SUCCEEDS");
    expect(result.row.restore?.env).not.toHaveProperty("PI_UNTIL_SUCCESSOR_ID");
  });

  // Switchboard, 2026-10-19: restoring a session that a restart forked claimed `<row>-<label>`, since pi-ratking reads
  // its resume as a fork. The restore names the parent it succeeds, and adds extensions instead of replacing them.
  it("a restore of a restarted session names the session it succeeds and keeps the row's extensions", async () => {
    const s = await setup();
    const old = s.launch.row;
    const restarted = await s.run(agentLaunch(s.dir, { action: "restart", name: old.name }));
    // The journal Pi writes for the fork: its header names the restart snapshot, whose header is the old session.
    const snapshot = join(dirname(old.sessionFile!), "snapshot.jsonl");
    writeFileSync(snapshot, readFileSync(old.sessionFile!, "utf8"));
    const journal = join(dirname(old.sessionFile!), `fork_${restarted.row.sessionId}.jsonl`);
    writeFileSync(journal, `${JSON.stringify({ type: "session", version: 3, id: restarted.row.sessionId, parentSession: snapshot })}\n`);
    expect(JSON.parse(readFileSync(snapshot, "utf8").split("\n")[0]!).id).toBe(old.sessionId);
    const extensions = ["bridge.ts", "ratking.ts", "state.ts"].map(name => join(s.dir, name));
    for (const name of extensions) writeFileSync(name, "");
    await s.run(mutate(s.dir, p => Effect.succeed([{ ...p, agents: p.agents.map(row => row.name === "worker" ? { ...row, sessionFile: journal, profile: { ...row.profile, extensions: extensions.slice(0, 2) } } : row) }, undefined] as const)));
    await s.run(ops.agentClose(s.dir, { name: "worker" }));
    const restored = await s.run(agentLaunch(s.dir, { action: "restore", name: "worker", extensions: extensions.slice(1).reverse() }));
    const script = s.host.launcherScripts.at(-1)!;
    expect(script).toContain(`RATKING_SUCCEEDS='${s.launch.row.sessionId}'`);
    expect(restored.row.restore?.env).not.toHaveProperty("RATKING_SUCCEEDS");
    expect(restored.row.profile.extensions).toEqual(extensions);
  });

  it("a restart adds named extensions and env to the row and the new pane's launch", async () => {
    const s = await setup();
    const old = s.launch.row;
    const bridge = join(s.dir, "bridge.ts"), peons = join(s.dir, "peons"), nested = join(peons, "extensions/pi");
    mkdirSync(nested, { recursive: true });
    writeFileSync(bridge, "");
    await s.run(mutate(s.dir, p => Effect.succeed([{ ...p, agents: p.agents.map(row => row.name === old.name ? { ...row, profile: { ...row.profile, extensions: [bridge], env: { KEEP: "1" } } } : row) }, undefined] as const)));
    const result = await s.run(agentLaunch(s.dir, { action: "restart", name: old.name, extensions: [peons, bridge], env: { PEONS_ON: "1" } }));
    expect(result.row.profile.extensions).toEqual([bridge, peons]);
    expect(result.row.profile.env).toEqual({ KEEP: "1", PEONS_ON: "1" });
    const script = s.host.launcherScripts.at(-1)!;
    expect(script).toContain(peons);
    expect(script).toContain("PEONS_ON='1'");
    const dropped = await s.run(agentLaunch(s.dir, { action: "restart", name: old.name, extensions: [`!${peons}`, nested] }));
    expect(dropped.row.profile.extensions).toEqual([bridge, nested]);
    expect(s.host.launcherScripts.at(-1)!).not.toContain(`'${peons}'`);
  });

  // Switchboard, 2026-10-26: the AIH desk restarted with compactAt 400000, and the row and the new Pi kept 120000.
  it("a restart applies a named compactAt to the row and the new pane, and keeps it on a later plain restart", async () => {
    const s = await setup();
    const old = s.launch.row;
    const result = await s.run(agentLaunch(s.dir, { action: "restart", name: old.name, compactAt: 400_000 }));
    expect(result.row.profile.compactAt).toBe(400_000);
    expect(s.host.launcherScripts.at(-1)!).toMatch(/--compact-at'? '?400000/);
    const again = await s.run(agentLaunch(s.dir, { action: "restart", name: old.name }));
    expect(again.row.profile.compactAt).toBe(400_000);
    const off = await s.run(agentLaunch(s.dir, { action: "restart", name: old.name, compactAt: null }));
    expect(off.row.profile.compactAt).toBeNull();
    expect(s.host.launcherScripts.at(-1)!).toMatch(/--compact-at'? '?off/);
  });

  // Poppins, 2026-10-27: restart took noSkills and dropped it, so the lean desk kept its full skills section.
  it("a restart applies a named noSkills, keeps it on a later plain restart, and refuses profile arguments it cannot apply", async () => {
    const s = await setup();
    const old = s.launch.row;
    expect(old.profile.noSkills).toBe(true);
    const on = await s.run(agentLaunch(s.dir, { action: "restart", name: old.name, noSkills: false }));
    expect(on.row.profile.noSkills).toBe(false);
    expect(s.host.launcherScripts.at(-1)!).not.toMatch(/'?-ns'?/);
    const result = await s.run(agentLaunch(s.dir, { action: "restart", name: old.name, noSkills: true }));
    expect(result.row.profile.noSkills).toBe(true);
    expect(s.host.launcherScripts.at(-1)!).toMatch(/'?-ns'?/);
    const again = await s.run(agentLaunch(s.dir, { action: "restart", name: old.name }));
    expect(again.row.profile.noSkills).toBe(true);
    const refused = await s.run(agentLaunch(s.dir, { action: "restart", name: old.name, skills: ["x"], appendSystemPrompt: ["/x/p.md"] }).pipe(Effect.flip));
    expect(refused.message).toContain("restart does not apply skills, appendSystemPrompt");
  });

  // Lean Loadout (Joel, desk page sb-desk-20261022c): a role's tools, env and prompt files come from the project policy on
  // every restart, so clearing the policy and restarting rolls the row back.
  it.each([false, true])("restart applies the role policy's tools, env and prompt files, and drops them once cleared (remote %s)", async remote => {
    const s = await setup(remote);
    const names = join(s.dir, "skill-names.txt"); writeFileSync(names, "muster\n");
    await s.run(projectUpdate(s.dir, { policy: { roles: { worker: { tools: ["read", "bash", "codemode", "packet_report"], env: { LEAN_LOADOUT_READONLY: "1" }, appendSystemPrompt: [names] } } } }));
    const lean = await s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }));
    expect(lean.row.profile.policy).toMatchObject({ tools: ["read", "bash", "codemode", "packet_report"], env: { LEAN_LOADOUT_READONLY: "1" } });
    const leanScript = s.host.launcherScripts.at(-1)!;
    expect(leanScript).toContain("'--tools' 'read,bash,codemode,packet_report'");
    expect(leanScript).toContain("LEAN_LOADOUT_READONLY='1'");
    expect(leanScript).toContain(names);
    await s.run(projectUpdate(s.dir, { policy: { roles: { worker: { tools: null, env: {}, appendSystemPrompt: [] } } } }));
    const back = await s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }));
    expect(back.row.profile.policy).toBeUndefined();
    // A remote row's env carries its own recorded restore command for the session it replaced; check the launch itself.
    const backScript = s.host.launcherScripts.at(-1)!.replace(/export MUSTER_REMOTE_ROW='(?:[^']|'\\'')*'/, "");
    expect(backScript).not.toContain("--tools");
    expect(backScript).not.toContain("LEAN_LOADOUT_READONLY");
    expect(backScript).not.toContain(names);
  });

  // Joel, desk page sb-desk-live 2026-10-26, card 013d9e0c "lanetools": yes. Servo's pennywise retro: a credential lane
  // ran with the full toolset because tools were only project-wide.
  it.each([false, true])("a lane's workerTools replace the worker role's tools at restart, keep its env, and clear back (remote %s)", async remote => {
    const s = await setup(remote);
    await s.run(projectUpdate(s.dir, { policy: { roles: { worker: { tools: ["read", "bash", "codemode", "packet_report", "edit"], env: { LEAN_LOADOUT_READONLY: "1" } } } } }));
    const set = await s.run(laneOpen(s.dir, { slug: "work", workerTools: ["read", "bash", "codemode", "packet_report"] }));
    expect(set.lane.workerTools).toEqual(["read", "bash", "codemode", "packet_report"]);
    expect(set.note).toContain("workerTools read,bash,codemode,packet_report");
    const narrow = await s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }));
    expect(narrow.row.profile.policy).toMatchObject({ tools: ["read", "bash", "codemode", "packet_report"], env: { LEAN_LOADOUT_READONLY: "1" } });
    expect(s.host.launcherScripts.at(-1)!).toContain("'--tools' 'read,bash,codemode,packet_report'");
    // Tin-Tin, #50 review: a loadout refusal names the lane list it came from, not the role policy.
    const system = (names: string[]) => ({ type: "message", message: { role: "system", content: [], toolsAdded: names.map(name => ({ name })) } });
    s.host.turnEntries = [system(["read", "bash", "codemode"])];
    const refused = await s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }).pipe(Effect.flip));
    expect(refused.message).toContain("tool loadout: packet_report not active");
    expect(refused.message).toContain("Fix lane work workerTools with lane_open, then restart again");
    s.host.turnEntries = [];
    const cleared = await s.run(laneOpen(s.dir, { slug: "work", workerTools: null }));
    expect(cleared.lane).not.toHaveProperty("workerTools");
    await expect(s.run(laneOpen(s.dir, { slug: "work", workerTools: ["read", "--no-tools"] }))).rejects.toThrow('workerTools: "--no-tools" is not a tool name');
    expect((await s.run(load(s.dir))).lanes.find(lane => lane.slug === "work")).not.toHaveProperty("workerTools");
  });

  // Tin-Tin and Switchboard, #22 review: Pi's --tools drops unknown names silently, so a fork that restored a loadout
  // without a listed tool must not replace a working agent.
  it.each([false, true])("restart refuses a replacement missing a policy tool and keeps the old agent (remote %s)", async remote => {
    const s = await setup(remote);
    const old = s.launch.row;
    await s.run(projectUpdate(s.dir, { policy: { roles: { worker: { tools: ["read", "bash", "packet_report"] } } } }));
    const system = (names: string[]) => ({ type: "message", message: { role: "system", content: [], toolsAdded: names.map(name => ({ name })) } });
    s.host.turnEntries = [system(["read", "bash", "edit"]), { type: "message", message: { role: "system", content: [], toolsRemoved: [{ name: "edit" }] } }];
    const refused = await s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }).pipe(Effect.flip));
    expect(refused.message).toContain("restart failed before rebind: tool loadout: packet_report not active");
    expect(refused.message).toContain("active: read, bash");
    expect(refused.message).toContain("old agent untouched");
    expect((await s.run(load(s.dir))).agents.find(row => row.name === "worker")).toMatchObject({ sessionId: old.sessionId, pane: old.pane });
    s.host.turnEntries = [system(["read", "bash", "packet_report", "codemode"])];
    const restarted = await s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }));
    expect(restarted.row.sessionId).not.toBe(old.sessionId);
    expect(restarted.notes.join("\n")).toContain("⚠ tool loadout: active beyond the role policy: codemode");
  });

  it("a session with no parent names no successor", () => {
    const root = mkdtempSync(join(tmpdir(), "succession-"));
    const lone = join(root, "lone.jsonl");
    writeFileSync(lone, `${JSON.stringify({ type: "session", id: "lone" })}\n`);
    const parent = join(root, "parent.jsonl");
    writeFileSync(parent, `${JSON.stringify({ type: "session", id: "old-session" })}\n{"type":"message"}\n`);
    const child = join(root, "child.jsonl");
    writeFileSync(child, `${JSON.stringify({ type: "session", id: "new-session", parentSession: parent })}\n`);
    expect(ops.resumeSuccession(lone)).toBeNull();
    expect(ops.resumeSuccession(child)).toBe("old-session");
    expect(ops.resumeSuccession(join(root, "missing.jsonl"))).toBeNull();
    expect(ops.resumeSuccession(null)).toBeNull();
  });

  // Ernestine SOP, 2026-10-12: a provider switch happens only by restart with model; restart used to ignore model.
  it("switches the model and thinking at the fork when restart names them, and keeps them on the row", async () => {
    const s = await setup();
    const old = s.launch.row;
    appendFileSync(old.sessionFile!, "\n" + JSON.stringify({ type: "model_change", provider: "claude-bridge", modelId: "claude-opus-5-6" }) + "\n");
    const result = await s.run(agentLaunch(s.dir, { action: "restart", name: old.name, model: "openai-codex/gpt-6.1-sol", thinking: "medium" }));
    expect(result.argv).toContain("openai-codex/gpt-6.1-sol:medium");
    expect(result.row.profile).toMatchObject({ model: "openai-codex/gpt-6.1-sol", thinking: "medium" });
    expect(result.notes.join("\n")).toContain("from explicit model");
  });

  // Ernestine, 2026-10-18: Pi kept a fork's launch thinking level in memory only, so the forked file still said high,
  // the clamp check warned falsely, and resuming the file went back to high.
  it("records the launch thinking level as the snapshot leaf when the parent recorded another", async () => {
    const s = await setup();
    const old = s.launch.row;
    appendFileSync(old.sessionFile!, "\n" + JSON.stringify({ type: "thinking_level_change", id: "t1", parentId: null, timestamp: "2026-10-15T00:00:00Z", thinkingLevel: "high" }) + "\n");
    const result = await s.run(agentLaunch(s.dir, { action: "restart", name: old.name, thinking: "medium" }));
    const snapshot = readFileSync(result.argv[result.argv.indexOf("--fork") + 1]!, "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
    const leaf = snapshot.at(-1);
    expect(leaf).toMatchObject({ type: "thinking_level_change", thinkingLevel: "medium" });
    expect(leaf.parentId).toBe([...snapshot].slice(0, -1).reverse().find(entry => typeof entry.id === "string")?.id);
    expect(result.notes.join("\n")).not.toContain("thinking clamped");
  });

  it("leaves the snapshot alone when the parent already records the launch level, or records none", () => {
    const dir = mkdtempSync(join(tmpdir(), "muster-snapshot-thinking-"));
    const header = JSON.stringify({ type: "session", version: 3, id: "s", timestamp: "2026-10-18T00:00:00Z", cwd: dir });
    const level = JSON.stringify({ type: "thinking_level_change", id: "t1", parentId: null, timestamp: "2026-10-18T00:00:00Z", thinkingLevel: "medium" });
    for (const [name, text] of [["same", `${header}\n${level}\n`], ["none", `${header}\n`]] as const) {
      writeFileSync(join(dir, `${name}.jsonl`), text);
      snapshotRestartSession(join(dir, `${name}.jsonl`), join(dir, `${name}-snap.jsonl`), "medium");
      expect(readFileSync(join(dir, `${name}-snap.jsonl`), "utf8")).toBe(text);
    }
  });

  it("after a foreign adopt, restart forks the adopted session with the row's environment", async () => {
    const s = await setup();
    const old = s.launch.row;
    const foreign = "01a0ff19-c75d-74c5-85d6-c269a2c1e18e";
    const file = join(dirname(old.sessionFile!), `2026-10-12T00-00-00-000Z_${foreign}.jsonl`);
    writeFileSync(file, JSON.stringify({ type: "session", version: 3, id: foreign, timestamp: "2026-10-12T00:00:00.000Z", cwd: s.dir }) + "\n");
    s.host.panes.get(old.pane!.paneId)!.agent_session!.value = file;
    await s.run(mutate(s.dir, p => Effect.succeed([{ ...p, agents: p.agents.map(row => ({ ...row, state: "interrupted" as const })) }, undefined] as const)));
    await s.run(agentLaunch(s.dir, { action: "adopt", name: old.name, pane: old.pane!.paneId, session: foreign, reason: "Joel: desk now" }));
    const result = await s.run(agentLaunch(s.dir, { action: "restart", name: old.name }));
    expect(result.row.parentSessionFile).toBe(file);
    expect(result.row.sessionId).not.toBe(foreign);
    expect(readFileSync(result.argv[result.argv.indexOf("--fork") + 1]!, "utf8")).toContain(foreign);
  });

  // Switchboard, 2026-12-06 (3n3zwaps4ezgr): the cliproxy desk ran on GPT with no row, so nothing could move it.
  it("adopts a live Pi that has no row, then restart forks it with the row's environment", async () => {
    const s = await setup();
    const old = s.launch.row;
    const foreign = "01a0fd6c-339f-7500-ba2c-6f3d2efd1e00";
    const file = join(dirname(old.sessionFile!), `2026-10-02T16-22-01-887Z_${foreign}.jsonl`);
    writeFileSync(file, JSON.stringify({ type: "session", version: 3, id: foreign, timestamp: "2026-10-02T16:22:01.887Z", cwd: s.dir }) + "\n");
    s.host.panes.get(old.pane!.paneId)!.agent_session!.value = file;
    await s.run(mutate(s.dir, p => Effect.succeed([{ ...p, agents: [] }, undefined] as const)));
    const pane = old.pane!.paneId;
    await expect(s.run(agentLaunch(s.dir, { action: "adopt", name: "desk", pane, session: foreign }))).rejects.toThrow("needs a reason");
    await expect(s.run(agentLaunch(s.dir, { action: "adopt", name: "desk", pane, session: foreign, reason: "r" }))).rejects.toThrow("supply role and lane");
    await expect(s.run(agentLaunch(s.dir, { action: "adopt", name: "desk", pane, session: "01a0fd6c-0000-7000-8000-000000000000", role: "desk", lane: old.lane, reason: "r" }))).rejects.toThrow("is not a Pi whose live session");
    expect((await s.run(load(s.dir))).agents).toEqual([]);
    const adopted = await s.run(agentLaunch(s.dir, { action: "adopt", name: "desk", pane, session: foreign, role: "desk", lane: old.lane, reason: "Switchboard: move it off GPT" }));
    expect(adopted.row).toMatchObject({ name: "desk", role: "desk", state: "running", sessionId: foreign, sessionFile: file, owner: s.h.sessionId, profile: { model: "claude-bridge/claude-opus-5-6" } });
    expect(adopted.row.events?.[0]?.detail).toContain("Switchboard: move it off GPT");
    await expect(s.run(agentLaunch(s.dir, { action: "adopt", name: "desk2", pane, session: foreign, role: "desk", lane: old.lane, reason: "r" }))).rejects.toThrow("already row desk's");
    const result = await s.run(agentLaunch(s.dir, { action: "restart", name: "desk" }));
    expect(result.row.parentSessionFile).toBe(file);
    expect(readFileSync(result.argv[result.argv.indexOf("--fork") + 1]!, "utf8")).toContain(foreign);
  });

  it("restart forks the actual Herdr journal when its path changed", async () => {
    const s = await setup();
    const liveFile = join(dirname(s.launch.row.sessionFile!), `moved_${s.launch.row.sessionId}.jsonl`);
    copyFileSync(s.launch.row.sessionFile!, liveFile);
    s.host.panes.get(s.launch.row.pane!.paneId)!.agent_session!.value = liveFile;
    const result = await s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }));
    expect(result.row.parentSessionFile).toBe(liveFile);
    expect(result.row.sessionId).not.toBe(s.launch.row.sessionId);
  });

  it("a non-owner cannot restart another session", async () => {
    const s = await setup();
    s.h.sessionId = "outsider";
    await expect(s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }))).rejects.toThrow("belongs to owner");
    expect((await s.run(load(s.dir))).agents[0]?.sessionId).toBe(s.launch.row.sessionId);
  });

  // Switchboard, 2026-11-03: the Node CVE restart waves needed one session to restart every desk, and project_status
  // takeover would have moved every row in 40 projects. takeover on restart moves the restarted row only.
  // fleet desk, 2026-11-07: moving the owner leaked rows to the wave runner; a takeover now leaves the owner as it was.
  it("restart takeover needs a reason, keeps the row's owner, records it and tells the owner", async () => {
    const s = await setup();
    const old = s.launch.row;
    await s.run(mutate(s.dir, p => Effect.succeed([{ ...p, agents: [...p.agents.map(row => ({ ...row, owner: "previous-owner" })), { ...old, name: "sibling", sessionId: "sibling-session", owner: "previous-owner", pane: null, state: "planned" as const }] }, undefined] as const)));
    s.h.sessionId = "wave-runner";
    await expect(s.run(agentLaunch(s.dir, { action: "restart", name: old.name, takeover: true }))).rejects.toThrow("needs a reason");
    await expect(s.run(agentLaunch(s.dir, { action: "restart", name: old.name, takeover: true, reason: "   " }))).rejects.toThrow("needs a reason");
    await expect(s.run(agentLaunch(s.dir, { action: "restart", name: old.name, reason: "node cve" }))).rejects.toThrow("belongs to owner");
    const sentBefore = s.h.sent.length;
    const result = await s.run(agentLaunch(s.dir, { action: "restart", name: old.name, takeover: true, reason: "node 24.22.1 cve wave" }));
    expect(result.row.owner).toBe("previous-owner");
    expect(result.row.sessionId).not.toBe(old.sessionId);
    const saved = await s.run(load(s.dir));
    const restarted = saved.agents.find(row => row.name === old.name)!;
    expect(restarted.owner).toBe("previous-owner");
    expect(restarted.restore?.env.MUSTER_OWNER ?? "previous-owner").toBe("previous-owner");
    const taken = restarted.events?.filter(event => event.type === "TAKEOVER") ?? [];
    expect(taken).toHaveLength(1);
    expect(taken[0]?.detail).toBe(`wave-runner restarted it for previous-owner: node 24.22.1 cve wave`);
    expect(saved.agents.find(row => row.name === "sibling")?.owner).toBe("previous-owner");
    expect(s.host.launcherScripts.at(-1)).not.toContain("MUSTER_OWNER='wave-runner'");
    expect(result.notes.join("\n")).toContain("takeover: told previous owner previous-owner");
    expect(s.h.sent.length).toBeGreaterThanOrEqual(sentBefore);
  });

  // Tin-Tin, 2026-11-07: a takeover keeps the owner, so a gone owner leaves the row uncovered unless the result says so.
  it("a takeover restart over an owner nobody reads warns and names project_status takeover", async () => {
    const s = await setup();
    const old = s.launch.row;
    await s.run(mutate(s.dir, p => Effect.succeed([{ ...p, agents: p.agents.map(row => ({ ...row, owner: "gone-owner" })) }, undefined] as const)));
    s.h.sessionId = "wave-runner";
    const result = await s.run(agentLaunch(s.dir, { action: "restart", name: old.name, takeover: true, reason: "wave" }));
    expect(result.row.owner).toBe("gone-owner");
    const notes = result.notes.join("\n");
    expect(notes).toContain("note to previous owner gone-owner not delivered");
    expect(notes).toContain("run project_status with takeover: true");
  });

  // 2026-11-03: the first wave failed because the public entry decoded takeover and reason away.
  it("the public agent_launch entry keeps takeover and reason for restart", async () => {
    const s = await setup();
    await s.run(mutate(s.dir, p => Effect.succeed([{ ...p, agents: p.agents.map(row => ({ ...row, owner: "previous-owner" })) }, undefined] as const)));
    s.h.sessionId = "wave-runner";
    await expect(s.run(agentLaunchPublic(s.dir, { action: "restart", name: "worker", takeover: true }))).rejects.toThrow("needs a reason");
    const result = await s.run(agentLaunchPublic(s.dir, { action: "restart", name: "worker", takeover: true, reason: "wave" }));
    expect("row" in result ? result.row.owner : undefined).toBe("previous-owner");
  });

  it("takeover on the caller's own row changes nothing about ownership", async () => {
    const s = await setup(false, "desk");
    const old = s.launch.row;
    s.h.sessionId = old.sessionId;
    await s.run(mutate(s.dir, p => Effect.succeed([{ ...p, agents: p.agents.map(row => ({ ...row, owner: "other-owner" })) }, undefined] as const)));
    const result = await s.run(agentLaunch(s.dir, { action: "restart", name: old.name, takeover: true, reason: "self" }));
    expect(result.row.owner).toBe("other-owner");
    expect(result.row.events?.some(event => event.type === "TAKEOVER") ?? false).toBe(false);
    expect(result.notes.join("\n")).not.toContain("takeover:");
  });

  it("takeover is refused on actions other than restart", async () => {
    const s = await setup();
    s.h.sessionId = "outsider";
    await expect(s.run(agentLaunch(s.dir, { action: "adopt", name: "worker", pane: s.launch.row.pane!.paneId, takeover: true, reason: "x" }))).rejects.toThrow("takeover applies to restart only");
  });

  it.each([false, true])("restore preserves another owner's row (remote %s)", async remote => {
    const s = await setup(remote);
    delete s.host.panes.get(s.launch.row.pane!.paneId)!.agent;
    await s.run(mutate(s.dir, p => Effect.succeed([{ ...p, agents: p.agents.map(row => ({ ...row, owner: "original-owner", state: "interrupted" as const })) }, undefined] as const)));
    const result = await s.run(agentLaunch(s.dir, { action: "restore", name: "worker", noSkills: true }));
    expect(result.row.owner).toBe("original-owner");
    expect((await s.run(load(s.dir))).agents[0]?.owner).toBe("original-owner");
  });
  ;

  ;

  it.skipIf(process.getuid?.() === 0)("refuses restart when an owned 0300 parent cannot be synced", async () => {
    const s = await setup(true);
    const parent = join(s.dir, ".git", "owned-launch-parent");
    const launchDir = join(parent, "muster-launch");
    const run = s.proc.run.bind(s.proc);
    vi.spyOn(s.proc, "run").mockImplementation((command, args, options) =>
      command === "ssh" && args.at(-1)?.includes("'--git-path' 'muster-launch'")
        ? Effect.succeed({ code: 0, stdout: `${launchDir}\n`, stderr: "" })
        : run(command, args, options));
    mkdirSync(parent, { mode: 0o300 });
    try {
      expect(statSync(parent).mode & 0o777).toBe(0o300);
      expect(statSync(parent).uid).toBe(process.getuid?.());
      const restart = s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }));
      await expect(restart).rejects.toThrow(`EACCES: permission denied, open '${parent}'`);
      expect((await s.run(load(s.dir))).agents[0]?.sessionId).toBe(s.launch.row.sessionId);
      expect(readdirSync(launchDir)).toEqual([]);
    } finally {
      chmodSync(parent, 0o700);
    }
  });

  it.each(["fresh", "one missing on retry", "two missing on retry", "inaccessible foreign ancestors"])("syncs the remote launch-directory chain before activation (%s)", async scenario => {
    const retry = scenario.endsWith("on retry");
    const s = await setup(true);
    const launchRoot = join(s.dir, ".git", "new-launch-root");
    const launchDir = join(launchRoot, "muster-launch");
    const trace = join(s.h.root, "directory-syncs");
    const preload = join(s.h.root, "trace-sync.cjs");
    const inaccessible = scenario === "inaccessible foreign ancestors" ? { [dirname(launchRoot)]: "EACCES", [s.dir]: "EPERM" } : {};
    writeFileSync(preload, `
const fs = require('node:fs');
const open = fs.openSync;
const sync = fs.fsyncSync;
const stat = fs.statSync;
const directories = new Map();
const inaccessible = new Map(Object.entries(${JSON.stringify(inaccessible)}));
fs.statSync = (path, ...args) => {
  const info = stat(path, ...args);
  if (inaccessible.has(path)) info.uid = process.getuid() + 1;
  return info;
};
fs.openSync = (path, ...args) => {
  const code = inaccessible.get(path);
  if (args[0] === 'r' && code) throw Object.assign(new Error('test inaccessible ancestor'), { code });
  const fd = open(path, ...args);
  if (fs.fstatSync(fd).isDirectory()) directories.set(fd, path);
  else directories.delete(fd);
  return fd;
};
fs.fsyncSync = fd => {
  const path = directories.get(fd);
  if (path && process.env.MUSTER_TEST_FAIL_PREP_SYNC === '1') throw new Error('test interrupted directory sync');
  sync(fd);
  if (path) fs.appendFileSync(${JSON.stringify(trace)}, path + '\\n');
};
`);
    const run = s.proc.run.bind(s.proc);
    let interrupt = retry;
    vi.spyOn(s.proc, "run").mockImplementation((command, args, options) => {
      if (command !== "ssh") return run(command, args, options);
      if (args.at(-1)?.includes("'--git-path' 'muster-launch'")) return Effect.succeed({ code: 0, stdout: `${launchDir}\n`, stderr: "" });
      return run(command, args, { ...options, env: { ...options.env, NODE_OPTIONS: `--require=${preload}`, MUSTER_TEST_FAIL_PREP_SYNC: interrupt ? "1" : "0" } });
    });
    const restart = () => s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }));
    if (retry) {
      if (scenario === "one missing on retry") mkdirSync(launchRoot);
      else expect(existsSync(launchRoot)).toBe(false);
      await expect(restart()).rejects.toThrow("test interrupted directory sync");
      expect(readdirSync(launchRoot)).toEqual(["muster-launch"]);
      expect(readdirSync(launchDir)).toEqual([]);
      expect(existsSync(trace)).toBe(false);
      expect((await s.run(load(s.dir))).agents[0]?.sessionId).toBe(s.launch.row.sessionId);
      interrupt = false;
    }
    expect((await restart()).row.delivery).toBe("proven");
    const prep: string[] = [];
    for (let current = launchDir;; current = dirname(current)) {
      if (!Object.hasOwn(inaccessible, current)) prep.push(current);
      if (dirname(current) === current) break;
    }
    expect(readFileSync(trace, "utf8").trim().split("\n")).toEqual([...prep, launchDir]);
  });

  it.each(["fresh", "existing", "file sync fails", "directory sync fails"])("publishes only a complete consumer activation marker (%s)", async scenario => {
    const existing = scenario === "existing";
    const fileSyncFails = scenario === "file sync fails";
    const dirSyncFails = scenario === "directory sync fails";
    const s = await setup();
    const run = s.proc.run.bind(s.proc);
    const incumbent = JSON.stringify("already-active");
    let gate = "";
    vi.spyOn(s.proc, "run").mockImplementation((command, args, options) => {
      if (command !== "node" || args[0] !== "-e" || !args[2]?.endsWith(".ready")) return run(command, args, options);
      gate = args[2];
      if (existing) writeFileSync(gate, incumbent, { flag: "wx", mode: 0o600 });
      // Sample the real path at the write boundary, without racing a timer. Force
      // the Buffer path so Node exposes the open-to-write gap of writeFileSync(path).
      const probe = `{
        const fs = require('node:fs');
        const assert = require('node:assert/strict');
        const open = fs.openSync;
        const write = fs.writeFileSync;
        const sync = fs.fsyncSync;
        fs.fsyncSync = fd => {
          const directory = fs.fstatSync(fd).isDirectory();
          if (!(directory ? ${dirSyncFails} : ${fileSyncFails})) return sync(fd);
          poll();
          assert.equal(fs.existsSync(process.argv[1]), directory, 'file sync must precede publication; directory sync must follow it');
          throw Object.assign(new Error('test sync failure'), { code: 'EIO' });
        };
        function poll() {
          if (!fs.existsSync(process.argv[1])) return;
          assert.equal(fs.readFileSync(process.argv[1], 'utf8'), ${existing ? JSON.stringify(incumbent) : "JSON.stringify(process.argv[2])"}, 'reader saw a torn or replaced gate');
        }
        fs.openSync = (...args) => {
          const fd = open(...args);
          poll();
          return fd;
        };
        fs.writeFileSync = (path, data, options) => {
          poll();
          return write(path, Buffer.from(data), options);
        };
      }`;
      return run(command, ["-e", `${probe}\n${args[1]}`, ...args.slice(2)], options);
    });
    const result = await s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }));
    expect(gate).not.toBe("");
    const notes = result.notes.join("\n");
    if (fileSyncFails || dirSyncFails || existing) {
      expect(notes).toContain("consumer activation needs repair");
      if (fileSyncFails) {
        expect(notes).toContain("EIO");
        expect(notes).toContain(`write the session id as JSON to ${gate}`);
      } else {
        expect(notes).toMatch(existing ? /EEXIST.*a gate already exists/s : /EIO.*gate is published.*durability is unconfirmed/s);
        expect(notes).toContain("inspect its content and do not rewrite it");
        expect(notes).not.toContain("write the session id as JSON");
      }
      expect(result.row.delivery).toBe("unproven");
      expect((await s.run(load(s.dir))).agents[0]?.delivery).toBe("unproven");
    } else {
      expect(notes).not.toContain("consumer activation needs repair");
      expect(result.row.delivery).toBe("proven");
    }
    if (fileSyncFails) expect(existsSync(gate)).toBe(false);
    else {
      expect(readFileSync(gate, "utf8")).toBe(existing ? incumbent : JSON.stringify(result.row.sessionId));
      expect(statSync(gate).mode & 0o777).toBe(0o600);
    }
    expect(readdirSync(dirname(gate)).filter(file => file.endsWith(".tmp"))).toEqual([]);
  });

  it("failed rebind never writes the consumer activation marker", async () => {
    const s = await setup();
    const handle = s.host.handle.bind(s.host);
    let gate = "";
    vi.spyOn(s.host, "handle").mockImplementation((method, params) => {
      const result = handle(method, params);
      if (method === "pane.send_input" && String(params.text).startsWith("exec sh")) {
        gate = /MUSTER_RESTART_GATE='([^']+)'/.exec(s.host.launcherScripts.at(-1)!)![1]!;
        expect(existsSync(gate)).toBe(false);
        const p = JSON.parse(readFileSync(projectPath(s.dir), "utf8")); p.agents[0].owner = "other";
        writeFileSync(projectPath(s.dir), JSON.stringify(p));
      }
      return result;
    });
    await expect(s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }))).rejects.toThrow("row changed");
    expect(existsSync(gate)).toBe(false);
    expect(existsSync(sessionSuccessorsPath(s.h.home))).toBe(false);
  });
  it.each([false, true])("mid-turn restart tolerates only the empty startup placeholder (self %s)", async self => {
    const s = await setup(false, self ? "desk" : "worker");
    if (self) s.h.sessionId = s.launch.row.sessionId;
    const old = s.launch.row;
    const oldBytes = readFileSync(old.sessionFile!, "utf8");
    const handle = s.host.handle.bind(s.host);
    vi.spyOn(s.host, "handle").mockImplementation((method, params) => {
      if (method === "pane.send_input" && String(params.text).startsWith("exec sh")) {
        // The parent's live turn appends AFTER the immutable fork boundary.
        appendFileSync(old.sessionFile!, JSON.stringify({ type: "message", message: { role: "assistant", content: [] } }) + "\n");
      }
      const result = handle(method, params);
      if (method === "pane.send_input" && String(params.text).startsWith("exec sh")) {
        const file = s.host.panes.get(String(params.pane_id))!.agent_session!.value;
        const lines = readFileSync(file, "utf8").trimEnd().split("\n");
        const index = lines.findIndex(line => line.includes("You continue worker after a restart"));
        lines.splice(index, 0, JSON.stringify({ type: "message", message: { role: "assistant", content: [], stopReason: "stop" } }));
        writeFileSync(file, lines.join("\n") + "\n");
      }
      return result;
    });
    const result = await s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }));
    expect(result.proof?.state).toBe("proven");
    const snapshot = result.argv[result.argv.indexOf("--fork") + 1]!;
    // Pi migrates every .jsonl in its agent root into sessions/ at startup, before reading --fork.
    expect(dirname(snapshot).endsWith("/.pi/agent")).toBe(false);
    expect(readFileSync(snapshot, "utf8")).toBe(oldBytes.trimEnd().split("\n").slice(0, -1).join("\n") + "\n");
  });

  it("recovers a startup hook that consumed the argv prompt with an empty turn", async () => {
    const s = await setup(false, "desk"); s.h.sessionId = s.launch.row.sessionId;
    const handle = s.host.handle.bind(s.host);
    vi.spyOn(s.host, "handle").mockImplementation((method, params) => {
      const result = handle(method, params);
      if (method === "pane.send_input" && String(params.text).startsWith("exec sh")) {
        const file = s.host.panes.get(String(params.pane_id))!.agent_session!.value;
        const lines = readFileSync(file, "utf8").trimEnd().split("\n");
        const index = lines.findIndex(line => line.includes("You continue worker after a restart"));
        lines.splice(index, 2, JSON.stringify({ type: "message", message: { role: "assistant", content: [], stopReason: "stop" } }));
        writeFileSync(file, lines.join("\n") + "\n");
      }
      return result;
    });
    const result = await s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }));
    expect(result.proof?.state).toBe("proven");
    expect(s.host.typedPrompts).toHaveLength(1);
    expect(result.notes.join("\n")).toContain("rechecked the original fork boundary");
  });

  it.each(["reply", "toolCall", "thinking", "error", "aborted"])("refuses real fresh assistant %s before the continuation", async kind => {
    const s = await setup();
    const before = await s.run(load(s.dir));
    const handle = s.host.handle.bind(s.host);
    vi.spyOn(s.host, "handle").mockImplementation((method, params) => {
      const result = handle(method, params);
      if (method === "pane.send_input" && String(params.text).startsWith("exec sh")) {
        const file = s.host.panes.get(String(params.pane_id))!.agent_session!.value;
        const lines = readFileSync(file, "utf8").trimEnd().split("\n");
        const index = lines.findIndex(line => line.includes("You continue worker after a restart"));
        lines.splice(index, 0, JSON.stringify({ type: "message", message: { role: "assistant", content: ["error", "aborted"].includes(kind) ? [] : [{ type: kind === "reply" ? "text" : kind, text: "real content" }], ...(["error", "aborted"].includes(kind) ? { stopReason: kind } : {}) } }));
        writeFileSync(file, lines.join("\n") + "\n");
      }
      return result;
    });
    await expect(s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }))).rejects.toThrow("wrong boundary");
    expect(await s.run(load(s.dir))).toEqual(before);
  });
  it.each([false, true])("replaces a worker on its own host (remote %s), never in place", async remote => {
    const s = await setup(remote);
    const old = s.launch.row;
    expect(old.sessionFile).not.toBeNull();
    appendFileSync(old.sessionFile!, '\n' + JSON.stringify({ type: "model_change", id: "m1", parentId: null, provider: "openai-codex", modelId: "gpt-6.1-sol" }) + '\n' + JSON.stringify({ type: "thinking_level_change", id: "t1", parentId: "m1", thinkingLevel: "low" }) + '\n');
    const result = await s.run(agentLaunch(s.dir, { action: "restart", name: old.name }));
    expect(result.proof).toMatchObject({ state: "proven", via: "argv" });
    expect(result.row.pane?.tabId).toBe(old.pane?.tabId);
    expect(result.row.pane?.paneId).not.toBe(old.pane?.paneId);
    expect(result.row.sessionId).not.toBe(old.sessionId);
    expect(result.row.parentSessionFile).toBe(old.sessionFile);
    expect(result.argv).toContain("--fork");
    const snapshot = result.argv[result.argv.indexOf("--fork") + 1]!;
    expect(snapshot).not.toBe(old.sessionFile);
    expect(readFileSync(snapshot, "utf8").split("\n").filter(Boolean)).toEqual(readFileSync(old.sessionFile!, "utf8").split("\n").filter(Boolean));
    expect(result.argv).toContain("openai-codex/gpt-6.1-sol:low");
    expect(result.row.restore?.argv).toContain(result.row.sessionFile);
    expect(result.row.restore?.argv).not.toContain(old.sessionFile);
    expect(result.row.events?.at(-1)).toMatchObject({ type: "RESTARTED", detail: expect.stringContaining(old.sessionId) });
    expect(s.host.panes.has(old.pane!.paneId)).toBe(false);
    expect(s.host.panes.get(result.row.pane!.paneId)?.name).toBe(old.name);
    expect(s.host.initialPrompts.at(-1)).toMatch(/You continue worker after a restart onto [a-f0-9]{40}/);
    expect(s.host.typedPrompts).toEqual([]);
    expect((await s.run(load(s.dir))).agents.filter(row => row.name === old.name)).toHaveLength(1);
  });

  it("self desk replacement moves all owned rows, root, restore env and scoped forward together", async () => {
    const s = await setup(false, "desk");
    const old = s.launch.row;
    s.h.sessionId = old.sessionId;
    await s.run(mutate(s.dir, p => Effect.succeed([{ ...p, agents: [...p.agents.map(row => ({ ...row, owner: old.sessionId })), { ...old, name: "child", role: "worker", sessionId: "child-session", owner: old.sessionId, pane: null, state: "planned" }] }, undefined] as const)));
    const result = await s.run(agentLaunch(s.dir, { action: "restart", name: old.name }));
    const project = await s.run(load(s.dir));
    expect(project.agents.every(row => row.owner === result.row.sessionId)).toBe(true);
    expect(project.agents[1]?.restore?.env.MUSTER_OWNER).toBe(result.row.sessionId);
    expect(project.lanes.find(l => l.slug === "work")?.root).toEqual(result.row.pane);
    expect(existsSync(sessionSuccessorsPath(s.h.home))).toBe(false);
    expect(s.host.panes.has(old.pane!.paneId)).toBe(true); // no active-turn close
    expect("endSession" in result && result.endSession).toBeTruthy();
    if (!("endSession" in result) || !result.endSession) throw Error("missing shutdown receipt");
    const start = vi.fn(() => ({ on: vi.fn(), unref: vi.fn() }));
    await s.run(finishRestart(s.dir, result.endSession, start as never));
    expect(start).toHaveBeenCalledOnce();
    expect(s.host.panes.has(old.pane!.paneId)).toBe(true);
  });

  it("a self-restart moves the two workers it owns, here and in another registered catalog, before any mail can name the old owner", async () => {
    const s = await setup(false, "desk");
    const old = s.launch.row;
    s.h.sessionId = old.sessionId;
    const worker = (name: string, sessionId: string) => ({ ...old, name, role: "worker" as const, sessionId, owner: old.sessionId, pane: null, state: "running" as const, restore: { cwd: old.cwd, argv: [], env: { MUSTER_OWNER: old.sessionId } } });
    await s.run(mutate(s.dir, p => Effect.succeed([{ ...p, agents: [...p.agents.map(row => ({ ...row, owner: old.sessionId })), worker("w1", "w1-session"), worker("w2", "w2-session")] }, undefined] as const)));
    const other = makeRepo(join(s.h.root, "other"));
    await s.run(projectOpen({ dir: other, slug: "other", outcome: "o", reviewTrigger: "weekly", nextAction: "n", criticalPath: [], space: "w1", sidebar: false, ephemeral: true }));
    // Only durable projects register; the old owner's rows there must still follow it.
    await s.run(mutate(other, p => Effect.succeed([{ ...p, ephemeral: false, agents: [{ ...worker("x1", "x1-session"), cwd: other }, { ...worker("x2", "x2-session"), cwd: other }, { ...worker("kept", "kept-session"), owner: "someone-else", cwd: other }] }, undefined] as const)));
    const result = await s.run(agentLaunch(s.dir, { action: "restart", name: old.name }));
    const id = result.row.sessionId;
    const here = await s.run(load(s.dir));
    expect(here.agents.filter(row => row.name.startsWith("w")).map(row => [row.owner, row.restore?.env.MUSTER_OWNER])).toEqual([[id, id], [id, id], [id, id]]);
    const there = await s.run(load(other));
    expect(there.agents.map(row => [row.name, row.owner, row.restore?.env.MUSTER_OWNER])).toEqual([["x1", id, id], ["x2", id, id], ["kept", "someone-else", old.sessionId]]);
    expect(existsSync(sessionSuccessorsPath(s.h.home))).toBe(false);
    expect(result.notes.join("\n")).toContain("moved 2 row(s) in other to the new owner");
  });

  it("lists the parent's open pi-until watches in the receipt and the successor's prompt; finished ones are not listed", async () => {
    const s = await setup();
    const old = s.launch.row;
    const entry = (customType: string, data: unknown) => JSON.stringify({ type: "custom", customType, data, id: customType, parentId: null, timestamp: s.h.now.toISOString() });
    appendFileSync(old.sessionFile!, [
      entry("pi-until-started", { receipt: { id: "cad1", label: "owner pass", kind: "recurring", intervalMs: 600_000 }, snapshot: { quickRef: "project_status act" } }),
      entry("pi-until-started", { receipt: { id: "gate2", label: "gate done", kind: "until", intervalMs: 30_000 } }),
      entry("pi-until-finished", { id: "gate2", status: "done" }),
      // Days-old watches with no finish receipt (a timeout or cancel) are over too.
      entry("pi-until-started", { receipt: { id: "old3", label: "gate100", kind: "until", intervalMs: 30_000, expiresAt: new Date(s.h.now.getTime() - 60_000).toISOString() } }),
      // Cancelled with no session entry, possibly in an ancestor session: only pi-until's telemetry records it.
      entry("pi-until-started", { receipt: { id: "can4", label: "gate205 --main", kind: "until", intervalMs: 300_000 } }),
    ].join("\n") + "\n");
    const telemetry = join(s.h.home, ".pi/agent/pi-until/events.jsonl");
    mkdirSync(join(telemetry, ".."), { recursive: true });
    writeFileSync(telemetry, [JSON.stringify({ event: "started", id: "can4", sessionId: "desk-older" }), JSON.stringify({ event: "finished", id: "can4", status: "cancelled", sessionId: "desk-older" })].join("\n") + "\n");
    const result = await s.run(agentLaunch(s.dir, { action: "restart", name: old.name }));
    const receipt = result.notes.join("\n");
    expect(receipt).toContain("pi-until watches hand off to the successor when the old Pi quits");
    expect(receipt).not.toContain("not carried");
    expect(receipt).toContain('cad1 "owner pass" (recurring, every 600 s; project_status act)');
    expect(receipt).not.toContain("gate2"); expect(receipt).not.toContain("old3"); expect(receipt).not.toContain("can4");
    expect(s.host.initialPrompts.at(-1)).toContain("Run until action=list first");
    expect(s.host.initialPrompts.at(-1)).toContain("handoff-pending; re-arm only those still needed that it shows neither way: cad1");
    expect(s.host.initialPrompts.at(-1)).not.toContain("did not carry");
  });

  it("says loudly when the closed old Pi wrote no pi-until suspension, and stays quiet when it did", async () => {
    const arm = (file: string) => appendFileSync(file, JSON.stringify({ type: "custom", customType: "pi-until-started",
      data: { receipt: { id: "sig1", label: "signup check", kind: "until", intervalMs: 60_000 } }, id: "sig1", parentId: null, timestamp: new Date().toISOString() }) + "\n");
    const lost = await setup();
    arm(lost.launch.row.sessionFile!);
    const missing = (await lost.run(agentLaunch(lost.dir, { action: "restart", name: lost.launch.row.name }))).notes.join("\n");
    expect(missing).toContain(`pi-until handoff missing: the old Pi (${lost.launch.row.sessionId})`);
    expect(missing).toContain('sig1 "signup check"');
    const kept = await setup();
    arm(kept.launch.row.sessionFile!);
    const dir = join(kept.h.home, ".pi/agent/pi-until/handoff");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${kept.launch.row.sessionId}.json`), "{}");
    const fine = (await kept.run(agentLaunch(kept.dir, { action: "restart", name: kept.launch.row.name }))).notes.join("\n");
    expect(fine).toContain("pi-until watches hand off to the successor");
    expect(fine).not.toContain("handoff missing");
  });

  // rats-nest-desk, 2026-10-14: a fork copies ancestors' entries, so a restart listed 12 watches for 2 live.
  it("leaves out watches started before the parent session began, and lists one line per label", () => {
    const at = (iso: string) => iso;
    const started = (id: string, label: string, timestamp: string) => JSON.stringify({ type: "custom", customType: "pi-until-started", timestamp, data: { receipt: { id, label, kind: "recurring", intervalMs: 7_200_000 } } });
    const journal = [
      JSON.stringify({ type: "session", id: "parent", timestamp: at("2026-10-14T12:00:00.000Z") }),
      started("anc1", "fleet health digest", "2026-10-13T08:00:00.000Z"),
      started("anc2", "seaweed memory", "2026-10-12T08:00:00.000Z"),
      started("live1", "fleet health digest", "2026-10-14T12:05:00.000Z"),
      started("live2", "seaweed memory", "2026-10-14T12:06:00.000Z"),
      started("live3", "seaweed memory", "2026-10-14T12:07:00.000Z"),
    ].join("\n");
    const watches = ops.openUntilWatches(journal, Date.parse("2026-10-14T13:00:00.000Z"));
    expect(watches).toEqual([`live1 "fleet health digest" (recurring, every 7200 s)`, `live3 "seaweed memory" (recurring, every 7200 s)`]);
  });

  it("refusals for another owner's row name project_status takeover; restart also names its own takeover", async () => {
    const s = await setup();
    s.h.sessionId = "outsider";
    const restart = await s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }).pipe(Effect.result));
    const adopt = await s.run(agentLaunch(s.dir, { action: "adopt", name: "worker", pane: s.launch.row.pane!.paneId }).pipe(Effect.result));
    for (const outcome of [restart, adopt]) expect(outcome).toMatchObject({ _tag: "Failure", failure: { message: expect.stringContaining("run project_status takeover: true") } });
    expect(restart).toMatchObject({ failure: { message: expect.stringContaining("pass takeover: true to this call") } });
    expect(adopt).not.toMatchObject({ failure: { message: expect.stringContaining("to this call") } });
  });

  it.each([false, true])("failed fresh-turn proof keeps the original catalog and pane (remote %s)", async remote => {
    const s = await setup(remote);
    const before = await s.run(load(s.dir));
    const panes = [...s.host.panes.keys()];
    s.host.firstTurn = "error";
    const outcome = await s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }).pipe(Effect.result));
    expect(outcome._tag).toBe("Failure");
    expect(await s.run(load(s.dir))).toEqual(before);
    expect([...s.host.panes.keys()]).toEqual(panes);
    expect(s.host.calls.some(call => call.method === "pane.close" && call.params.pane_id === s.launch.row.pane?.paneId)).toBe(false);
  });

  it.each([false, true].flatMap(self => ["before", "after", "instead"].map(position => ({ self, position }))))("unmarked notice $position prompt preserves the old agent (self $self)", async ({ self, position }) => {
    const s = await setup(false, self ? "desk" : "worker");
    if (self) s.h.sessionId = s.launch.row.sessionId;
    const before = await s.run(load(s.dir));
    const oldBytes = readFileSync(s.launch.row.sessionFile!, "utf8");
    const panes = [...s.host.panes.keys()];
    const callBoundary = s.host.calls.length;
    const handle = s.host.handle.bind(s.host);
    vi.spyOn(s.host, "handle").mockImplementation((method, params) => {
      const result = handle(method, params);
      if (method === "pane.send_input" && String(params.text).startsWith("exec sh")) {
        const fresh = s.host.panes.get(String(params.pane_id));
        const path = fresh?.agent_session?.value;
        if (!path) throw Error("missing synthetic fork");
        const lines = readFileSync(path, "utf8").trimEnd().split("\n");
        const index = lines.findIndex(line => line.includes("You continue worker after a restart"));
        if (index < 0) throw Error("missing synthetic continuation");
        const notice = JSON.stringify({ type: "message", message: { role: "user", content: "instructions refreshed" } });
        if (position === "instead") lines.splice(index, 1, notice);
        else lines.splice(index + (position === "after" ? 1 : 0), 0, notice);
        writeFileSync(path, lines.join("\n") + "\n");
      }
      return result;
    });
    await expect(s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }))).rejects.toThrow("unverified user message");
    expect(await s.run(load(s.dir))).toEqual(before);
    expect(readFileSync(s.launch.row.sessionFile!, "utf8")).toBe(oldBytes);
    expect([...s.host.panes.keys()]).toEqual(panes);
    expect(s.host.calls.slice(callBoundary).some(call => ["pane.close", "agent.rename"].includes(call.method) && (call.params.pane_id === s.launch.row.pane?.paneId || call.params.target === s.launch.row.pane?.paneId))).toBe(false);
  });

  it("a changed owner refuses the rebind without forwarding or closing the old agent", async () => {
    const s = await setup();
    const handle = s.host.handle.bind(s.host);
    vi.spyOn(s.host, "handle").mockImplementation((method, params) => {
      const result = handle(method, params);
      if (method === "pane.send_input" && String(params.text).startsWith("exec sh")) {
        const p = JSON.parse(readFileSync(projectPath(s.dir), "utf8"));
        p.agents[0].owner = "other-owner";
        writeFileSync(projectPath(s.dir), JSON.stringify(p));
      }
      return result;
    });
    const outcome = await s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }).pipe(Effect.result));
    expect(outcome).toMatchObject({ _tag: "Failure", failure: { message: expect.stringContaining("row changed") } });
    expect((await s.run(load(s.dir))).agents[0]).toMatchObject({ sessionId: s.launch.row.sessionId, owner: "other-owner", pane: s.launch.row.pane });
    expect(s.host.panes.has(s.launch.row.pane!.paneId)).toBe(true);
  });

  it("a replacement desk verifies a pending packet without taking boss-owned workers", async () => {
    const s = await setup(false, "desk");
    const old = s.launch.row;
    s.h.sessionId = old.sessionId;
    const child = await s.run(agentLaunch(s.dir, { action: "launch", name: "child", role: "worker", lane: "work", label: "child", cwd: s.dir, prompt: "child work" }));
    const artifact = join(s.h.root, "proof.txt"); writeFileSync(artifact, "evidence");
    const packet = await s.run(packetReport({ dir: s.dir, agent: "child", owner: old.sessionId, cwd: s.dir, artifact, summary: "pending", checks: [] }));
    await s.run(mutate(s.dir, p => Effect.succeed([{ ...p, agents: [...p.agents, { ...child.row, name: "boss-owned", sessionId: "boss-worker", owner: "live-boss", pane: null }] }, undefined] as const)));
    const result = await s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }));
    s.h.sessionId = result.row.sessionId;
    expect((await s.run(packetVerify(s.dir, packet.packet.id))).packet.state).toBe("verified");
    expect((await s.run(load(s.dir))).agents.find(r => r.name === "boss-owned")?.owner).toBe("live-boss");
    await s.run(projectUpdate(s.dir, { policy: { wipLimit: 1 } }));
    const retro = await s.run(laneOpen(s.dir, { slug: "retro", label: "🔁 retro", goal: "Fresh retro at full work WIP", kind: "retro" }));
    expect(retro.lane.kind).toBe("retro");
    const fresh = await s.run(agentLaunch(s.dir, { action: "launch", name: "retro-reader", role: "judge", lane: "retro", label: "🔁 judge", cwd: s.dir, prompt: "Review the finished work." }));
    expect(fresh.proof?.state).toBe("proven");
  });

  it.each([false, true])("status silence restart uses the same proven replacement (remote %s)", async remote => {
    const s = await setup(remote);
    s.host.agentStatus = "working"; // replacements start working
    s.host.panes.get(s.launch.row.pane!.paneId)!.agent_status = "unknown"; // no turn running: Pi is gone, not busy
    await s.run(mutate(s.dir, p => Effect.succeed([{ ...p, agents: p.agents.map(row => ({ ...row, state: "nudged" })) }, undefined] as const)));
    s.h.now = new Date(Date.now() + 90 * 60_000);
    const result = await s.run(projectStatus(s.dir));
    expect(result.agents[0]?.action).toContain("restarted by fork");
    expect(result.agents[0]?.pane).not.toBe(s.launch.row.pane?.paneId);
    expect(s.host.calls.some(c => c.method === "pane.send_input" && c.params.text === "/new")).toBe(false);
  });

  it("a self silence restart returns the same exit receipt and stops the old owner's pass", async () => {
    const s = await setup(false, "desk");
    s.host.agentStatus = "working"; // replacements start working
    const old = s.launch.row;
    s.host.panes.get(old.pane!.paneId)!.agent_status = "unknown"; // no turn running: Pi is gone, not busy
    s.h.sessionId = old.sessionId;
    await s.run(mutate(s.dir, p => Effect.succeed([{ ...p, agents: p.agents.map(row => ({ ...row, owner: old.sessionId, state: "nudged" })) }, undefined] as const)));
    s.h.now = new Date(Date.now() + 90 * 60_000);
    const result = await s.run(projectStatus(s.dir));
    expect(result.endSession?.oldPane).toEqual(old.pane);
    expect(result.agents[0]?.action).toContain("restarted by fork");
    expect(s.host.panes.has(old.pane!.paneId)).toBe(true);
  });

  it("never closes a self desk pane Muster did not open", async () => {
    const s = await setup(false, "desk");
    const old = s.launch.row;
    s.h.sessionId = old.sessionId;
    await s.run(mutate(s.dir, p => Effect.succeed([{ ...p, agents: p.agents.map(row => ({ ...row, owner: old.sessionId, pane: row.pane ? { ...row.pane, openedByMuster: false } : null })) }, undefined] as const)));
    const result = await s.run(agentLaunch(s.dir, { action: "restart", name: "worker" }));
    if (!("endSession" in result) || !result.endSession) throw Error("missing exit");
    await s.run(finishRestart(s.dir, result.endSession));
    expect(s.host.panes.has(old.pane!.paneId)).toBe(true);
    expect(s.host.calls.some(c => c.method === "pane.close" && c.params.pane_id === old.pane!.paneId)).toBe(false);
  });

  it("a failed restart tool never arms agent_end shutdown", async () => {
    vi.stubEnv("MUSTER_ROLE", "desk");
    vi.spyOn(ops, "agentLaunch").mockReturnValue(Effect.fail(new InputError({ message: "rebind failed" })));
    const hooks = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
    const tools = new Map<string, { execute: (...args: unknown[]) => Promise<unknown> }>();
    muster({ registerTool: (t: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) => tools.set(t.name, t),
      on: (name: string, callback: (event: unknown, ctx: unknown) => unknown) => hooks.set(name, [...(hooks.get(name) ?? []), callback]),
      registerFlag: () => {}, registerCommand: () => {}, registerShortcut: () => {}, registerMessageRenderer: () => {}, getFlag: () => undefined,
      events: { on: () => () => {}, emit: () => {} } } as never);
    const shutdown = vi.fn();
    const ctx = { cwd: "/project", sessionManager: { getSessionId: () => "old", getBranch: () => [] }, shutdown };
    expect(await tools.get("agent_launch")?.execute("test", { action: "restart", name: "desk" }, undefined, undefined, ctx)).toMatchObject({ isError: true });
    for (const hook of hooks.get("agent_end") ?? []) await hook({}, ctx);
    expect(shutdown).not.toHaveBeenCalled();
  });

  it("handover waits for lease/fence release before close can kill the old pane", async () => {
    const hooks = new Map<string, (event: unknown, ctx: unknown) => unknown>(); const order: string[] = [];
    let finish!: () => void;
    const released = new Promise<void>(resolve => { finish = resolve; });
    const close = vi.fn(async () => { order.push("close"); });
    const arm = registerRestartExit({ on: (name: string, callback: (event: unknown, ctx: unknown) => unknown) => hooks.set(name, callback) } as never,
      close, async () => { order.push("release-start"); await released; order.push("released"); });
    const binding = { paneId: "old", terminalId: "terminal", tabId: "tab", openedByMuster: true };
    const ctx = { sessionManager: { getSessionId: () => "old" }, shutdown: vi.fn() };
    arm({ sessionId: "old", dir: "/project", restart: { oldPane: binding, replacementPane: { ...binding, paneId: "replacement" }, name: "desk" } });
    hooks.get("agent_end")!({}, ctx);
    const shutdown = hooks.get("session_shutdown")!({}, ctx);
    expect(order).toEqual(["release-start"]); expect(close).not.toHaveBeenCalled();
    finish(); await shutdown; expect(order).toEqual(["release-start", "released", "close"]);
  });

  // mega-desk, 2026-10-12: Joel pressed Enter during the restart; Pi queued it, the old session answered "resend it" and quit.
  describe("operator text during a handover", () => {
    const rig = (forward = vi.fn(async (_pending: unknown, _text: string) => {})) => {
      const hooks = new Map<string, (event: unknown, ctx: unknown) => unknown>(); const order: string[] = [];
      const close = vi.fn(async () => { order.push("close"); });
      const carrier = vi.fn(async (pending: unknown, text: string) => { order.push(`carry:${text.split("\n").at(-1)}`); await forward(pending, text); });
      const hold = vi.fn(async (_pending: unknown, _texts: readonly string[]) => { order.push("hold"); }); const announce = vi.fn();
      const arm = registerRestartExit({ on: (name: string, callback: (event: unknown, ctx: unknown) => unknown) => { hooks.set(name, callback); } } as never, close, async () => {}, () => {}, carrier as never, hold as never, announce);
      const binding = { paneId: "old", terminalId: "terminal", tabId: "tab", openedByMuster: true };
      const notify = vi.fn();
      const ctx = { sessionManager: { getSessionId: () => "old" }, shutdown: vi.fn(), ui: { notify } };
      const pending = { sessionId: "old", dir: "/project", restart: { oldPane: binding, replacementPane: { ...binding, paneId: "replacement" }, name: "desk" } };
      const input = (text: string, extra: object = {}) => hooks.get("input")!({ type: "input", text, source: "interactive", ...extra }, ctx);
      const delivered = (text: string) => hooks.get("message_end")!({ type: "message_end", message: { role: "user", content: [{ type: "text", text }] } }, ctx);
      const end = async () => { await hooks.get("agent_end")!({}, ctx); if (ctx.shutdown.mock.calls.length) await hooks.get("session_shutdown")!({}, ctx); };
      return { arm: () => arm(pending), input, delivered, end, order, carrier, notify, close, hold, announce, shutdown: ctx.shutdown, pending };
    };
    it("carries a steer queued before the arm and delivered after it, verbatim, before the old pane closes", async () => {
      const r = rig();
      expect(await r.input("open the browse page", { streamingBehavior: "steer" })).toEqual({ action: "continue" });
      r.arm(); r.delivered("open the browse page"); await r.end();
      expect(r.order).toEqual(["carry:open the browse page", "close"]);
      expect(r.carrier.mock.calls[0]![1]).toBe(`${CARRIED_HEADER}\n\nopen the browse page`);
    });
    it("sends input typed after the arm straight to the replacement, so the old model never sees it", async () => {
      const r = rig();
      r.arm();
      expect(await r.input("line one\nline two")).toEqual({ action: "handled" });
      expect(r.carrier.mock.calls[0]![1]).toBe(`${CARRIED_HEADER}\n\nline one\nline two`);
      expect(r.notify).toHaveBeenCalledWith("Carried to the replacement pane replacement.", "info");
      await r.end(); expect(r.carrier).toHaveBeenCalledOnce();
    });
    it("holds the old Pi open and posts a blocked item when typed text cannot be carried", async () => {
      const r = rig(vi.fn(async () => { throw new Error("agent_not_found"); }));
      r.arm();
      expect(await r.input("hello")).toEqual({ action: "continue" });
      expect(r.notify).toHaveBeenCalledWith("NOT CARRIED to replacement: agent_not_found. Type it again there.", "error");
      await r.end();
      expect(r.shutdown).not.toHaveBeenCalled(); expect(r.close).not.toHaveBeenCalled();
      expect(r.hold).toHaveBeenCalledWith(r.pending, ["hello"], expect.anything());
    });
    it("holds the old Pi open when a queued turn cannot be carried at agent_end", async () => {
      const r = rig(vi.fn(async () => { throw new Error("gone"); }));
      await r.input("queued", { streamingBehavior: "followUp" }); r.arm(); r.delivered("queued"); await r.end();
      expect(r.shutdown).not.toHaveBeenCalled();
      expect(r.order).toEqual(["carry:queued", "hold"]);
    });
    it("labels the old pane as moved the moment the restart is armed", () => {
      const r = rig(); r.arm(); r.arm();
      expect(r.announce).toHaveBeenCalledOnce(); expect(r.announce).toHaveBeenCalledWith(r.pending);
    });
    it("leaves extension input, turns delivered before the arm and unarmed sessions alone", async () => {
      const r = rig();
      expect(await r.input("before", { streamingBehavior: "steer" })).toEqual({ action: "continue" });
      r.delivered("before");
      expect(await r.input("not armed")).toEqual({ action: "continue" });
      r.arm();
      expect(await r.input("wake", { source: "extension" })).toEqual({ action: "continue" });
      r.delivered("wake"); await r.end();
      expect(r.carrier).not.toHaveBeenCalled(); expect(r.order).toEqual(["close"]);
    });
  });

  // A lingering old Pi read the name's mail into the dying session; arming retires pi-ratking's reader at once.
  it("arming a restart retires the reader once, before the turn ends", () => {
    const hooks = new Map<string, (event: unknown, ctx: unknown) => unknown>();
    const retire = vi.fn();
    const arm = registerRestartExit({ on: (name: string, callback: (event: unknown, ctx: unknown) => unknown) => { hooks.set(name, callback); } } as never, vi.fn(async () => {}), async () => {}, retire);
    const binding = { paneId: "p1", terminalId: "terminal", tabId: "tab", openedByMuster: true };
    const pending = { sessionId: "old", dir: "/project", restart: { oldPane: binding, replacementPane: { ...binding, paneId: "p2" }, name: "desk" } };
    expect(retire).not.toHaveBeenCalled();
    arm(pending); arm(pending);
    expect(retire).toHaveBeenCalledOnce();
  });

  it("unarmed, wrong-session and repeated agent_end cannot quit a process", async () => {
    const hooks = new Map<string, (event: unknown, ctx: unknown) => unknown>();
    const close = vi.fn(async () => {});
    const arm = registerRestartExit({ on: (name: string, callback: (event: unknown, ctx: unknown) => unknown) => { hooks.set(name, callback); } } as never, close);
    const shutdown = vi.fn();
    const ctx = { sessionManager: { getSessionId: () => "old" }, shutdown };
    hooks.get("agent_end")?.({}, ctx); expect(shutdown).not.toHaveBeenCalled();
    await hooks.get("session_shutdown")?.({}, ctx); expect(close).not.toHaveBeenCalled();
    const binding = { paneId: "p1", terminalId: "terminal", tabId: "tab", openedByMuster: true };
    arm({ sessionId: "old", dir: "/project", restart: { oldPane: binding, replacementPane: { ...binding, paneId: "p2" }, name: "desk" } });
    hooks.get("agent_end")?.({}, { ...ctx, sessionManager: { getSessionId: () => "other" } });
    expect(shutdown).not.toHaveBeenCalled();
    hooks.get("agent_end")?.({}, ctx); hooks.get("agent_end")?.({}, ctx);
    expect(shutdown).toHaveBeenCalledOnce(); expect(close).not.toHaveBeenCalled();
    await hooks.get("session_shutdown")?.({}, ctx); await hooks.get("session_shutdown")?.({}, ctx);
    expect(close).toHaveBeenCalledOnce();
  });
});
