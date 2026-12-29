import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PACE_HOLD } from "./domain.ts";
import type { Policy } from "./domain.ts";
import { harness, makeRepo, runWith } from "./test-support.ts";
import { agentLaunchForeground, laneOpen, projectOpen, projectUpdate } from "./ops.ts";

const sol = "openai-codex/gpt-6.1-sol";
const opus = "claude-bridge/claude-opus-5-6";
const fresh = { at: "2026-09-29T05:00:00Z", validUntil: "2026-09-29T07:00:00Z", workerDefault: "opus" };
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

async function launch(raw: string | undefined, options: { model?: string; thinking?: "low" | "high"; workType?: string; critical?: boolean; pin?: string; fleetSteer?: Policy["fleetSteer"]; role?: "worker" | "desk"; roster?: string } = {}) {
  vi.stubEnv("MUSTER_FLEET_COMPUTE", "off");
  vi.stubEnv("MUSTER_PROJECT", "");
  const h = harness();
  const dir = makeRepo(join(h.root, "repo"));
  const roster = join(h.home, "roster.json");
  writeFileSync(roster, JSON.stringify({ version: 1, roles: { worker: { model: options.roster ?? "openai-codex/gpt-6.1-sol" } } }));
  vi.stubEnv("MUSTER_ROSTER", roster);
  const path = join(h.home, ".local/state/muster/fleet-steer.json");
  mkdirSync(dirname(path), { recursive: true });
  if (raw !== undefined) writeFileSync(path, raw);
  await runWith(h, projectOpen({ dir, slug: "probe", outcome: "steer launches", reviewTrigger: "weekly", nextAction: "launch", criticalPath: [], space: "w1", ephemeral: true, cadenceMinutes: 15, musterExtension: dir, deskExtension: null }));
  await runWith(h, laneOpen(dir, { slug: "probe", label: "🧪 probe", goal: "test steer" }));
  if (options.pin || options.fleetSteer) {
    const updated = await runWith(h, projectUpdate(dir, { policy: {
      ...(options.pin ? { roles: { worker: { model: options.pin } } } : {}),
      ...(options.fleetSteer ? { fleetSteer: options.fleetSteer } : {}),
    } }));
    expect(updated.policy.fleetSteer).toBe(options.fleetSteer ?? "follow");
  }
  return runWith(h, agentLaunchForeground(dir, { action: "launch", name: "worker", role: options.role ?? "worker", lane: "probe", label: "🔨 worker", cwd: dir, ...(options.model ? { model: options.model } : {}), ...(options.thinking ? { thinking: options.thinking } : {}), ...(options.workType ? { workType: options.workType } : {}), ...(options.critical ? { critical: true } : {}) }));
}

describe("fleet steer launch integration", () => {
  it.each([["opus", opus, "openai-codex/gpt-6.1-sol"], ["openai-codex/gpt-6.1-sol", sol, "opus"]])("fresh %s overrides the roster", async (model, route, roster) => {
    const result = await launch(JSON.stringify({ ...fresh, workerDefault: model }), { roster });
    expect(result.row.profile.model).toBe(route);
    expect(result.notes.join("\n")).toContain(`worker model: ${route} from fleet steer at ${fresh.at}`);
  });
  it.each([
    { ...fresh, validUntil: "2026-09-29T06:00:00Z" },
    { ...fresh, at: "2026-09-29T03:00:00Z" },
  ])("stale steer falls back with a receipt: %j", async steer => {
    const result = await launch(JSON.stringify(steer));
    expect(result.row.profile.model).toBe(sol);
    expect(result.notes.join("\n")).toContain("fleet steer stale");
  });
  it("explicit model beats fresh steer", async () => {
    const result = await launch(JSON.stringify(fresh), { model: "openai-codex/gpt-6.1-sol" });
    expect(result.row.profile.model).toBe(sol);
    expect(result.notes).toContain(`worker model: ${sol} from explicit model`);
  });
  it("project pin beats fresh steer", async () => {
    const result = await launch(JSON.stringify(fresh), { pin: "openai-codex/gpt-6.1-sol" });
    expect(result.row.profile.model).toBe(sol);
    expect(result.notes).toContain(`worker model: ${sol} from project policy`);
  });
  it("desk ignores fresh steer", async () => {
    // Positive control: prove the same steer affects workers, not just that both desks match.
    const control = await launch(JSON.stringify({ ...fresh, workerDefault: "openai-codex/gpt-6.1-sol" }), { roster: "opus" });
    expect(control.row.profile.model).toBe(sol);
    const steered = await launch(JSON.stringify({ ...fresh, workerDefault: "openai-codex/gpt-6.1-sol" }), { role: "desk" });
    const unsteered = await launch(undefined, { role: "desk" });
    expect(steered.row.profile.model).toBe(unsteered.row.profile.model);
    expect(steered.notes.some(note => note.includes("fleet steer"))).toBe(false);
  });
  it("missing file falls back with a receipt", async () => {
    const result = await launch(undefined);
    expect(result.row.profile.model).toBe(sol);
    expect(result.notes).toContain("fleet steer missing; roster default");
  });
  it("garbage JSON falls back without throwing", async () => {
    const result = await launch("{garbage");
    expect(result.row.profile.model).toBe(sol);
    expect(result.notes).toContain("fleet steer undecodable; roster default");
  });
});

describe("fleet steer contract", () => {
  it("decodes the writer contract, ignoring extra fields", async () => {
    const { decodeFleetSteer, steerChoice } = await import("./domain.ts");
    expect(decodeFleetSteer({ ...fresh, extra: true, claude: { pace: 1 }, codex: { pace: 0.5 }, source: "test" })).not.toHaveProperty("extra");
    expect(steerChoice(decodeFleetSteer(fresh), Date.parse("2026-09-29T06:00:00Z")).model).toBe("opus");
    expect(() => decodeFleetSteer({ ...fresh, workerDefault: "bogus" })).toThrow();
    expect(() => decodeFleetSteer({ ...fresh, at: "invalid" })).toThrow();
  });
  it("does not read steer for restore, fork or non-worker roles", async () => {
    const { launchDefaults } = await import("./fleet-steer.ts");
    for (const action of ["restore", "fork"]) {
      const result = await Effect.runPromise(launchDefaults({ home: "/missing", now: 0, action, role: "worker", model: "openai-codex/gpt-6.1-sol" }));
      expect(result.defaults.model).toBe(sol);
      expect(result.notes).toEqual([]);
    }
    for (const role of ["desk", "hawk", "boss", "judge"] as const) {
      expect((await Effect.runPromise(launchDefaults({ home: "/missing", now: 0, action: "launch", role }))).notes).toEqual([]);
    }
  });
});

describe("fleet steer work-type routes", () => {
  const sonnet = "claude-bridge/claude-sonnet-5-5";
  const haiku = "claude-bridge/claude-haiku-5-5";
  const routed = JSON.stringify({ ...fresh, workerDefault: "openai-codex/gpt-6.1-sol", routes: {
    bugfix: { model: sonnet, thinking: "medium", review: true },
    scan: { model: haiku, thinking: "low" },
    ui: { model: "openai-codex/gpt-6.1-sol" },
    broken: { model: "not a model" },
  } });
  it("takes model, thinking and review from the work type's route", async () => {
    const bugfix = await launch(routed, { workType: "bugfix" });
    expect(bugfix.row.profile).toMatchObject({ model: sonnet, thinking: "medium" });
    expect(bugfix.notes.join("\n")).toContain("route bugfix (owner reviews before packet_land)");
    expect(bugfix.notes.join("\n")).toContain("review: route bugfix wants the owner to review the packet before packet_land");
    const scan = await launch(routed, { workType: "scan" });
    expect(scan.row.profile).toMatchObject({ model: haiku, thinking: "low" });
    expect(scan.notes.join("\n")).not.toContain("review:");
  });
  it("falls back to workerDefault for an unknown or undecodable route, and keeps workerDefault when routes are absent", async () => {
    for (const workType of ["feature", "broken"]) {
      const result = await launch(routed, { workType, roster: "opus" });
      expect(result.row.profile.model).toBe(sol);
      expect(result.notes.join("\n")).toMatch(new RegExp(`(no route for work type ${workType}|route ${workType} undecodable), workerDefault`));
    }
    expect((await launch(JSON.stringify({ ...fresh, workerDefault: "openai-codex/gpt-6.1-sol" }), { workType: "bugfix", roster: "opus" })).row.profile.model).toBe(sol);
  });
  it("lets an explicit model or thinking win over the route", async () => {
    expect((await launch(routed, { workType: "bugfix", model: "opus" })).row.profile.model).toBe(opus);
    expect((await launch(routed, { workType: "bugfix", thinking: "high" })).row.profile).toMatchObject({ model: sonnet, thinking: "high" });
  });
  it("uses the route's thinking over a project thinking pin that names no model", async () => {
    vi.stubEnv("MUSTER_FLEET_COMPUTE", "off");
    const h = harness();
    const dir = makeRepo(join(h.root, "repo"));
    const path = join(h.home, ".local/state/muster/fleet-steer.json");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, routed);
    vi.stubEnv("MUSTER_PROJECT", "");
    await runWith(h, projectOpen({ dir, slug: "probe", outcome: "steer launches", reviewTrigger: "weekly", nextAction: "launch", criticalPath: [], space: "w1", ephemeral: true, cadenceMinutes: 15, musterExtension: dir, deskExtension: null }));
    await runWith(h, laneOpen(dir, { slug: "probe", label: "🧪 probe", goal: "test steer" }));
    await runWith(h, projectUpdate(dir, { policy: { roles: { worker: { thinking: "medium" } } } }));
    const result = await runWith(h, agentLaunchForeground(dir, { action: "launch", name: "worker", role: "worker", lane: "probe", label: "🔨 worker", cwd: dir, workType: "scan" }));
    expect(result.row.profile).toMatchObject({ model: haiku, thinking: "low" });
  });
  it("ignores routes from a stale steer and refuses a malformed work type", async () => {
    const stale = JSON.stringify({ ...JSON.parse(routed), validUntil: "2026-09-29T06:00:00Z" });
    expect((await launch(stale, { workType: "bugfix" })).row.profile.model).toBe(sol);
    await expect(launch(routed, { workType: "Bug Fix" })).rejects.toThrow("workType must match");
  });
});

describe("fleet steer pace hold", () => {
  const sonnet = "claude-bridge/claude-sonnet-5-5";
  const haiku = "claude-bridge/claude-haiku-5-5";
  // 15 minutes old: inside the hold's 30-minute freshness (HOLD_FRESH_MS).
  const hot = (extra: object = {}) => JSON.stringify({ ...fresh, at: "2026-09-29T05:45:00Z", workerDefault: "openai-codex/gpt-6.1-sol", claude: { pace: 1.46, dryDays: 3.2 }, codex: { pace: 1.1 },
    routes: { bugfix: { model: sonnet, thinking: "medium" }, scan: { model: haiku, thinking: "low" }, critical: { model: "opus", thinking: "high" } }, ...extra });
  const now = Date.parse("2026-09-29T06:00:00Z");
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(now); });
  afterEach(() => { vi.useRealTimers(); });

  // Ernestine, 2026-10-11: today's steer had claude.dryDays null plus cache, bankedResets and route why; 8dfc0dd called it undecodable and failed open.
  it("decodes a steer with null and additive fields and still holds", async () => {
    const additive = hot({ claude: { pace: 1.46, dryDays: null, cache: { opus: { hitPct: 95.7 } } }, codex: { pace: 1.1, dryDays: 4.7, bankedResets: 3 },
      routes: { bugfix: { model: sonnet, thinking: "medium", review: true, why: "claude cooler" } }, paceDrop: { claude: false, codex: true } });
    await expect(launch(additive, { workType: "bugfix" })).rejects.toThrow(/pool claude at 1\.46× pace \(fleet steer/);
  });
  it("holds a non-critical worker on a hot pool with one line naming pool, pace and days to dry", async () => {
    await expect(launch(hot(), { workType: "bugfix" })).rejects.toThrow("pool claude at 1.46× pace, dry in 3.2 d");
    await expect(launch(hot(), { model: "opus" })).rejects.toThrow("pool claude at 1.46× pace");
  });
  const atHold = () => hot({
    claude: { pace: PACE_HOLD }, codex: { pace: PACE_HOLD },
    routes: { bugfix: { model: sonnet, thinking: "xhigh", review: true } },
  });
  it.each(["follow", undefined] as const)("still holds routed and pinned workers when fleetSteer is %s", async fleetSteer => {
    await expect(launch(atHold(), { fleetSteer, workType: "bugfix" })).rejects.toThrow(`worker launch on ${sonnet} held`);
    await expect(launch(atHold(), { fleetSteer, pin: "opus" })).rejects.toThrow(`worker launch on ${opus} held`);
  });
  it("exempt workers ignore the hot route, its thinking and review, and the hold", async () => {
    const options = { fleetSteer: "exempt", workType: "bugfix" } as const;
    const result = await launch(atHold(), { ...options, roster: "opus" });
    expect(result.row.profile.model).toBe(opus);
    expect(result.row.profile.thinking).toBe("high");
    expect(result.notes.filter(note => /fleet steer|worker model|^review:/.test(note))).toEqual([
      "fleet steer: exempt by project policy",
      `worker model: ${opus} from roster default`,
    ]);
    expect((await launch(atHold(), { ...options, pin: "opus" })).row.profile.model).toBe(opus);
    expect((await launch(atHold(), { ...options, pin: "opus", model: "openai-codex/gpt-6.1-sol" })).row.profile.model).toBe(sol);
  });
  it("lets critical: true through on the work type's own route, and names the flag when it holds", async () => {
    expect((await launch(hot(), { workType: "bugfix", critical: true })).row.profile).toMatchObject({ model: sonnet, thinking: "medium" });
    await expect(launch(hot(), { workType: "bugfix" })).rejects.toThrow("Pass critical: true for critical-path work");
    await expect(launch(hot(), { workType: "bugfix" })).rejects.toThrow("read and cite ~/.local/state/muster/fleet-capacity.md; never estimate");
  });
  it("lets critical work, Haiku and a cool pool through", async () => {
    expect((await launch(hot(), { workType: "critical" })).row.profile.model).toBe(opus);
    expect((await launch(hot(), { workType: "scan" })).row.profile.model).toBe(haiku);
    expect((await launch(hot())).row.profile.model).toBe(sol);
  });
  // Switchboard 3n4tirpd6jfyh: a steer older than 30 minutes still routes but no longer holds.
  it("routes from a 40-minute-old steer but does not hold on it", async () => {
    expect((await launch(hot({ at: "2026-09-29T05:20:00Z" }), { model: "opus" })).row.profile.model).toBe(opus);
  });
  it("passes when the pool's last hour is below the line, and holds when it is not", async () => {
    expect((await launch(hot({ claude: { pace: 1.46, lastHour: 0.7 } }), { model: "opus" })).row.profile.model).toBe(opus);
    await expect(launch(hot({ claude: { pace: 1.46, lastHour: 1.4 } }), { model: "opus" })).rejects.toThrow("pool claude at 1.46× pace");
  });
  // Joel, 2026-12-19: hold on a likely shortage, not on heavy use. cliproxy's reset-aware forecast sends shortageLikely.
  it("follows shortageLikely when the steer carries it, ignoring pace", async () => {
    expect((await launch(hot({ claude: { pace: 2.1, lastHour: 2.4, shortageLikely: false } }), { model: "opus" })).row.profile.model).toBe(opus);
    await expect(launch(hot({ claude: { pace: 0.9, lastHour: 0.8, shortageLikely: true, shortageAt: "2026-09-29T09:00:00Z" } }), { model: "opus" }))
      .rejects.toThrow("pool claude shortage likely by 2026-09-29T09:00:00Z before relief, at 0.90× pace");
    await expect(launch(hot({ claude: { pace: 0.9, shortageLikely: true } }), { model: "opus", critical: true })).resolves.toBeDefined();
  });
  it("falls back to the pace rule when shortageLikely is absent or not a boolean", async () => {
    await expect(launch(hot({ claude: { pace: 1.46, lastHour: 1.4, shortageLikely: "maybe" } }), { model: "opus" })).rejects.toThrow("pool claude at 1.46× pace");
  });
  it("fails open when the steer is stale or missing", async () => {
    expect((await launch(hot({ validUntil: "2026-09-29T05:30:00Z" }), { model: "opus" })).row.profile.model).toBe(opus);
    expect((await launch(undefined, { model: "opus" })).row.profile.model).toBe(opus);
  });
  it("counts cliproxy-routed Codex models in the codex pool", async () => {
    const { steerPool } = await import("./domain.ts");
    expect(steerPool("cliproxy-codex/gpt-6.1-sol")).toBe("codex");
    expect(steerPool("openai-codex/gpt-6.1-sol")).toBe("codex");
    expect(steerPool("claude-bridge/claude-haiku-5-5")).toBe("claude");
  });
  it("never holds a non-worker launch", async () => {
    expect((await launch(hot(), { role: "desk", model: "opus" })).row.profile.model).toBe(opus);
  });
});
