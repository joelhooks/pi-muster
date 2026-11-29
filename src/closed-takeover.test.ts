import { join } from "node:path";
import { Effect } from "effect";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { agentClose, agentLaunchForeground, laneOpen, projectOpen, projectStatus } from "./ops.ts";
import { load, mutate } from "./store.ts";
import { harness, makeRepo, runWith } from "./test-support.ts";

beforeEach(() => vi.stubEnv("MUSTER_RATKING_CLI", "/fake/ratking.ts"));
afterEach(() => vi.unstubAllEnvs());

type Lease = { live: boolean; session?: string; expired?: boolean } | null | "unreadable" | "keyless";

async function setup() {
  const h = harness();
  const dir = makeRepo(join(h.root, "probe"));
  await runWith(h, projectOpen({ dir, slug: "probe", outcome: "o", reviewTrigger: "r", nextAction: "n", space: "w1", ephemeral: true, deskExtension: null }));
  await runWith(h, laneOpen(dir, { slug: "work", label: "work", goal: "probe" }));
  await runWith(h, agentLaunchForeground(dir, { action: "launch", name: "w1", role: "worker", lane: "work", label: "w1", cwd: dir, noSkills: true }));
  await runWith(h, agentClose(dir, { name: "w1" }));
  const closed = (await runWith(h, load(dir))).agents[0]!;
  expect(closed.state).toBe("closed");
  const ownedBy = (owner: string, ownerName: string | null = "desk-name") => runWith(h, mutate(dir, project => Effect.succeed([{ ...project, agents: project.agents.map(({ ownerName: _, ...row }) => ({ ...row, owner, ...(ownerName ? { ownerName } : {}) })) }, undefined] as const)));
  /** What Rat King says about the owner's name, from any host. */
  const whoamiCalls: string[][] = [];
  const lease = (value: Lease) => {
    const inner = h.proc;
    h.proc = { run: (command, args, options) => {
      if (args.includes("whoami")) {
        if (value === "unreadable") return Effect.succeed({ code: 1, stdout: "", stderr: "unreachable" });
        whoamiCalls.push([...args]);
        const expiresAt = new Date(h.now.getTime() + (typeof value === "object" && value?.expired ? -1000 : 60_000)).toISOString();
        return Effect.succeed({ code: 0, stdout: JSON.stringify({ command: "whoami", ok: true, name: "desk-name", key: { held: value !== "keyless" }, lease: typeof value === "object" && value ? { live: value.live, expiresAt, ...(typeof value === "object" && value?.session ? { session: value.session } : {}) } : null }), stderr: "" });
      }
      return inner.run(command, args, options);
    } };
  };
  const row = async () => (await runWith(h, load(dir))).agents[0]!;
  return { h, dir, closed, ownedBy, row, lease, whoamiCalls };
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
    expect(row.events?.at(-1)?.detail).toContain("is now held by session successor-session");
  });

  it("project_status takeover leaves a closed row whose owner holds a live lease, on any host", async () => {
    const s = await setup();
    await s.ownedBy("live-session");
    s.lease({ live: true, session: "live-session" });
    await runWith(s.h, projectStatus(s.dir, { takeover: true, act: false }));
    expect((await s.row()).owner).toBe("live-session");
  });

  it("takeover leaves it when the lease is unreadable, has no session on a live lease, or the row names no owner", async () => {
    for (const [lease, name] of [["unreadable", "desk-name"], ["keyless", "desk-name"], [{ live: true }, "desk-name"], [null, null]] as const) {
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

  it("only ever reads: the one Rat King call is whoami --json, once per distinct owner", async () => {
    const s = await setup();
    await s.ownedBy("gone-session");
    s.lease({ live: true, session: "successor-session" });
    await runWith(s.h, projectStatus(s.dir, { takeover: true, act: false }));
    expect(s.whoamiCalls.length).toBe(1);
    expect(s.whoamiCalls[0]!.slice(1)).toEqual(["whoami", "--json"]);
  });

  it("takeover names the live owner of a closed row it leaves", async () => {
    const s = await setup();
    await s.ownedBy("live-session");
    s.lease({ live: true, session: "live-session" });
    const status = await runWith(s.h, projectStatus(s.dir, { takeover: true, act: true }));
    expect(status.notes.join("\n")).toContain("closed row w1 stays with live-session (desk-name): owner live-session (desk-name) is live");
  });

  it("a moved row carries the new owner into its restore command, and takeover reports it", async () => {
    const s = await setup();
    await s.ownedBy("gone-session");
    s.lease({ live: true, session: "successor-session" });
    const status = await runWith(s.h, projectStatus(s.dir, { takeover: true, act: true }));
    expect(status.notes.join("\n")).toContain("moved closed row w1 to this session");
    const row = await s.row();
    expect(row.owner).toBe(s.h.sessionId);
    expect(row.restore?.env.MUSTER_OWNER).toBe(s.h.sessionId);
    expect(row.restore?.env.MUSTER_AGENT).toBe(s.closed.restore?.env.MUSTER_AGENT);
    expect(row.ownerName).not.toBe("desk-name");
  });

  it("adopt with unknown liveness refuses, naming the owner and why", async () => {
    const s = await setup();
    await s.ownedBy("gone-session");
    s.lease("unreadable");
    await expect(runWith(s.h, agentLaunchForeground(s.dir, { action: "adopt", name: "w1", reason: "x" }))).rejects.toThrow(/owner session gone-session[\s\S]*could not say/);
    expect((await s.row()).owner).toBe("gone-session");
  });

  it("adopt says the pane was ignored", async () => {
    const s = await setup();
    await s.ownedBy("gone-session");
    s.lease(null);
    const out = await runWith(s.h, agentLaunchForeground(s.dir, { action: "adopt", name: "w1", pane: "w1:p1", reason: "tidy" }));
    expect(out.notes.join("\n")).toContain("pane w1:p1 ignored");
  });

  it("an open row still moves under takeover and gets no TAKEOVER event", async () => {
    const s = await setup();
    await runWith(s.h, agentLaunchForeground(s.dir, { action: "launch", name: "w2", role: "worker", lane: "work", label: "w2", cwd: s.dir, noSkills: true }));
    await runWith(s.h, mutate(s.dir, project => Effect.succeed([{ ...project, agents: project.agents.map(row => row.name === "w2" ? { ...row, owner: "gone-session" } : row) }, undefined] as const)));
    s.lease({ live: true, session: "live-session" });
    await runWith(s.h, projectStatus(s.dir, { takeover: true, act: false }));
    const w2 = (await runWith(s.h, load(s.dir))).agents.find(row => row.name === "w2")!;
    expect(w2.owner).toBe(s.h.sessionId);
    expect(w2.events?.some(event => event.type === "TAKEOVER")).not.toBe(true);
  });
});
