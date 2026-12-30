import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  CLONE_LIMIT_ALARM, CLONE_LIMIT_WARN, CLONE_OUTLIVED_MS, FINISHED_WORKER_IDLE_MS, LANE_EMPTY_CLOSE_MS, LANE_FINISHED_CLOSE_MS, LANE_PARKED_ALARM_MS, endFinishedLanes, STALE_PACKET_WAITS,
  agentClose, agentLaunchForeground, alarmKind, freshLifecycleAlarms, laneClose, laneOpen, lifecyclePlan, packetLand, packetReport, packetVerify, projectOpen, projectStatus,
} from "./ops.ts";
import type { AgentRow, Lane, Packet, Project } from "./domain.ts";
import { dataDir, load, mutate } from "./store.ts";
import { forkHarness, harness, makeRepo, runWith, sh } from "./test-support.ts";

// Clone-lifecycle brief, 2026-12-14 (Joel: "prevent this ... hoarding of works work trees"), with fleet-desk's census
// additions: finished lanes close, draining lanes retry, and outlived clones, crowded hosts, owed proofs and stale
// packets each alarm once.
let template: ReturnType<typeof harness>;
let templateDir: string;
beforeAll(async () => {
  vi.stubEnv("MUSTER_PROJECT", "");
  vi.stubEnv("MUSTER_FLEET_COMPUTE", "off");
  template = harness();
  templateDir = makeRepo(join(template.root, "repo"));
  await runWith(template, projectOpen({ dir: templateDir, slug: "life", outcome: "close what is finished", nextAction: "test", reviewTrigger: "weekly", space: "w1", ephemeral: true, cadenceMinutes: null, musterExtension: templateDir, deskExtension: null }));
  await runWith(template, laneOpen(templateDir, { slug: "work", label: "🧹 work", goal: "close what is finished" }));
  await runWith(template, agentLaunchForeground(templateDir, { action: "launch", name: "worker", lane: "work", role: "worker", label: "🧹 worker", clone: true, prompt: "work" }));
});
afterEach(() => vi.unstubAllEnvs());

/** A copy of the project with the worker's packet reported, verified and landed. */
async function fixture({ land = true } = {}) {
  vi.stubEnv("MUSTER_PROJECT", "");
  vi.stubEnv("MUSTER_FLEET_COMPUTE", "off");
  const { h, dir } = forkHarness(template, templateDir);
  const row = (await runWith(h, load(dir))).agents[0]!;
  if (land) {
    writeFileSync(join(row.cwd, "work.txt"), "work"); sh(row.cwd, "add", "work.txt"); sh(row.cwd, "commit", "-q", "-m", "work");
    const id = sh(row.cwd, "rev-parse", "HEAD").trim();
    await runWith(h, packetReport({ dir, agent: row.name, owner: h.sessionId, cwd: row.cwd, commit: id, summary: "work", checks: [] }));
    await runWith(h, packetVerify(dir, id));
    sh(dir, "fetch", "-q", row.cwd, id); sh(dir, "merge", "-q", "--ff-only", "FETCH_HEAD");
    await runWith(h, packetLand(dir, { id, outcome: "committed", landedAs: sh(dir, "rev-parse", "HEAD").trim() }));
  }
  const idle = () => { const at = new Date(h.now.getTime() - FINISHED_WORKER_IDLE_MS - 60_000); utimesSync(row.sessionFile!, at, at); };
  const advance = (ms: number) => { h.now = new Date(h.now.getTime() + ms); };
  const status = (act = true) => runWith(h, projectStatus(dir, { act }));
  const project = () => runWith(h, load(dir));
  const lane = async () => (await project()).lanes.find(candidate => candidate.slug === "work")!;
  const text = (result: Awaited<ReturnType<typeof status>>) => [result.board, ...result.notes].join("\n");
  const edit = (change: (project: Project) => Project) => runWith(h, mutate(dir, current => Effect.succeed([change(current), null] as const)));
  return { h, dir, row, idle, advance, status, project, lane, text, edit };
}

describe("owner pass closes finished lanes", () => {
  it("closes a finished lane this session owns 2 h after it finished, once, and says the owed proof once", async () => {
    const f = await fixture();
    f.idle();
    const first = await f.status();
    expect(f.text(first)).toContain("closed finished worker worker");
    expect((await f.lane()).state).toBe("open"); // finished just now: the 2 h have not passed
    f.advance(LANE_FINISHED_CLOSE_MS - 60_000);
    expect((await f.status(), await f.lane()).state).toBe("open");
    f.advance(2 * 60_000);
    const preview = await f.status(false);
    expect(f.text(preview)).toContain("would close finished lane work");
    expect((await f.lane()).state).toBe("open");
    const result = await f.status();
    expect(f.text(result)).toContain("closed finished lane work");
    expect(f.text(result)).toContain('lane closes owing a live proof: work is landed');
    expect(f.text(result)).toContain('lane_deliver {"slug":"work","stage":"proven"');
    expect((await f.lane()).state).toBe("closed");
    f.advance(15 * 60_000);
    expect(f.text(await f.status())).not.toMatch(/finished lane|owing a live proof/);
  });

  it("retries a draining lane's close as soon as its last row closes, without the 2 h wait", async () => {
    const f = await fixture();
    const pending = await runWith(f.h, laneClose(f.dir, "work"));
    expect(pending.closed).toBe(false);
    expect((await f.lane()).state).toBe("draining");
    f.idle();
    const result = await f.status();
    expect(f.text(result)).toContain("closed finished worker worker");
    expect(f.text(result)).toContain("closed draining lane work (close retried)");
    expect((await f.lane()).state).toBe("closed");
  });

  it("ends a finished lane another session launched once its root pane is gone", async () => {
    const f = await fixture();
    await runWith(f.h, agentClose(f.dir, { name: "worker" }));
    await f.edit(project => ({ ...project, lanes: project.lanes.map(lane => ({ ...lane, root: null })), agents: project.agents.map(agent => ({ ...agent, owner: "other-session", ownerName: "drovr/desk" })) }));
    expect(await runWith(f.h, endFinishedLanes(f.dir))).toEqual([]);
    f.advance(LANE_FINISHED_CLOSE_MS + 60_000);
    expect((await runWith(f.h, endFinishedLanes(f.dir))).join("\n")).toContain("closed finished lane work");
    expect((await f.lane()).state).toBe("closed");
  });

  it("alarms once for a finished lane another session's rows hold, naming lane_close, and never closes it while its pane is open", async () => {
    const f = await fixture();
    await runWith(f.h, agentClose(f.dir, { name: "worker" }));
    await f.edit(project => ({ ...project, agents: project.agents.map(agent => ({ ...agent, owner: "other-session", ownerName: "drovr/desk" })) }));
    f.advance(LANE_FINISHED_CLOSE_MS + 60_000);
    const first = await f.status();
    expect(f.text(first)).toContain("lane finished but open: work");
    expect(f.text(first)).toContain("rows belong to drovr/desk");
    expect(f.text(first)).toContain('lane_close {"slug":"work"}');
    expect((await f.lane()).state).toBe("open");
    expect(JSON.parse(readFileSync(join(dataDir(f.dir), "lifecycle-alarms.json"), "utf8"))).toMatchObject({ "lane:work": "finished" });
    f.advance(15 * 60_000);
    expect(f.text(await f.status())).not.toContain("lane finished but open");
  });

  it("keeps the alarm memory unchanged on a preview pass", async () => {
    const f = await fixture();
    await runWith(f.h, agentClose(f.dir, { name: "worker" }));
    await f.edit(project => ({ ...project, agents: project.agents.map(agent => ({ ...agent, owner: "other-session" })) }));
    f.advance(LANE_FINISHED_CLOSE_MS + 60_000);
    const preview = await f.status(false);
    expect(f.text(preview)).toContain("lane finished but open: work");
    expect(existsSync(join(dataDir(f.dir), "lifecycle-alarms.json"))).toBe(false);
    expect(f.text(await f.status())).toContain("lane finished but open: work");
  });

  it("alarms once when a landed clone outlives its landing by 24 h, naming row, path, host, age, hold and next call", async () => {
    const f = await fixture();
    await f.edit(project => ({ ...project, agents: project.agents.map(agent => ({ ...agent, pane: agent.pane ? { ...agent.pane, openedByMuster: false } : null })) }));
    f.idle();
    expect(f.text(await f.status())).toContain("its pane was not opened by Muster");
    f.advance(CLONE_OUTLIVED_MS + 60 * 60_000); f.idle();
    const result = await f.status();
    const line = f.text(result).split("\n").find(entry => entry.includes("clone outlived its landing"));
    expect(line).toContain(`worker keeps ${f.row.cwd} on local 25h after its last landing`);
    expect(line).toContain("held: row landed: its pane was not opened by Muster");
    expect(line).toContain("next: agent_close name:worker");
    f.advance(15 * 60_000); f.idle();
    expect(f.text(await f.status())).not.toContain("clone outlived its landing");
  });
});

describe("clone reap treats pi-notes' render cache as disposable", () => {
  it("removes a closed worker's clone kept only for .pi/notes-cache diagrams", async () => {
    const f = await fixture();
    mkdirSync(join(f.row.cwd, ".pi/notes-cache/diagrams"), { recursive: true });
    writeFileSync(join(f.row.cwd, ".pi/notes-cache/diagrams/0f3a.svg"), "<svg/>");
    const result = await runWith(f.h, agentClose(f.dir, { name: "worker" }));
    expect(result.cloneError).toBeNull();
    expect(existsSync(f.row.cwd)).toBe(false);
  });
  it("still keeps a clone with other .pi dirt beside the cache", async () => {
    const f = await fixture();
    mkdirSync(join(f.row.cwd, ".pi/notes-cache/diagrams"), { recursive: true });
    writeFileSync(join(f.row.cwd, ".pi/notes-cache/diagrams/0f3a.svg"), "<svg/>");
    writeFileSync(join(f.row.cwd, ".pi/review.json"), "clone work");
    const result = await runWith(f.h, agentClose(f.dir, { name: "worker" }));
    expect(result.cloneError).toContain('".pi/review.json"');
    expect(result.cloneError).not.toContain("notes-cache");
    expect(existsSync(f.row.cwd)).toBe(true);
  });
});

// ---------- pure planner ----------

const T0 = Date.parse("2026-12-14T00:00:00.000Z");
const at = (ms: number) => new Date(T0 + ms).toISOString();
const H = 3_600_000;
const OWNER = "me";
let base: { project: Project; lane: Lane; row: AgentRow; packet: Packet };
beforeAll(async () => {
  const f = await fixture();
  const project = await f.project();
  base = { project, lane: project.lanes.find(lane => lane.slug === "work")!, row: project.agents[0]!, packet: project.packets[0]! };
});
const laneOf = (slug: string, patch: Partial<Lane> = {}): Lane => ({ ...base.lane, slug, kind: "work", state: "open", root: null, delivery: "none", createdAt: at(0), updatedAt: at(0), ...patch } as Lane);
const rowOf = (name: string, lane: string, patch: Partial<AgentRow> = {}): AgentRow => ({ ...base.row, name, lane, owner: OWNER, state: "closed", events: [], updatedAt: at(0), cwd: `/clones/${name}`, ...patch } as AgentRow);
const packetOf = (id: string, lane: string, agent: string, patch: Partial<Packet> = {}): Packet => ({ ...base.packet, id, lane, agent, state: "committed", reportedAt: at(0), updatedAt: at(0), ...patch } as Packet);
const projectOf = (lanes: Lane[], agents: AgentRow[], packets: Packet[], patch: Partial<Project> = {}): Project => ({ ...base.project, lanes, agents, packets, ...patch } as Project);
const none = new Map<string, boolean | null>();
const holds = new Map<string, string>();

describe("lifecyclePlan lanes", () => {
  it("closes an owned finished lane only after 2 h, and leaves role, retro and proposed lanes alone", () => {
    const lanes = [laneOf("done"), laneOf("desk", { kind: "role" }), laneOf("retro", { kind: "retro" }), laneOf("later", { state: "proposed" })];
    const agents = lanes.map(lane => rowOf(`${lane.slug}-w`, lane.slug));
    const packets = lanes.map(lane => packetOf(`${lane.slug}-p`, lane.slug, `${lane.slug}-w`));
    const project = projectOf(lanes, agents, packets);
    expect(lifecyclePlan(project, OWNER, T0 + LANE_FINISHED_CLOSE_MS - 1, none, holds).closeLanes).toEqual([]);
    const plan = lifecyclePlan(project, OWNER, T0 + LANE_FINISHED_CLOSE_MS, none, holds);
    expect(plan.closeLanes).toEqual([{ slug: "done", finishedAt: T0, retry: false }]);
    expect(plan.alarms).toEqual([]);
  });
  it("holds a lane with a live row or an open packet", () => {
    const project = projectOf([laneOf("a"), laneOf("b")], [rowOf("a-w", "a", { state: "landed" }), rowOf("b-w", "b")], [packetOf("a-p", "a", "a-w"), packetOf("b-p", "b", "b-w", { state: "verified" })]);
    expect(lifecyclePlan(project, OWNER, T0 + 3 * H, none, holds).closeLanes).toEqual([]);
  });
  it("measures finished from the later of the last packet outcome and the last row change", () => {
    const project = projectOf([laneOf("a")], [rowOf("a-w", "a", { updatedAt: at(H) })], [packetOf("a-p", "a", "a-w")]);
    expect(lifecyclePlan(project, OWNER, T0 + 2.5 * H, none, holds).closeLanes).toEqual([]);
    expect(lifecyclePlan(project, OWNER, T0 + 3 * H, none, holds).closeLanes).toHaveLength(1);
  });
  it("alarms instead of closing a finished lane with another session's rows, or with no rows, while its root pane is open", () => {
    const root = { paneId: "p", terminalId: "alive", tabId: "t", openedByMuster: true };
    const project = projectOf([laneOf("theirs", { root }), laneOf("bare", { root })], [rowOf("t-w", "theirs", { owner: "other", ownerName: "drovr/desk" })], [packetOf("t-p", "theirs", "t-w"), packetOf("b-p", "bare", "nobody")]);
    expect(lifecyclePlan(project, OWNER, T0 + 3 * H, none, holds).closeLanes.map(lane => lane.slug)).toEqual(["theirs", "bare"]);
    const plan = lifecyclePlan(project, OWNER, T0 + 3 * H, none, holds, { liveTerminals: new Set(["alive"]), parked: new Set() });
    expect(plan.closeLanes).toEqual([]);
    expect(plan.alarms.map(alarm => [alarm.key, alarm.kind])).toEqual([["lane:theirs", "finished"], ["lane:bare", "finished"]]);
    expect(plan.alarms[0]!.text).toContain('rows belong to drovr/desk and its root pane is still open, so this pass leaves it; close it: lane_close {"slug":"theirs"}');
    expect(plan.alarms[1]!.text).toContain("it has no rows");
  });
  it("retries a draining lane at once; another session's only when its root pane is gone", () => {
    const lanes = [laneOf("mine", { state: "draining" }), laneOf("gone", { state: "draining", root: { paneId: "p1", terminalId: "dead", tabId: "t", openedByMuster: true } }), laneOf("held", { state: "draining", root: { paneId: "p2", terminalId: "alive", tabId: "t", openedByMuster: true } })];
    const project = projectOf(lanes, [rowOf("m", "mine"), rowOf("g", "gone", { owner: "other" }), rowOf("h", "held", { owner: "other" })], [packetOf("m-p", "mine", "m"), packetOf("g-p", "gone", "g"), packetOf("h-p", "held", "h")]);
    const plan = lifecyclePlan(project, OWNER, T0 + 60_000, none, holds, { liveTerminals: new Set(["alive"]), parked: new Set() });
    expect(plan.closeLanes).toEqual([{ slug: "mine", finishedAt: T0, retry: true }, { slug: "gone", finishedAt: T0, retry: true }]);
    expect(plan.alarms.map(alarm => [alarm.key, alarm.kind])).toEqual([["lane:held", "draining"]]);
    expect(plan.alarms[0]!.text).toContain("its root pane is still open");
  });
  it("names the lane_deliver call still owed when a landed or deployed lane closes", () => {
    const project = projectOf([laneOf("landed", { delivery: "landed", deliveryAt: at(0) }), laneOf("proven", { delivery: "proven" })], [rowOf("l", "landed"), rowOf("p", "proven")], [packetOf("l-p", "landed", "l"), packetOf("p-p", "proven", "p")]);
    const plan = lifecyclePlan(project, OWNER, T0 + 3 * H, none, holds);
    expect(plan.closeLanes.map(lane => lane.slug)).toEqual(["landed", "proven"]);
    expect(plan.alarms.map(alarm => [alarm.key, alarm.kind])).toEqual([["deliver:landed", "owed: landed"]]);
    expect(plan.alarms[0]!.text).toContain('lane_deliver {"slug":"landed","stage":"proven","evidence":"<what you saw live>"}');
  });
  it("alarms for a lane with no packets and no live rows for 24 h, and ends it after 72 h unless its pane is open", () => {
    const project = projectOf([laneOf("parked", { openedAt: at(0) }), laneOf("fresh", { updatedAt: at(H) })], [], []);
    expect(lifecyclePlan(project, OWNER, T0 + LANE_PARKED_ALARM_MS - 1, none, holds).alarms).toEqual([]);
    const plan = lifecyclePlan(project, OWNER, T0 + LANE_PARKED_ALARM_MS, none, holds);
    expect(plan.closeLanes).toEqual([]);
    expect(plan.alarms.map(alarm => [alarm.key, alarm.kind])).toEqual([["lane:parked", "parked"]]);
    expect(plan.alarms[0]!.text).toContain('lane idle: parked has no packets and no live rows for 24h; it closes by itself after 72h, and lane_open brings it back. If it is done: lane_close {"slug":"parked"}');
    expect(lifecyclePlan(project, OWNER, T0 + LANE_EMPTY_CLOSE_MS, none, holds).closeLanes).toEqual([{ slug: "parked", finishedAt: T0, retry: false, empty: true }]);
    const held = projectOf([laneOf("parked", { openedAt: at(0), root: { paneId: "p", terminalId: "alive", tabId: "t", openedByMuster: true } })], [], []);
    const kept = lifecyclePlan(held, OWNER, T0 + LANE_EMPTY_CLOSE_MS, none, holds, { liveTerminals: new Set(["alive"]), parked: new Set() });
    expect(kept.closeLanes).toEqual([]); expect(kept.alarms[0]!.text).toContain("its root pane is still open, so it stays");
  });
});

describe("lifecyclePlan clones", () => {
  const clone = { source: "/src/repo" } as AgentRow["clone"];
  it("alarms for an open or kept clone 24 h after its last landing, naming row, path, host, age, hold and next call", () => {
    const agents = [rowOf("open", "a", { state: "landed", clone, machine: "pennywise" }), rowOf("kept", "a", { clone, events: [{ type: "CLONE_KEPT", at: at(0), detail: "dirty: /clones/kept; non-harness paths \"x\"" }] })];
    const project = projectOf([laneOf("a")], agents, [packetOf("p1", "a", "open"), packetOf("p2", "a", "kept")]);
    const presence = new Map([["kept", true]]);
    expect(lifecyclePlan(project, OWNER, T0 + CLONE_OUTLIVED_MS - 1, presence, holds).alarms.filter(alarm => alarm.key.startsWith("clone:"))).toEqual([]);
    const plan = lifecyclePlan(project, OWNER, T0 + CLONE_OUTLIVED_MS + H, presence, new Map([["open", "pane working"]]));
    const alarms = plan.alarms.filter(alarm => alarm.key.startsWith("clone:"));
    expect(alarms.map(alarm => [alarm.key, alarm.kind])).toEqual([["clone:open", "open: landed"], ["clone:kept", "kept: dirty: <path>"]]);
    expect(alarms[0]!.text).toBe("clone outlived its landing: open keeps /clones/open on pennywise 25h after its last landing; held: row landed: pane working; next: agent_close name:open");
    expect(alarms[1]!.text).toContain("held: row closed, clone kept: dirty: /clones/kept");
  });
  it("skips a removed or absent clone, a clone with open packets, and keeps memory for one it could not inspect", () => {
    const agents = [
      rowOf("removed", "a", { clone, events: [{ type: "CLONE_REMOVED", at: at(0), detail: "removed" }] }),
      rowOf("absent", "a", { clone }), rowOf("unknown", "a", { clone }), rowOf("busy", "a", { clone, state: "running" }),
    ];
    const packets = [packetOf("p1", "a", "removed"), packetOf("p2", "a", "absent"), packetOf("p3", "a", "unknown"), packetOf("p4", "a", "busy", { state: "reported", reportedAt: at(CLONE_OUTLIVED_MS * 2) })];
    const project = projectOf([laneOf("a")], agents, packets);
    const plan = lifecyclePlan(project, OWNER, T0 + CLONE_OUTLIVED_MS * 2, new Map([["absent", false], ["unknown", null]]), holds);
    expect(plan.alarms.filter(alarm => alarm.key.startsWith("clone:"))).toEqual([]);
    expect(plan.keep).toEqual(["clone:unknown"]);
  });
  it("counts clones per repo and host: warns at 10, alarms at 20, never below", () => {
    const rows = (count: number, machine: string, source = "/src/repo") => Array.from({ length: count }, (_, i) => rowOf(`${machine}-${source.length}-${i}`, "a", { state: "running", clone: { source } as AgentRow["clone"], machine }));
    const limits = (agents: AgentRow[]) => lifecyclePlan(projectOf([laneOf("a")], agents, []), OWNER, T0, none, holds).alarms.filter(alarm => alarm.key.startsWith("limit:")).map(alarm => [alarm.key, alarm.kind]);
    expect(limits(rows(CLONE_LIMIT_WARN - 1, "pennywise"))).toEqual([]);
    expect(limits(rows(CLONE_LIMIT_WARN, "pennywise"))).toEqual([["limit:pennywise:/src/repo", "warn"]]);
    expect(limits([...rows(CLONE_LIMIT_ALARM, "pennywise"), ...rows(CLONE_LIMIT_WARN - 1, "sloat"), ...rows(CLONE_LIMIT_WARN - 1, "pennywise", "/src/other")])).toEqual([["limit:pennywise:/src/repo", "alarm"]]);
    const text = lifecyclePlan(projectOf([laneOf("a")], rows(CLONE_LIMIT_ALARM, "pennywise"), []), OWNER, T0, none, holds).alarms[0]!.text;
    expect(text).toContain("clone limit alarm: 20 clones of /src/repo on pennywise (warn at 10, alarm at 20; launches are not blocked)");
  });
});

describe("lifecyclePlan stale packets", () => {
  it("alarms for a reported or verified packet past 4x landWaitMin with the call that moves it, skipping packets parked on Joel", () => {
    const wait = 30 * 60_000 * STALE_PACKET_WAITS;
    const packets = [packetOf("aaaaaaaa1", "a", "w", { state: "reported" }), packetOf("bbbbbbbb2", "a", "w", { state: "verified" }), packetOf("cccccccc3", "a", "w", { state: "verified" }), packetOf("dddddddd4", "a", "w", { state: "verified", reportedAt: at(H) })];
    const project = projectOf([laneOf("a")], [rowOf("w", "a", { state: "running" })], packets);
    const plan = lifecyclePlan(project, OWNER, T0 + wait + 1, none, holds, { liveTerminals: new Set(), parked: new Set(["cccccccc3"]) });
    const stale = plan.alarms.filter(alarm => alarm.key.startsWith("packet:"));
    expect(stale.map(alarm => [alarm.key, alarm.kind])).toEqual([["packet:aaaaaaaa1", "reported"], ["packet:bbbbbbbb2", "verified"]]);
    expect(stale[0]!.text).toContain('next: packet_verify {"id":"aaaaaaaa1"}');
    expect(stale[1]!.text).toContain('next: packet_land {"id":"bbbbbbbb2","outcome":"committed"}');
    const slower = { ...project, policy: { ...project.policy, landWaitMin: 60 } } as Project;
    expect(lifecyclePlan(slower, OWNER, T0 + wait + 1, none, holds).alarms.filter(alarm => alarm.key.startsWith("packet:"))).toEqual([]);
  });
});

describe("lifecycle alarm dedupe", () => {
  const alarm = (key: string, kind: string, rank?: number) => ({ key, kind, text: `${key} ${kind}`, ...(rank === undefined ? {} : { rank }) });
  it("says an alarm once per kind, again when its kind changes, and forgets it once it clears", () => {
    let memory: Record<string, string> = {};
    const pass = (alarms: ReturnType<typeof alarm>[], keep: string[] = []) => { const result = freshLifecycleAlarms(memory, alarms, keep); memory = result.next; return result.fresh.map(entry => entry.key); };
    expect(pass([alarm("lane:a", "finished")])).toEqual(["lane:a"]);
    expect(pass([alarm("lane:a", "finished")])).toEqual([]);
    expect(pass([alarm("lane:a", "close failed: x")])).toEqual(["lane:a"]);
    expect(pass([])).toEqual([]);
    expect(memory).toEqual({});
    expect(pass([alarm("lane:a", "finished")])).toEqual(["lane:a"]);
  });
  it("alarms clone limits only on a rise, and again after dropping below the warning", () => {
    let memory: Record<string, string> = {};
    const pass = (alarms: ReturnType<typeof alarm>[]) => { const result = freshLifecycleAlarms(memory, alarms, []); memory = result.next; return result.fresh.map(entry => entry.kind); };
    expect(pass([alarm("limit:h:r", "warn", 1)])).toEqual(["warn"]);
    expect(pass([alarm("limit:h:r", "warn", 1)])).toEqual([]);
    expect(pass([alarm("limit:h:r", "alarm", 2)])).toEqual(["alarm"]);
    expect(pass([alarm("limit:h:r", "warn", 1)])).toEqual([]);
    expect(pass([alarm("limit:h:r", "alarm", 2)])).toEqual([]);
    expect(pass([])).toEqual([]);
    expect(pass([alarm("limit:h:r", "warn", 1)])).toEqual(["warn"]);
  });
  it("says at most the cap of new alarms per class in a pass and leaves the rest unsaid for later passes", () => {
    const many = [...Array.from({ length: 5 }, (_, i) => alarm(`packet:${i}`, "reported")), alarm("lane:a", "finished"), alarm("limit:h:r", "alarm", 2)];
    const first = freshLifecycleAlarms({ "packet:4": "verified" }, many, [], 2);
    expect(first.fresh.map(entry => entry.key)).toEqual(["packet:0", "packet:1", "lane:a", "limit:h:r"]);
    expect(first.deferred).toEqual({ packet: 3 });
    expect(first.next).toEqual({ "packet:0": "reported", "packet:1": "reported", "packet:4": "verified", "lane:a": "finished", "limit:h:r": "alarm" });
    const second = freshLifecycleAlarms(first.next, many, [], 2);
    expect(second.fresh.map(entry => entry.key)).toEqual(["packet:2", "packet:3"]);
    const third = freshLifecycleAlarms(second.next, many, [], 2);
    expect(third.fresh.map(entry => entry.key)).toEqual(["packet:4"]);
    expect(freshLifecycleAlarms(third.next, many, [], 2).fresh).toEqual([]);
  });
  it("carries a key it could not judge this pass", () => {
    expect(freshLifecycleAlarms({ "clone:x": "open: landed", "clone:y": "kept" }, [], ["clone:x"]).next).toEqual({ "clone:x": "open: landed" });
  });
  it("compares alarm kinds without paths, commit ids, counts or detail", () => {
    expect(alarmKind("no remote evidence from pennywise (ssh: Connection refused), so the pass cannot see its pane")).toBe(alarmKind("no remote evidence from pennywise (timeout after 60000ms)"));
    expect(alarmKind("clone has no harvest proof: dirty: /a/b; HEAD 0123abcd")).toBe(alarmKind("clone has no harvest proof: dirty: /c/d; HEAD 89ef4567"));
    expect(alarmKind("clone has no harvest proof: dirty: /a/b")).not.toBe(alarmKind("its pane was not opened by Muster"));
  });
});
