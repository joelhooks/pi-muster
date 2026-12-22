import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { Effect } from "effect";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agentClose, agentLaunchForeground as agentLaunch, laneOpen, projectOpen } from "./ops.ts";
import { PI_ATTEMPT_SCRIPT } from "./pane-crash.ts";
import { harness, makeRepo, runWith } from "./test-support.ts";

async function setup() {
  const h = harness();
  h.sleep = ms => { h.now = new Date(h.now.getTime() + ms); };
  const dir = makeRepo(join(h.root, "repo"));
  await runWith(h, projectOpen({ dir, slug: "proof", outcome: "prove launch", reviewTrigger: "weekly", nextAction: "launch", criticalPath: ["proof"], space: "w1", ephemeral: true, musterExtension: dir, deskExtension: null }));
  await runWith(h, laneOpen(dir, { slug: "proof", label: "📬 proof", goal: "deliver prompt" }));
  const launch = (prompt = "do the work") => runWith(h, agentLaunch(dir, { action: "launch", name: "proof", role: "worker", lane: "proof", cwd: dir, label: "📬 proof", prompt }));
  return { h, dir, launch };
}

describe("launch first-turn proof", () => {
  it.each([
    ["error", "broken model route"],
    ["paste", "paste marker"],
    ["mismatch", "does not match"],
    ["missing", "no first turn within 90 s"],
  ] as const)("does not prove %s", async (mode, detail) => {
    const { h, launch } = await setup();
    h.herdr.firstTurn = mode;
    h.herdr.promptWorking = false; // Herdr reports the pane idle, so 90 s is the limit.
    const result = await launch();
    expect(result.row.delivery).toBe("unproven");
    expect(result.proof).toMatchObject({ state: "unproven", detail: expect.stringContaining(detail) });
    expect(result.row.events?.at(-1)).toMatchObject({ type: "FIRST_TURN", detail: expect.stringContaining(detail) });
    expect("repair" in result && result.repair).toMatchObject({ tool: "herdr_agent", args: { action: "prompt" } });
    expect(h.herdr.typedPrompts).toHaveLength(0);
    expect(h.herdr.initialPrompts).toHaveLength(1);
  });

  // Fleet #351: a judge on a long brief was still on its first reply at 90 s, and the launch mail told its owner to repair it.
  it("waits past 90 s for a first reply while the new pane is working", async () => {
    const { h, launch } = await setup();
    h.herdr.firstTurn = "missing";
    h.herdr.promptWorking = true;
    let prompted: number | null = null;
    let replied = false;
    h.sleep = ms => {
      h.now = new Date(h.now.getTime() + Math.max(ms, 20_000));
      if (!h.herdr.initialPrompts.length || replied) return;
      prompted ??= h.now.getTime();
      const file = [...h.herdr.panes.values()].map(pane => pane.agent_session?.value).find(value => value?.endsWith(".jsonl"));
      if (!file || h.now.getTime() - prompted < 200_000) return;
      replied = true;
      appendFileSync(file, `${JSON.stringify({ type: "message", message: { role: "assistant", content: [], stopReason: "stop" } })}\n`);
    };
    const result = await launch();
    expect(replied).toBe(true);
    expect(result.row.delivery).toBe("proven");
    expect(result.notes.join("\n")).not.toContain("delivery: unproven");
  });

  it("proves a clean first turn and includes the binary receipt", async () => {
    const { launch } = await setup();
    const result = await launch();
    expect(result.row.delivery).toBe("proven");
    expect(result.notes.join("\n")).toContain("Pi binary:");
  });

  it("delivers long text intact via a private @file in the start argv", async () => {
    const { h, dir, launch } = await setup();
    const agentDir = join(h.home, ".pi/agent");
    const prompt = "Read this complete task.\n" + "work ".repeat(1000);
    const result = await launch(prompt);
    expect(result.row.delivery).toBe("proven");
    expect(h.herdr.typedPrompts).toEqual([]);
    expect(h.herdr.initialPrompts[0]).toContain(prompt);
    const path = result.argv.at(-1)?.slice(1);
    expect(path).toBeDefined();
    expect(existsSync(path!)).toBe(false);
    const attemptFiles = () => readdirSync(agentDir).filter(file => file.startsWith("m-"));
    expect(attemptFiles()).toEqual([expect.stringMatching(/\.stderr\.log$/)]);
    await runWith(h, agentClose(dir, { name: "proof" }));
    expect(attemptFiles()).toEqual([]);
  });

  it("keeps even a closed attempt's stderr while its Pi is live, and leaves unrelated files alone", async () => {
    const { h, dir, launch } = await setup();
    await launch();
    const agentDir = join(h.home, ".pi/agent");
    const stderr = join(agentDir, readdirSync(agentDir).find(file => file.endsWith(".stderr.log"))!);
    const unrelated = join(agentDir, "m-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa.stderr.log");
    writeFileSync(unrelated, "not this attempt", { mode: 0o600 });
    const runner = h.proc;
    let verdict = "live";
    h.proc = { run: (command, args, options) => args[1] === PI_ATTEMPT_SCRIPT
      ? Effect.succeed({ code: 0, stdout: JSON.stringify(verdict), stderr: "" }) : runner.run(command, args, options) };
    await runWith(h, agentClose(dir, { name: "proof" }));
    expect(existsSync(stderr)).toBe(true);
    verdict = "absent";
    await runWith(h, agentClose(dir, { name: "proof" }));
    expect(existsSync(stderr)).toBe(false);
    expect(readFileSync(unrelated, "utf8")).toBe("not this attempt");
  });

  it("keeps an unproven attempt's exact prompt for repair", async () => {
    const { h, launch } = await setup();
    h.herdr.firstTurn = "error";
    const prompt = "Read this complete task.\n" + "work ".repeat(1000);
    const result = await launch(prompt);
    const path = result.argv.at(-1)!.slice(1);
    expect(result.proof).toMatchObject({ state: "unproven", repairPrompt: expect.stringContaining(path) });
    expect(readFileSync(path, "utf8")).toBe(prompt);
    expect(readdirSync(join(h.home, ".pi/agent")).filter(file => file.startsWith("m-"))).toHaveLength(4);
  });
});
