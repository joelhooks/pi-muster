import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { Effect } from "effect";
import { agentClose, agentLaunchForeground, laneOpen, projectOpen, unownedCloneNotes } from "./ops.ts";
import { load, mutate } from "./store.ts";
import { harness, makeRepo, runWith } from "./test-support.ts";

afterEach(() => vi.unstubAllEnvs());

// cliproxy desk, 2026-12-23: agent_close said "closed" for three rows launched with cwd in a clone made outside Muster,
// and nothing about the clones, which had been on pennywise for 12 days.
it("says a folder with no clone on record was left, and stays quiet when another row owns it", async () => {
  vi.stubEnv("MUSTER_PROJECT", "");
  vi.stubEnv("MUSTER_FLEET_COMPUTE", "off");
  const h = harness();
  const dir = makeRepo(join(h.root, "repo"));
  await runWith(h, projectOpen({ dir, slug: "left", outcome: "say what stays", nextAction: "test", reviewTrigger: "weekly", space: "w1", ephemeral: true, cadenceMinutes: null, musterExtension: dir, deskExtension: null }));
  await runWith(h, laneOpen(dir, { slug: "left", label: "left", goal: "say what stays" }));
  const brief = join(h.root, "brief.md");
  writeFileSync(brief, "left\n");
  await runWith(h, agentLaunchForeground(dir, { action: "launch", name: "worker", lane: "left", role: "worker", label: "worker", clone: true, brief }));
  const made = (await runWith(h, load(dir))).agents[0]!;
  const cwd = join(h.root, ".worktrees/repo/by-hand");
  mkdirSync(cwd, { recursive: true });
  await runWith(h, mutate(dir, project => Effect.succeed([{ ...project, agents: project.agents.map(row => ({ ...row, cwd, clone: null })) }, undefined] as const)));

  const result = await runWith(h, agentClose(dir, { name: "worker" }));
  expect(result.cloneError).toBeNull();
  expect(result.notes.filter(note => note.startsWith("folder not removed"))).toEqual([expect.stringContaining(`${cwd} on local`)]);
  expect(existsSync(cwd)).toBe(true);

  const project = await runWith(h, load(dir));
  const judge = project.agents[0]!;
  const owner = { ...made, name: "owner", cwd };
  expect(unownedCloneNotes({ ...project, agents: [judge, owner] }, judge)).toEqual([]);
  expect(unownedCloneNotes({ ...project, agents: [judge, { ...owner, machine: "pennywise" }] }, judge)).toHaveLength(1);
  expect(unownedCloneNotes(project, { ...judge, cwd: dir })).toEqual([]);
}, 120_000);
