import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { laneOpen, agentLaunchForeground as agentLaunch, packetReport, projectOpen } from "./ops.ts";
import { failWith, harness, makeRepo, runWith, sh } from "./test-support.ts";

describe("packet_report with a commit the checkout lacks (fleet #329)", () => {
  it("refuses with the commit, the checkout and the next call, not a bare git error", async () => {
    const h = harness();
    const origin = makeRepo(join(h.root, "origin"));
    const dir = join(h.root, "repo"); sh(h.root, "clone", "-q", origin, dir);
    await runWith(h, projectOpen({ dir, slug: "probe", outcome: "test", reviewTrigger: "weekly", nextAction: "test", criticalPath: [], space: "w1", ephemeral: true }));
    await runWith(h, laneOpen(dir, { slug: "probe", label: "probe", goal: "test" }));
    const row = (await runWith(h, agentLaunch(dir, { action: "launch", name: "probe_w", label: "probe", role: "worker", lane: "probe", clone: true, prompt: "test" }))).row;
    const missing = "0123456789abcdef0123456789abcdef01234567";
    const error = await failWith(h, packetReport({ dir, agent: row.name, owner: row.owner, cwd: row.cwd, commit: missing, summary: "work", checks: [] }));
    expect(error.message).toContain(`could not find commit ${missing} in ${row.cwd}`);
    expect(error.message).toContain("call packet_report again");
    expect(error.message).not.toContain("Needed a single revision");
  });
});
