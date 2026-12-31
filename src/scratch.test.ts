import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentRow } from "./domain.ts";
import { agentClose, agentLaunchForeground as agentLaunch, laneOpen, packetReport, projectOpen, sweepScratch } from "./ops.ts";
import { SCRATCH_NOTE_FILE, SCRATCH_REMOVE_FILE, newScratchPath, ownedScratch, recordedScratch, removingPath } from "./scratch.ts";
import { load, mutate } from "./store.ts";
import { harness, makeRepo, runWith, sh } from "./test-support.ts";

beforeEach(() => { vi.stubEnv("MUSTER_FLEET_COMPUTE", "off"); vi.stubEnv("MUSTER_MACHINE", ""); });
afterEach(() => vi.unstubAllEnvs());

async function setup() {
  const h = harness();
  const dir = makeRepo(join(h.root, "source"));
  await runWith(h, projectOpen({ dir, slug: "local", outcome: "scratch", reviewTrigger: "weekly", nextAction: "launch",
    space: "w1", sidebar: false, ephemeral: true, musterExtension: dir, deskExtension: null }));
  await runWith(h, laneOpen(dir, { slug: "work", label: "work", goal: "evidence" }));
  const launch = (name = "worker") => runWith(h, agentLaunch(dir, { action: "launch", name, role: "worker", lane: "work", label: name, cwd: dir, noSkills: true }));
  const close = (name = "worker") => runWith(h, agentClose(dir, { name }));
  const row = async (name = "worker") => (await runWith(h, load(dir))).agents.find((agent) => agent.name === name)!;
  return { h, dir, launch, close, row };
}
const prompts = (argv: readonly string[]) => argv.filter((_, index) => argv[index - 1] === "--append-system-prompt");
const types = (row: Pick<AgentRow, "events">) => (row.events ?? []).map((event) => event.type).filter((type) => type.startsWith("SCRATCH_"));

it("gives a local launch its own folder, tells it, and removes it at close", async () => {
  const { h, dir, launch, close, row } = await setup();
  const launched = await launch();
  const path = ownedScratch(launched.row)!;
  expect(dirname(path)).toBe(join(h.root, "home/.cache/muster-scratch/local"));
  expect(path).toMatch(/\/worker-[0-9a-f]{8}$/);
  expect(statSync(path).mode & 0o777).toBe(0o700);
  expect(ownedScratch(await row())).toBe(path);
  expect(launched.notes.join("\n")).toContain(`scratch: ${path}`);
  expect(prompts(launched.argv)).toEqual([SCRATCH_NOTE_FILE]);
  expect(readFileSync(SCRATCH_NOTE_FILE, "utf8")).toContain("$MUSTER_SCRATCH");
  // 2026-12-23: two judges copied worker clones, and their copies broke when those clones were removed.
  expect(readFileSync(SCRATCH_NOTE_FILE, "utf8")).toContain("Never clone a worker clone itself");
  expect(launched.row.restore?.env.MUSTER_SCRATCH).toBe(path);
  expect(launched.row.profile.appendSystemPrompt).toEqual([]);

  sh(dir, "clone", "-q", dir, join(path, "repo"));
  const closed = await close();
  expect(closed.notes.join("\n")).toMatch(new RegExp(`owned scratch removed: ${path} \\(\\d+ files, \\d+ MiB\\)`));
  expect(existsSync(path)).toBe(false);
  expect(existsSync(dirname(path))).toBe(true);
  expect(ownedScratch(closed.row)).toBeNull();
  // Nothing left to say or record once it is gone.
  const again = await close();
  expect(again.notes.join("\n")).not.toContain("muster-scratch");
  expect(types(again.row)).toEqual(["SCRATCH_OWNED", "SCRATCH_REMOVED"]);
});

it("keeps unproven work on the closed row, and a second close retries", async () => {
  const { dir, launch, close, row } = await setup();
  const path = ownedScratch((await launch()).row)!;
  sh(dir, "clone", "-q", dir, join(path, "repo"));
  writeFileSync(join(path, "repo/probe.test.ts"), "x");

  const first = await close();
  expect(first.row.state).toBe("closed");
  expect(first.cloneError).toBeNull();
  expect(first.notes.join("\n")).toContain(`scratch kept: ${path}: repo: untracked probe.test.ts`);
  expect(ownedScratch(await row())).toBe(path);
  // The same answer twice is one event.
  await close();
  expect(types(await row())).toEqual(["SCRATCH_OWNED", "SCRATCH_KEPT"]);
  expect(existsSync(join(path, "repo/probe.test.ts"))).toBe(true);

  rmSync(join(path, "repo/probe.test.ts"));
  expect((await close()).notes.join("\n")).toContain("owned scratch removed");
  expect(existsSync(path)).toBe(false);
});

it("force does not bypass the proof", async () => {
  const { h, dir, launch } = await setup();
  const path = ownedScratch((await launch()).row)!;
  sh(dir, "clone", "-q", dir, join(path, "repo"));
  writeFileSync(join(path, "repo/probe"), "x");
  expect((await runWith(h, agentClose(dir, { name: "worker", force: true }))).notes.join("\n")).toContain("scratch kept");
  expect(existsSync(path)).toBe(true);
});

it("closes an old row that never had a scratch as before, and gives it one at its next restore", async () => {
  const { h, dir, launch, close, row } = await setup();
  const stray = ownedScratch((await launch()).row)!;
  await runWith(h, mutate(dir, (project) => Effect.succeed([{ ...project, agents: project.agents.map((agent) => {
    const { events: _events, ...old } = agent;
    return old;
  }) }, undefined] as const)));
  const closed = await close();
  expect(closed.row.state).toBe("closed");
  expect(closed.notes.join("\n")).not.toContain("muster-scratch");
  expect(existsSync(stray)).toBe(true);

  const restored = await runWith(h, agentLaunch(dir, { action: "restore", name: "worker" }));
  const path = ownedScratch(restored.row)!;
  expect(path).not.toBe(stray);
  expect(existsSync(path)).toBe(true);
  expect(prompts(restored.argv)).toEqual([SCRATCH_NOTE_FILE]);
  expect(ownedScratch(await row())).toBe(path);
});

it("a restore reuses the row's folder, removed or kept, and a fork gets its own", async () => {
  const { h, dir, launch, close } = await setup();
  const path = ownedScratch((await launch()).row)!;
  await close();
  const restored = await runWith(h, agentLaunch(dir, { action: "restore", name: "worker" }));
  expect(ownedScratch(restored.row)).toBe(path);
  expect(existsSync(path)).toBe(true);
  expect(prompts(restored.argv)).toEqual([SCRATCH_NOTE_FILE]);

  const fork = await runWith(h, agentLaunch(dir, { action: "fork", name: "child", from: "worker" }));
  const childPath = ownedScratch(fork.row)!;
  expect(childPath).toMatch(/\/child-[0-9a-f]{8}$/);
  expect(types(fork.row)).toEqual(["SCRATCH_OWNED"]);
  expect(prompts(fork.argv)).toEqual([SCRATCH_NOTE_FILE]);
  await close("child");
  expect(existsSync(childPath)).toBe(false);
  expect(existsSync(path)).toBe(true);
});

it("a restart carries the folder and its note to the replacement Pi", async () => {
  const { h, dir, launch } = await setup();
  const path = ownedScratch((await launch()).row)!;
  const restarted = await runWith(h, agentLaunch(dir, { action: "restart", name: "worker" }));
  expect(ownedScratch(restarted.row)).toBe(path);
  expect(prompts(restarted.argv)).toEqual([SCRATCH_NOTE_FILE]);
  expect(restarted.row.restore?.env.MUSTER_SCRATCH).toBe(path);
});

it("keeps the folder while the row's Pi still runs in a pane Muster did not open", async () => {
  const { h, dir, launch, close, row } = await setup();
  const path = ownedScratch((await launch()).row)!;
  await runWith(h, mutate(dir, (project) => Effect.succeed([{ ...project, agents: project.agents.map((agent) =>
    agent.pane ? { ...agent, pane: { ...agent.pane, openedByMuster: false } } : agent) }, undefined] as const)));
  const pane = (await row()).pane!.paneId;
  expect((await close()).notes.join("\n")).toContain(`scratch kept: ${path}: its Pi still runs in pane ${pane}`);
  expect(existsSync(path)).toBe(true);
  h.herdr.panes.delete(pane);
  expect((await close()).notes.join("\n")).toContain("owned scratch removed");
});

/** Runs `act` once, just before the removal script next starts and `when` holds. */
function beforeScript(h: Awaited<ReturnType<typeof setup>>["h"], action: "prove" | "remove", act: () => Promise<unknown>, when = () => true) {
  const run = h.proc.run;
  let done = false;
  const patched: typeof run = (command, args, options) => {
    if (done || !args.includes(SCRATCH_REMOVE_FILE) || !options?.input?.includes(`"action":"${action}"`) || !when()) return run(command, args, options);
    done = true;
    return Effect.promise(act).pipe(Effect.andThen(run(command, args, options)));
  };
  Object.assign(h.proc, { run: patched });
}

it("a restore during the proof keeps the folder and the restored agent's work", async () => {
  const { h, dir, launch, close, row } = await setup();
  const path = ownedScratch((await launch()).row)!;
  mkdirSync(join(path, "repo/.git"), { recursive: true });
  await close();
  rmSync(join(path, "repo"), { recursive: true });
  beforeScript(h, "prove", async () => {
    await runWith(h, agentLaunch(dir, { action: "restore", name: "worker" }));
    writeFileSync(join(path, "new-work"), "x");
  });
  expect((await close()).notes.join("\n")).toContain(`scratch kept: ${path}: the row changed during this close; run agent_close again`);
  expect(existsSync(join(path, "new-work"))).toBe(true);
  const now = await row();
  expect(now.state).not.toBe("closed");
  expect(types(now)).toEqual(["SCRATCH_OWNED", "SCRATCH_KEPT"]);
  expect(ownedScratch(now)).toBe(path);
});

it("a restore and second close during the proof keep the work the second close refused to delete", async () => {
  const { h, dir, launch, close, row } = await setup();
  const path = ownedScratch((await launch()).row)!;
  mkdirSync(join(path, "repo/.git"), { recursive: true });
  await close();
  rmSync(join(path, "repo"), { recursive: true });
  const unsaved = join(path, "repo/unsaved.ts");
  // The new work must land after the first close's proof, so it runs once that proof has answered.
  const run = h.proc.run;
  let second = "";
  const patched: typeof run = (command, args, options) => args.includes(SCRATCH_REMOVE_FILE) && options?.input?.includes('"action":"prove"')
    ? run(command, args, options).pipe(Effect.tap(() => Effect.promise(async () => {
      Object.assign(h.proc, { run });
      h.now = new Date(h.now.getTime() + 60_000);
      await runWith(h, agentLaunch(dir, { action: "restore", name: "worker" }));
      sh(dir, "clone", "-q", dir, join(path, "repo"));
      writeFileSync(unsaved, "x");
      second = (await close()).notes.join("\n");
    })))
    : run(command, args, options);
  Object.assign(h.proc, { run: patched });
  const first = (await close()).notes.join("\n");
  expect(second).toContain(`scratch kept: ${path}: repo: untracked unsaved.ts`);
  expect((await row()).state).toBe("closed");
  expect(existsSync(unsaved)).toBe(true);
  expect(first).toContain(`scratch kept: ${path}: the row changed during this close; run agent_close again`);
  expect(first).not.toContain("clear that");
  expect((await row()).events?.at(-1)).toMatchObject({ type: "SCRATCH_KEPT", detail: expect.stringContaining("unsaved.ts") });

  rmSync(unsaved);
  expect((await close()).notes.join("\n")).toContain("owned scratch removed");
});

it("a restore after the rename gets a fresh folder", async () => {
  const { h, dir, launch, close, row } = await setup();
  const path = ownedScratch((await launch()).row)!;
  mkdirSync(join(path, "repo/.git"), { recursive: true });
  await close();
  rmSync(join(path, "repo"), { recursive: true });
  writeFileSync(join(path, "old"), "x");
  beforeScript(h, "remove", async () => {
    await runWith(h, agentLaunch(dir, { action: "restore", name: "worker" }));
    writeFileSync(join(path, "new-work"), "x");
  }, () => existsSync(removingPath(path)));
  expect((await close()).notes.join("\n")).toContain("owned scratch removed");
  expect(existsSync(removingPath(path))).toBe(false);
  expect(existsSync(join(path, "old"))).toBe(false);
  expect(existsSync(join(path, "new-work"))).toBe(true);
  expect(ownedScratch(await row())).toBe(path);
  expect(types(await row())).toEqual(["SCRATCH_OWNED", "SCRATCH_KEPT"]);
});

it("a retry finishes a removal that died halfway", async () => {
  const { launch, close, row } = await setup();
  const path = ownedScratch((await launch()).row)!;
  mkdirSync(join(path, "repo/.git"), { recursive: true });
  await close();
  renameSync(path, removingPath(path));
  expect((await close()).notes.join("\n")).toContain("owned scratch removed");
  expect(existsSync(removingPath(path))).toBe(false);
  expect(ownedScratch(await row())).toBeNull();
});

async function reported() {
  const s = await setup();
  const { row } = await s.launch();
  const path = ownedScratch(row)!;
  const artifact = join(path, "verdict.md");
  writeFileSync(artifact, "do not land");
  await runWith(s.h, packetReport({ dir: s.dir, agent: "worker", owner: row.owner, cwd: s.dir, artifact, summary: "review", checks: [{ name: "read", outcome: "pass" }] }));
  const packet = async () => (await runWith(s.h, load(s.dir))).packets[0]!;
  const finish = () => runWith(s.h, mutate(s.dir, (project) => Effect.succeed([{ ...project, packets: project.packets.map((one) => ({ ...one, state: "committed" as const })) }, undefined] as const)));
  return { ...s, path, artifact, packet, finish };
}

it("keeps the folder while an unfinished packet names a file inside it", async () => {
  const { path, artifact, packet, close } = await reported();
  const { id } = await packet();
  expect((await close()).notes.join("\n")).toContain(`scratch kept: ${path}: packet ${id.slice(0, 12)} is still reported and names ${artifact}`);
  expect(readFileSync(artifact, "utf8")).toBe("do not land");
});

it("copies a finished packet's artifact out before deleting, and says where", async () => {
  const { path, packet, finish, close } = await reported();
  await finish();
  const notes = (await close()).notes.join("\n");
  expect(notes).toContain("owned scratch removed");
  expect(existsSync(path)).toBe(false);
  const { artifact, id } = await packet();
  expect(artifact).toContain(`/closed/worker-${id.slice(0, 12)}-artifact-verdict.md`);
  expect(notes).toContain(`packet ${id.slice(0, 12)} artifact copied out of scratch: ${artifact}`);
  expect(readFileSync(artifact!, "utf8")).toBe("do not land");
});

it("keeps the folder when a packet names it while the proof runs", async () => {
  const { h, dir, path, artifact, packet, finish, close } = await reported();
  await finish();
  beforeScript(h, "prove", () => runWith(h, mutate(dir, (project) => Effect.succeed([{ ...project, packets: project.packets.map((one) => ({ ...one, state: "verified" as const })) }, undefined] as const))));
  expect((await close()).notes.join("\n")).toContain("is still verified and names");
  expect(existsSync(artifact)).toBe(true);
  expect((await packet()).artifact).toBe(artifact);
  expect(existsSync(path)).toBe(true);
});

it("puts new folders in this host's own place, removes them there, and leaves a row's earlier folder where it is", async () => {
  const { h, dir, launch, close } = await setup();
  const before = ownedScratch((await launch("before")).row)!;
  const root = join(h.root, "disk/scratch/muster");
  const config = join(h.root, "home/.config/muster/scratch.json");
  mkdirSync(dirname(config), { recursive: true });
  writeFileSync(config, JSON.stringify({ root }));

  const launched = await launch();
  const path = ownedScratch(launched.row)!;
  expect(dirname(path)).toBe(join(root, "local"));
  expect(path).toMatch(/\/worker-[0-9a-f]{8}$/);
  expect(launched.row.restore?.env.MUSTER_SCRATCH).toBe(path);
  expect(existsSync(path)).toBe(true);
  sh(dir, "clone", "-q", dir, join(path, "repo"));
  expect((await close()).notes.join("\n")).toContain(`owned scratch removed: ${path}`);
  expect(existsSync(path)).toBe(false);

  expect((await close("before")).notes.join("\n")).toContain(`owned scratch removed: ${before}`);
  expect(ownedScratch((await runWith(h, agentLaunch(dir, { action: "restore", name: "before" }))).row)).toBe(before);

}, 30_000);

it.each([["broken", (config: string) => writeFileSync(config, "{")], ["gone", (config: string) => rmSync(config)]])("still searches and clears the host's own place once its setting is %s", async (_, lose) => {
  const { h, dir, launch, close } = await setup();
  const lender = ownedScratch((await launch("lender")).row)!;
  const root = join(h.root, "disk/scratch/muster");
  const config = join(h.root, "home/.config/muster/scratch.json");
  mkdirSync(dirname(config), { recursive: true });
  writeFileSync(config, JSON.stringify({ root }));
  const away = ownedScratch((await launch("away")).row)!;
  expect(dirname(dirname(away))).toBe(root);
  await launch("second");
  expect(readFileSync(join(h.root, "home/.local/state/muster/scratch-roots"), "utf8").split("\n").filter(Boolean)).toEqual([root]);
  sh(dir, "clone", "-q", dir, join(lender, "repo"));
  sh(dir, "clone", "-q", "--shared", join(lender, "repo"), join(away, "review"));
  lose(config);

  expect((await close("lender")).notes.join("\n")).toContain("borrows git objects from it");
  expect(existsSync(lender)).toBe(true);
  expect((await close("away")).notes.join("\n")).toContain(`owned scratch removed: ${away}`);
  expect((await close("lender")).notes.join("\n")).toContain(`owned scratch removed: ${lender}`);
}, 30_000);

it("removes nothing while the list of places cannot be read", async () => {
  const { h, launch, close, row } = await setup();
  const path = ownedScratch((await launch()).row)!;
  const list = join(h.root, "home/.local/state/muster/scratch-roots");
  mkdirSync(dirname(list), { recursive: true });
  writeFileSync(list, "/data/scra\nrelative\n");
  expect((await close()).notes.join("\n")).toContain("the places with scratch folders are unknown");
  expect(existsSync(path)).toBe(true);
  expect(ownedScratch(await row())).toBe(path);
  rmSync(list);
  expect((await close()).notes.join("\n")).toContain(`owned scratch removed: ${path}`);
}, 30_000);

it.each([["cannot be made", (h: { root: string }) => { writeFileSync(join(h.root, "file"), ""); return JSON.stringify({ root: join(h.root, "file/muster") }); }],
  ["is not absolute", () => JSON.stringify({ root: "scratch" })], ["cannot be read", () => "{"]] as const)("launches with a folder in home and a note when the host's own place %s", async (_, text) => {
  const { h, launch } = await setup();
  const config = join(h.root, "home/.config/muster/scratch.json");
  mkdirSync(dirname(config), { recursive: true });
  writeFileSync(config, text(h));
  const launched = await launch();
  expect(dirname(ownedScratch(launched.row)!)).toBe(join(h.root, "home/.cache/muster-scratch/local"));
  expect(existsSync(ownedScratch(launched.row)!)).toBe(true);
  expect(launched.notes.join("\n")).toContain("scratch goes in");
});

it("reads the recorded path from events only", () => {
  const at = "2026-12-21T00:00:00.000Z";
  const path = newScratchPath("/home/x", "p", "w");
  const owned = { type: "SCRATCH_OWNED", at, detail: path };
  expect(ownedScratch({})).toBeNull();
  expect(ownedScratch({ events: [owned, { type: "SCRATCH_KEPT", at, detail: `scratch kept: ${path}: why` }] })).toBe(path);
  const removed = { events: [owned, { type: "SCRATCH_REMOVED", at, detail: "gone" }] };
  expect(ownedScratch(removed)).toBeNull();
  expect(recordedScratch(removed)).toBe(path);
});

it("a sweep settles another owner's closed rows, leaves open and fresh ones, and a dry run changes nothing", async () => {
  const { h, dir, launch, row } = await setup();
  const old = async (name: string) => {
    const path = ownedScratch((await launch(name)).row)!;
    writeFileSync(join(path, "notes"), "12345");
    return path;
  };
  const [clear, dirty, open, fresh] = [await old("clear"), await old("dirty"), await old("open"), await old("fresh")];
  sh(dir, "clone", "-q", dir, join(dirty, "repo"));
  writeFileSync(join(dirty, "repo/unsaved.ts"), "x");
  // As a desk on older code leaves them: closed, no clean-up tried.
  for (const name of ["clear", "dirty", "fresh"]) h.herdr.panes.delete((await row(name)).pane!.paneId);
  await runWith(h, mutate(dir, (project) => Effect.succeed([{ ...project, agents: project.agents.map((agent) => agent.name === "open" ? agent : { ...agent, state: "closed" as const, pane: null, owner: "another-desk",
    updatedAt: new Date(h.now.getTime() - (agent.name === "fresh" ? 60_000 : 7_200_000)).toISOString() }) }, undefined] as const)));

  const before = readFileSync(join(dir, ".brain/data/muster/project.json"), "utf8");
  const dry = await runWith(h, sweepScratch(dir, true));
  expect(dry.settled.map(({ row: name, verdict }) => [name, verdict.result])).toEqual([["clear", "proved"], ["dirty", "kept"]]);
  expect(dry.settled[0]!.verdict).toEqual({ result: "proved", files: 1, bytes: 5 });
  expect(dry.settled[1]!.verdict).toEqual({ result: "kept", why: "repo: untracked unsaved.ts" });
  expect(readFileSync(join(dir, ".brain/data/muster/project.json"), "utf8")).toBe(before);
  expect([clear, dirty, open, fresh].map((path) => existsSync(path))).toEqual([true, true, true, true]);

  const swept = await runWith(h, sweepScratch(dir, false));
  expect(swept.settled.map(({ row: name, verdict }) => [name, verdict.result])).toEqual([["clear", "removed"], ["dirty", "kept"]]);
  expect([clear, dirty, open, fresh].map((path) => existsSync(path))).toEqual([false, true, true, true]);
  expect(types(await row("clear"))).toEqual(["SCRATCH_OWNED", "SCRATCH_REMOVED"]);
  expect((await row("dirty")).events?.at(-1)?.detail).toContain("repo: untracked unsaved.ts");
  expect((await runWith(h, sweepScratch(dir, false))).settled.map(({ row: name }) => name)).toEqual(["dirty"]);
}, 30_000);

it("a sweep leaves a row that was restored and closed again after the sweep listed it", async () => {
  const { h, dir, launch, close, row } = await setup();
  const path = ownedScratch((await launch()).row)!;
  mkdirSync(join(path, "repo/.git"), { recursive: true });
  await close();
  rmSync(join(path, "repo"), { recursive: true });
  const first = ownedScratch((await launch("another")).row)!;
  mkdirSync(join(first, "repo/.git"), { recursive: true });
  await close("another");
  rmSync(join(first, "repo"), { recursive: true });
  // "another" is listed after "worker"; restoring and closing it while worker is proved makes it fresh again.
  h.now = new Date(h.now.getTime() + 7_200_000);
  beforeScript(h, "prove", async () => {
    await runWith(h, agentLaunch(dir, { action: "restore", name: "another" }));
    mkdirSync(join(first, "repo/.git"), { recursive: true });
    await close("another");
  });
  const swept = await runWith(h, sweepScratch(dir, false));
  expect(swept.settled.map(({ row: name, verdict }) => [name, verdict.result])).toEqual([["worker", "removed"]]);
  expect(swept.failed).toEqual([]);
  expect(existsSync(first)).toBe(true);
  expect(types(await row("another"))).toEqual(["SCRATCH_OWNED", "SCRATCH_KEPT"]);
}, 30_000);

it("a sweep past its stop time finishes the folder it is on and leaves the rest for the next run", async () => {
  const { h, dir, launch, close } = await setup();
  const paths = [];
  for (const name of ["first", "second"]) {
    paths.push(ownedScratch((await launch(name)).row)!);
    mkdirSync(join(paths.at(-1)!, "repo/.git"), { recursive: true });
    await close(name);
    rmSync(join(paths.at(-1)!, "repo"), { recursive: true });
  }
  h.now = new Date(h.now.getTime() + 7_200_000);
  const until = h.now.getTime() + 60_000;
  beforeScript(h, "prove", async () => { h.now = new Date(until); });
  const swept = await runWith(h, sweepScratch(dir, false, until));
  expect(swept.settled.map(({ row: name, verdict }) => [name, verdict.result])).toEqual([["first", "removed"]]);
  expect(swept.stopped).toBe(true);
  expect(paths.map((path) => existsSync(path))).toEqual([false, true]);
  const next = await runWith(h, sweepScratch(dir, false));
  expect(next.settled.map(({ row: name, verdict }) => [name, verdict.result])).toEqual([["second", "removed"]]);
  expect(next.stopped).toBe(false);
}, 30_000);

it("two removals of one row leave one removal on its record", async () => {
  const { h, launch, close, row } = await setup();
  const path = ownedScratch((await launch()).row)!;
  mkdirSync(join(path, "repo/.git"), { recursive: true });
  await close();
  rmSync(join(path, "repo"), { recursive: true });
  const run = h.proc.run;
  // The second close starts and finishes once the first one's proof has answered.
  const patched: typeof run = (command, args, options) => args.includes(SCRATCH_REMOVE_FILE) && options?.input?.includes('"action":"prove"')
    ? run(command, args, options).pipe(Effect.tap(() => Effect.promise(async () => { Object.assign(h.proc, { run }); await close(); })))
    : run(command, args, options);
  Object.assign(h.proc, { run: patched });
  expect((await close()).notes.join("\n")).toContain("no scratch left");
  expect(types(await row())).toEqual(["SCRATCH_OWNED", "SCRATCH_KEPT", "SCRATCH_REMOVED"]);
}, 30_000);
