import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import { firstTurnDetail, piReceiptSuffix, promptWithProof, readPiReceipt, settleLauncher, writeLaunchFile } from "./herdr.ts";
import { decodeMachines } from "./domain.ts";
import { sshProc } from "./remote.ts";
import { liveProc, Proc, type ProcShape } from "./runtime.ts";
import { harness, runWith } from "./test-support.ts";

const user = (text: string) => JSON.stringify({ type: "message", message: { role: "user", content: text } }) + "\n";
const assistant = (extra = {}) => JSON.stringify({ type: "message", message: { role: "assistant", stopReason: "toolUse", content: [], ...extra } }) + "\n";

// Nicodemus's desk, 2026-10-10: an active goal fired continuations into the restart fork, then the bridge's
// refresh notice arrived before the restart prompt, and the proof refused a healthy restart.
describe("restart proof tolerates pre-prompt wakes", () => {
  const goal = JSON.stringify({ type: "custom_message", customType: "pi-codex-goal", content: "<pi_goal_continuation>" }) + "\n";
  const refresh = user("[claude-bridge] A delayed message above (timer, watch or intercom) arrived before the bridge had your current instructions.");
  const busy = JSON.stringify({ type: "message", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "checking goal" }] } }) + "\n";
  it("proves a restart whose prompt follows a goal turn and a bridge refresh", () => {
    expect(firstTurnDetail(goal + busy + refresh + user("Continue as desk") + assistant({ stopReason: "stop" }), "Continue as desk", false, false, true).state).toBe("proven");
  });
  it("still refuses an unknown user message, and stays strict outside restart", () => {
    expect(firstTurnDetail(user("something else") + user("Continue as desk") + assistant(), "Continue as desk", false, false, true).state).toBe("unproven");
    expect(firstTurnDetail(refresh + user("Continue as desk") + assistant(), "Continue as desk").state).toBe("unproven");
    expect(firstTurnDetail(busy + user("Continue as desk") + assistant(), "Continue as desk").state).toBe("unproven");
  });
});

function setup() {
  const h = harness();
  h.sleep = ms => { h.now = new Date(h.now.getTime() + ms); };
  const pane = h.herdr.addPane("w1", "t", h.home);
  h.herdr.handle("agent.start", { pane_id: pane.pane_id, name: "proof", args: ["--session-id", "proof-session"] });
  return { h, pane, file: pane.agent_session!.value };
}

describe("first-turn journal boundary", () => {
  it("accepts tool use and normalized prefix, but only the first assistant", () => {
    expect(firstTurnDetail(user("Do  the\nwork now") + assistant() + assistant({ stopReason: "error" }), "Do the work").state).toBe("proven");
    expect(firstTurnDetail(user("Do the work") + assistant({ errorMessage: "failure" }), "Do the work")).toMatchObject({ state: "unproven", detail: "first assistant error: failure" });
  });
  it.each(["[paste #1 1303 chars]", "[paste #2 +20 lines]", "[paste #3]"])("rejects marker-only user text %s", marker => {
    expect(firstTurnDetail(user(marker) + assistant(), "task")).toMatchObject({ state: "unproven", detail: "user entry is only a paste marker" });
  });
  it("accepts one network attribution line after the exact brief, only for network delivery", () => {
    const brief = "<file name=\"/b.md\">\n# Brief\n</file>";
    const delivered = `${brief}\n\n[Authenticated agent message from boss-20261006T150204, not Joel.]`;
    expect(firstTurnDetail(user(delivered) + assistant(), brief, true, true).state).toBe("proven");
    expect(firstTurnDetail(user(delivered) + assistant(), brief, true, false)).toMatchObject({ state: "unproven", failureKind: "substituted_message" });
    expect(firstTurnDetail(user(`${brief}\nextra\n\n[Authenticated agent message from b, not Joel.]`) + assistant(), brief, true, true)).toMatchObject({ state: "unproven", failureKind: "substituted_message" });
    expect(firstTurnDetail(user(`${delivered}\n\n[Authenticated agent message from c, not Joel.]`) + assistant(), brief, true, true)).toMatchObject({ state: "unproven", failureKind: "substituted_message" });
  });
  it("waits on a partial append instead of treating it as corrupt", () => {
    expect(firstTurnDetail(user("task") + '{"type":"message"', "task").state).toBe("waiting");
    expect(firstTurnDetail(user("task") + 'not json\n', "task").state).toBe("unproven");
  });
  it("does not use a clean old turn to prove a new submission", async () => {
    const { h, pane, file } = setup();
    appendFileSync(file, user("task") + assistant());
    h.herdr.firstTurn = "missing";
    let firstTurnWaits = 0;
    // The next assistant arrives on the wait event, not after a real or simulated deadline.
    // If the old clean assistant were reused, this wait would never happen.
    h.sleep = () => {
      firstTurnWaits++;
      appendFileSync(file, assistant({ stopReason: "error", errorMessage: "new turn failed" }));
    };
    const result = await runWith(h, promptWithProof(pane.pane_id, "task"));
    expect(firstTurnWaits).toBe(1);
    expect(result).toMatchObject({ state: "unproven", detail: "first assistant error: new turn failed" });
  });
  it.each(["completed", "late"])("settles a %s atomic Pi receipt without racing its writer", async order => {
    const { h } = setup();
    const dir = join(h.home, ".pi/agent");
    const nonce = randomUUID();
    const receipt = join(dir, `m-${nonce}.pi`);
    const bin = join(h.root, "bin");
    const entered = join(h.root, "version-started"), release = join(h.root, "release-version");
    mkdirSync(bin);
    const pi = join(bin, "pi");
    writeFileSync(pi, `#!${process.execPath}\nconst fs=require('node:fs');fs.writeFileSync(${JSON.stringify(entered)},''); const t=setInterval(()=>{if(fs.existsSync(${JSON.stringify(release)})){clearInterval(t);console.log('1.0.3')}},10);setTimeout(()=>process.exit(),3500).unref();\n`);
    chmodSync(pi, 0o700);
    const launcher = await runWith(h, writeLaunchFile(dir, `true${piReceiptSuffix(nonce)}\nexec true\n`));
    execFileSync("sh", [launcher.path], { env: { ...process.env, HOME: h.home, PATH: `${bin}:${process.env.PATH}` } });
    try {
      await vi.waitFor(() => expect(existsSync(entered)).toBe(true));
      expect(existsSync(receipt)).toBe(false);
      expect(await runWith(h, readPiReceipt(h.home, nonce))).toContain("pi version: unknown");
      expect(readdirSync(dir).some(file => file.startsWith(`m-${nonce}.pi.`))).toBe(true);
      if (order === "completed") {
        writeFileSync(release, "");
        await vi.waitFor(() => expect(existsSync(receipt)).toBe(true));
        expect(await runWith(h, settleLauncher(launcher, h.home, nonce))).toBe(`Pi binary: ${pi}; pi version: 1.0.3`);
      } else {
        expect(await runWith(h, settleLauncher(launcher, h.home, nonce))).toContain("pi version: unknown");
        expect(readdirSync(dir).some(file => file.startsWith(`m-${nonce}.pi.`))).toBe(true);
      }
    } finally { writeFileSync(release, ""); }
    await vi.waitFor(() => expect(readdirSync(dir).filter(file => file.startsWith("m-"))).toEqual([]));
  });
  // rubicon-fitness, fleet #431: a 395 KB review brief sent with a prompt was one argv string, and Linux caps those at 128 KiB.
  it("writes a launch file far bigger than one argv string allows", async () => {
    const h = harness();
    const text = "a line of the diff ✓\n".repeat(20_000);
    const file = await runWith(h, writeLaunchFile(join(h.root, "large"), text, "prompt.txt"));
    expect(readFileSync(file.path, "utf8")).toBe(text);
  });
  it("reads the remote session and writes a verified private remote prompt through SSH", async () => {
    const { h, pane } = setup();
    const calls: string[] = [];
    const runner: ProcShape = { run: (_command, args, options) => {
      const script = args.at(-1)!;
      calls.push(script);
      return liveProc.run("sh", ["-c", script], options);
    } };
    const machine = decodeMachines({ remote: { herdr: "remote", ssh: "remote", paths: {}, musterExtension: "/muster", workerWorktree: "/worker", env: {}, wrap: [] } }).remote!;
    const remoteProc = sshProc("remote", machine, runner, h.home);
    const prompt = "complete work ".repeat(300);
    const result = await runWith(h, promptWithProof(pane.pane_id, prompt).pipe(Effect.provideService(Proc, remoteProc)));
    expect(result.state).toBe("proven");
    expect(calls.length).toBeGreaterThanOrEqual(3);
    expect(calls.some(script => script.includes("writeFileSync"))).toBe(true);
    const file = /Read the complete work prompt at (.+)\. Do the work/.exec(h.herdr.typedPrompts[0]!)![1]!;
    expect(readFileSync(file, "utf8")).toBe(prompt);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });
  it.each([true, false])("only retires a proven pointer if its read was complete (%s)", async complete => {
    const { h, pane, file } = setup();
    const prompt = "Read the whole brief\n" + "work ".repeat(500);
    h.herdr.firstTurn = "missing";
    let pointer: string | undefined;
    const handle = h.herdr.handle.bind(h.herdr);
    vi.spyOn(h.herdr, "handle").mockImplementation((method, params) => {
      const result = handle(method, params);
      if (method === "agent.prompt") {
        pointer = /Read the complete work prompt at (.+)\. Do the work/.exec(String(params.text))![1]!;
        expect(readFileSync(pointer, "utf8")).toBe(prompt);
        appendFileSync(file, assistant({ content: [{ type: "toolCall", id: "read-1", name: "read", arguments: { path: pointer } }] }) +
          JSON.stringify({ type: "message", message: { role: "toolResult", toolName: "read", toolCallId: "read-1", isError: false, content: [{ type: "text", text: complete ? prompt : "Read the whole brief\n[truncated]" }] } }) + "\n");
      }
      return result;
    });
    expect(await runWith(h, promptWithProof(pane.pane_id, prompt))).toMatchObject({ state: "proven" });
    expect(pointer).toBeDefined();
    expect(existsSync(pointer!)).toBe(!complete);
  });
  it("keeps the short file pointer in the repair when readiness never arrives", async () => {
    const { h, pane } = setup();
    h.herdr.promptNotReady = 100;
    const result = await runWith(h, promptWithProof(pane.pane_id, "work ".repeat(500)));
    expect(result).toMatchObject({ state: "unproven", repairPrompt: expect.stringMatching(/^Read the complete work prompt at /) });
    expect(h.herdr.typedPrompts).toEqual([]);
  });
  it("returns unproven without typing if remote prompt copy fails", async () => {
    const { h, pane } = setup();
    const base = h.proc;
    h.proc = { run: (command, args, options) => args.some(arg => arg.includes("writeFileSync")) ? Effect.succeed({ code: 1, stdout: "", stderr: "copy failed" }) : base.run(command, args, options) };
    expect(await runWith(h, promptWithProof(pane.pane_id, "work ".repeat(500)))).toMatchObject({ state: "unproven", detail: "long work prompt file could not be copied and verified; no text typed" });
    expect(h.herdr.typedPrompts).toEqual([]);
  });
});
