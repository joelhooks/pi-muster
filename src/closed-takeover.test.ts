import { join } from "node:path";
import { Effect } from "effect";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { agentClose, agentLaunchForeground, laneOpen, projectOpen, projectStatus } from "./ops.ts";
import { load, mutate } from "./store.ts";
import { harness, makeRepo, runWith } from "./test-support.ts";

beforeEach(() => vi.stubEnv("MUSTER_RATKING_CLI", "/fake/ratking.ts"));
afterEach(() => vi.unstubAllEnvs());

type Lease = { live: boolean; session?: string; expired?: boolean } | null | "unreadable";

async function setup() {
  const h = harness();
  const dir = makeRepo(join(h.root, "probe"));
  await runWith(h, projectOpen({ dir, slug: "probe", outcome: "o", reviewTrigger: "r", nextAction: "n", space: "w1", ephemeral: true, deskExtension: null }));
  await runWith(h, laneOpen(dir, { slug: "work", label: "work", goal: "probe" }));
  await runWith(h, agentLaunchForeground(dir, { action: "launch", name: "w1", role: "worker", lane: "work", label: "w1", cwd: dir, noSkills: true }));
  await runWith(h, agentClose(dir, { name: "w1" }));
  const closed = (await runWith(h, load(dir))).agents[0]!;
  expect(closed.state).toBe("closed");
  const ownedBy = (owner: string, ownerName: string | undefined = "desk-name") => runWith(h, mutate(dir, project => Effect.succeed([{ ...project, agents: project.agents.map(({ ownerName: _, ...row }) => ({ ...row, owner, ...(ownerName ? { ownerName } : {}) })) }, undefined] as const)));
  /** What Rat King says about the owner's name, from any host. */
  const lease = (value: Lease) => {
    const inner = h.proc;
    h.proc = { run: (command, args, options) => {
      if (args.includes("whoami")) {
        if (value === "unreadable") return Effect.succeed({ code: 1, stdout: "", stderr: "unreachable" });
        const expiresAt = new Date(h.now.getTime() + (value?.expired ? -1000 : 60_000)).toISOString();
        return Effect.succeed({ code: 0, stdout: JSON.stringify({ command: "whoami", ok: true, name: "desk-name", lease: value ? { live: value.live, expiresAt, ...(value.session ? { session: value.session } : {}) } : null }), stderr: "" });
      }
      return inner.run(command, args, options);
    } };
  };
  const row = async () => (await runWith(h, load(dir))).agents[0]!;
  return { h, dir, closed, ownedBy, row, lease };
}

describe("closed rows with a dead owner", () => {
  it("project_status takeover moves it and records why, keeping restore and pane lines", async () => {
    const s = await setup();
    await s.ownedBy("gone-session");
    s.lease({ live: true, session: "successor-session" });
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

  it("project_status takeover leaves a closed row whose owner holds a live lease, on any host", async () => {
    const s = await setup();
    await s.ownedBy("live-session");
    s.lease({ live: true, session: "live-session" });
    await runWith(s.h, projectStatus(s.dir, { takeover: true, act: false }));
    expect((await s.row()).owner).toBe("live-session");
  });

  it("takeover leaves it when the lease is unreadable, has no session on a live lease, or the row names no owner", async () => {
    for (const [lease, name] of [["unreadable", "desk-name"], [{ live: true }, "desk-name"], [null, undefined]] as const) {
      const s = await setup();
      await s.ownedBy("gone-session", name);
      s.lease(lease);
      await runWith(s.h, projectStatus(s.dir, { takeover: true, act: false }));
      expect((await s.row()).owner).toBe("gone-session");
    }
  });

  it("takeover moves it when the owner's lease is expired or absent", async () => {
    for (const lease of [{ live: true, expired: true }, { live: false }, null] as const) {
      const s = await setup();
      await s.ownedBy("gone-session");
      s.lease(lease);
      await runWith(s.h, projectStatus(s.dir, { takeover: true, act: false }));
      expect((await s.row()).owner).toBe(s.h.sessionId);
    }
  });

  it("adopt moves it with a reason", async () => {
    const s = await setup();
    await s.ownedBy("gone-session");
    s.lease({ live: true, session: "successor-session" });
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
    s.lease(null);
    await expect(runWith(s.h, agentLaunchForeground(s.dir, { action: "adopt", name: "w1" }))).rejects.toThrow(/needs a reason/);
  });

  it("adopt refuses a live owner and names it", async () => {
    const s = await setup();
    await s.ownedBy("live-session");
    s.lease({ live: true, session: "live-session" });
    await expect(runWith(s.h, agentLaunchForeground(s.dir, { action: "adopt", name: "w1", reason: "x" }))).rejects.toThrow(/owner session live-session/);
    expect((await s.row()).owner).toBe("live-session");
  });
});
