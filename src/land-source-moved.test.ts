import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agentLaunchForeground as agentLaunch, laneOpen, packetLand, packetReport, packetVerify, projectOpen } from "./ops.ts";
import { failWith, harness, makeRepo, runWith, sh } from "./test-support.ts";

// dark-wizard, 2026-12-24: another session synced the shared checkout while a landing's gate ran. The landing then
// committed its older tree on the new HEAD (1827d908) and silently undid the commit that had just arrived.
describe("packet_land when the source checkout moves under it", () => {
  const landing = async () => {
    const h = harness();
    const dir = makeRepo(join(h.root, "repo"));
    writeFileSync(join(dir, "shared"), "old\n"); sh(dir, "add", "shared"); sh(dir, "commit", "-qm", "shared");
    await runWith(h, projectOpen({ dir, slug: "probe", outcome: "test", reviewTrigger: "weekly", nextAction: "test", space: "w1", ephemeral: true, mode: "rift-merge" }));
    await runWith(h, laneOpen(dir, { slug: "probe", label: "probe", goal: "test" }));
    const { row } = await runWith(h, agentLaunch(dir, { action: "launch", name: "worker", role: "worker", lane: "probe", label: "worker", clone: true, prompt: "test" }));
    writeFileSync(join(row.cwd, "work"), "one\n"); sh(row.cwd, "add", "work"); sh(row.cwd, "commit", "-qm", "work");
    const id = sh(row.cwd, "rev-parse", "HEAD").trim();
    await runWith(h, packetReport({ dir, agent: row.name, owner: row.owner, cwd: row.cwd, commit: id, summary: "work", checks: [] }));
    await runWith(h, packetVerify(dir, id));
    // The commit a sync brings in, waiting on another branch.
    const branch = sh(dir, "branch", "--show-current").trim();
    sh(dir, "checkout", "-q", "-b", "arriving");
    writeFileSync(join(dir, "shared"), "new\n"); sh(dir, "commit", "-qam", "arriving");
    sh(dir, "checkout", "-q", branch);
    return { h, dir, id };
  };
  const git = "env -u GIT_INDEX_FILE git";

  it("refuses, keeps the commit that arrived, and lands on the next try", async () => {
    const { h, dir, id } = await landing();
    const gate = `if [ ! -e .git/synced ]; then touch .git/synced; ${git} merge --quit && ${git} merge -q --ff-only arriving; fi`;
    const error = await failWith(h, packetLand(dir, { id, outcome: "committed", gate }));
    expect(error.message).toContain("HEAD moved from");
    expect(error.message).toContain("merge aborted; source clean");
    expect(sh(dir, "rev-parse", "HEAD")).toBe(sh(dir, "rev-parse", "arriving"));
    expect(existsSync(join(dir, "work"))).toBe(false);

    const result = await runWith(h, packetLand(dir, { id, outcome: "committed", gate }));
    expect(result.packet.state).toBe("committed");
    expect(readFileSync(join(dir, "shared"), "utf8")).toBe("new\n");
    expect(sh(dir, "show", "HEAD:shared").trim()).toBe("new");
    expect(sh(dir, "show", "HEAD:work").trim()).toBe("one");
  }, 30_000);

  it("refuses when only the merge was cleared", async () => {
    const { h, dir, id } = await landing();
    const before = sh(dir, "rev-parse", "HEAD");
    const error = await failWith(h, packetLand(dir, { id, outcome: "committed", gate: `${git} merge --quit` }));
    expect(error.message).toContain("the merge was cleared");
    expect(sh(dir, "rev-parse", "HEAD")).toBe(before);
    expect(existsSync(join(dir, "work"))).toBe(false);
  }, 30_000);

  it("leaves someone else's merge alone", async () => {
    const { h, dir, id } = await landing();
    const theirs = sh(dir, "rev-parse", "arriving").trim();
    const error = await failWith(h, packetLand(dir, { id, outcome: "committed", gate: `${git} rev-parse arriving > .git/MERGE_HEAD` }));
    expect(error.message).toContain("nothing was cleaned up");
    expect(readFileSync(join(dir, ".git", "MERGE_HEAD"), "utf8").trim()).toBe(theirs);
  }, 30_000);
});
