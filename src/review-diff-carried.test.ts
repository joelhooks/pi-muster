import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agentLaunchForeground as agentLaunch, laneOpen, packetReport, packetVerify, projectOpen } from "./ops.ts";
import { harness, makeRepo, runWith, sh } from "./test-support.ts";

// Fleet issue #126 (fleet-compute, 2026-12-17): an earlier landing carried packet f81126ec onto main, so its merge-base
// with main was the packet itself and the blind review brief shipped an empty "## Packet diff".
async function carried(secondChanges: boolean) {
  const h = harness();
  const dir = makeRepo(join(h.root, "repo"));
  await runWith(h, projectOpen({ dir, slug: "probe", outcome: "test", reviewTrigger: "weekly", nextAction: "test", space: "w1", ephemeral: true, mode: "rift-merge" }));
  await runWith(h, laneOpen(dir, { slug: "probe", label: "probe", goal: "test", base: "refs/heads/main" }));
  const { row } = await runWith(h, agentLaunch(dir, { action: "launch", name: "worker", role: "worker", lane: "probe", label: "worker", clone: true, prompt: "test" }));
  writeFileSync(join(row.cwd, "first"), "one\n"); sh(row.cwd, "add", "first"); sh(row.cwd, "commit", "-qm", "first");
  const first = sh(row.cwd, "rev-parse", "HEAD").trim();
  await runWith(h, packetReport({ dir, agent: row.name, owner: row.owner, cwd: row.cwd, commit: first, summary: "first", checks: [] }));
  if (secondChanges) { writeFileSync(join(row.cwd, "second"), "two\n"); sh(row.cwd, "add", "second"); }
  sh(row.cwd, "commit", "-qm", "second", "--allow-empty");
  const second = sh(row.cwd, "rev-parse", "HEAD").trim();
  await runWith(h, packetReport({ dir, agent: row.name, owner: row.owner, cwd: row.cwd, commit: second, summary: "second", checks: [] }));
  // The old landing merged the whole worker branch.
  sh(dir, "fetch", "-q", row.cwd, "HEAD"); sh(dir, "merge", "-q", "--no-ff", "-m", "carried", "FETCH_HEAD");
  const verified = await runWith(h, packetVerify(dir, second));
  return { h, first, second, verified };
}

describe("blind review brief for a packet already on the base", () => {
  it("diffs from the previous packet of the same row", async () => {
    const s = await carried(true);
    const text = readFileSync(s.verified.reviewFile!, "utf8");
    expect(text).toContain(`previous packet ${s.first.slice(0, 12)}`);
    const diff = text.split("## Packet diff")[1] ?? "";
    expect(diff).toContain("b/second");
    expect(diff).not.toContain("b/first");
  }, 20_000);

  it("writes no brief when the diff is empty", async () => {
    const s = await carried(false);
    expect(s.verified.reviewFile).toBeNull();
    expect(s.verified.note).toContain("is empty");
    expect(existsSync(join(s.h.home, ".local", "state", "muster", "reviews", "probe", `${s.second}.md`))).toBe(false);
  }, 20_000);
});
