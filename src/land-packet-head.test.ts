import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agentLaunchForeground as agentLaunch, laneOpen, packetLand, packetReport, packetVerify, projectOpen } from "./ops.ts";
import { harness, makeRepo, runWith, sh } from "./test-support.ts";

// Fleet issue #127 (fleet-compute, 2026-12-17): landing packet af570dde merged the whole worker branch, which also
// carried the next, ungated packet f81126ec. A landing takes the packet's own head and leaves later commits behind.
describe("packet_land merges the packet head, not the branch tip", () => {
  it("leaves a later commit on the worker branch unlanded and says so", async () => {
    const h = harness();
    const dir = makeRepo(join(h.root, "repo"));
    await runWith(h, projectOpen({ dir, slug: "probe", outcome: "test", reviewTrigger: "weekly", nextAction: "test", space: "w1", ephemeral: true, mode: "rift-merge" }));
    await runWith(h, laneOpen(dir, { slug: "probe", label: "probe", goal: "test" }));
    const { row } = await runWith(h, agentLaunch(dir, { action: "launch", name: "worker", role: "worker", lane: "probe", label: "worker", clone: true, prompt: "test" }));
    writeFileSync(join(row.cwd, "first"), "one\n"); sh(row.cwd, "add", "first"); sh(row.cwd, "commit", "-qm", "first");
    const id = sh(row.cwd, "rev-parse", "HEAD").trim();
    await runWith(h, packetReport({ dir, agent: row.name, owner: row.owner, cwd: row.cwd, commit: id, summary: "first", checks: [] }));
    await runWith(h, packetVerify(dir, id));
    // The worker moves on before the owner lands.
    writeFileSync(join(row.cwd, "second"), "two\n"); sh(row.cwd, "add", "second"); sh(row.cwd, "commit", "-qm", "second");
    const result = await runWith(h, packetLand(dir, { id, outcome: "committed" }));
    expect(result.packet.state).toBe("committed");
    expect(existsSync(join(dir, "first"))).toBe(true);
    expect(existsSync(join(dir, "second"))).toBe(false);
    expect(sh(dir, "merge-base", "--is-ancestor", id, "HEAD")).toBe("");
    expect(JSON.stringify(result)).toContain("1 commit(s) past the packet");
  }, 20_000);
});
