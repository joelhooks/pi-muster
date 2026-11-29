import { join } from "node:path";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { agentClose, agentLaunchForeground, laneOpen, projectOpen, projectStatus } from "./ops.ts";
import { load, mutate } from "./store.ts";
import { harness, makeRepo, runWith } from "./test-support.ts";

async function setup() {
  const h = harness();
  const dir = makeRepo(join(h.root, "probe"));
  await runWith(h, projectOpen({ dir, slug: "probe", outcome: "o", reviewTrigger: "r", nextAction: "n", space: "w1", ephemeral: true, deskExtension: null }));
  await runWith(h, laneOpen(dir, { slug: "work", label: "work", goal: "probe" }));
  await runWith(h, agentLaunchForeground(dir, { action: "launch", name: "w1", role: "worker", lane: "work", label: "w1", cwd: dir, noSkills: true }));
  await runWith(h, agentClose(dir, { name: "w1" }));
  const closed = (await runWith(h, load(dir))).agents[0]!;
  expect(closed.state).toBe("closed");
  const ownedBy = (owner: string) => runWith(h, mutate(dir, project => Effect.succeed([{ ...project, agents: project.agents.map(row => ({ ...row, owner })) }, undefined] as const)));
  const row = async () => (await runWith(h, load(dir))).agents[0]!;
  return { h, dir, closed, ownedBy, row };
}

describe("closed rows with a dead owner", () => {
  it("project_status takeover moves it and records why, keeping restore and pane lines", async () => {
    const s = await setup();
    await s.ownedBy("gone-session");
    s.h.live = ["someone-else"];
    await runWith(s.h, projectStatus(s.dir, { takeover: true, act: false }));
    const row = await s.row();
    expect(row.owner).toBe(s.h.sessionId);
    expect(row.state).toBe("closed");
    expect(row.restore?.argv).toEqual(s.closed.restore?.argv);
    expect(row.pane).toEqual(s.closed.pane);
    expect(row.events?.at(-1)).toMatchObject({ type: "TAKEOVER" });
    expect(row.events?.at(-1)?.detail).toContain("gone-session");
    expect(row.events?.at(-1)?.detail).toContain("not live");
  });

  it("project_status takeover leaves a closed row whose owner is live", async () => {
    const s = await setup();
    await s.ownedBy("live-session");
    s.h.live = ["live-session"];
    await runWith(s.h, projectStatus(s.dir, { takeover: true, act: false }));
    expect((await s.row()).owner).toBe("live-session");
  });

  it("takeover leaves it when liveness is unknown", async () => {
    const s = await setup();
    await s.ownedBy("gone-session");
    s.h.live = undefined;
    await runWith(s.h, projectStatus(s.dir, { takeover: true, act: false }));
    expect((await s.row()).owner).toBe("gone-session");
  });

  it("adopt moves it with a reason", async () => {
    const s = await setup();
    await s.ownedBy("gone-session");
    s.h.live = [];
    const out = await runWith(s.h, agentLaunchForeground(s.dir, { action: "adopt", name: "w1", reason: "fleet desk tidy-up" }));
    expect(out.row.owner).toBe(s.h.sessionId);
    const row = await s.row();
    expect(row.state).toBe("closed");
    expect(row.events?.at(-1)?.detail).toContain("fleet desk tidy-up");
    expect(row.restore?.argv).toEqual(s.closed.restore?.argv);
  });

  it("adopt without a reason is refused", async () => {
    const s = await setup();
    await s.ownedBy("gone-session");
    s.h.live = [];
    await expect(runWith(s.h, agentLaunchForeground(s.dir, { action: "adopt", name: "w1" }))).rejects.toThrow(/needs a reason/);
  });

  it("adopt refuses a live owner and names it", async () => {
    const s = await setup();
    await s.ownedBy("live-session");
    s.h.live = ["live-session"];
    await expect(runWith(s.h, agentLaunchForeground(s.dir, { action: "adopt", name: "w1", reason: "x" }))).rejects.toThrow(/owner session live-session/);
    expect((await s.row()).owner).toBe("live-session");
  });
});
