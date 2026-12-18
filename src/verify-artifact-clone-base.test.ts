import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agentLaunchForeground as agentLaunch, laneOpen, packetReport, packetVerify, projectOpen } from "./ops.ts";
import { harness, makeRepo, runWith, sh } from "./test-support.ts";

// Fleet issue #181 (egghead, 2026-12-18): a matched artifact failed verification because the worker's clone had since
// moved to a HEAD that no longer descends from the lane's clone base. An artifact's evidence is its sha256.
describe("packet_verify on an artifact packet", () => {
  it("passes on a matched sha256 when the clone's HEAD has left the clone base", async () => {
    const h = harness();
    const dir = makeRepo(join(h.root, "repo"));
    await runWith(h, projectOpen({ dir, slug: "probe", outcome: "test", reviewTrigger: "weekly", nextAction: "test", space: "w1", ephemeral: true, mode: "rift-merge" }));
    await runWith(h, laneOpen(dir, { slug: "probe", label: "probe", goal: "test" }));
    const { row } = await runWith(h, agentLaunch(dir, { action: "launch", name: "worker", role: "worker", lane: "probe", label: "worker", clone: true, prompt: "test" }));
    const note = join(h.root, "scoping.md");
    writeFileSync(note, "scoping note\n");
    const reported = await runWith(h, packetReport({ dir, agent: row.name, owner: row.owner, cwd: row.cwd, artifact: note, summary: "scoping", checks: [] }));
    sh(row.cwd, "checkout", "-q", "--orphan", "elsewhere"); sh(row.cwd, "commit", "-qm", "elsewhere", "--allow-empty");
    const verified = await runWith(h, packetVerify(dir, reported.packet.id));
    expect(verified.packet.state).toBe("verified");
    expect(verified.checks.find(check => check.name === "clone base")).toMatchObject({ outcome: "skip" });
  }, 20_000);
});
