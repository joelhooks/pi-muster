import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { Effect } from "effect";
import { agentClose, agentLaunchForeground, laneOpen, projectOpen } from "./ops.ts";
import { load } from "./store.ts";
import { transcriptRescueScript } from "./packet.ts";
import { liveProc, makeLiveProc, spawnFailure } from "./runtime.ts";
import { forkHarness, harness, makeRepo, runWith } from "./test-support.ts";

/** Bytes that cannot fit in one argv string here: Linux caps each string (MAX_ARG_STRLEN, 128 KiB); macOS caps argv plus env together (ARG_MAX). */
const argvLimit = (): number => process.platform === "linux" ? 128 * 1024 : Number(execFileSync("getconf", ["ARG_MAX"], { encoding: "utf8" }).trim());
/** Enough files that their JSON is past the limit, at roughly 150 bytes each. */
const filesPast = (limit: number) => Math.ceil((limit + 64 * 1024) / 150);

let template: ReturnType<typeof harness>;
let templateDir: string;
beforeAll(async () => {
  vi.stubEnv("MUSTER_PROJECT", "");
  vi.stubEnv("MUSTER_FLEET_COMPUTE", "off");
  template = harness();
  templateDir = makeRepo(join(template.root, "repo"));
  await runWith(template, projectOpen({ dir: templateDir, slug: "big", outcome: "close big clones", nextAction: "test", reviewTrigger: "weekly", space: "w1", ephemeral: true, cadenceMinutes: null, musterExtension: templateDir, deskExtension: null }));
  await runWith(template, laneOpen(templateDir, { slug: "big", label: "big", goal: "close big clones" }));
  const brief = join(template.root, "brief.md");
  writeFileSync(brief, "big\n");
  await runWith(template, agentLaunchForeground(templateDir, { action: "launch", name: "worker", lane: "big", role: "worker", label: "worker", clone: true, brief }));
});
afterEach(() => vi.unstubAllEnvs());

const fixture = async () => {
  vi.stubEnv("MUSTER_PROJECT", "");
  vi.stubEnv("MUSTER_FLEET_COMPUTE", "off");
  const { h, dir } = forkHarness(template, templateDir);
  const row = (await runWith(h, load(dir))).agents[0]!;
  return { h, dir, row };
};

// agent-browser, 2026-11-29: agent_close died with "Defect: spawn E2BIG" on clean clones. Every clone close rescues its
// transcripts, and the verify step passed the whole receipt (one JSON string per transcript file) as a single argv
// string. agent-browser's batch16-land has 963 transcript files: a 182,385 byte receipt, past 128 KiB.
it("closes a clone with enough transcript files that the rescue receipt cannot fit in argv", async () => {
  const { h, dir, row } = await fixture();
  const folder = join(row.cwd, ".pi-subagents/artifacts");
  mkdirSync(folder, { recursive: true });
  for (let i = 0; i < filesPast(argvLimit()); i++) writeFileSync(join(folder, `${String(i).padStart(5, "0")}_${"t".repeat(40)}_transcript.jsonl`), `line ${i}\n`);
  const result = await runWith(h, agentClose(dir, { name: row.name }));
  expect(result.cloneError).toBeNull();
  expect(existsSync(row.cwd)).toBe(false);
}, 120_000);

it("closes a clone whose generated dirty paths cannot fit in one argv string", async () => {
  const { h, dir, row } = await fixture();
  for (const root of [row.cwd, dir]) {
    const folder = join(root, ".brain/dirt");
    mkdirSync(folder, { recursive: true });
    for (let i = 0; i < filesPast(argvLimit()) * 2; i++) writeFileSync(join(folder, `${String(i).padStart(5, "0")}-${"x".repeat(60)}.svx`), "same");
  }
  const result = await runWith(h, agentClose(dir, { name: row.name }));
  expect(result.cloneError).toBeNull();
  expect(existsSync(row.cwd)).toBe(false);
}, 120_000);

// Not the close path: the rescue script's verify mode takes its receipt on stdin, whatever its size.
it("verifies a transcript rescue whose receipt is past the argv limit, over stdin", async () => {
  const { h } = await fixture();
  const clone = join(h.root, "scripted-clone");
  const folder = join(clone, ".pi-subagents/artifacts");
  mkdirSync(folder, { recursive: true });
  for (let i = 0; i < filesPast(argvLimit()); i++) writeFileSync(join(folder, `${String(i).padStart(5, "0")}_${"t".repeat(40)}_transcript.jsonl`), `line ${i}\n`);
  const args = [clone, h.home, "big", "scripted", "2026-11-29T00-00-00-000Z"];
  const rescued = await Effect.runPromise(liveProc.run("node", ["-e", transcriptRescueScript(), "rescue", ...args], { cwd: h.root, timeoutMs: 60_000 }));
  expect(rescued.code).toBe(0);
  expect(Buffer.byteLength(rescued.stdout)).toBeGreaterThan(argvLimit());
  const verified = await Effect.runPromise(liveProc.run("node", ["-e", transcriptRescueScript(), "verify", ...args], { cwd: h.root, timeoutMs: 60_000, input: rescued.stdout }));
  expect(verified.code).toBe(0);
  expect(JSON.parse(verified.stdout).files).toHaveLength(filesPast(argvLimit()));
}, 120_000);

const throwing = (code: string, message: string) => makeLiveProc((() => { throw Object.assign(new Error(message), { code }); }) as never);

it("reports a spawn that cannot exec as a typed failure naming argv and env sizes", async () => {
  const failure = await Effect.runPromise(throwing("E2BIG", "spawn E2BIG").run("true", ["x".repeat(300_000)], { cwd: "/" }).pipe(Effect.flip));
  expect(failure._tag).toBe("ProcError");
  expect(failure.message).toContain("E2BIG");
  expect(failure.message).toContain("300000 bytes of argv");
  expect(failure.message).toContain("bytes of env");
  expect(failure.message).toContain("send bulk data on stdin");
});

it("gives other spawn throws their own message, not the stdin advice", async () => {
  const failure = await Effect.runPromise(throwing("ERR_INVALID_ARG_VALUE", "The argument 'args' must not contain null bytes").run("true", ["a"], { cwd: "/" }).pipe(Effect.flip));
  expect(failure._tag).toBe("ProcError");
  expect(failure.message).toContain("ERR_INVALID_ARG_VALUE");
  expect(failure.message).toContain("null bytes");
  expect(failure.message).not.toContain("stdin");
  expect(spawnFailure("x", [], {}, new Error("plain")).message).toContain("spawn failed");
});

it("ends a real oversized spawn as a typed failure on this platform", async () => {
  const failure = await Effect.runPromise(makeLiveProc().run("true", ["x".repeat(argvLimit() + 1024)], { cwd: "/" }).pipe(Effect.flip));
  expect(failure._tag).toBe("ProcError");
  expect(failure.message).toContain("E2BIG");
});

// A child that exits at once leaves its stdin unread; the pipe then raises EPIPE, which must not crash the process.
it("turns an early child exit with 1 MB of unread input into a typed failure", async () => {
  const input = "y".repeat(1024 * 1024);
  const failure = await Effect.runPromise(liveProc.run("sh", ["-c", "exit 0"], { cwd: "/", input }).pipe(Effect.flip));
  expect(failure._tag).toBe("ProcError");
  expect(failure.message).toContain("before reading its stdin");
});

// Under load Node saw the exit first and dropped the input with no 'error', so one run in sixteen came back as success.
it("never calls unread input a success, or read input a failure, across many children at once", async () => {
  const input = "y".repeat(1024 * 1024);
  const outcomes = (script: string) => Effect.runPromise(Effect.forEach(Array.from({ length: 320 }), () =>
    liveProc.run("sh", ["-c", script], { cwd: "/", input }).pipe(Effect.match({ onFailure: error => error.message.includes("before reading its stdin") ? "unread" : error.message, onSuccess: () => "ok" })), { concurrency: 16 }));
  expect(new Set(await outcomes("exit 0"))).toEqual(new Set(["unread"]));
  expect(new Set(await outcomes(`head -c ${input.length} >/dev/null`))).toEqual(new Set(["ok"]));
}, 60_000);

it("still returns a failing child's exit code when its input was unread", async () => {
  const input = "y".repeat(1024 * 1024);
  const result = await Effect.runPromise(liveProc.run("sh", ["-c", "echo no >&2; exit 3"], { cwd: "/", input }));
  expect(result.code).toBe(3);
  expect(result.stderr).toContain("no");
});
