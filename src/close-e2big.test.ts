import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { Effect } from "effect";
import { agentClose, agentLaunchForeground, laneOpen, projectOpen } from "./ops.ts";
import { load } from "./store.ts";
import { Proc, makeLiveProc } from "./runtime.ts";
import { forkHarness, harness, makeRepo, runWith } from "./test-support.ts";

let template: ReturnType<typeof harness>;
let templateDir: string;
beforeAll(async () => {
  vi.stubEnv("MUSTER_PROJECT", "");
  vi.stubEnv("MUSTER_FLEET_COMPUTE", "off");
  template = harness();
  templateDir = makeRepo(join(template.root, "repo"));
  await runWith(template, projectOpen({ dir: templateDir, slug: "big", outcome: "close big clones", nextAction: "test", reviewTrigger: "weekly", space: "w1", ephemeral: true, cadenceMinutes: null, musterExtension: "/muster", deskExtension: null }));
  await runWith(template, laneOpen(templateDir, { slug: "big", label: "big", goal: "close big clones" }));
  const brief = join(template.root, "brief.md");
  writeFileSync(brief, "big\n");
  await runWith(template, agentLaunchForeground(templateDir, { action: "launch", name: "worker", lane: "big", role: "worker", label: "worker", clone: true, brief }));
});
afterEach(() => vi.unstubAllEnvs());

// agent-browser, 2026-11-29: agent_close died with "Defect: spawn E2BIG". The clone-dirt comparison passed every
// generated dirty path as ONE argv string (JSON), and a single argv string over 128 KiB (MAX_ARG_STRLEN) cannot exec.
it("closes a clone whose generated dirt is too large for one argv string", async () => {
  vi.stubEnv("MUSTER_PROJECT", "");
  vi.stubEnv("MUSTER_FLEET_COMPUTE", "off");
  const { h, dir } = forkHarness(template, templateDir);
  const row = (await runWith(h, load(dir))).agents[0]!;
  const folder = join(row.cwd, ".brain/dirt");
  mkdirSync(folder, { recursive: true });
  for (let i = 0; i < 3000; i++) writeFileSync(join(folder, `${String(i).padStart(4, "0")}-${"x".repeat(60)}.svx`), "same");
  mkdirSync(join(dir, ".brain/dirt"), { recursive: true });
  for (let i = 0; i < 3000; i++) writeFileSync(join(dir, ".brain/dirt", `${String(i).padStart(4, "0")}-${"x".repeat(60)}.svx`), "same");
  const result = await runWith(h, agentClose(dir, { name: row.name }));
  expect(result.cloneError).toBeNull();
  expect(existsSync(row.cwd)).toBe(false);
}, 120_000);

it("reports a spawn that cannot exec as a typed failure, not a defect", async () => {
  const proc = makeLiveProc();
  const failure = await Effect.runPromise(proc.run("true", ["x".repeat(300_000)], { cwd: "/" }).pipe(Effect.flip));
  expect(failure._tag).toBe("ProcError");
  expect(failure.message).toContain("E2BIG");
  void Proc;
});
