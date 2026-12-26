import { join } from "node:path";
import { Effect } from "effect";
import { expect, it } from "vitest";
import { agentLaunchForeground, failedOnModel, laneOpen, projectOpen } from "./ops.ts";
import { load, mutate } from "./store.ts";
import { harness, makeRepo, runWith } from "./test-support.ts";

it("a relaunch keeps what happened to the failed row", async () => {
  const h = harness();
  const dir = makeRepo(join(h.root, "repo"));
  await runWith(h, projectOpen({ dir, slug: "probe", outcome: "o", reviewTrigger: "r", nextAction: "n", ephemeral: true, createSpace: true }));
  await runWith(h, laneOpen(dir, { slug: "probe", label: "probe", goal: "one packet" }));
  const launch = { action: "launch" as const, name: "first", role: "worker" as const, lane: "probe", label: "first", cwd: dir, slot: "root" as const };
  await runWith(h, agentLaunchForeground(dir, launch));
  await runWith(h, mutate(dir, p => Effect.succeed([{ ...p, agents: p.agents.map(row => ({ ...row, state: "failed" as const, pane: null, events: [...(row.events ?? []), { type: "LAUNCH_FAILED", at: "2026-12-26T00:00:00Z", detail: "x" }] })) }, undefined] as const)));
  await runWith(h, agentLaunchForeground(dir, { ...launch, slot: "split" as const }));
  const row = (await runWith(h, load(dir))).agents[0];
  expect(row?.state).toBe("running");
  expect(row?.events?.map(event => event.type)).toEqual(["SCRATCH_OWNED", "LAUNCH_FAILED"]);
});

it("a relaunch keeps one scratch folder, the same one", async () => {
  const h = harness();
  const dir = makeRepo(join(h.root, "repo"));
  await runWith(h, projectOpen({ dir, slug: "probe", outcome: "o", reviewTrigger: "r", nextAction: "n", ephemeral: true, createSpace: true }));
  await runWith(h, laneOpen(dir, { slug: "probe", label: "probe", goal: "one packet" }));
  const launch = { action: "launch" as const, name: "first", role: "worker" as const, lane: "probe", label: "first", cwd: dir, slot: "root" as const };
  await runWith(h, agentLaunchForeground(dir, launch));
  const before = (await runWith(h, load(dir))).agents[0]?.events?.find(event => event.type === "SCRATCH_OWNED")?.detail;
  await runWith(h, mutate(dir, p => Effect.succeed([{ ...p, agents: p.agents.map(row => ({ ...row, state: "failed" as const, pane: null })) }, undefined] as const)));
  await runWith(h, agentLaunchForeground(dir, { ...launch, slot: "split" as const }));
  const owned = (await runWith(h, load(dir))).agents[0]?.events?.filter(event => event.type === "SCRATCH_OWNED");
  expect(owned?.map(event => event.detail)).toEqual([before]);
});

it("only the latest attempt's model error decides the row", () => {
  const at = "2026-12-26T00:00:00Z";
  const model = { type: "MODEL_ERROR", at, detail: "m" }, failed = { type: "LAUNCH_FAILED", at, detail: "l" }, tools = { type: "TOOLS_MISSING", at, detail: "t" };
  expect(failedOnModel({ state: "failed", delivery: "unproven", events: [model] })).toBe(true);
  // A job or the dead-job pass adds LAUNCH_FAILED after the same attempt's model error.
  expect(failedOnModel({ state: "failed", delivery: "unproven", events: [failed, model, failed] })).toBe(true);
  // A relaunch resets delivery, so an earlier attempt's model error no longer counts.
  expect(failedOnModel({ state: "failed", delivery: "none", events: [model, failed] })).toBe(false);
  expect(failedOnModel({ state: "failed", delivery: "unproven", events: [model, tools] })).toBe(false);
  expect(failedOnModel({ state: "running", delivery: "unproven", events: [model] })).toBe(false);
});
