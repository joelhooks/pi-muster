import { join } from "node:path";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { agentLaunchForeground as agentLaunch, laneOpen, packetLand, packetReport, packetVerify, projectOpen, projectUpdate } from "./ops.ts";
import { load } from "./store.ts";
import { failWith, harness, makeRepo, runWith, sh } from "./test-support.ts";

// Pennywise, 2026-12-06: a pre-commit hook that re-ran the suite outlived the 120 s proc default
// and aborted gated landings. The hooked merge commit now gets the gate's budget.
async function prepare(hookSeconds: number) {
  const h = harness();
  const dir = makeRepo(join(h.root, "repo"));
  await runWith(h, projectOpen({ dir, slug: "probe", outcome: "test", reviewTrigger: "weekly", nextAction: "test", space: "w1", ephemeral: true, mode: "rift-merge" }));
  // 0.01 minutes is 600 ms, far below the 120 s default the commit used to inherit.
  await runWith(h, projectUpdate(dir, { policy: { gateTimeoutMin: 0.01 } }));
  await runWith(h, laneOpen(dir, { slug: "probe", label: "probe", goal: "test" }));
  const { row } = await runWith(h, agentLaunch(dir, { action: "launch", name: "worker", role: "worker", lane: "probe", label: "worker", clone: true, prompt: "test" }));
  writeFileSync(join(row.cwd, "work"), "change\n"); sh(row.cwd, "add", "work"); sh(row.cwd, "commit", "-qm", "work");
  const id = sh(row.cwd, "rev-parse", "HEAD").trim();
  await runWith(h, packetReport({ dir, agent: row.name, owner: row.owner, cwd: row.cwd, commit: id, summary: "work", checks: [] }));
  await runWith(h, packetVerify(dir, id));
  // Installed after the worker's commit so only the landing's merge commit runs it.
  mkdirSync(join(dir, ".git/hooks"), { recursive: true });
  const hook = join(dir, ".git/hooks/pre-commit");
  writeFileSync(hook, `#!/bin/sh\nsleep ${hookSeconds}\n`); chmodSync(hook, 0o755);
  return { h, dir, id };
}

describe("packet_land merge commit budget", () => {
  it("names a slow pre-commit hook, aborts the merge and leaves main untouched", async () => {
    const f = await prepare(3);
    const before = sh(f.dir, "rev-parse", "HEAD");
    const error = await failWith(f.h, packetLand(f.dir, { id: f.id, outcome: "committed" }));
    expect(error.message).toContain("pre-commit hook");
    expect(error.message).toContain("gateTimeoutMin");
    expect(sh(f.dir, "rev-parse", "HEAD")).toBe(before);
    expect(sh(f.dir, "status", "--porcelain", "--untracked-files=no").trim()).toBe("");
    expect((await runWith(f.h, load(f.dir))).packets[0]?.state).toBe("verified");
  }, 20_000);

  it("lands when the hook finishes inside the budget", async () => {
    const f = await prepare(0);
    const result = await runWith(f.h, packetLand(f.dir, { id: f.id, outcome: "committed" }));
    expect(result.packet.state).toBe("committed");
  }, 20_000);
});
