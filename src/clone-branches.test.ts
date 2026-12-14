import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { agentClose, agentLaunchForeground, laneOpen, projectOpen } from "./ops.ts";
import { load } from "./store.ts";
import { forkHarness, harness, makeRepo, runWith, sh } from "./test-support.ts";

// fleet issue #18, 2026-12-14: a reap that proves only HEAD throws away commits on the clone's other branches.
let template: ReturnType<typeof harness>;
let templateDir: string;
beforeAll(async () => {
  vi.stubEnv("MUSTER_PROJECT", "");
  vi.stubEnv("MUSTER_FLEET_COMPUTE", "off");
  template = harness();
  templateDir = makeRepo(join(template.root, "repo"));
  await runWith(template, projectOpen({ dir: templateDir, slug: "branches", outcome: "keep every branch", nextAction: "test", reviewTrigger: "weekly", space: "w1", ephemeral: true, cadenceMinutes: null, musterExtension: templateDir, deskExtension: null }));
  await runWith(template, laneOpen(templateDir, { slug: "branches", label: "🌿 branches", goal: "keep every branch" }));
  const brief = join(template.root, "brief.md");
  writeFileSync(brief, "keep branches\n");
  await runWith(template, agentLaunchForeground(templateDir, { action: "launch", name: "worker", lane: "branches", role: "worker", label: "🌿 worker", clone: true, brief }));
});
afterEach(() => vi.unstubAllEnvs());

async function fixture() {
  vi.stubEnv("MUSTER_PROJECT", "");
  vi.stubEnv("MUSTER_FLEET_COMPUTE", "off");
  const { h, dir } = forkHarness(template, templateDir);
  const row = (await runWith(h, load(dir))).agents[0]!;
  const commit = (file: string, text: string) => {
    writeFileSync(join(row.cwd, file), text);
    sh(row.cwd, "add", file); sh(row.cwd, "commit", "-q", "-m", text);
    return sh(row.cwd, "rev-parse", "HEAD").trim();
  };
  // A side branch with one commit HEAD does not contain; HEAD stays where it was.
  const side = (name: string, text: string) => {
    const current = sh(row.cwd, "rev-parse", "--abbrev-ref", "HEAD").trim();
    sh(row.cwd, "checkout", "-q", "-b", name);
    const sha = commit(`${name}.txt`, text);
    sh(row.cwd, "checkout", "-q", current);
    return sha;
  };
  const rescueRefs = () => sh(dir, "for-each-ref", "--format=%(refname) %(objectname)", "refs/muster/rescue/").trim().split("\n").filter(Boolean);
  return { h, dir, row, commit, side, rescueRefs, close: (force = false) => runWith(h, agentClose(dir, { name: row.name, ...(force ? { force: true } : {}) })) };
}

it("keeps a clone whose side branch holds a commit on no source ref, and names the branch", async () => {
  const f = await fixture();
  f.side("side", "only on side");
  const result = await f.close();
  expect(result.cloneError).toContain("unharvested branches: side");
  expect(result.cloneError).toContain("agent_close force: true");
  expect(existsSync(f.row.cwd)).toBe(true);
});

it("keeps a clone whose annotated tag points at an unharvested commit", async () => {
  const f = await fixture();
  const sha = f.side("tagged", "tagged work");
  sh(f.row.cwd, "branch", "-q", "-D", "tagged");
  sh(f.row.cwd, "tag", "-a", "v-work", "-m", "work", sha);
  const result = await f.close();
  expect(result.cloneError).toContain("unharvested branches: tag-v-work");
  expect(existsSync(f.row.cwd)).toBe(true);
});

it("a forced close rescues HEAD and every unharvested branch tip before removing the clone", async () => {
  const f = await fixture();
  const head = f.commit("head.txt", "head only");
  const side = f.side("side", "side only");
  const result = await f.close(true);
  expect(result.cloneError).toBeNull();
  expect(existsSync(f.row.cwd)).toBe(false);
  const refs = f.rescueRefs();
  expect(refs).toContain(`refs/muster/rescue/worker-${head} ${head}`);
  expect(refs).toContain(`refs/muster/rescue/worker-side-${side} ${side}`);
  expect(sh(f.dir, "cat-file", "-t", side).trim()).toBe("commit");
});

it("a forced close of a harvested HEAD still rescues the side branch", async () => {
  const f = await fixture();
  const side = f.side("side", "side only");
  expect((await f.close(true)).cloneError).toBeNull();
  expect(existsSync(f.row.cwd)).toBe(false);
  expect(f.rescueRefs()).toContain(`refs/muster/rescue/worker-side-${side} ${side}`);
});

it("passes a side branch the source already holds", async () => {
  const f = await fixture();
  const sha = f.side("merged", "landed side work");
  sh(f.dir, "fetch", "-q", f.row.cwd, `merged:refs/heads/merged`);
  expect(sh(f.dir, "rev-parse", "merged").trim()).toBe(sha);
  expect((await f.close()).cloneError).toBeNull();
  expect(existsSync(f.row.cwd)).toBe(false);
  expect(f.rescueRefs()).toEqual([]);
});

it("passes a branch HEAD already contains", async () => {
  const f = await fixture();
  sh(f.row.cwd, "branch", "-q", "behind");
  expect((await f.close()).cloneError).toBeNull();
  expect(existsSync(f.row.cwd)).toBe(false);
});
