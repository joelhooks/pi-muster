import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentRow, Project } from "./domain.ts";
import { agentClose, agentLaunchForeground as agentLaunch, laneOpen, projectOpen, projectStatus } from "./ops.ts";
import { load, mutate } from "./store.ts";
import { harness, makeRepo, runWith } from "./test-support.ts";

beforeEach(() => { vi.stubEnv("MUSTER_FLEET_COMPUTE", "off"); vi.stubEnv("MUSTER_MACHINE", ""); vi.stubEnv("MUSTER_PROJECT", ""); vi.stubEnv("MUSTER_RATKING_CLI", "/fake/ratking.ts"); });
afterEach(() => { vi.unstubAllEnvs(); });

const LIVE = "01A1a9e6-e962-70d5-8a03-3e3106885c8b";
const OFF = { JOELCLAW_AUTH_PATH: "/nonexistent/capture-off" };

/** KITT, 2026-12-30: a Pi that already runs never gets the row's environment, so an adopt must mark its session private. */
async function setup(options: { env?: Record<string, string>; folder?: boolean; parent?: boolean } = {}) {
  const h = harness();
  const dir = makeRepo(join(h.root, "source"));
  await runWith(h, projectOpen({ dir, slug: "probe", outcome: "o", reviewTrigger: "r", nextAction: "n", criticalPath: [], space: "w1", ephemeral: true, deskExtension: null }));
  await runWith(h, laneOpen(dir, { slug: "work", label: "work", goal: "g", repo: dir }));
  const { row } = await runWith(h, agentLaunch(dir, { action: "launch", name: "worker", role: "desk", lane: "work", label: "worker", cwd: dir, noSkills: true }));
  const change = (fn: (project: Project) => Project) => runWith(h, mutate(dir, project => Effect.succeed([fn(project), undefined] as const)));
  const patch = (next: Partial<AgentRow>) => change(project => ({ ...project, agents: project.agents.map(agent => ({ ...agent, ...next })) }));
  // The policy came after the launch: the row itself carries nothing about capture.
  if (options.env) await change(project => ({ ...project, policy: { ...project.policy, roles: { desk: { env: options.env! } } } }) as Project);
  h.herdr.panes.delete(row.pane!.paneId);
  const pane = h.herdr.addPane("w1", "new-tab", dir);
  const file = join(h.root, `2026-12-30T00-00-00-000Z_${LIVE}.jsonl`);
  writeFileSync(file, JSON.stringify({ type: "session", version: 3, id: LIVE, timestamp: "2026-12-30T00:00:00.000Z", cwd: dir, ...(options.parent ? { parentSession: row.sessionFile } : {}) }) + "\n");
  pane.agent = "pi";
  pane.agent_session = { source: "pi", agent: "pi", kind: "path", value: file };
  const folder = join(h.home, ".joelclaw/memory-hooks/private");
  if (options.folder !== false) mkdirSync(folder, { recursive: true });
  const saved = () => runWith(h, load(dir));
  const adopt = (extra: object = {}) => runWith(h, agentLaunch(dir, { action: "adopt", name: "worker", pane: pane.pane_id, session: LIVE, reason: "the desk now", ...extra }));
  return { h, dir, row, pane, patch, saved, adopt, folder, mark: join(folder, createHash("sha256").update(LIVE.toLowerCase()).digest("hex")) };
}

it.each([OFF, { JOELCLAW_AUTH_PATH: "/nonexistent/other" }, { MUSTER_CAPTURE: "off" }])("marks a foreign session private before a private row adopts it (%o)", async env => {
  const s = await setup({ env });
  await s.patch({ state: "interrupted", pane: null });
  await s.adopt();
  expect((await s.saved()).agents[0]!.sessionId).toBe(LIVE);
  expect(readdirSync(s.folder)).toEqual([s.mark.split("/").at(-1)]);
  expect(readFileSync(s.mark, "utf8")).toBe("");
  expect(statSync(s.mark).mode & 0o777).toBe(0o600);
});

it("accepts a mark that is already there and leaves it alone", async () => {
  const s = await setup({ env: OFF });
  await s.patch({ state: "interrupted", pane: null });
  writeFileSync(s.mark, "", { mode: 0o600 });
  const before = statSync(s.mark, { bigint: true });
  await s.adopt();
  expect((await s.saved()).agents[0]!.sessionId).toBe(LIVE);
  expect(statSync(s.mark, { bigint: true })).toMatchObject({ ino: before.ino, mtimeNs: before.mtimeNs });
});

// The hooks refuse such a mark, so it protects nothing.
it.each([["not empty", "text", 0o600], ["readable by others", "", 0o644]])("refuses a damaged mark and leaves it alone: %s", async (_what, content, mode) => {
  const s = await setup({ env: OFF });
  await s.patch({ state: "interrupted", pane: null });
  writeFileSync(s.mark, content);
  chmodSync(s.mark, mode);
  await expect(s.adopt()).rejects.toThrow("is damaged");
  expect((await s.saved()).agents[0]!.sessionId).toBe(s.row.sessionId);
  expect([readFileSync(s.mark, "utf8"), statSync(s.mark).mode & 0o777]).toEqual([content, mode]);
});

it("writes mode 0600 under a stricter umask too", async () => {
  const s = await setup({ env: OFF });
  await s.patch({ state: "interrupted", pane: null });
  const inner = s.h.proc;
  s.h.proc = { run: (command, args, options) => command === "node" && args.includes(LIVE)
    ? inner.run("sh", ["-c", 'umask 0277; exec "$0" "$@"', command, ...args], options) : inner.run(command, args, options) };
  await s.adopt();
  expect(statSync(s.mark).mode & 0o777).toBe(0o600);
});

it("refuses the adopt when the folder is missing, and creates nothing", async () => {
  const s = await setup({ env: OFF, folder: false });
  await s.patch({ state: "interrupted", pane: null });
  await expect(s.adopt()).rejects.toThrow(/could not be marked private on local[\s\S]*is missing[\s\S]*Nothing was adopted/);
  expect((await s.saved()).agents[0]!).toMatchObject({ state: "interrupted", sessionId: s.row.sessionId });
  expect(existsSync(s.folder)).toBe(false);
});

it("leaves a project that captures alone, with or without the folder", async () => {
  for (const folder of [true, false]) {
    const s = await setup({ folder });
    await s.patch({ state: "interrupted", pane: null });
    await s.adopt();
    expect((await s.saved()).agents[0]!.sessionId).toBe(LIVE);
    if (folder) expect(readdirSync(s.folder)).toEqual([]);
  }
});

it("binds a private row's own session to its new pane without the folder", async () => {
  const s = await setup({ env: OFF, folder: false });
  await s.patch({ state: "interrupted", pane: null });
  s.pane.agent_session = { source: "pi", agent: "pi", kind: "path", value: s.row.sessionFile! };
  await runWith(s.h, projectStatus(s.dir, { act: true }));
  expect((await s.saved()).agents[0]!).toMatchObject({ state: "running", sessionId: s.row.sessionId, pane: { paneId: s.pane.pane_id } });
});

it("marks a Pi with no row before it becomes a private row, or refuses", async () => {
  const rowless = { name: "second", role: "desk" as const, lane: "work" };
  const s = await setup({ env: OFF });
  await s.adopt(rowless);
  expect(existsSync(s.mark)).toBe(true);
  const bare = await setup({ env: OFF, folder: false });
  await expect(bare.adopt(rowless)).rejects.toThrow("could not be marked private");
  expect((await bare.saved()).agents.map(agent => agent.name)).toEqual(["worker"]);
});

it("a status pass marks a fork it finds; without the folder it keeps the row, says why and goes on", async () => {
  const s = await setup({ env: OFF, parent: true });
  await s.patch({ state: "interrupted", pane: null });
  await runWith(s.h, projectStatus(s.dir, { act: true }));
  expect((await s.saved()).agents[0]!.sessionId).toBe(LIVE);
  expect(existsSync(s.mark)).toBe(true);
  const bare = await setup({ env: OFF, parent: true, folder: false });
  await bare.patch({ state: "interrupted", pane: null });
  const board = await runWith(bare.h, projectStatus(bare.dir, { act: true }));
  expect(board.agents[0]!.action).toContain("could not be marked private");
  expect((await bare.saved()).agents[0]!).toMatchObject({ state: "interrupted", sessionId: bare.row.sessionId });
});

it("a closed row restarted onto a live foreign session needs the mark too", async () => {
  const s = await setup({ env: OFF, folder: false });
  await s.patch({ state: "interrupted", pane: null });
  await runWith(s.h, agentClose(s.dir, { name: "worker" }));
  const before = (await s.saved()).agents[0]!;
  expect(before.state).toBe("closed");
  await expect(runWith(s.h, agentLaunch(s.dir, { action: "restart", name: "worker", pane: s.pane.pane_id, session: LIVE }))).rejects.toThrow("could not be marked private");
  expect((await s.saved()).agents[0]!).toEqual(before);
});

it("a status pass records another session in the row's own pane, and marks it when it can", async () => {
  for (const folder of [true, false]) {
    const s = await setup({ env: OFF, folder });
    await s.patch({ state: "running", pane: { paneId: s.pane.pane_id, terminalId: s.pane.terminal_id, tabId: s.pane.tab_id, openedByMuster: true } });
    await runWith(s.h, projectStatus(s.dir, { act: true }));
    expect((await s.saved()).agents[0]!.sessionId).toBe(LIVE);
    expect(existsSync(s.mark)).toBe(folder);
  }
});
