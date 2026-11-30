import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { agentClose, agentLaunchForeground as agentLaunch, laneOpen, projectOpen } from "./ops.ts";
import { load, mutate } from "./store.ts";
import { harness, makeRepo, runWith } from "./test-support.ts";

beforeEach(() => { vi.stubEnv("MUSTER_FLEET_COMPUTE", "off"); vi.stubEnv("MUSTER_MACHINE", ""); });
afterEach(() => vi.unstubAllEnvs());

async function setup() {
  const h = harness();
  const dir = makeRepo(join(h.root, "source"));
  await runWith(h, projectOpen({ dir, slug: "local", outcome: "launch evidence", reviewTrigger: "weekly", nextAction: "launch",
    space: "w1", sidebar: false, ephemeral: true, musterExtension: dir, deskExtension: null }));
  await runWith(h, laneOpen(dir, { slug: "work", label: "work", goal: "evidence" }));
  const launch = { action: "launch", name: "worker", role: "worker", lane: "work", label: "worker", cwd: dir, noSkills: true } as const;
  const sent = vi.spyOn(h.herdr, "handle");
  return { h, dir, launch, sent };
}

it.each(["row cwd", "project dir", "project musterExtension", "project deskExtension", "profile extensions", "profile appendSystemPrompt", "policy.roles.worker.appendSystemPrompt"])("refuses a missing %s before pane input", async field => {
  const { h, dir, launch, sent } = await setup();
  const missing = join(h.root, "other-host-path");
  const projectPatch = field === "project dir" ? { dir: missing } : field === "project musterExtension" ? { musterExtension: missing }
    : field === "project deskExtension" ? { deskExtension: missing } : field === "policy.roles.worker.appendSystemPrompt" ? { policy: { roles: { worker: { appendSystemPrompt: [missing] } } } } : {};
  await runWith(h, mutate(dir, project => Effect.succeed([{ ...project, ...projectPatch }, undefined] as const)));
  const request = { ...launch, ...(field === "row cwd" ? { cwd: missing } : field === "project deskExtension" ? { role: "desk" as const }
    : field === "profile extensions" ? { extensions: [missing] } : field === "profile appendSystemPrompt" ? { appendSystemPrompt: [missing] } : {}) };
  const result = await runWith(h, agentLaunch(dir, request).pipe(Effect.result));
  expect(result).toMatchObject({ failure: { _tag: "InputError", message: expect.stringContaining(`${field} ${missing} does not exist on this host`) } });
  expect(sent.mock.calls.some(([method]) => method === "pane.send_input")).toBe(false);
});

it.each(["fork", "restore", "restart"] as const)("%s refuses a missing inherited extension without typing", async action => {
  const { h, dir, launch, sent } = await setup();
  const extension = join(dir, "extension.ts");
  writeFileSync(extension, "");
  const old = await runWith(h, agentLaunch(dir, { ...launch, extensions: [extension] }));
  if (action === "restore") await runWith(h, agentClose(dir, { name: old.row.name }));
  unlinkSync(extension);
  sent.mockClear();
  const result = await runWith(h, agentLaunch(dir, action === "fork" ? { action, name: "child", from: old.row.name } : { action, name: old.row.name }).pipe(Effect.result));
  expect(result).toMatchObject({ failure: { _tag: "InputError", message: expect.stringContaining(`profile extensions ${extension} does not exist on this host`) } });
  expect(sent.mock.calls.some(([method]) => method === "pane.send_input")).toBe(false);
});

it.each(["launch", "restart"] as const)("%s reports bounded stderr even after the pane exits, without leaking profile env", async action => {
  const { h, dir, launch } = await setup();
  const old = action === "restart" ? (await runWith(h, agentLaunch(dir, launch))).row : null;
  const bin = join(h.root, "bin");
  mkdirSync(bin);
  const pi = join(bin, "pi");
  writeFileSync(pi, `#!/bin/sh\nif [ "$1" = --version ]; then echo 1.0.3; exit; fi\nprintf '%s\\n' 'old evidence' '1' '2' '3' '4' '5' '6' '7' '8' '9' '10' '11' >&2\nprintf '\\033[31mError: broken extension %s\\033[0m\\n' "$PRIVATE_LAUNCH_VALUE" >&2\nexit 1\n`);
  chmodSync(pi, 0o700);
  h.herdr.autoLaunch = false;
  h.herdr.paneTail = "(pane unreadable)";
  const original = h.herdr.handle.bind(h.herdr);
  h.herdr.handle = (method, params) => {
    const result = original(method, params);
    if (method === "pane.send_input" && String(params.text).startsWith("exec sh ")) {
      try { execFileSync("sh", ["-c", String(params.text)], { stdio: "pipe" }); } catch { /* Pi exits */ }
      h.herdr.panes.delete(String(params.pane_id));
    }
    return result;
  };
  const env = { HOME: h.home, PATH: `${bin}:${process.env.PATH}`, PRIVATE_LAUNCH_VALUE: "private-launch-value" };
  const result = await runWith(h, agentLaunch(dir, action === "restart" ? { action, name: launch.name, env } : { ...launch, env }).pipe(Effect.result));
  if (result._tag !== "Failure") throw new Error("expected launch failure");
  expect(result.failure.message).toContain(old ? "old agent untouched" : "no Pi session appeared");
  expect(result.failure.message).toContain("stderr tail (UNTRUSTED):\n");
  expect(result.failure.message).toContain("Error: broken extension");
  expect(result.failure.message).not.toMatch(/old evidence|private-launch-value/u);
  expect(result.failure.message).not.toContain("\u001b");
  const agentDir = join(h.home, ".pi/agent");
  const logs = readdirSync(agentDir).filter(file => file.endsWith(".stderr.log"));
  expect(logs).toHaveLength(old ? 2 : 1);
  for (const file of logs) expect(statSync(join(agentDir, file)).mode & 0o777).toBe(0o600);
  const saved = (await runWith(h, load(dir))).agents[0];
  if (old) {
    expect(saved?.sessionId).toBe(old.sessionId);
    expect(h.herdr.panes.has(old.pane!.paneId)).toBe(true);
  } else expect(saved?.state).toBe("failed");
});
