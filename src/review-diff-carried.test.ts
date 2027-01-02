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

// Calendar desk, 2027-01-01: the repo lands on local main and doesn't push, so the brief was 14,875 lines of landed work.
describe("blind review brief where origin lags behind local landings", () => {
  async function lagging(landed: boolean) {
    const h = harness();
    const dir = makeRepo(join(h.root, "repo"));
    const remote = join(h.root, "remote.git");
    sh(h.root, "clone", "-q", "--bare", dir, remote);
    sh(dir, "remote", "add", "origin", remote); sh(dir, "fetch", "-q", "origin");
    sh(dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    await runWith(h, projectOpen({ dir, slug: "probe", outcome: "test", reviewTrigger: "weekly", nextAction: "test", space: "w1", ephemeral: true, mode: "rift-merge" }));
    if (landed) { writeFileSync(join(dir, "landed"), "old work\n"); sh(dir, "add", "landed"); sh(dir, "commit", "-qm", "landed here, never pushed"); }
    await runWith(h, laneOpen(dir, { slug: "probe", label: "probe", goal: "test" }));
    const { row } = await runWith(h, agentLaunch(dir, { action: "launch", name: "worker", role: "worker", lane: "probe", label: "worker", clone: true, prompt: "test" }));
    writeFileSync(join(row.cwd, "mine"), "new\n"); sh(row.cwd, "add", "mine"); sh(row.cwd, "commit", "-qm", "mine");
    const id = sh(row.cwd, "rev-parse", "HEAD").trim();
    await runWith(h, packetReport({ dir, agent: row.name, owner: row.owner, cwd: row.cwd, commit: id, summary: "mine", checks: [] }));
    return { h, dir, row, id };
  }
  const brief = (file: string) => readFileSync(file, "utf8").split("## Packet diff")[1] ?? "";

  it("diffs from the worker's start when that already landed locally", async () => {
    const s = await lagging(true);
    const verified = await runWith(s.h, packetVerify(s.dir, s.id));
    expect(readFileSync(verified.reviewFile!, "utf8")).toContain(`Diff base: ${s.row.clone!.base!.sha.slice(0, 12)} (merge-base with local main; origin/main is older)`);
    expect(brief(verified.reviewFile!)).toContain("b/mine");
    expect(brief(verified.reviewFile!)).not.toContain("b/landed");
  }, 20_000);

  it("keeps the earlier-packet rule for packets that only landed locally", async () => {
    const s = await lagging(true);
    writeFileSync(join(s.row.cwd, "second"), "two\n"); sh(s.row.cwd, "add", "second"); sh(s.row.cwd, "commit", "-qm", "second");
    const second = sh(s.row.cwd, "rev-parse", "HEAD").trim();
    await runWith(s.h, packetReport({ dir: s.dir, agent: s.row.name, owner: s.row.owner, cwd: s.row.cwd, commit: second, summary: "second", checks: [] }));
    sh(s.dir, "fetch", "-q", s.row.cwd, "HEAD"); sh(s.dir, "merge", "-q", "--no-ff", "-m", "carried", "FETCH_HEAD");
    const verified = await runWith(s.h, packetVerify(s.dir, second));
    expect(readFileSync(verified.reviewFile!, "utf8")).toContain(`previous packet ${s.id.slice(0, 12)}; the packet is already on local main`);
    expect(brief(verified.reviewFile!)).toContain("b/second");
    expect(brief(verified.reviewFile!)).not.toContain("b/mine");
  }, 20_000);

  it("shows what a rebased worker undid, even after the packet landed locally", async () => {
    const s = await lagging(false);
    writeFileSync(join(s.dir, "important"), "keep\n"); sh(s.dir, "add", "important"); sh(s.dir, "commit", "-qm", "important"); sh(s.dir, "push", "-q", "origin", "main");
    sh(s.row.cwd, "fetch", "-q", s.dir, "main"); sh(s.row.cwd, "reset", "-q", "--hard", "FETCH_HEAD");
    sh(s.row.cwd, "rm", "-q", "important"); sh(s.row.cwd, "commit", "-qm", "undo");
    const id = sh(s.row.cwd, "rev-parse", "HEAD").trim();
    await runWith(s.h, packetReport({ dir: s.dir, agent: s.row.name, owner: s.row.owner, cwd: s.row.cwd, commit: id, summary: "undo", checks: [] }));
    sh(s.dir, "fetch", "-q", s.row.cwd, "HEAD"); sh(s.dir, "merge", "-q", "--no-ff", "-m", "carried", "FETCH_HEAD");
    const verified = await runWith(s.h, packetVerify(s.dir, id));
    expect(brief(verified.reviewFile!)).toContain("a/important");
  }, 20_000);

  it("still verifies when the local tip can't be fetched", async () => {
    const s = await lagging(false);
    writeFileSync(join(s.dir, "local"), "only here\n"); sh(s.dir, "add", "local"); sh(s.dir, "commit", "-qm", "local only");
    sh(s.row.cwd, "config", "protocol.file.allow", "never");
    const verified = await runWith(s.h, packetVerify(s.dir, s.id));
    expect(brief(verified.reviewFile!)).toContain("b/mine");
  }, 20_000);

  it("still has a diff for a worker that commits straight on local main", async () => {
    const s = await lagging(false);
    const { row } = await runWith(s.h, agentLaunch(s.dir, { action: "launch", name: "inplace", role: "worker", lane: "probe", label: "inplace", cwd: s.dir, prompt: "test" }));
    writeFileSync(join(s.dir, "direct"), "here\n"); sh(s.dir, "add", "direct"); sh(s.dir, "commit", "-qm", "direct");
    const id = sh(s.dir, "rev-parse", "HEAD").trim();
    await runWith(s.h, packetReport({ dir: s.dir, agent: row.name, owner: row.owner, cwd: s.dir, commit: id, summary: "direct", checks: [] }));
    const verified = await runWith(s.h, packetVerify(s.dir, id));
    expect(brief(verified.reviewFile!)).toContain("b/direct");
  }, 20_000);

  it("still shows the work it started from when that never landed", async () => {
    const s = await lagging(true);
    sh(s.dir, "update-ref", "refs/heads/main", "refs/remotes/origin/main");
    const verified = await runWith(s.h, packetVerify(s.dir, s.id));
    expect(brief(verified.reviewFile!)).toContain("b/mine");
    expect(brief(verified.reviewFile!)).toContain("b/landed");
  }, 20_000);
});
