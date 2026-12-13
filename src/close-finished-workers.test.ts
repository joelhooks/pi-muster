import { appendFileSync, existsSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { FINISHED_WORKER_IDLE_MS, agentLaunchForeground, finishedWorkerHold, refusalCause, sweepSkipAlarm, laneOpen, packetLand, packetReport, packetVerify, projectOpen, projectStatus } from "./ops.ts";
import { load, mutate } from "./store.ts";
import { forkHarness, harness, makeRepo, runWith, sh } from "./test-support.ts";

// Sloat memory sweep, 2026-12-13: finished workers piled up because nothing closed them.
let template: ReturnType<typeof harness>;
let templateDir: string;
beforeAll(async () => {
  vi.stubEnv("MUSTER_PROJECT", "");
  vi.stubEnv("MUSTER_FLEET_COMPUTE", "off");
  template = harness();
  templateDir = makeRepo(join(template.root, "repo"));
  await runWith(template, projectOpen({ dir: templateDir, slug: "sweep", outcome: "close finished workers", nextAction: "test", reviewTrigger: "weekly", space: "w1", ephemeral: true, cadenceMinutes: null, musterExtension: templateDir, deskExtension: null }));
  await runWith(template, laneOpen(templateDir, { slug: "sweep", label: "🧹 sweep", goal: "close finished workers" }));
  await runWith(template, agentLaunchForeground(templateDir, { action: "launch", name: "worker", lane: "sweep", role: "worker", label: "🧹 worker", clone: true, prompt: "work" }));
});
afterEach(() => vi.unstubAllEnvs());

async function fixture({ land = true } = {}) {
  vi.stubEnv("MUSTER_PROJECT", "");
  vi.stubEnv("MUSTER_FLEET_COMPUTE", "off");
  const { h, dir } = forkHarness(template, templateDir);
  const row = (await runWith(h, load(dir))).agents[0]!;
  const commit = (path: string, file: string, text: string) => {
    writeFileSync(join(path, file), text);
    sh(path, "add", file); sh(path, "commit", "-q", "-m", text);
    return sh(path, "rev-parse", "HEAD").trim();
  };
  const report = async () => {
    const id = commit(row.cwd, `work-${Math.random().toString(36).slice(2)}.txt`, "work");
    await runWith(h, packetReport({ dir, agent: row.name, owner: h.sessionId, cwd: row.cwd, commit: id, summary: "work", checks: [] }));
    await runWith(h, packetVerify(dir, id));
    return id;
  };
  const landIt = async (id: string) => {
    sh(dir, "fetch", "-q", row.cwd, id); sh(dir, "merge", "-q", "--ff-only", "FETCH_HEAD");
    return runWith(h, packetLand(dir, { id, outcome: "committed", landedAs: sh(dir, "rev-parse", "HEAD").trim() }));
  };
  let landed: Awaited<ReturnType<typeof landIt>> | null = null;
  if (land) landed = await landIt(await report());
  const idle = (ms = FINISHED_WORKER_IDLE_MS + 60_000) => {
    const file = row.sessionFile!;
    const at = new Date(h.now.getTime() - ms);
    utimesSync(file, at, at);
  };
  const status = (act = true) => runWith(h, projectStatus(dir, { act }));
  const current = async () => (await runWith(h, load(dir))).agents.find(agent => agent.name === row.name)!;
  const text = (result: Awaited<ReturnType<typeof status>>) => [result.board, ...result.notes].join("\n");
  return { h, dir, row, commit, report, landIt, landed, idle, status, current, text };
}

describe("owner pass closes finished workers", () => {
  it("closes a landed, idle, owned worker on an act pass and keeps its restore", async () => {
    const f = await fixture();
    expect(existsSync(f.row.sessionFile!)).toBe(true);
    f.idle();
    expect((await f.current()).state).toBe("landed");
    const preview = await f.status(false);
    expect((await f.current()).state).toBe("landed");
    expect(f.text(preview)).not.toContain("closed finished worker");
    const result = await f.status();
    const row = await f.current();
    expect(row.state).toBe("closed");
    expect(row.restore?.argv.length).toBeGreaterThan(0);
    expect(existsSync(f.row.sessionFile!)).toBe(true);
    expect(existsSync(f.row.cwd)).toBe(false);
    expect(f.text(result)).toContain("closed finished worker worker");
    expect(f.h.herdr.panes.has(f.row.pane!.paneId)).toBe(false);
  });

  it("names the next step on packet_land when the worker has no other open packet", async () => {
    const f = await fixture();
    expect(f.landed!.notes.join("\n")).toContain(`Next: agent_close worker when it has no more work; the owner pass closes it after 30m idle.`);
  });

  it("leaves a worker whose journal was active under the limit", async () => {
    const f = await fixture();
    f.idle(FINISHED_WORKER_IDLE_MS - 60_000);
    await f.status();
    expect((await f.current()).state).toBe("landed");
  });

  it("leaves a worker with an open packet, and packet_land says nothing about closing", async () => {
    const f = await fixture({ land: false });
    const first = await f.report();
    await f.report();
    const landed = await f.landIt(first);
    expect(landed.notes.join("\n")).not.toContain("Next: agent_close");
    f.idle();
    await f.status();
    expect((await f.current()).state).not.toBe("closed");
  });

  it("leaves a worker whose pane is working", async () => {
    const f = await fixture();
    f.idle();
    f.h.herdr.panes.get(f.row.pane!.paneId)!.agent_status = "working";
    await f.status();
    expect((await f.current()).state).toBe("landed");
  });

  it("leaves someone else's row", async () => {
    const f = await fixture();
    f.idle();
    await runWith(f.h, mutate(f.dir, project => Effect.succeed([{ ...project, agents: project.agents.map(row => ({ ...row, owner: "other-session" })) }, undefined] as const)));
    await f.status();
    expect((await f.current()).state).toBe("landed");
  });

  it("leaves a non-worker", async () => {
    const f = await fixture();
    f.idle();
    await runWith(f.h, mutate(f.dir, project => Effect.succeed([{ ...project, agents: project.agents.map(row => ({ ...row, role: "judge" as const })) }, undefined] as const)));
    await f.status();
    expect((await f.current()).state).toBe("landed");
  });

  it("leaves a worker in a pane Muster did not open, with one alarm", async () => {
    const f = await fixture();
    f.idle();
    await runWith(f.h, mutate(f.dir, project => Effect.succeed([{ ...project, agents: project.agents.map(row => ({ ...row, pane: row.pane && { ...row.pane, openedByMuster: false } })) }, undefined] as const)));
    const first = await f.status();
    expect((await f.current()).state).toBe("landed");
    expect(f.h.herdr.panes.has(f.row.pane!.paneId)).toBe(true);
    expect(f.text(first)).toContain("auto-close refused: worker is a finished worker but stays open: its pane was not opened by Muster");
    f.idle();
    expect(f.text(await f.status())).not.toContain("auto-close refused");
  });

  // A landed worker running a long gate for its next packet: Herdr keeps the pane working, and the journal shows the call.
  it("leaves a worker whose journal has a tool call with no result, even when the pane reads idle", async () => {
    const f = await fixture();
    appendFileSync(f.row.sessionFile!, JSON.stringify({ type: "message", id: "m-gate", parentId: null, timestamp: "2026-09-29T05:00:00.000Z",
      message: { role: "assistant", content: [{ type: "toolCall", id: "call-gate", name: "bash", arguments: { command: "muster-heavy gate" } }], stopReason: "toolUse" } }) + "\n");
    f.idle();
    const first = await f.status();
    expect((await f.current()).state).toBe("landed");
    expect(f.text(first)).toContain("tool call with no result");
    appendFileSync(f.row.sessionFile!, JSON.stringify({ type: "message", id: "m-result", parentId: "m-gate", timestamp: "2026-09-29T05:01:00.000Z",
      message: { role: "toolResult", toolCallId: "call-gate", content: [{ type: "text", text: "ok" }] } }) + "\n");
    f.idle();
    await f.status();
    expect((await f.current()).state).toBe("closed");
  });

  it("leaves a worker with an armed pi-until watch, with one alarm", async () => {
    const f = await fixture();
    appendFileSync(f.row.sessionFile!, JSON.stringify({ type: "custom", customType: "pi-until-started", id: "e-w1", parentId: null, timestamp: "2026-09-29T05:00:00.000Z",
      data: { receipt: { id: "w1", label: "release window", kind: "until", intervalMs: 30_000, expiresAt: "2099-01-01T00:00:00.000Z" }, snapshot: { quickRef: "r" } } }) + "\n");
    f.idle();
    const first = await f.status();
    expect((await f.current()).state).toBe("landed");
    expect(f.h.herdr.panes.has(f.row.pane!.paneId)).toBe(true);
    expect(f.text(first)).toContain("auto-close refused: worker is a finished worker but stays open: agent_close refused: worker has 1 pi-until watch(es) armed");
    f.idle();
    expect(f.text(await f.status())).not.toContain("auto-close refused");
  });

  it("refuses a clone without harvest proof with one alarm, not one every pass", async () => {
    const f = await fixture();
    f.commit(f.row.cwd, "unlanded.txt", "not landed");
    f.idle();
    const first = await f.status();
    expect((await f.current()).state).toBe("landed");
    expect(existsSync(f.row.cwd)).toBe(true);
    expect(f.h.herdr.panes.has(f.row.pane!.paneId)).toBe(true);
    const alarm = f.text(first).split("\n").filter(line => line.startsWith("auto-close refused: worker"));
    expect(alarm.length).toBeGreaterThan(0);
    expect(alarm[0]).toContain("no harvest proof");
    expect(alarm[0]).toContain("agent_close name:worker");
    // A new HEAD with the same cause does not alarm again.
    f.commit(f.row.cwd, "unlanded-2.txt", "still not landed");
    f.idle();
    const second = await f.status();
    expect(f.text(second)).not.toContain("auto-close refused");
    expect((await f.current()).state).toBe("landed");
  });
});

describe("alarm dedupe", () => {
  it("says a pass-wide skip once until the pass succeeds or the cause changes", () => {
    const dir = `/sweep-${Math.random()}`;
    expect(sweepSkipAlarm(dir, "launch sidecar: bad json at 12")).toContain("auto-close of finished workers skipped");
    expect(sweepSkipAlarm(dir, "launch sidecar: bad json at 40")).toBeNull();
    expect(sweepSkipAlarm(dir, "catalog locked")).toContain("catalog locked");
    expect(sweepSkipAlarm(dir, null)).toBeNull();
    expect(sweepSkipAlarm(dir, "catalog locked")).toContain("catalog locked");
  });
  it("compares refusal causes without commit ids and counts", () => {
    expect(refusalCause("unreachable: /c; HEAD 0123456789abcdef0123456789abcdef01234567")).toBe(refusalCause("unreachable: /c; HEAD fedcba9876543210fedcba9876543210fedcba98"));
    expect(refusalCause("dirty: /c")).not.toBe(refusalCause("unreachable: /c"));
  });
});

describe("finishedWorkerHold", () => {
  it("names why each row is held", async () => {
    const f = await fixture();
    const project = await runWith(f.h, load(f.dir));
    const row = project.agents[0]!;
    const now = f.h.now.getTime();
    const old = now - FINISHED_WORKER_IDLE_MS;
    const idle = { agent_status: "idle" };
    expect(finishedWorkerHold(project, row, row.owner, idle, old, now, false)).toBeNull();
    expect(finishedWorkerHold(project, row, row.owner, { agent_status: "done" }, old, now, false)).toBeNull();
    expect(finishedWorkerHold(project, { ...row, role: "desk" }, row.owner, idle, old, now, false)).toBe("not a worker");
    expect(finishedWorkerHold(project, row, "someone-else", idle, old, now, false)).toBe("owned by another session");
    expect(finishedWorkerHold(project, { ...row, state: "running" }, row.owner, idle, old, now, false)).toBe("state running");
    expect(finishedWorkerHold({ ...project, packets: project.packets.map(packet => ({ ...packet, state: "verified" as const })) }, row, row.owner, idle, old, now, false)).toBe("open packet");
    expect(finishedWorkerHold({ ...project, packets: [] }, row, row.owner, idle, old, now, false)).toBe("no packet");
    expect(finishedWorkerHold(project, row, row.owner, idle, old, now, true)).toBe("launch in flight");
    expect(finishedWorkerHold(project, row, row.owner, { agent_status: "working" }, old, now, false)).toBe("pane working");
    expect(finishedWorkerHold(project, row, row.owner, undefined, old, now, false)).toBe("pane missing");
    expect(finishedWorkerHold(project, row, row.owner, idle, old + 1, now, false)).toBe("journal active");
    expect(finishedWorkerHold(project, row, row.owner, idle, null, now, false)).toBe("no journal");
  });
});
