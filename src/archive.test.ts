import { appendFileSync, existsSync, mkdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { archiveFinished, archivePath, finishedRows, openArchive, recall } from "./archive.ts";
import type { AgentRow, Packet, Project } from "./domain.ts";
import { agentClose, agentLaunchForeground, agentLaunch, laneClose, laneOpen, packetLand, packetReport, packetVerify, projectMove, projectOpen, projectReview, projectStatus } from "./ops.ts";
import { load, mutate } from "./store.ts";
import { failWith, harness, makeRepo, runWith } from "./test-support.ts";

beforeEach(() => { vi.stubEnv("MUSTER_FLEET_COMPUTE", "off"); vi.stubEnv("MUSTER_MACHINE", ""); });
afterEach(() => vi.unstubAllEnvs());

const DAY = 24 * 60 * 60_000;

/** A lane whose one worker reported an artifact, had it ruled on and closed; then `days` go by. */
async function finished(days = 15) {
  const h = harness();
  const dir = makeRepo(join(h.root, "source"));
  await runWith(h, projectOpen({ dir, slug: "local", outcome: "archive", reviewTrigger: "weekly", nextAction: "launch",
    space: "w1", sidebar: false, ephemeral: true, musterExtension: dir, deskExtension: null }));
  await runWith(h, laneOpen(dir, { slug: "work", label: "work", goal: "evidence" }));
  const launched = await runWith(h, agentLaunchForeground(dir, { action: "launch", name: "worker", role: "worker", lane: "work", label: "worker", cwd: dir, noSkills: true }));
  const artifact = join(h.root, "verdict.md");
  writeFileSync(artifact, "fine\n");
  const { packet } = await runWith(h, packetReport({ project: dir, dir, agent: "worker", cwd: dir, artifact, summary: "done", checks: [] } as never));
  await runWith(h, packetVerify(dir, packet.id));
  await runWith(h, packetLand(dir, { id: packet.id, outcome: "no_changes", evidence: "read it" }));
  await runWith(h, agentClose(dir, { name: "worker" }));
  await runWith(h, laneClose(dir, "work"));
  h.now = new Date(h.now.getTime() + days * DAY);
  return { h, dir, packet, row: launched.row, artifact };
}
const names = (project: Project) => project.agents.map(row => row.name);

it("moves a finished row and its packets out of the catalog, and keeps all of both", async () => {
  const { h, dir, packet } = await finished();
  const before = await runWith(h, load(dir));
  const preview = await runWith(h, projectStatus(dir, { act: false }));
  expect(preview.notes.join("\n")).toContain("would move 1 row(s) closed over 14 days ago");
  expect(existsSync(archivePath(dir))).toBe(false);
  const status = await runWith(h, projectStatus(dir));
  expect(status.notes.join("\n")).toContain("moved 1 row(s) closed over 14 days ago");
  const after = await runWith(h, load(dir));
  expect(names(after)).toEqual([]);
  expect(after.packets).toEqual([]);
  expect(after.lanes.find(lane => lane.slug === "work")).toMatchObject({ state: "closed", delivery: before.lanes.find(lane => lane.slug === "work")!.delivery });
  const work = openArchive(dir).row("worker")!;
  expect(work.row).toEqual(before.agents[0]);
  expect(work.packets).toEqual(before.packets);
  expect(openArchive(dir).packets(packet.id.slice(0, 9)).map(item => item.row.name)).toEqual(["worker"]);
  expect(openArchive(dir).packets("nothing-here")).toEqual([]);
});

it("leaves a row alone for two weeks", async () => {
  const { h, dir } = await finished(13);
  expect(await runWith(h, archiveFinished(dir, true))).toEqual([]);
  expect(names(await runWith(h, load(dir)))).toEqual(["worker"]);
});

it("brings a row back when a tool names it, and keeps it another two weeks", async () => {
  const { h, dir, packet } = await finished();
  await runWith(h, archiveFinished(dir, true));
  const closed = await runWith(h, agentClose(dir, { name: "worker" }));
  expect(closed.row.name).toBe("worker");
  const back = await runWith(h, load(dir));
  expect(back.packets.map(item => item.id)).toEqual([packet.id]);
  expect(await runWith(h, archiveFinished(dir, true))).toEqual([]);
  h.now = new Date(h.now.getTime() + 15 * DAY);
  expect(await runWith(h, archiveFinished(dir, true))).toEqual(["worker"]);
  // Two lines for one name: the newest counts.
  expect(readFileSync(archivePath(dir), "utf8").trim().split("\n")).toHaveLength(2);
  expect(openArchive(dir).lane("work")).toHaveLength(1);
  expect(openArchive(dir).row("worker")!.row.updatedAt).toBe(back.agents[0]!.updatedAt);
});

it("restores an archived row, and refuses to launch another under its name", async () => {
  const { h, dir, row } = await finished();
  await runWith(h, archiveFinished(dir, true));
  await runWith(h, laneOpen(dir, { slug: "work" }));
  const taken = await failWith(h, agentLaunch(dir, { action: "launch", name: "worker", role: "worker", lane: "work", label: "worker", cwd: dir, noSkills: true }));
  expect(taken.message).toContain("closed; restore it");
  h.now = new Date(h.now.getTime() + 15 * DAY);
  await runWith(h, laneClose(dir, "work"));
  expect(await runWith(h, archiveFinished(dir, true))).toEqual(["worker"]);
  await runWith(h, recall(dir, { rows: ["worker", "never-was", undefined] }));
  expect((await runWith(h, load(dir))).agents).toMatchObject([{ name: "worker", state: "closed", sessionId: row.sessionId, sessionFile: row.sessionFile }]);
});

it("corrects an archived packet and shows archived work in the review", async () => {
  const { h, dir, packet } = await finished();
  await runWith(h, archiveFinished(dir, true));
  const review = await runWith(h, projectReview(dir, { note: "retro" }));
  expect(review.retroLanes).toMatchObject([{ slug: "work", reports: [packet.report] }]);
  await runWith(h, packetLand(dir, { id: packet.id, corrects: "it did change something" }));
  expect((await runWith(h, load(dir))).packets).toMatchObject([{ id: packet.id, state: "verified" }]);
});

it("sees through a half-written line", async () => {
  const { h, dir } = await finished();
  await runWith(h, archiveFinished(dir, true));
  const line = readFileSync(archivePath(dir), "utf8").trim();
  appendFileSync(archivePath(dir), line.slice(0, line.length / 2));
  expect(openArchive(dir).row("worker")?.row.name).toBe("worker");
  await runWith(h, recall(dir, { rows: ["worker"] }));
  h.now = new Date(h.now.getTime() + 15 * DAY);
  expect(await runWith(h, archiveFinished(dir, true))).toEqual(["worker"]);
  expect(JSON.parse(readFileSync(archivePath(dir), "utf8").trim().split("\n").at(-1)!).row.name).toBe("worker");
});

it("keeps the newer row when an older session reused the name, and still finds the packet", async () => {
  const { h, dir, packet } = await finished();
  const old = (await runWith(h, load(dir))).agents[0]!;
  await runWith(h, archiveFinished(dir, true));
  await runWith(h, mutate(dir, project => Effect.succeed([{ ...project, agents: [{ ...old, sessionId: "newer" }] }, undefined] as const)));
  const review = await runWith(h, projectReview(dir, { note: "retro" }));
  expect(review.retroLanes).toMatchObject([{ slug: "work", reports: [packet.report] }]);
  await runWith(h, recall(dir, { packet: packet.id }));
  expect(await runWith(h, archiveFinished(dir, true))).toEqual([]);
  const project = await runWith(h, load(dir));
  expect(project.agents).toMatchObject([{ name: "worker", sessionId: "newer" }]);
  expect(project.packets.map(item => item.id)).toEqual([packet.id]);
  // Once the newer row is archived too, asking for the first one's packet must not bring the older session back.
  h.now = new Date(h.now.getTime() + 15 * DAY);
  await runWith(h, mutate(dir, current => Effect.succeed([{ ...current, packets: [] }, undefined] as const)));
  expect(await runWith(h, archiveFinished(dir, true))).toEqual(["worker"]);
  await runWith(h, recall(dir, { packet: packet.id }));
  const again = await runWith(h, load(dir));
  expect(again.agents).toMatchObject([{ name: "worker", sessionId: "newer" }]);
  expect(again.packets.map(item => item.id)).toEqual([packet.id]);
});

it("shows a recalled row once in the review", async () => {
  const { h, dir, packet } = await finished();
  await runWith(h, archiveFinished(dir, true));
  await runWith(h, recall(dir, { rows: ["worker"] }));
  const review = await runWith(h, projectReview(dir, { note: "retro" }));
  expect(review.retroLanes).toMatchObject([{ slug: "work", reports: [packet.report] }]);
});

it("calls a packet prefix ambiguous when only one of the two is archived", async () => {
  const { h, dir, packet } = await finished();
  await runWith(h, archiveFinished(dir, true));
  const twin = `${packet.id.slice(0, 10)}${"0".repeat(packet.id.length - 10)}`;
  await runWith(h, mutate(dir, project => Effect.succeed([{ ...project, packets: [{ ...packet, id: twin, agent: "other" }] }, undefined] as const)));
  expect((await failWith(h, packetVerify(dir, packet.id.slice(0, 10)))).message).toContain("ambiguous");
});

it("does not archive a row a tool is about to use", async () => {
  const { h, dir, packet } = await finished();
  await runWith(h, recall(dir, { rows: ["worker"] }));
  expect(await runWith(h, archiveFinished(dir, true))).toEqual([]);
  h.now = new Date(h.now.getTime() + 15 * DAY);
  await runWith(h, recall(dir, { packet: packet.id.slice(0, 8) }));
  expect(await runWith(h, archiveFinished(dir, true))).toEqual([]);
});

it("finds a row that was archived between the look and the lock", async () => {
  for (const wanted of [{ rows: ["worker"] }, { packet: "" }]) {
    const { h, dir, packet } = await finished();
    const lock = `${dir}/.brain/data/muster/project.json.lock`;
    mkdirSync(lock);
    let passed = false;
    h.sleep = () => {
      if (passed) return;
      passed = true;
      rmdirSync(lock);
      // The owner pass, in the gap: the row goes to the archive and leaves the catalog.
      const path = `${dir}/.brain/data/muster/project.json`, disk = JSON.parse(readFileSync(path, "utf8"));
      writeFileSync(archivePath(dir), `${JSON.stringify({ dir, row: disk.agents[0], packets: disk.packets })}\n`);
      writeFileSync(path, JSON.stringify({ ...disk, agents: [], packets: [] }));
    };
    await runWith(h, recall(dir, "packet" in wanted ? { packet: packet.id } : wanted));
    expect(passed).toBe(true);
    const project = await runWith(h, load(dir));
    expect(names(project)).toEqual(["worker"]);
    expect(project.packets.map(item => item.id)).toEqual([packet.id]);
  }
});

it("does not bring back a packet's older ruling when it was reported again under another name", async () => {
  const { h, dir, packet } = await finished();
  const first = (await runWith(h, load(dir))).agents[0]!;
  await runWith(h, archiveFinished(dir, true));
  await runWith(h, mutate(dir, project => Effect.succeed([{ ...project,
    agents: [{ ...first, name: "second", sessionId: "second" }], packets: [{ ...packet, agent: "second", state: "rejected" as const }] }, undefined] as const)));
  expect(await runWith(h, archiveFinished(dir, true))).toEqual(["second"]);
  await runWith(h, recall(dir, { rows: ["worker"] }));
  expect((await runWith(h, load(dir))).packets).toEqual([]);
  await runWith(h, recall(dir, { packet: packet.id }));
  expect((await runWith(h, load(dir))).packets).toMatchObject([{ id: packet.id, agent: "second", state: "rejected" }]);
});

it("keeps a row whose folder came back while the pass waited for the lock", async () => {
  const { h, dir } = await finished();
  const cwd = join(h.root, "came-back");
  await runWith(h, mutate(dir, project => Effect.succeed([{ ...project, agents: project.agents.map(row => ({ ...row, cwd,
    clone: { source: dir, branch: "worker/x", base: null } })) }, undefined] as const)));
  const lock = `${dir}/.brain/data/muster/project.json.lock`;
  mkdirSync(lock);
  h.sleep = () => { if (existsSync(lock)) { mkdirSync(cwd); rmdirSync(lock); } };
  expect(await runWith(h, archiveFinished(dir, true))).toEqual([]);
  expect(existsSync(cwd)).toBe(true);
  expect(names(await runWith(h, load(dir)))).toEqual(["worker"]);
});

it("follows a moved project", async () => {
  const { h, dir, packet } = await finished();
  await runWith(h, archiveFinished(dir, true));
  const to = join(h.root, 'a "private" $& place');
  await runWith(h, projectMove(dir, to));
  await runWith(h, recall(to, { rows: ["worker"] }));
  const project = await runWith(h, load(to));
  expect(project.packets[0]!.report).toBe(packet.report.replace(dir, () => to));
  expect(existsSync(project.packets[0]!.report)).toBe(true);
  expect(project.agents[0]!.restore!.env.MUSTER_PROJECT).toBe(to);
});

it("holds back every row something still depends on", async () => {
  const { h, dir } = await finished();
  const base = await runWith(h, load(dir));
  const now = h.now.getTime(), row = base.agents[0]!, packet = base.packets[0]!;
  const left = (rows: Partial<AgentRow>[], over: Partial<Project> = {}, exists = (_: string) => false) =>
    finishedRows({ ...base, agents: rows.map(item => ({ ...row, ...item })), ...over }, now, exists);
  const clone = { source: dir, branch: "worker/x", base: null };
  const event = (type: string, detail = "") => ({ type, at: row.updatedAt, detail });
  const scratch = "/data/muster-scratch/local/worker-00000000";
  expect(left([{}])).toEqual(["worker"]);
  expect(left([{ state: "failed" }])).toEqual([]);
  expect(left([{ lane: "other" }], { lanes: [...base.lanes, { ...base.lanes[0]!, slug: "other", state: "open" }] })).toEqual([]);
  expect(left([{}], { packets: [{ ...packet, state: "verified" } as Packet] })).toEqual([]);
  expect(left([{ retirePending: { after: row.updatedAt, tries: 1 } }])).toEqual([]);
  // A clone or a scratch folder that is still there is found through its row.
  expect(left([{ clone }], {}, path => path === row.cwd)).toEqual([]);
  expect(left([{ clone }])).toEqual(["worker"]);
  expect(left([{ clone, events: [event("CLONE_REMOVED")] }], {}, path => path === row.cwd)).toEqual([]);
  expect(left([{ clone, machine: "far", events: [event("CLONE_KEPT")] }])).toEqual([]);
  expect(left([{ clone, machine: "far", events: [event("CLONE_KEPT"), event("CLONE_REMOVED")] }])).toEqual(["worker"]);
  for (const there of [scratch, `${scratch}.removing`]) expect(left([{ events: [event("SCRATCH_OWNED", scratch)] }], {}, path => path === there)).toEqual([]);
  // A side desk is read through its parent.
  expect(left([{}, { name: "aside", state: "running", side: { parent: "worker" } }])).toEqual([]);
});
