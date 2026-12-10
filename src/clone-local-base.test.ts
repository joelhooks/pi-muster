import { chmodSync, existsSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Mode } from "./domain.ts";
import { MusterEnv } from "./runtime.ts";
import { agentClose, agentLaunchForeground as agentLaunch, laneOpen, projectOpen, projectStatus } from "./ops.ts";
import { shellQuote } from "./argv.ts";
import { ProcError } from "./errors.ts";
import { runWith, harness, makeRepo, sh } from "./test-support.ts";

afterEach(() => vi.unstubAllEnvs());

async function fixture(mode: Mode = "rift-merge", base?: string, remote = false, failure?: "head" | "hydrate" | "create" | "transport" | "noisy") {
  vi.stubEnv("MUSTER_FLEET_COMPUTE", "off");
  const h = harness();
  const origin = makeRepo(join(h.root, "origin"));
  const dir = join(h.root, "source");
  sh(h.root, "clone", "-q", origin, dir);
  const initial = sh(dir, "rev-parse", "HEAD").trim();
  const receipts = join(h.home, ".local/state/muster/clone-receipts");
  const codeRoot = join(h.root, "code");
  vi.stubEnv("CODE_ROOT", codeRoot);
  const injectCreateFailure = join(h.root, "fail-create");
  if (failure === "create") writeFileSync(injectCreateFailure, "fail after allocation\n");
  const target = failure === "create" ? join(codeRoot, ".worktrees", "other", remote ? "remote-source" : "source", "worker") : join(h.root, "clone");
  // Match the real script's fetch/default behavior, not test-support's source-HEAD default.
  writeFileSync(h.workerWorktree, `#!/bin/sh
set -eu
source="$2"
target=${shellQuote(target)}
if [ "$1" = remove ]; then
  last=""
  for arg; do last="$arg"; done
  test "$last" = "$target"
  mv "$target" "$target.trashed"
  exit
fi
git -C "$source" fetch -q origin
base="origin/main"
if [ "\${4:-}" = --base ]; then base="$5"; fi
sha=$(git -C "$source" rev-parse "$base^{commit}")
mkdir -p "$(dirname "$target")"
git clone -q "$source" "$target"
if [ -e ${shellQuote(injectCreateFailure)} ]; then echo 'injected create failure' >&2; exit 1; fi
git -C "$target" checkout -q -b "worker/$3" "$sha"
${failure === "noisy" ? `printf 'worktree: /decoy/from-install-log\\n'; i=0; while [ $i -lt 40 ]; do echo "pnpm progress line $i"; i=$((i+1)); done
` : ""}printf 'worktree: %s\\nbranch: worker/%s\\nbase: %s %s\\n' "$target" "$3" "$base" "$sha"
`);
  if (failure === "hydrate") writeFileSync(h.workerWorktree, `if [ "\${6:-}" = --hydrate ]; then
  grep -qFx "worktree: $target" ${shellQuote(receipts)}/*.clone-receipt
  grep -qFx "base: $base $sha" ${shellQuote(receipts)}/*.clone-receipt
  node -e 'const s = require("node:fs").statSync; if ((s(process.argv[1]).mode & 0o777) !== 0o700 || (s(process.argv[2]).mode & 0o777) !== 0o600) process.exit(1)' ${shellQuote(receipts)} ${shellQuote(receipts)}/*.clone-receipt
  echo 'injected hydrate failure' >&2
  exit 1
fi\n`, { flag: "a" });
  chmodSync(h.workerWorktree, 0o755);
  const calls: Array<readonly string[]> = [];
  const proc = h.proc;
  const dropCreateResult = () => new ProcError({ command: h.workerWorktree, code: null, stderr: "", message: "injected loss of create output" });
  h.proc = { run: (command, args, options) => {
    if (command === h.workerWorktree || args.includes(h.workerWorktree)) calls.push(args);
    // SSH is simulated by executing its quoted command against separate source paths.
    if (command === "ssh") {
      const script = args.at(-1)!;
      if (script.includes(h.workerWorktree)) {
        calls.push(["ssh", script]);
        if (failure === "transport" && script.includes("'create'")) return proc.run("sh", ["-c", script], { ...options, cwd: h.home }).pipe(Effect.andThen(dropCreateResult));
      }
      if (failure === "head" && script.includes(target) && script.includes("'rev-parse' 'HEAD'")) return Effect.succeed({ code: 1, stdout: "", stderr: "injected HEAD failure" });
      if (script.includes("muster-prerequisites")) return Effect.succeed({ code: 0, stdout: "", stderr: "" });
      return proc.run("sh", ["-c", script], { ...options, cwd: h.home });
    }
    if (failure === "head" && options.cwd === target && command === "git" && args.join(" ") === "rev-parse HEAD") return Effect.succeed({ code: 1, stdout: "", stderr: "injected HEAD failure" });
    const result = proc.run(command, args, options);
    return failure === "transport" && args.includes(h.workerWorktree) && args.includes("create") ? result.pipe(Effect.andThen(dropCreateResult)) : result;
  } };
  const remoteSource = remote ? join(h.root, "remote-source") : dir;
  if (remote) {
    sh(h.root, "clone", "-q", origin, remoteSource);
    // Remote launches start Pi via pane.run instead of agent.start.
    const handle = h.herdr.handle.bind(h.herdr);
    h.herdr.handle = (method, params) => {
      const result = handle(method, params);
      if (method === "pane.send_input" && String(params.text).includes(" && exec ")) {
        const args = [...String(params.text).matchAll(/'([^']*)'/g)].map(match => match[1]!);
        handle("agent.start", { name: "pi", pane_id: params.pane_id, args: args.slice(args.lastIndexOf("pi") + 1) });
      }
      return result;
    };
  }
  const run = <A, E>(program: Parameters<typeof runWith<A, E>>[1]) => runWith(h, remote ? program.pipe(Effect.provideService(MusterEnv, {
    home: h.home, now: () => h.now, sessionId: h.sessionId, paneId: undefined, musterRoot: "/muster", workerWorktree: h.workerWorktree,
    createId: () => "remote-id", sleep: () => Effect.void, emitPaneClose: h.emitPaneClose,
    machines: { remote: { herdr: "remote", ssh: "remote", paths: { [dir]: remoteSource }, musterExtension: "/muster", workerWorktree: h.workerWorktree, env: { MUSTER_FLEET_COMPUTE: "off", HOME: h.home }, wrap: [] } },
    remoteHerdr: () => Effect.succeed(h.herdr.client()),
  })) : program);
  await run(projectOpen({ dir, slug: "probe", outcome: "test", reviewTrigger: "weekly", nextAction: "test", criticalPath: [], space: "w1", ephemeral: true, mode }));
  await run(laneOpen(dir, { slug: "work", label: "work", goal: "test", ...(base ? { base } : {}) }));
  const launch = (extra: { hydrate?: boolean } = {}) => run(agentLaunch(dir, { action: "launch", name: "worker", role: "worker", lane: "work", label: "worker", clone: true, noSkills: true, ...extra, ...(remote ? { machine: "remote" } : {}) }));
  const commit = (repo: string) => {
    writeFileSync(join(repo, "landed"), "landed locally\n");
    sh(repo, "add", "landed"); sh(repo, "commit", "-qm", "owner lands locally");
    return sh(repo, "rev-parse", "HEAD").trim();
  };
  const createCalls = () => calls.filter(args => args[0] === "ssh" ? args[1]?.includes("'create'") : args.includes("create"));
  return { dir, source: remoteSource, origin, initial, calls, createCalls, launch, commit, target, receipts, status: () => run(projectStatus(dir, { act: false })), close: () => run(agentClose(dir, { name: "worker" })),
    repair: async () => {
      const removed = await run(h.proc.run(h.workerWorktree, ["remove", target], { cwd: remoteSource }));
      expect(removed.code).toBe(0);
      renameSync(injectCreateFailure, `${injectCreateFailure}.cleared`);
    },
  };
}

describe.each([false, true])("clone local base (remote=%s)", remote => {
  it("starts at local main ahead of origin and names its proven base", async () => {
    const s = await fixture("rift-merge", undefined, remote);
    const head = s.commit(s.source);
    const result = await s.launch();
    expect(sh(result.row.cwd, "rev-parse", "HEAD").trim()).toBe(head);
    expect(result.row.clone?.base).toEqual({ ref: "main", sha: head });
    expect(result.notes).toContain(`base: main ${head.slice(0, 7)} (local, rift-merge)`);
  });
  it("passes --hydrate to worker-worktree.sh create only when asked", async () => {
    const plain = await fixture("rift-merge", undefined, remote);
    const create = (calls: Array<readonly string[]>) => calls.map(args => args.join(" ")).find(line => /\bcreate\b/.test(line));
    await plain.launch();
    expect(create(plain.calls)).toBeDefined();
    expect(create(plain.calls)).not.toContain("--hydrate");
    const hydrated = await fixture("rift-merge", undefined, remote);
    await hydrated.launch({ hydrate: true });
    expect(create(hydrated.calls)).toMatch(/--hydrate'?\s*$|--hydrate'? /);
  });
  it.each(["head", "hydrate"] as const)("keeps an owned clone after a %s failure", async failure => {
    const s = await fixture("rift-merge", undefined, remote, failure);
    const options = { hydrate: failure === "hydrate" };
    await expect(s.launch(options)).rejects.toThrow(`injected ${failure === "head" ? "HEAD" : "hydrate"} failure`);
    expect(existsSync(s.target)).toBe(true);
    const row = (await s.status()).project.agents.find(row => row.name === "worker");
    expect(row).toMatchObject({ cwd: s.target, state: "failed", pane: null, clone: { source: s.dir, branch: "worker/worker", base: { ref: "main", sha: s.initial } } });
    await expect(s.launch(options)).rejects.toThrow(/agent_close/);
    expect(s.createCalls()).toHaveLength(1);
    if (failure === "hydrate") {
      expect((await s.close()).cloneError).toBeNull();
      expect(existsSync(s.target)).toBe(false);
      expect(existsSync(`${s.target}.trashed`)).toBe(true);
      expect(readdirSync(s.receipts)).toEqual([]);
    }
  });
  // front-desk, 2026-12-10: a pnpm 11 hydrate log of ~25 lines pushed the result block past head -n 24, and a
  // clean clone was recorded uncertified.
  it("finds the result block after a long install log, and ignores an earlier look-alike line", async () => {
    const s = await fixture("rift-merge", undefined, remote, "noisy");
    const result = await s.launch({ hydrate: true });
    expect(result.row).toMatchObject({ state: "running", cwd: s.target, clone: { source: s.dir, branch: "worker/worker", base: { ref: "main", sha: s.initial } } });
  });
  it("recovers the certified allocation when the helper's output is lost", async () => {
    const s = await fixture("rift-merge", undefined, remote, "transport");
    await expect(s.launch()).rejects.toThrow(/injected loss of create output.*agent_close/s);
    expect((await s.status()).project.agents).toMatchObject([{ name: "worker", state: "failed", cwd: s.target, clone: { source: s.dir, base: { sha: s.initial } } }]);
    expect(readdirSync(s.receipts)).toEqual([]);
  });
  it.each([false, true])("keeps an uncertified target visible, then relaunches after guarded removal (close first=%s)", async closeFirst => {
    const s = await fixture("rift-merge", undefined, remote, "create");
    const recovery = `uncertified clone target ${s.target}`;
    await expect(s.launch()).rejects.toThrow(recovery);
    expect(existsSync(s.target)).toBe(true);
    expect((await s.status()).project.agents).toMatchObject([{ name: "worker", state: "failed", cwd: s.target, clone: null }]);
    await expect(s.launch()).rejects.toThrow(recovery);
    expect(s.createCalls()).toHaveLength(1);
    if (closeFirst) expect((await s.close()).notes.join("\n")).toContain(recovery);
    expect(existsSync(s.target)).toBe(true);
    expect(readdirSync(s.receipts)).toEqual([]);
    await s.repair();
    const launched = await s.launch();
    expect(launched.row).toMatchObject({ name: "worker", state: "running", cwd: s.target, clone: { source: s.dir } });
    expect(s.createCalls()).toHaveLength(2);
    expect((await s.close()).notes.join("\n")).not.toContain(recovery);
  });
  it("lets an explicit lane base win", async () => {
    const s = await fixture("rift-merge", "origin/main", remote);
    s.commit(s.source);
    const result = await s.launch();
    expect(result.row.clone?.base).toEqual({ ref: "origin/main", sha: s.initial });
    expect(result.notes).toContain(`base: origin/main ${s.initial.slice(0, 7)} (explicit)`);
  });
  it.each(["pr-merge", "herdr-workflow"] as const)("leaves %s on the script default", async mode => {
    const s = await fixture(mode, undefined, remote);
    s.commit(s.source);
    const result = await s.launch();
    expect(result.row.clone?.base).toEqual({ ref: "origin/main", sha: s.initial });
  });
  it("falls back with a note on detached HEAD", async () => {
    const s = await fixture("rift-merge", undefined, remote);
    sh(s.source, "checkout", "-q", "--detach");
    s.commit(s.source);
    const result = await s.launch();
    expect(result.row.clone?.base).toEqual({ ref: "origin/main", sha: s.initial });
    expect(result.notes).toContain("source HEAD is detached; using worker-worktree.sh default base");
  });
  it("keeps local main when origin moves ahead, with the freshly fetched count", async () => {
    const s = await fixture("rift-merge", undefined, remote);
    s.commit(s.origin);
    const result = await s.launch();
    expect(result.row.clone?.base).toEqual({ ref: "main", sha: s.initial });
    expect(result.notes).toContain("source main is 1 behind origin/main");
  });
});
