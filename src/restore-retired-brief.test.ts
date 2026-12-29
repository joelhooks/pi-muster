import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { agentClose, agentLaunchForeground as agentLaunch, laneOpen, projectOpen } from "./ops.ts";
import { liveProc } from "./runtime.ts";
import { harness, makeRepo, runWith } from "./test-support.ts";

const table = `provider model context max-out thinking images
openai-codex gpt-6.1-sol 272K 128K yes yes
`;
beforeEach(() => {
  vi.stubEnv("MUSTER_FLEET_COMPUTE", "off");
  const run = liveProc.run;
  vi.spyOn(liveProc, "run").mockImplementation((command, args, options) => command === "pi" ? Effect.succeed({ code: 0, stdout: table, stderr: "" }) : run(command, args, options));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

// tailscale/desk, 2026-12-18: the desk archived its BRIEF.md, then a restore with a wake prompt refused on it.
it("restore with a prompt survives a brief retired since launch", async () => {
  const h = harness(); h.proc = liveProc;
  const dir = makeRepo(join(h.root, "repo"));
  await runWith(h, projectOpen({ dir, slug: "probe", outcome: "restore", reviewTrigger: "weekly", nextAction: "test", space: "w1", ephemeral: true }));
  await runWith(h, laneOpen(dir, { slug: "probe", label: "probe", goal: "test" }));
  const brief = join(dir, "BRIEF.md");
  writeFileSync(brief, "do the work\n");
  await runWith(h, agentLaunch(dir, { action: "launch", name: "worker", role: "worker", lane: "probe", label: "worker", cwd: dir, model: "openai-codex/gpt-6.1-sol", thinking: "high", brief }));
  await runWith(h, agentClose(dir, { name: "worker" }));
  rmSync(brief);
  const restored = await runWith(h, agentLaunch(dir, { action: "restore", name: "worker", prompt: "mail is waiting; read your inbox" }));
  expect(restored.row.state).not.toBe("closed");
  expect(restored.argv.join(" ")).not.toContain("BRIEF.md");
});
