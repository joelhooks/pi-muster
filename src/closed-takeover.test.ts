import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { agentClose, agentLaunchForeground, laneOpen, projectOpen, projectStatus } from "./ops.ts";
import { MusterEnv } from "./runtime.ts";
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

const LIVE = "01a200fb-edcc-7122-9dd0-5b3e6cda274f";

describe("closed rows with a dead owner", () => {
  async function withPane(header: string = LIVE) {
    const s = await setup();
    await s.ownedBy("gone-session");
    const file = join(s.h.root, `2026-11-29T00-00-00-000Z_${LIVE}.jsonl`);
    writeFileSync(file, JSON.stringify({ type: "session", version: 3, id: header, timestamp: "2026-11-29T00:00:00.000Z", cwd: s.dir }) + "\n");
    const pane = s.h.herdr.addPane("w1", "new-tab", s.dir);
    pane.agent = "pi";
    pane.agent_session = { source: "pi", agent: "pi", kind: "path", value: file };
    const adopt = () => runWith(s.h, agentLaunchForeground(s.dir, { action: "adopt", name: "w1", pane: pane.pane_id, session: LIVE, reason: "desk moved hosts" }));
    return { ...s, pane, file, adopt };
  }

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

  it.each([
    ["an unreadable lease", "unreadable", "desk-name"],
    ["no key for the name on this host", "keyless", "desk-name"],
    ["a live lease naming no session", { live: true }, "desk-name"],
    ["no recorded owner name", null, null],
  ] as const)("takeover leaves it on %s", async (_label, lease, name) => {
    const s = await setup();
    await s.ownedBy("gone-session", name);
    s.lease(lease);
    await runWith(s.h, projectStatus(s.dir, { takeover: true, act: false }));
    expect((await s.row()).owner).toBe("gone-session");
  }, 30_000);

  it.each([
    ["an expired lease", { live: true, expired: true }],
    ["a lease that is not live", { live: false }],
    ["no lease", null],
  ] as const)("takeover moves it on %s", async (_label, lease) => {
    const s = await setup();
    await s.ownedBy("gone-session");
    s.lease(lease);
    await runWith(s.h, projectStatus(s.dir, { takeover: true, act: false }));
    expect((await s.row()).owner).toBe(s.h.sessionId);
  }, 30_000);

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

  it("adopt with session and pane reopens the row bound to the live session", async () => {
    const s = await withPane();
    s.lease({ live: true, session: "successor-session" });
    await s.adopt();
    const row = await s.row();
    expect(row).toMatchObject({ state: "running", owner: s.h.sessionId, sessionId: LIVE, sessionFile: s.file, pane: { paneId: s.pane.pane_id, terminalId: s.pane.terminal_id, openedByMuster: false } });
    expect(row.restore?.argv).toContain(s.file);
    expect(row.restore?.argv).not.toContain(s.closed.sessionId);
    expect(row.events?.some(event => event.type === "TAKEOVER" && event.detail.includes("gone-session"))).toBe(true);
    expect(row.events?.at(-1)).toMatchObject({ type: "ADOPT_FOREIGN" });
    expect(row.events?.at(-1)?.detail).toContain(`${s.closed.sessionId} -> ${LIVE}`);
  });

  it("a restart after the rebind forks the bound session, not the old one", async () => {
    const s = await withPane();
    s.lease(null);
    await s.adopt();
    const out = await runWith(s.h, agentLaunchForeground(s.dir, { action: "restart", name: "w1" }).pipe(Effect.provideService(MusterEnv, { home: s.h.home, now: () => s.h.now, sessionId: s.h.sessionId, paneId: undefined, musterRoot: s.dir, workerWorktree: s.h.workerWorktree, createId: () => "restart-receipt", sleep: ms => Effect.sync(() => s.h.sleep(ms)), startupLoad: () => ({ load: 0, cpus: 1 }), emitPaneClose: s.h.emitPaneClose })));
    expect(out.row.parentSessionFile).toBe(s.file);
    expect(out.row.parentSessionFile).not.toBe(s.closed.sessionFile);
  }, 30_000);

  it("rebind with a live owner still refuses, naming it", async () => {
    const s = await withPane();
    await s.ownedBy("live-session");
    s.lease({ live: true, session: "live-session" });
    await expect(s.adopt()).rejects.toThrow(/owner session live-session/);
    expect(await s.row()).toMatchObject({ state: "closed", owner: "live-session", sessionId: s.closed.sessionId });
  });

  it("rebind with an unreadable lease refuses", async () => {
    const s = await withPane();
    s.lease("unreadable");
    await expect(s.adopt()).rejects.toThrow(/could not say/);
    expect((await s.row()).state).toBe("closed");
  }, 30_000);

  // Rats Nest, 2026-12-04 (3n3ufn2i5pu26): Magellan's adopt onto a bare Pi left its reader journal on the old session and its mail stopped.
  const journal = (s: { h: { home: string } }, body: string) => {
    const dir = join(s.h.home, ".local/state/rat-king/pi/reader-journals");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "probe.w1.json"), body);
  };

  it.each([
    ["another session", JSON.stringify({ name: "probe/w1", session: "old-desk-session", pending: { inbound: ["m1"] } }), "belongs to session old-desk-session"],
    ["no session", JSON.stringify({ name: "probe/w1" }), "cannot be read"],
    ["broken JSON", "{", "cannot be read"],
  ])("rebind refuses before the catalog moves when the reader journal names %s", async (_label, body, said) => {
    const s = await withPane();
    s.lease(null);
    journal(s, body);
    await expect(s.adopt()).rejects.toThrow(said);
    await expect(s.adopt()).rejects.toThrow("SuccessorUnproven");
    expect(await s.row()).toMatchObject({ state: "closed", owner: "gone-session", sessionId: s.closed.sessionId });
  });

  it("rebind refuses when an explicitly named Rat King config is missing, even with no journal at the default path", async () => {
    const s = await withPane();
    s.lease(null);
    vi.stubEnv("RATKING_CONFIG", join(s.h.root, "missing-ratking.json"));
    await expect(s.adopt()).rejects.toThrow("is missing");
    expect(await s.row()).toMatchObject({ state: "closed", owner: "gone-session", sessionId: s.closed.sessionId });
  });

  it("rebind proceeds when the reader journal already belongs to the adopted session", async () => {
    const s = await withPane();
    s.lease(null);
    journal(s, JSON.stringify({ name: "probe/w1", session: LIVE }));
    await s.adopt();
    expect(await s.row()).toMatchObject({ state: "running", sessionId: LIVE });
  });

  it("rebind to a pane whose journal header lacks the session refuses and moves nothing", async () => {
    const s = await withPane("01a0ff19-c75d-74c5-85d6-c269a2c1e18e");
    s.lease(null);
    await expect(s.adopt()).rejects.toThrow(/is not a Pi whose live session is/);
    expect(await s.row()).toMatchObject({ state: "closed", owner: "gone-session" });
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
