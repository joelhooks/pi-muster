import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import { commsDoctor, doctorReport, ratkingStateProbe, ratkingStatus } from "./comms-doctor.ts";
import { harness, makeRepo, runWith } from "./test-support.ts";
import { projectOpen } from "./ops.ts";
import { mutate } from "./store.ts";
import * as remote from "./remote.ts";

const json = (path: string, value: unknown) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, JSON.stringify(value), { mode: 0o600 }); };
describe("pi-ratking doctor", () => {
  it("reports canonical claims, directory DID and cursor from custom configured state, never legacy fences", () => {
    const h = harness(); const state = join(h.home, "rk-state"); const config = join(h.home, "pi.json");
    json(config, { state }); json(join(state, "claims.json"), { "pilot/worker": { pid: process.pid, session: "worker-session" } });
    json(join(state, "directory.json"), { "pilot/worker": { did: "did:web:worker.example.invalid" } });
    json(join(state, "cursors/pilot.worker.json"), { afterSeq: 17 });
    const probe = ratkingStateProbe(h.home, "pilot/worker", config);
    expect(doctorReport("pilot/worker", "worker-session", "local", probe)).toMatchObject({ mismatch: false, did: "did:web:worker.example.invalid", claim: { afterSeq: 17, alive: true } });
  });
  it.each(["wrong-session", "dead-pid", "missing"])("flags %s and recommends restart without minting or pushing", mode => {
    const h = harness(); const state = join(h.home, ".local/state/rat-king/pi");
    if (mode !== "missing") json(join(state, "claims.json"), { "pilot/worker": { pid: mode === "dead-pid" ? 2147483647 : process.pid, session: mode === "wrong-session" ? "someone-else" : "worker-session" } });
    const report = doctorReport("pilot/worker", "worker-session", "local", ratkingStateProbe(h.home, "pilot/worker"));
    expect(report.mismatch).toBe(true); expect(report.verdict).toContain("restart");
    expect(report).not.toHaveProperty("fixes");
  });
  it("calls an env-given name with a cursor but no claim unknown, not mismatch", () => {
    const h = harness(); const state = join(h.home, ".local/state/rat-king/pi");
    json(join(state, "cursors/pilot.worker.json"), { afterSeq: 4 });
    const report = doctorReport("pilot/worker", "worker-session", "local", ratkingStateProbe(h.home, "pilot/worker"));
    expect(report).toMatchObject({ mismatch: false, claim: { session: null, afterSeq: 4 } });
    expect(report.verdict).toMatch(/^unknown:/);
  });
  // Bravestarr, 2026-10-12: ship-c (remote, env-given name) showed "claim: none · alive: false" while its reader was consuming.
  it.each([[60, false, "reader holds the name: lease generation 2, last poll 60s ago"], [600, true, "stale: the reader's last poll was 600s ago"]] as const)(
    "reads an env-given name's lease file as the reader heartbeat (%ss old)", (age, flagged, verdict) => {
    const h = harness(); const state = join(h.home, ".local/state/rat-king/pi");
    json(join(state, "cursors/pilot.worker.json"), { afterSeq: 41 });
    const lease = join(state, "leases/pilot.worker.json"); json(lease, { did: "did:web:x.invalid", generation: 2, leaseId: "3mxotutt6zkau" });
    const now = Date.now(); utimesSync(lease, (now - age * 1000) / 1000, (now - age * 1000) / 1000);
    const report = doctorReport("pilot/worker", "worker-session", "remote1", ratkingStateProbe(h.home, "pilot/worker"), undefined, now);
    expect(report).toMatchObject({ mismatch: flagged, leaseGeneration: 2, claim: { session: null, afterSeq: 41, lease: { generation: 2 } } });
    expect(report.verdict).toContain(verdict);
  });
  it("takes in-process status when available and flags an expected-versus-claimed name mismatch", async () => {
    const events = createEventBus();
    events.on("ratking/status", value => events.emit("ratking/status:result", { ...(value as object), name: "wrong-name", did: "did:web:wrong.example.invalid", reader: "live", leaseGeneration: 3, leaseUntil: "later" }));
    const live = await Effect.runPromise(ratkingStatus(events, "request"));
    const probe = { name: "pilot/worker", did: null, session: "worker-session", pid: process.pid, alive: true, afterSeq: 0 };
    expect(doctorReport("pilot/worker", "worker-session", "local", probe, live)).toMatchObject({ mismatch: true, claimed: "wrong-name", reader: "live", leaseGeneration: 3, leaseUntil: "later" });
  });
  it.each(["live", "acquiring", "retired", "off", "send-only"] as const)("decodes real %s status, including null names and optional lease facts", async reader => {
    const events = createEventBus(); const h = harness();
    events.on("ratking/status", value => events.emit("ratking/status:result", { ...(value as object), name: null, did: null, reader }));
    const live = await Effect.runPromise(ratkingStatus(events, "null-state"));
    expect(live).toMatchObject({ name: null, did: null, reader });
    expect(doctorReport("pilot/worker", "s", "local", ratkingStateProbe(h.home, "pilot/worker"), live)).toMatchObject({ mismatch: true, claimed: null, did: null, reader });
  });
  it("trusts this Pi's matching live status over a missing file claim", async () => {
    const events = createEventBus(); const h = harness();
    events.on("ratking/status", value => events.emit("ratking/status:result", { ...(value as object), name: "pilot/worker", did: "did:web:worker.example.invalid", reader: "live", leaseGeneration: 7, leaseUntil: "later" }));
    const live = await Effect.runPromise(ratkingStatus(events, "matching"));
    expect(doctorReport("pilot/worker", "s", "local", ratkingStateProbe(h.home, "pilot/worker"), live)).toMatchObject({ mismatch: false, leaseGeneration: 7, leaseUntil: "later" });
  });
  it("bounds an older pi-ratking with no status event and unregisters its listener", async () => {
    const events = createEventBus();
    expect(await Effect.runPromise(ratkingStatus(events, "old-extension", 5))).toBeUndefined();
  });
  // drovr, 2026-10-13: on remote1 a restarted worker's doctor said "no row": the catalog lives on the owner's machine.
  it("on a remote row's own machine, reads the row from MUSTER_REMOTE_ROW when there is no catalog", async () => {
    const h = harness(); const dir = makeRepo(join(h.root, "repo"));
    const { AgentRow, Schema } = await import("./domain.ts").then(async domain => ({ AgentRow: domain.AgentRow, Schema: (await import("effect")).Schema }));
    const row = Schema.encodeSync(AgentRow)(Schema.decodeUnknownSync(AgentRow)({ name: "rung", role: "worker", lane: "work", state: "running", owner: "owner", sessionId: "rung-session", machine: "remote1", cwd: "/remote/repo", branch: null, clone: null, brief: null, createdAt: h.now.toISOString(), sessionFile: null, parentSessionFile: null, pane: null, restarts: 0, nudgedAt: null, lastActivityAt: null, restore: null, profile: { model: "openai-codex/gpt-6.1-sol", thinking: "medium", label: "rung", noSkills: true, appendSystemPrompt: [], skills: [], extensions: [], env: {}, compactAt: null }, delivery: "none", updatedAt: h.now.toISOString() }));
    const env = { MUSTER_REMOTE_ROW: JSON.stringify(row), MUSTER_MACHINE: "remote1", MUSTER_PROJECT_SLUG: "drovr" };
    const report = await runWith(h, commsDoctor({ home: h.home, dir, session: "rung-session", env, events: createEventBus() }));
    expect(report).toMatchObject({ expected: "drovr/rung", session: "rung-session", machine: "remote1" });
    await expect(runWith(h, commsDoctor({ home: h.home, dir, session: "rung-session", row: "other", env, events: createEventBus() })))
      .rejects.toThrow("no row other here: this Pi has no Muster catalog (it is a remote row; the catalog lives on its owner's machine)");
  });
  it("reads a remote row's pi-ratking state on its own machine", async () => {
    const h = harness(); const dir = makeRepo(join(h.root, "repo"));
    await runWith(h, projectOpen({ dir, slug: "pilot", outcome: "doctor", nextAction: "test", reviewTrigger: "weekly", ephemeral: true, sidebar: false }));
    const { AgentRow, Schema } = await import("./domain.ts").then(async domain => ({ AgentRow: domain.AgentRow, Schema: (await import("effect")).Schema }));
    const row = Schema.decodeUnknownSync(AgentRow)({ name: "worker", role: "worker", lane: "work", state: "running", owner: h.sessionId, sessionId: "remote-session", machine: "remote", cwd: "/remote/repo", branch: null, clone: null, brief: null, createdAt: h.now.toISOString(), sessionFile: null, parentSessionFile: null, pane: null, restarts: 0, nudgedAt: null, lastActivityAt: null, restore: null, profile: { model: "openai-codex/gpt-6.1-sol", thinking: "medium", label: "worker", noSkills: true, appendSystemPrompt: [], skills: [], extensions: [], env: {}, compactAt: null }, delivery: "none", updatedAt: h.now.toISOString() });
    await runWith(h, mutate(dir, p => Effect.succeed([{ ...p, agents: [row] }, undefined] as const)));
    const machine = vi.spyOn(remote, "machineConfig").mockReturnValue(Effect.succeed({ ssh: "remote", socket: "/sock", musterExtension: "/remote/muster", workerWorktree: "/helper", paths: {}, env: {}, wrap: [], maxPanes: 10, providers: {} } as never));
    const node = vi.spyOn(remote, "remoteNode").mockReturnValue(Effect.succeed(JSON.stringify({ name: "pilot/worker", did: "did:web:remote.example.invalid", session: "remote-session", pid: 42, alive: true, afterSeq: 3 })));
    try {
      const report = await runWith(h, commsDoctor({ home: h.home, dir, session: h.sessionId, row: "worker", env: {}, events: createEventBus() }));
      expect(report).toMatchObject({ machine: "remote", mismatch: false, did: "did:web:remote.example.invalid" });
      expect(node).toHaveBeenCalledWith("remote", expect.anything(), expect.stringContaining("ratkingStateProbe"), ["/remote/muster/src/comms-probe.ts", "pilot/worker", ""]);
    } finally { machine.mockRestore(); node.mockRestore(); }
  });
});
