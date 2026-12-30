import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TSchema } from "typebox";
import { Value } from "typebox/value";
import * as versionSkew from "./version-skew.ts";
import { Cause, Effect, Schema } from "effect";
import * as ops from "./ops.ts";
import * as ownerQueue from "./owner-queue.ts";
import { effectivePolicy, Packet } from "./domain.ts";
import { deskRecord } from "./desk.ts";

import muster, { failure as toolFailure } from "./extension-main.ts";
import { musterToolNames } from "./reload-stale.ts";
import { harness, makeRepo, runWith } from "./test-support.ts";
import { load, mutate } from "./store.ts";
import { watchFallback } from "./desk-local.ts";

function fakePi() {
  const tools: string[] = [];
  const defs = new Map<string, { execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }> }> }>();
  let thinking = "high";
  const flags: string[] = [];
  const commands: string[] = [];
  const shortcuts: string[] = [];
  const handlers: string[] = [];
  const hooks = new Map<string, Array<(event: { toolName: string; input: Record<string, unknown> }) => unknown>>();
  const emitted: string[] = [];
  const pi = {
    registerTool: (tool: { name: string; execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }> }> }) => {
      tools.push(tool.name);
      defs.set(tool.name, tool);
    },
    getThinkingLevel: () => thinking,
    // Like a model that has no xhigh: it clamps to high.
    setThinkingLevel: (level: string) => {
      thinking = level === "xhigh" ? "high" : level;
    },
    registerFlag: (name: string) => flags.push(name),
    registerCommand: (name: string) => commands.push(name),
    registerShortcut: (key: string) => shortcuts.push(key),
    on: (event: string, handler: (event: { toolName: string; input: Record<string, unknown> }) => unknown) => {
      handlers.push(event);
      hooks.set(event, [...(hooks.get(event) ?? []), handler]);
    },
    getFlag: () => undefined,
    registerMessageRenderer: () => {},
    sendMessage: () => {},
    appendEntry: vi.fn(),
    events: {
      emit: (event: string) => emitted.push(event),
      on: () => () => {},
    },
  };
  return { pi, tools, defs, flags, commands, shortcuts, handlers, hooks, emitted };
}

const saved = { ...process.env };
beforeEach(() => {
  for (const key of Object.keys(process.env)) if (key.startsWith("MUSTER_")) delete process.env[key];
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const key of Object.keys(process.env)) if (key.startsWith("MUSTER_")) delete process.env[key];
  Object.assign(process.env, saved);
});

const OWNER_TOOLS = [
  "desk_send",
  "thinking_set",
  "desk_inbox",
  "desk_answer",
  "desk_phone",
  "desk_report",
  "desk_rulings",
  "project_digest",
  "project_open",
  "project_move",
  "lane_open",
  "lane_deliver",
  "lane_close",
  "agent_launch",
  "agent_rewind",
  "agent_close",
  "packet_intake",
  "packet_verify",
  "packet_land",
  "desk_post",
  "project_status",
  "project_update",
  "project_review",
];

describe("extension modes", () => {
  it("gives a plain session the owner tools and no worker tool, and starts nothing", () => {
    const fake = fakePi();
    muster(fake.pi as never);
    expect(fake.tools).toEqual(["owner_inbox", "owner_reply", "comms_doctor", "skill_find", ...OWNER_TOOLS]);
    expect(fake.tools).toEqual(musterToolNames(process.env));
    expect(fake.defs.get("project_status")).toMatchObject({ parameters: { properties: { takeover: { type: "boolean" } } } });
    const { parameters } = fake.defs.get("project_update") as unknown as { parameters: TSchema };
    for (const role of ["desk", "hawk", "boss", "worker", "judge"]) {
      for (const thinking of [null, "off", "minimal", "low", "medium", "high", "xhigh", "max"]) {
        expect(Value.Check(parameters, { policy: { roles: { [role]: { model: null, thinking } } } })).toBe(true);
      }
      expect(Value.Check(parameters, { policy: { roles: { [role]: { thinking: "invalid" } } } })).toBe(false);
    }
    expect(fake.defs.get("project_update")).toMatchObject({ parameters: { properties: { policy: { properties: { roles: { properties: { worker: { properties: {
      thinking: { description: expect.stringContaining("null clears") },
    } } } } } } } } });
    expect(fake.flags).toEqual(["compact-at", "switchboard"]);
    expect(fake.commands).toEqual(["compact-at", "muster-rewind", "switchboard"]);
    expect(fake.shortcuts).toEqual(["alt+s"]);
    expect(fake.emitted).toEqual([]);
  });

  it("gives a worker packet_report and skill_find: no desk, no path to Joel", () => {
    Object.assign(process.env, { MUSTER_ROLE: "worker", MUSTER_AGENT: "w1", MUSTER_PROJECT: "/p", MUSTER_OWNER: "boss" });
    const fake = fakePi();
    muster(fake.pi as never);
    expect(fake.tools).toEqual(["owner_inbox", "owner_note", "owner_reply", "comms_doctor", "packet_report", "skill_find", "context_mark"]);
    expect(fake.tools).toEqual(musterToolNames(process.env));
  });

  it("gives a boss both sides: it reports up and owns its workers", () => {
    Object.assign(process.env, { MUSTER_ROLE: "boss", MUSTER_AGENT: "b1", MUSTER_PROJECT: "/p", MUSTER_OWNER: "hawk" });
    const fake = fakePi();
    muster(fake.pi as never);
    expect(fake.tools).toEqual(["owner_inbox", "owner_note", "owner_reply", "comms_doctor", "packet_report", "skill_find", ...OWNER_TOOLS]);
    expect(fake.tools).toEqual(musterToolNames(process.env));
  });
});

describe("registered tool version skew", () => {
  it("appends the warning to the real thinking_set tool through extension registration", async () => {
    const root = mkdtempSync(join(tmpdir(), "muster-extension-skew-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
    git("init", "-q");
    git("config", "user.name", "test");
    git("config", "user.email", "test@example.com");
    git("commit", "-q", "--allow-empty", "-m", "loaded");
    const loaded = git("rev-parse", "HEAD");
    const skew = versionSkew.createVersionSkew({ root });
    vi.spyOn(versionSkew, "createVersionSkew").mockReturnValue(skew);
    const fake = fakePi();
    muster(fake.pi as never);
    git("commit", "-q", "--allow-empty", "-m", "updated\n\nRestart-Needed: tool schema changed");
    const disk = git("rev-parse", "HEAD");
    const result = await fake.defs.get("thinking_set")?.execute("id", { level: "low" });
    expect(result?.content[0]?.text).toBe(`Thinking high → low, from the next model call.\n⚠ Muster tools need a restart: loaded ${loaded.slice(0, 7)}, on disk ${disk.slice(0, 7)} (1 commits). ${disk.slice(0, 7)}: tool schema changed. Restart it onto current code with agent_launch action: "restart" (an owner, or a desk for itself); never /reload.`);
  });
});

describe("thinking_set", () => {
  it("changes the session's own thinking level and says when the model clamps it", async () => {
    const fake = fakePi();
    muster(fake.pi as never);
    const tool = fake.defs.get("thinking_set");
    expect((await tool?.execute("id", { level: "low" }))?.content[0]?.text).toBe("Thinking high → low, from the next model call.");
    expect((await tool?.execute("id", { level: "xhigh" }))?.content[0]?.text).toContain("this model clamps xhigh to high");
  });
});

describe("bounded registered results", () => {
  it("bounds unbounded failure fields without turning a failure into success", () => {
    const result = toolFailure(Cause.fail({ _tag: "ProcError", message: "command failed", stderr: "x".repeat(5 * 1024 * 1024) }));
    expect(result).toMatchObject({ isError: true, details: { ok: false, truncated: true } });
    expect(result.content[0]!.text).toBe("ProcError: command failed");
    expect(Buffer.byteLength(JSON.stringify(result.details))).toBeLessThan(16 * 1024);
  });

  it("persists a real 137-lane project_status under 64 KiB and preserves custom-entry watch recovery", async () => {
    vi.stubEnv("MUSTER_FLEET_COMPUTE", "off");
    try {
      const h = harness();
      const dir = makeRepo(join(h.root, "large"));
      await runWith(h, ops.projectOpen({ dir, slug: "large", outcome: "size regression", reviewTrigger: "weekly", nextAction: "measure", criticalPath: [], space: "w1", sidebar: true, ephemeral: true, cadenceMinutes: 15, musterExtension: dir, deskExtension: null }));
      await runWith(h, ops.laneOpen(dir, { slug: "seed", label: "Seed", goal: "size regression" }));
      const brief = join(dir, "brief.md");
      writeFileSync(brief, "Measure bounded results.\n");
      const launched = await runWith(h, ops.agentLaunchForeground(dir, { action: "launch", name: "seed", role: "worker", lane: "seed", label: "Seed", cwd: dir, clone: false, brief }));
      const seed = (await runWith(h, load(dir))).lanes[0]!;
      await runWith(h, mutate(dir, project => Effect.succeed([{ ...project,
        lanes: Array.from({ length: 137 }, (_, i) => ({ ...seed, slug: `lane-${i}`, label: `Lane ${i}`, goal: "Review the size regression fixture. ".repeat(20) })),
        agents: Array.from({ length: 137 * 4 }, (_, i) => ({ ...launched.row, name: `worker-${i}`, lane: `lane-${Math.floor(i / 4)}`, state: "interrupted" as const, pane: null, sessionFile: null, events: [{ type: "receipt", at: h.now.toISOString(), detail: "Synthetic receipt. ".repeat(500) }] })),
      }, undefined] as const)));
      const value = await runWith(h, ops.projectStatus(dir, { act: false }));
      const before = Buffer.byteLength(JSON.stringify({ content: [{ type: "text", text: [value.board, ...value.notes].join("\n") }], details: JSON.parse(JSON.stringify(value)) }));
      vi.spyOn(ops, "projectStatus").mockReturnValue(Effect.promise(async () => { await Promise.resolve(); return value; }));
      vi.spyOn(ops, "projectUpdate").mockReturnValue(Effect.promise(async () => { await Promise.resolve(); return { project: value.project, policy: effectivePolicy(undefined, value.project.policy), notes: [value.board] }; }));
      vi.spyOn(versionSkew, "createVersionSkew").mockReturnValue({ check: async () => undefined });
      vi.stubEnv("HOME", h.home);
      const fake = fakePi();
      muster(fake.pi as never);
      const entries = [
        { type: "message", message: { role: "toolResult", toolName: "project_status", details: { ok: true, truncated: true } } },
        { type: "custom", customType: "bellwether-herdr-watch-started", data: { id: "watch-1", status: "running", pane: "pane-1" } },
      ];
      const ctx = { cwd: dir, sessionManager: { getSessionId: () => h.sessionId, getBranch: () => entries } };
      const [result, update] = await Promise.all([
        fake.defs.get("project_status")!.execute("id", { project: dir, act: false }, undefined, undefined, ctx),
        fake.defs.get("project_update")!.execute("id", { project: dir }, undefined, undefined, ctx),
      ]);
      expect(result).toMatchObject({ details: { tool: "project_status" } });
      expect(update).toMatchObject({ details: { tool: "project_update" } });
      expect(update.content[0]!.text).toContain("/project_update-");
      const after = Buffer.byteLength(JSON.stringify(result));
      expect(before).toBeGreaterThan(5 * 1024 * 1024);
      expect(after).toBeLessThan(64 * 1024);
      expect(result).toMatchObject({ details: { ok: true, truncated: true } });
      const text = result.content[0]!.text;
      const file = text.match(/Full text: (.+) \(\d+ bytes\)/)?.[1];
      expect(file).toContain("/project_status-");
      expect(readFileSync(file!, "utf8")).toBe([value.board, ...value.notes].join("\n"));
      expect(watchFallback(["pane-1"], entries)).toContain("watch-1");
      process.stdout.write(`project_status size: ${before} -> ${after} persisted bytes (137 lanes, 548 rows)\n`);
    } finally { vi.unstubAllEnvs(); }
  }, 120000);
});

const JOINED = "Collectionfence4/4behavior/propertytests";
const PLAIN = "Collection fence: all four behavior and property tests passed.";
const HINT = "Rewrite in plain sentences with spaces between words; put code, paths and ids in backticks.";
const notice = { id: "uri", uri: "uri", queued: true, woke: false, path: "ratking" as const, delivery: { status: "delivered" as const }, owner: "boss", resolution: "explicit recipient", lost: false };
const cleanReport = { commit: "HEAD", summary: PLAIN, body: PLAIN, checks: [{ name: "Unit tests", outcome: "pass", detail: PLAIN }] };
const warnCases: Array<[string, Record<string, unknown>]> = [
  ["packet_report", { ...cleanReport, summary: JOINED }],
  ["packet_report", { ...cleanReport, body: JOINED }],
  ["packet_report", { ...cleanReport, checks: [{ name: JOINED, outcome: "pass" }] }],
  ["packet_report", { ...cleanReport, checks: [{ name: "Unit tests", outcome: "pass", detail: JOINED }] }],
  ["owner_note", { kind: "fyi", title: JOINED, body: PLAIN }],
  ["owner_note", { kind: "fyi", title: PLAIN, body: JOINED, replyTo: "uri" }],
  ["desk_send", { to: "a/b", text: JOINED }],
  ["lane_deliver", { slug: "a", stage: "proven", evidence: JOINED }],
  ...["ratking", "intercom"].flatMap(tool => ["send", "ask", "reply"].map(action => [tool, { action, message: JOINED }] as [string, Record<string, unknown>])),
];
const refusalCases: Array<[string, Record<string, unknown>]> = [
  ["desk_post", { kind: "fyi", title: JOINED, body: PLAIN }],
  ["desk_post", { kind: "fyi", title: PLAIN, body: JOINED }],
];

describe("readable message boundaries", () => {
  beforeEach(() => {
    Object.assign(process.env, { MUSTER_ROLE: "boss", MUSTER_AGENT: "b1", MUSTER_PROJECT: "/p", MUSTER_OWNER: "hawk" });
    vi.spyOn(versionSkew, "createVersionSkew").mockReturnValue({ check: async () => undefined });
    vi.spyOn(ops, "packetReport").mockReturnValue(Effect.succeed({
      packet: Schema.decodeUnknownSync(Packet)({ id: "1234567890ab", kind: "commit", lane: "test", agent: "b1", artifact: null, report: "/p/report.svx", checks: [], state: "reported", verification: null, landedAs: null, reportedAt: "2026-10-04T00:00:00Z", updatedAt: "2026-10-04T00:00:00Z" }),
      delivery: notice.delivery, notice,
    }));
    vi.spyOn(ops, "deskPost").mockReturnValue(Effect.succeed({ record: deskRecord({ kind: "fyi", title: PLAIN, from: "test" }, "12345678", new Date()), open: 1, path: "/p/desk.jsonl", notes: [] }));
    vi.spyOn(ownerQueue, "deliverOwnerItem").mockReturnValue(Effect.succeed(notice));
  });

  const context = () => ({ cwd: "/p", sessionManager: { getSessionId: () => "test-session", getBranch: () => [] } });

  it.each(refusalCases)("refuses %s before operations, queue reads, writes or intercom", async (name, params) => {
    const fake = fakePi();
    muster(fake.pi as never);
    const result = await fake.defs.get(name)!.execute("id", params, undefined, undefined, context());
    expect(result).toMatchObject({ isError: true, details: { ok: false } });
    expect(result.content[0]?.text).toContain(JSON.stringify(JOINED));
    expect(result.content[0]?.text).toContain(HINT);
    expect(ops.packetReport).not.toHaveBeenCalled();
    expect(ops.deskPost).not.toHaveBeenCalled();
    expect(ownerQueue.deliverOwnerItem).not.toHaveBeenCalled();
    expect(fake.pi.appendEntry).not.toHaveBeenCalled();
    expect(fake.emitted).toEqual([]);
  });

  it.each([
    ["packet_report", cleanReport, "Packet"],
    ["owner_note", { kind: "fyi", title: PLAIN, body: PLAIN }, "owner:"],
    ["desk_post", { kind: "fyi", title: PLAIN, body: PLAIN }, "Posted desk item"],
  ])("accepts clean text for %s and reaches the operation", async (name, params, receipt) => {
    const fake = fakePi();
    muster(fake.pi as never);
    const result = await fake.defs.get(String(name))!.execute("id", params, undefined, undefined, context());
    expect(result).not.toHaveProperty("isError", true);
    expect(result.content[0]?.text).toContain(String(receipt));
    if (name === "packet_report") expect(ops.packetReport).toHaveBeenCalledOnce();
    else if (name === "desk_post") expect(ops.deskPost).toHaveBeenCalledOnce();
    else expect(ownerQueue.deliverOwnerItem).toHaveBeenCalledOnce();
  });

  it.each([
    ["owner_inbox", {}, "OwnerInboxRetired", "ratking({ action: \"pending\" })"],
    ["owner_reply", { uri: "uri", text: PLAIN }, "OwnerReplyRetired", "ratking({ action: \"reply\""],
  ])("%s is a retired stub: it refuses with the replacement and touches no queue", async (name, params, code, instead) => {
    const fake = fakePi();
    muster(fake.pi as never);
    const result = await fake.defs.get(String(name))!.execute("id", params, undefined, undefined, context());
    expect(result).toMatchObject({ isError: true });
    expect(result.content[0]?.text).toMatch(new RegExp(`^${code}: `));
    expect(result.content[0]?.text).toContain(String(instead));
    expect(result.content[0]?.text).toContain(`Fix: drop ${name} from any recurring instruction at its next re-arm.`);
    expect(ownerQueue.deliverOwnerItem).not.toHaveBeenCalled();
    expect(fake.pi.appendEntry).not.toHaveBeenCalled();
  });

  const resultHook = async (toolName: string, input: unknown, isError = false) => {
    const fake = fakePi();
    muster(fake.pi as never);
    const out = await Promise.all((fake.hooks.get("tool_result") ?? []).map(hook => hook({ type: "tool_result", toolCallId: "id", toolName, input: input as Record<string, unknown>, isError, content: [{ type: "text", text: "receipt" }] } as never)));
    return out.filter(value => value !== undefined) as Array<{ content: Array<{ text: string }> }>;
  };

  // A refused report cost its writer a retry, and the samples were identifiers, links and paths (2026-12-30).
  it.each(warnCases)("lets squashed text through %s and adds one hint after the receipt", async (name, params) => {
    const [changed, ...rest] = await resultHook(name, params);
    expect(rest).toEqual([]);
    expect(changed!.content[0]!.text).toBe("receipt");
    expect(changed!.content[1]!.text).toContain(JSON.stringify(JOINED));
    expect(changed!.content[1]!.text).toContain(HINT);
    expect(await resultHook(name, params, true)).toEqual([]);
  });

  it("reports a packet whose text looks squashed", async () => {
    const fake = fakePi();
    muster(fake.pi as never);
    const result = await fake.defs.get("packet_report")!.execute("id", { ...cleanReport, summary: JOINED }, undefined, undefined, context());
    expect(result).not.toHaveProperty("isError", true);
    expect(ops.packetReport).toHaveBeenCalledOnce();
  });

  it("quotes at most three squashed samples across all report fields", async () => {
    const samples = ["FirstJoinedWordsWithoutSpaces", "SecondJoinedWordsWithoutSpaces", "ThirdJoinedWordsWithoutSpaces", "FourthJoinedWordsWithoutSpaces"];
    const [result] = await resultHook("packet_report", { ...cleanReport, summary: samples[0], body: samples[1], checks: [{ name: samples[2], detail: samples[3], outcome: "pass" }] });
    for (const sample of samples.slice(0, 3)) expect(result!.content[1]!.text).toContain(JSON.stringify(sample));
    expect(result!.content[1]!.text).not.toContain(samples[3]);
  });

  // rats-nest, 2026-10-13: renamed workers lost their callsigns on Rat King mail.
  it("refuses set_session_name only in a launched Muster session", async () => {
    const fake = fakePi();
    muster(fake.pi as never);
    const call = () => Promise.all(fake.hooks.get("tool_call")!.map(hook => hook({ toolName: "set_session_name", input: { name: "Turn Records Ask Integration" } })));
    expect(await call()).toContainEqual({ block: true, reason: expect.stringContaining("do not call set_session_name") });
    for (const key of Object.keys(process.env)) if (key.startsWith("MUSTER_")) delete process.env[key];
    expect((await call()).every(value => value === undefined)).toBe(true);
  });

  it("leaves ordinary Pi and unrelated intercom actions alone", async () => {
    const call = (action: string, message: unknown, toolName = "intercom") => resultHook(toolName, { action, message });
    for (const action of ["list", "status", "handover", "cancel"]) expect(await call(action, JOINED)).toEqual([]);
    expect(await call("send", PLAIN)).toEqual([]);
    expect(await call("send", 123)).toEqual([]);
    expect(await call("send", JOINED, "another_tool")).toEqual([]);
    for (const key of Object.keys(process.env)) if (key.startsWith("MUSTER_")) delete process.env[key];
    for (const action of ["send", "ask", "reply"]) expect(await call(action, JOINED)).toEqual([]);
  });
});

;

describe("tool failure text", () => {
  it("says whose fault it was: the caller's, the surroundings', or nobody's yet", () => {
    const said = (error: unknown) => (toolFailure(Cause.fail(error)).details as { error: { whose: string } }).error.whose;
    expect(said({ _tag: "GuardFailed", guard: "pane-live", message: "x" })).toBe("mistake");
    expect(said({ _tag: "InputError", message: "x" })).toBe("mistake");
    expect(said({ _tag: "InputError", message: "pool held", wait: true })).toBe("wait");
    expect(said({ _tag: "ProcError", command: "git", code: 1, stderr: "", message: "x" })).toBe("fault");
    expect(said(new Error("boom"))).toBe("fault");
  });

  it("names a schema error's code, reason and status instead of an empty message", () => {
    const text = toolFailure(Cause.fail({ _tag: "MailboxClientError", error: "LeaseNotFound", reason: "LeaseNotFound", status: 404 })).content[0]!.text;
    expect(text).toBe("MailboxClientError: LeaseNotFound · status 404");
  });
});
