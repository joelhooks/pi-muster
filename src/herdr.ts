import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { decodeFirstTurnEntry, decodeLaunchFile, decodeLaunchJobId, decodeSessionSlice, decodeSessionEntryCount, decodeWatchdogEntry, type LaunchFile } from "./domain.ts";
import {
  HERDR_TRANSPORT_GRACE_MS,
  type HerdrError,
  type HerdrMethod,
  type HerdrRequest,
  type HerdrResultFor,
} from "@joelhooks/pi-bellwether/herdr-client";

import { HerdrFailure } from "./errors.ts";
import { Herdr, MusterEnv, Proc } from "./runtime.ts";
import { modelOutputIssue } from "./models.ts";

/**
 * The Herdr operations Muster needs, over Bellwether's socket client. Every
 * Herdr error becomes one typed `HerdrFailure` carrying Herdr's `error.code`;
 * nothing classifies errors from message text.
 */

export const PROOF_OF_LIFE_MS = 30_000;
const NAME_READY_STEP_MS = 500;

type PaneInfo = HerdrResultFor<"pane.get">["pane"];
type AgentInfo = HerdrResultFor<"agent.get">["agent"];
export type { AgentInfo, PaneInfo };

function toFailure(error: HerdrError): HerdrFailure {
  return new HerdrFailure({
    operation: error.operation,
    code: error._tag === "HerdrApiError" ? error.code : null,
    message: `${error._tag}: ${error.message}`,
  });
}

export function call<M extends HerdrMethod>(request: HerdrRequest<M>): Effect.Effect<HerdrResultFor<M>, HerdrFailure, Herdr> {
  return Effect.gen(function* () {
    const client = yield* Herdr;
    return yield* client.request(request).pipe(Effect.mapError(toFailure));
  });
}

export const isCode = (error: HerdrFailure, ...codes: string[]) => error.code !== null && codes.includes(error.code);

export const paneGet = (paneId: string) =>
  call({ method: "pane.get", params: { pane_id: paneId } }).pipe(
    Effect.map((result): PaneInfo | null => result.pane),
    Effect.catchIf(
      (error) => isCode(error, "pane_not_found", "not_found"),
      () => Effect.succeed(null),
    ),
  );

export const paneList = (workspaceId?: string) =>
  call({ method: "pane.list", params: workspaceId ? { workspace_id: workspaceId } : {} }).pipe(
    Effect.map((result) => (workspaceId ? result.panes.filter((pane) => pane.workspace_id === workspaceId) : result.panes)),
  );

export const workspaceList = () => call({ method: "workspace.list" }).pipe(Effect.map((result) => result.workspaces));

export const workspaceRename = (workspaceId: string, label: string) =>
  call({ method: "workspace.rename", params: { workspace_id: workspaceId, label } }).pipe(Effect.asVoid);

export const workspaceCreate = (label: string, cwd: string) =>
  call({ method: "workspace.create", params: { cwd, focus: false, label, env: {} } });

export const tabList = (workspaceId: string) => call({ method: "tab.list", params: { workspace_id: workspaceId } }).pipe(Effect.map(result => result.tabs));

export const tabCreate = (workspaceId: string, cwd: string, label: string) =>
  call({ method: "tab.create", params: { workspace_id: workspaceId, cwd, focus: false, label, env: {} } });

export const paneSplit = (targetPaneId: string, direction: "right" | "down", cwd: string) =>
  call({ method: "pane.split", params: { target_pane_id: targetPaneId, direction, cwd, focus: false, env: {} } }).pipe(
    Effect.map((result) => result.pane),
  );

export const paneRename = (paneId: string, label: string) =>
  call({ method: "pane.rename", params: { pane_id: paneId, label } }).pipe(Effect.asVoid);

/** Types one line into the pane's shell and presses Enter. */
export const paneRun = (paneId: string, text: string) =>
  call({ method: "pane.send_input", params: { pane_id: paneId, text, keys: ["Enter"] } }).pipe(Effect.asVoid);

export const paneSendKeys = (paneId: string, keys: readonly string[]) =>
  call({ method: "pane.send_keys", params: { pane_id: paneId, keys } }).pipe(Effect.asVoid);

/** One bracketed-paste submission to the pane's foreground agent, never retried. A busy Pi queues it as a steer. */
export const agentPromptOnce = (paneId: string, text: string) =>
  call({ method: "agent.prompt", params: { target: paneId, text } }).pipe(Effect.asVoid);

export const paneSendText = (paneId: string, text: string) =>
  call({ method: "pane.send_text", params: { pane_id: paneId, text } }).pipe(Effect.asVoid);

export const paneRead = (paneId: string, lines: number) =>
  call({
    method: "pane.read",
    params: { pane_id: paneId, source: "recent_unwrapped", lines, format: "text", strip_ansi: true },
  }).pipe(Effect.map((result) => result.read.text));

export const paneClose = (paneId: string) => call({ method: "pane.close", params: { pane_id: paneId } }).pipe(Effect.asVoid);

export const agentRename = (target: string, name: string) =>
  call({ method: "agent.rename", params: { target, name } }).pipe(Effect.map((result) => result.agent));

export const agentGet = (target: string) =>
  call({ method: "agent.get", params: { target } }).pipe(Effect.map((result) => result.agent));

export const reportTokens = (workspaceId: string, source: string, tokens: Readonly<Record<string, string | null>>, seq: number, ttlMs: number) =>
  call({
    method: "workspace.report_metadata",
    params: { workspace_id: workspaceId, source, tokens, seq, ttl_ms: ttlMs },
  }).pipe(Effect.asVoid);

export type FirstTurnFailure = "discovery_timeout" | "unreadable_slice" | "wrong_boundary" | "substituted_message" | "missing_prompt" | "assistant_error" | "assistant_timeout";
export type Proof = { readonly state: "proven"; readonly via: "argv" | "network" | "prompt" | "wait" | "enter"; readonly warning?: string } | { readonly state: "unproven"; readonly submission: "submitted" | "uncertain"; readonly detail: string; readonly modelError?: string; readonly firstTurn?: true; readonly failureKind?: FirstTurnFailure; readonly repairPrompt?: string; readonly warning?: string };

// Plain node loads it on remote machines, so it lives apart from the Bellwether imports here.
export { snapshotRestartSession } from "./restart-snapshot.ts";

export const FIRST_TURN_MS = 90_000;
/**
 * rats-nest, 2026-10-27: a GLM restart fork at 169k context was still working on its first reply at 90 s and was torn
 * down, losing the mail its reader had already taken. While Herdr reports the pane working on a delivered prompt, the
 * proof keeps waiting, up to this cap.
 */
export const FIRST_TURN_WORKING_MAX_MS = 15 * 60_000;

/** Publish only after closing the writer. If the successful attempt already retired its launcher ($0),
 * this late writer retires its own receipt. Failed/uncertain attempts leave $0 available for recovery. */
export const piReceiptSuffix = (id: string) => ` && { (umask 077; receipt=~/.pi/agent/m-${id}.pi;
  temp=$(mktemp "$receipt.XXXXXXXX") || exit;
  trap 'rm -f "$temp"' EXIT;
  { command -v pi && pi --version; } >"$temp" && ln "$temp" "$receipt" && {
    [ -e "$0" ] || { [ "$temp" -ef "$receipt" ] && rm -f "$receipt"; };
  }
) </dev/null >/dev/null 2>&1 & }`;
export const readPiReceipt = (home: string, id: string, retire = false) => Effect.gen(function* () {
  const unknown = "Pi binary: unknown; pi version: unknown";
  if (!/^[a-zA-Z0-9-]+$/.test(id)) return unknown;
  const proc = yield* Proc;
  const result = yield* proc.run("node", ["-e", `const fs = require('node:fs');
const [file, retire] = process.argv.slice(1);
const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
try {
  const s = fs.fstatSync(fd,{bigint:true});
  if (!s.isFile() || s.uid !== BigInt(process.getuid()) || (s.mode & 0o777n) !== 0o600n || s.size > 8192n) process.exit(2);
  const text = fs.readFileSync(fd, 'utf8');
  if (retire === 'retire') {
    const now = fs.lstatSync(file,{bigint:true});
    if (now.ino === s.ino && now.dev === s.dev) fs.unlinkSync(file);
  }
  process.stdout.write(text);
} finally { fs.closeSync(fd); }`, join(home, ".pi/agent", `m-${id}.pi`), retire ? "retire" : "keep"], { cwd: "/", timeoutMs: 5000 });
  if (result.code !== 0) return unknown;
  const [binary, ...version] = result.stdout.trim().split("\n");
  return `Pi binary: ${binary || "unknown"}; pi version: ${version.join(" ") || "unknown"}`;
}).pipe(Effect.orElseSucceed(() => "Pi binary: unknown; pi version: unknown"));
// Below Pi's paste-collapse threshold. A file pointer avoids terminal paste semantics.
const INLINE_PROMPT_MAX = 800;
const sessionSlice = (path: string, offset: number, skipEntries = 0, timeoutMs = FIRST_TURN_MS) => Effect.gen(function* () {
  const proc = yield* Proc;
  const result = yield* proc.run("node", ["-e", `const fs=require('node:fs');const p=process.argv[1];let offset=Number(process.argv[2]);const skip=Number(process.argv[3]);let fd;try{fd=fs.openSync(p,'r')}catch(e){process.exit(e.code==='ENOENT'?2:1)}try{const size=fs.fstatSync(fd).size;if(offset===-1){process.stdout.write(JSON.stringify({size,text:''}));process.exit(0)}if(skip){const chunk=Buffer.alloc(65536);let pos=0,count=0,nonempty=false;while(count<skip){const n=fs.readSync(fd,chunk,0,chunk.length,pos);if(!n)process.exit(3);for(let i=0;i<n;i++){const c=chunk[i];if(c===10){if(nonempty)count++;nonempty=false;if(count===skip){offset=pos+i+1;break}}else if(c!==9&&c!==13&&c!==32)nonempty=true}pos+=n}}if(offset>size)process.exit(3);if(size-offset>2097152)process.exit(4);const b=Buffer.alloc(Math.max(0,size-offset));fs.readSync(fd,b,0,b.length,offset);process.stdout.write(JSON.stringify({size,text:b.toString('utf8')}))}finally{fs.closeSync(fd)}`, path, String(offset), String(skipEntries)], { cwd: "/", timeoutMs }).pipe(Effect.mapError(() => new HerdrFailure({ operation: "first-turn", code: "unreadable_slice", message: "unreadable slice: session read failed or exceeded the first-turn budget" })));
  if (result.code !== 0) return yield* new HerdrFailure({ operation: "first-turn", code: result.code === 2 ? "journal_missing" : result.code === 3 ? "wrong_boundary" : "unreadable_slice", message: result.code === 2 ? "session journal missing" : result.code === 3 ? "wrong boundary: inherited journal entries missing or journal truncated" : result.code === 4 ? "unreadable slice: first-turn journal exceeds 2 MiB" : "unreadable slice: session read failed or exceeded the first-turn budget" });
  return yield* Effect.try({ try: () => decodeSessionSlice(JSON.parse(result.stdout)), catch: () => new HerdrFailure({ operation: "first-turn", code: "unreadable_slice", message: "unreadable slice: invalid session slice" }) });
});

const BRIDGE_REFRESH = "[claude-bridge] A delayed message above";
const isBridgeRefresh = (content: unknown) => {
  const text = typeof content === "string" ? content : Array.isArray(content) ? content.map(block => (block as { text?: string }).text ?? "").join(" ") : "";
  return text.trimStart().startsWith(BRIDGE_REFRESH);
};

/** Only the newly appended user and its first assistant can prove this submission. */
export function firstTurnDetail(journal: string, prompt: string, exactPrompt = false, network = false, restart = false): { state: "waiting" | "proven" | "unproven"; detail: string; failureKind?: FirstTurnFailure } {
  const normalize = (text: string) => text.replace(/\s+/g, " ").trim();
  // The network consumer appends exactly one attribution line after the brief body.
  const unattributed = (text: string) => network ? text.replace(/\n\n\[Authenticated agent message from [^\]\n]+, not Joel\.\]\s*$/u, "") : text;
  let matched = false;
  let goalWake = false;
  for (const line of journal.split("\n").slice(0, -1)) {
    if (!line.trim()) continue;
    let entry;
    try { entry = decodeFirstTurnEntry(JSON.parse(line)); }
    catch { return { state: "unproven", failureKind: "unreadable_slice", detail: "unreadable slice: invalid first-turn session entry" }; }
    if (entry.type === "custom_message" && entry.customType === "pi-codex-goal") goalWake = true;
    const message = entry.message;
    if (entry.type !== "message" || !message) continue;
    if (message.role === "user") {
      // A restart fork wakes other extensions first: a goal continuation turn, then the Claude bridge's
      // refresh notice. Before the prompt they are not substitutes for it; anything else still is.
      if (restart && !matched && isBridgeRefresh(message.content)) continue;
      if (matched) return { state: "unproven", failureKind: "substituted_message", detail: "unverified user message after intended prompt: no verified bridge provenance; first assistant refused" };
      const text = typeof message.content === "string" ? message.content : (message.content ?? []).filter(block => block.type === "text").map(block => block.text ?? "").join(" ");
      if (/^\[paste #\d+(?: (?:\+\d+ lines|\d+ chars))?\]$/.test(text.trim())) return { state: "unproven", failureKind: "substituted_message", detail: "user entry is only a paste marker" };
      if (exactPrompt ? normalize(unattributed(text)) !== normalize(prompt) : !normalize(text).startsWith(normalize(prompt).slice(0, 80))) return { state: "unproven", failureKind: "substituted_message", detail: "unverified user message does not match the intended prompt: no verified bridge provenance; substituted message refused" };
      matched = true;
    } else if (message.role === "assistant") {
      // Pi 1.0.3 can append an empty stop at startup before the argv user.
      // Restart proof ignores only that content-free placeholder, never a reply,
      // a tool call, thinking, or an error. Ordinary launch proof stays strict.
      if (restart && !matched && Array.isArray(message.content) && message.content.length === 0 && (message.stopReason === undefined || message.stopReason === "stop") && message.errorMessage === undefined) continue;
      // An active goal wakes the fork before the prompt; that turn's replies are the goal's, not a substitute.
      if (restart && !matched && goalWake && message.stopReason !== "error" && message.errorMessage === undefined) continue;
      if (!matched) return { state: "unproven", failureKind: "wrong_boundary", detail: "wrong boundary: assistant precedes intended prompt" };
      if (message.stopReason === "error" || message.errorMessage !== undefined) return { state: "unproven", failureKind: "assistant_error", detail: `first assistant error: ${message.errorMessage || message.stopReason}`.replace(/\s+/g, " ").slice(0, 1000) };
      return { state: "proven", detail: "matching user entry and clean first assistant" };
    }
  }
  return { state: "waiting", failureKind: matched ? "assistant_timeout" : "missing_prompt", detail: matched ? "no first turn within 90 s" : "no matching user entry within 90 s" };
}

const proveFirstTurn = (path: string, offset: number, prompt: string, proof: Proof, exactPrompt = false, network = false, restart = false, working?: Effect.Effect<boolean, never, Herdr>) => Effect.gen(function* () {
  if (proof.state !== "proven") return proof;
  const env = yield* MusterEnv;
  const started = env.now().getTime();
  let slept = 0;
  let limit = FIRST_TURN_MS;
  while (true) {
    const read = yield* sessionSlice(path, offset, 0, Math.max(1, limit - Math.max(slept, env.now().getTime() - started))).pipe(Effect.result);
    if (read._tag === "Failure") return { state: "unproven", submission: "submitted", firstTurn: true, failureKind: read.failure.code === "wrong_boundary" ? "wrong_boundary" : "unreadable_slice", detail: read.failure.message } satisfies Proof;
    const slice = read.success;
    if (slice.size < offset) return { state: "unproven", submission: "submitted", firstTurn: true, failureKind: "wrong_boundary", detail: "wrong boundary: session journal truncated" } satisfies Proof;
    const result = firstTurnDetail(slice.text, prompt, exactPrompt, network, restart);
    if (result.state === "proven") return proof;
    if (result.state === "unproven") return { state: "unproven", submission: "submitted", firstTurn: true, failureKind: result.failureKind, detail: result.detail } satisfies Proof;
    const elapsed = () => Math.max(slept, env.now().getTime() - started);
    const expired = function* () {
      // Only a delivered prompt still being answered earns more time; a missing prompt or an idle pane does not.
      if (elapsed() >= limit && working && result.failureKind === "assistant_timeout" && limit < FIRST_TURN_WORKING_MAX_MS && (yield* working)) limit = Math.min(FIRST_TURN_WORKING_MAX_MS, elapsed() + FIRST_TURN_MS);
      return elapsed() >= limit;
    };
    const timedOut = () => ({ state: "unproven", submission: "submitted", firstTurn: true, failureKind: result.failureKind, detail: limit > FIRST_TURN_MS ? `no first turn within ${Math.round(limit / 1000)} s (the pane stopped working or reached the cap)` : result.detail }) satisfies Proof;
    if (yield* expired()) return timedOut();
    const delay = Math.min(1000, limit - elapsed());
    yield* env.sleep(delay);
    slept += delay;
    if (yield* expired()) return timedOut();
  }
});

/** Herdr says the pane's agent is working now. A failed read is not proof of life. */
export const paneWorking = (paneId: string) => waitWorking(paneId, 1_000).pipe(Effect.catch(() => Effect.succeed(false)));

/** Fork and restore copy/retain the old journal. Count it before starting, never after. */
export const inheritedStartEntries = (path: string | null) => path ? Effect.gen(function* () {
  const proc = yield* Proc;
  const result = yield* proc.run("node", ["-e", `const fs=require('node:fs');const fd=fs.openSync(process.argv[1],'r');try{const b=Buffer.alloc(65536);let n,count=0,nonempty=false;while((n=fs.readSync(fd,b,0,b.length,null))>0){for(let i=0;i<n;i++){const c=b[i];if(c===10){if(nonempty)count++;nonempty=false}else if(c!==9&&c!==13&&c!==32)nonempty=true}}process.stdout.write(JSON.stringify(count))}finally{fs.closeSync(fd)}`, path], { cwd: "/", timeoutMs: 10_000 });
  if (result.code !== 0) return yield* new HerdrFailure({ operation: "first-turn", code: null, message: "inherited session journal unreadable" });
  return yield* Effect.try({ try: () => decodeSessionEntryCount(JSON.parse(result.stdout)), catch: () => new HerdrFailure({ operation: "first-turn", code: null, message: "invalid inherited session entry count" }) });
}) : Effect.succeed(1);

/** Pi writes no journal until its first assistant entry, so a missing file or boundary means wait, not fail. */
const startBoundary = (path: string, inheritedEntries: number) => Effect.gen(function* () {
  const env = yield* MusterEnv;
  const started = env.now().getTime();
  let slept = 0;
  while (true) {
    const slice = yield* sessionSlice(path, 0, inheritedEntries, Math.max(1, FIRST_TURN_MS - Math.max(slept, env.now().getTime() - started))).pipe(Effect.result);
    if (slice._tag === "Success") return slice.success;
    if (slice.failure.code !== "journal_missing" && slice.failure.code !== "wrong_boundary") return yield* slice.failure;
    const elapsed = Math.max(slept, env.now().getTime() - started);
    if (elapsed >= FIRST_TURN_MS) return yield* new HerdrFailure({ operation: "first-turn", code: slice.failure.code, message: slice.failure.code === "wrong_boundary" ? slice.failure.message : "no session journal entries within 90 s" });
    const delay = Math.min(1000, FIRST_TURN_MS - elapsed);
    yield* env.sleep(delay);
    slept += delay;
    if (Math.max(slept, env.now().getTime() - started) >= FIRST_TURN_MS) return yield* new HerdrFailure({ operation: "first-turn", code: slice.failure.code, message: slice.failure.code === "wrong_boundary" ? slice.failure.message : "no session journal entries within 90 s" });
  }
});

/** The start argv is already submitted. Only new journal entries can prove it. */
export const proveStartedPrompt = (path: string, prompt: string, inheritedEntries: number, repairPrompt = prompt, network = false, restart = false, working?: Effect.Effect<boolean, never, Herdr>) =>
  startBoundary(path, inheritedEntries).pipe(
    Effect.flatMap(slice => slice
      ? proveFirstTurn(path, slice.size - Buffer.byteLength(slice.text), prompt, network ? { state: "proven", via: "network" } : { state: "proven", via: "argv" }, true, network, restart, working)
      : Effect.succeed<Proof>({ state: "unproven", submission: "submitted", firstTurn: true, failureKind: "discovery_timeout", detail: "discovery timeout: no session journal entries within 90 s" })),
    Effect.catch(error => Effect.succeed<Proof>({ state: "unproven", submission: "submitted", firstTurn: true, failureKind: error.code === "wrong_boundary" ? "wrong_boundary" : error.code === "journal_missing" ? "discovery_timeout" : "unreadable_slice", detail: error.message })),
    Effect.map(proof => proof.state === "unproven" ? { ...proof, repairPrompt } : proof),
  );

/** The allocation receipt—not the filename pattern—is deletion authority. Proc runs on the writer's host. */
export const writeLaunchFile = (dir: string, script: string, suffix: "launch.sh" | "prompt.txt" | "context.prompt.txt" | "stderr.log" = "launch.sh", attempt: string = randomUUID()) => Effect.gen(function* () {
  const refusal = () => new HerdrFailure({ operation: "launch-script", code: null, message: "private launcher could not be copied and verified; no launch typed" });
  const id = yield* Effect.try({ try: () => decodeLaunchJobId(attempt), catch: refusal });
  const path = join(dir, `m-${id}.${suffix}`);
  const proc = yield* Proc;
  // The text goes on stdin: one argv string over 128 KiB is E2BIG, and a review brief sent with a prompt is bigger (fleet #431).
  const saved = yield* proc.run("node", ["-e", `const fs=require('node:fs');const text=fs.readFileSync(0).toString('utf8');fs.mkdirSync(process.argv[1],{recursive:true});const p=process.argv[2];const fd=fs.openSync(p,'wx+',0o600);
try { fs.writeFileSync(fd,text); const s=fs.fstatSync(fd,{bigint:true});
if(fs.readFileSync(p,'utf8')!==text||(s.mode&0o777n)!==0o600n)process.exitCode=1;
else process.stdout.write(JSON.stringify({path:p,dev:String(s.dev),ino:String(s.ino)})); } finally { fs.closeSync(fd); }`, dir, path], { cwd: "/", timeoutMs: 10_000, input: script });
  if (saved.code !== 0) return yield* refusal();
  return yield* Effect.try({ try: () => {
    const file = decodeLaunchFile(JSON.parse(saved.stdout));
    if (file.path !== path) throw new Error("launch allocation path mismatch");
    return file;
  }, catch: refusal });
});

export const retireLaunchFile = (file: LaunchFile) => Effect.gen(function* () {
  const proc = yield* Proc;
  const result = yield* proc.run("node", ["-e", `const fs=require('node:fs');const [file,dev,ino]=process.argv.slice(1);
try { const s=fs.lstatSync(file,{bigint:true});
  if(!s.isFile() || s.uid!==BigInt(process.getuid()) || (s.mode&0o777n)!==0o600n || String(s.dev)!==dev || String(s.ino)!==ino) process.exit(2);
  fs.unlinkSync(file);
} catch(error) { if(error.code!=='ENOENT') process.exit(3); }`, file.path, file.dev, file.ino], { cwd: "/", timeoutMs: 5_000 });
  return result.code === 0;
}).pipe(Effect.orElseSucceed(() => false));

/** Unlink the launcher first, then consume the atomically published receipt. A later writer sees no launcher and cleans itself. */
export const settleLauncher = (file: LaunchFile, home: string, receiptId: string) => retireLaunchFile(file).pipe(
  Effect.flatMap(removed => readPiReceipt(home, receiptId, removed)),
);

const waitWorking = (paneId: string, timeoutMs: number) =>
  call({
    method: "agent.wait",
    params: { target: paneId, until: ["working"], timeout_ms: timeoutMs },
    timeoutMs: timeoutMs + HERDR_TRANSPORT_GRACE_MS,
  }).pipe(Effect.map((result) => result.agent.agent_status === "working"));

/**
 * Submit once, then require Herdr to observe `working`. Pasting is not
 * delivery: a long paste can sit in the editor waiting for a second Enter, so
 * when proof fails on an idle agent Muster sends exactly one Enter (never the
 * text again) and waits once more.
 */
const checkProof = (paneId: string, via: "prompt" | "enter") => Effect.gen(function* () {
  const env = yield* MusterEnv;
  let warning: string | undefined;
  for (let pass = 0; pass < 2; pass++) {
    if (pass === 1) yield* env.sleep(3_000);
    const issue = modelOutputIssue(yield* paneRead(paneId, 20));
    if (issue?.severity === "error") return { state: "unproven", submission: "submitted", detail: `model error: ${issue.line}`, modelError: issue.line } satisfies Proof;
    if (issue) warning = issue.line;
  }
  return { state: "proven", via, ...(warning ? { warning } : {}) } satisfies Proof;
});

export const agentReadinessRefusal = (agent: AgentInfo, expectedName?: string) => {
  if (agent.launch_pending) return "pending";
  if (agent.agent !== "pi" || !agent.name || (expectedName !== undefined && agent.name !== expectedName)) return "foreign";
  if (agent.agent_status === "blocked" || agent.agent_status === "unknown") return agent.agent_status;
  return null;
};

export const agentReady = (agent: AgentInfo) => agent.agent_status === "idle" || agent.agent_status === "done";

/** The pointer in a user entry proves delivery, not consumption. Only a complete matching read result counts. */
function promptFileRead(journal: string, file: string, expected: string) {
  const calls = new Set<string>();
  for (const line of journal.split("\n").slice(0, -1)) {
    if (!line.trim()) continue;
    let message;
    try { message = decodeWatchdogEntry(JSON.parse(line)).message; } catch { return false; }
    if (!message) continue;
    if (message.role === "assistant" && Array.isArray(message.content)) {
      for (const part of message.content) {
        if (part.type === "toolCall" && part.name === "read" && part.arguments?.path === file && part.id) calls.add(part.id);
      }
    }
    if (message.role === "toolResult" && message.toolName === "read" && message.isError === false && message.toolCallId && calls.has(message.toolCallId) &&
        Array.isArray(message.content) && message.content.length === 1 && message.content[0]?.type === "text" && message.content[0].text === expected) return true;
  }
  return false;
}

export const promptWithProof = (paneId: string, text: string): Effect.Effect<Proof, HerdrFailure, Herdr | MusterEnv | Proc> =>
  Effect.gen(function* () {
    const env = yield* MusterEnv;
    const initial = yield* agentGet(paneId);
    const path = initial.agent_session?.kind === "path" ? initial.agent_session.value : null;
    const snapshot = path ? yield* sessionSlice(path, -1).pipe(Effect.catch(() => Effect.succeed(null))) : null;
    const contents = text;
    let allocation: LaunchFile | undefined;
    if (text.length > INLINE_PROMPT_MAX || text.includes("\n")) {
      if (!path || !snapshot) return { state: "unproven", submission: "uncertain", detail: "long work prompt cannot be saved without session state; no text typed" } satisfies Proof;
      const sessionsAt = path.indexOf("/.pi/agent/sessions/");
      const stateDir = sessionsAt >= 0 ? `${path.slice(0, sessionsAt)}/.pi/agent` : dirname(path);
      const saved = yield* writeLaunchFile(stateDir, text, "prompt.txt").pipe(Effect.orElseSucceed(() => null));
      if (!saved) return { state: "unproven", submission: "uncertain", detail: "long work prompt file could not be copied and verified; no text typed" } satisfies Proof;
      allocation = saved;
      text = `Read the complete work prompt at ${saved.path}. Do the work it describes.`;
      if (text.length > INLINE_PROMPT_MAX) {
        yield* retireLaunchFile(saved); // No pointer was typed or returned for repair.
        return { state: "unproven", submission: "uncertain", detail: "work prompt pointer exceeds safe inline length; no text typed" } satisfies Proof;
      }
    }
    const finish = (proof: Proof) => (path && snapshot ? proveFirstTurn(path, snapshot.size, text, proof) : Effect.succeed<Proof>(proof.state === "proven" ? { state: "unproven", submission: "submitted", firstTurn: true, detail: "first turn not checked: session file unavailable" } : proof)).pipe(Effect.map(result => result.state === "unproven" ? { ...result, repairPrompt: text } : result), Effect.tap(result => Effect.gen(function* () {
      if (result.state !== "proven" || !allocation || !path || !snapshot) return;
      const journal = yield* sessionSlice(path, snapshot.size, 0, 5000).pipe(Effect.orElseSucceed(() => null));
      if (journal && promptFileRead(journal.text, allocation.path, contents)) yield* retireLaunchFile(allocation);
    })));
    const started = env.now().getTime();
    let slept = 0;
    const remaining = () => Math.max(0, PROOF_OF_LIFE_MS - Math.max(slept, env.now().getTime() - started));
    // pending -> submitted (idle/done) | working; only accepted submissions may send recovery Enter.
    let submission: "pending" | "idle" | "working" = "pending";
    let refusal: string | null = null;
    while (remaining() > 0) {
      const agent = yield* agentGet(paneId).pipe(Effect.catchIf(
        error => isCode(error, "agent_not_ready", "agent_not_found", "not_found"),
        () => Effect.succeed(null),
      ));
      refusal = agent ? agentReadinessRefusal(agent) : "unknown";
      if (agent && refusal && refusal !== "pending") return yield* finish({
        state: "unproven", submission: "uncertain", detail: `Herdr readiness refused: ${refusal}; no text was typed.`,
      });
      if (remaining() > 0 && agent && !refusal && agentReady(agent)) {
        // Herdr checks foreground identity again before typing. Only this rejection
        // is safe to retry: a successful or uncertain submission never repeats text.
        const outcome = yield* call({
          method: "agent.prompt",
          params: { target: paneId, text, wait: { until: ["working"], timeout_ms: remaining() } },
          timeoutMs: remaining() + HERDR_TRANSPORT_GRACE_MS,
        }).pipe(
          Effect.map(result => ({ ready: true, working: result.agent.agent_status === "working" })),
          Effect.catchIf(error => isCode(error, "agent_not_ready"), () => Effect.succeed({ ready: false, working: false })),
          Effect.catchIf(error => isCode(error, "agent_prompt_stalled"), () => waitWorking(paneId, Math.max(1, remaining())).pipe(
            Effect.orElseSucceed(() => false), Effect.map(working => ({ ready: true, working })),
          )),
        );
        if (outcome.ready) { submission = outcome.working ? "working" : "idle"; break; }
      }
      const delay = Math.min(NAME_READY_STEP_MS, remaining());
      yield* env.sleep(delay);
      slept += delay;
    }
    if (submission === "pending") return yield* finish({
      state: "unproven", submission: "uncertain",
      detail: `Herdr did not accept the prompt within ${PROOF_OF_LIFE_MS} ms${refusal ? `: ${refusal}` : ""}; no text was typed.`,
    });
    if (submission === "working") return yield* finish(yield* checkProof(paneId, "prompt"));
    const recovered = yield* paneSendKeys(paneId, ["Enter"]).pipe(
      Effect.andThen(waitWorking(paneId, 15_000)),
      Effect.orElseSucceed(() => false),
    );
    if (recovered) return yield* finish(yield* checkProof(paneId, "enter"));
    return yield* finish({
      state: "unproven",
      submission: "submitted",
      detail: "Herdr never observed working after submit plus one Enter. Do not resend blindly; read the pane.",
    });
  });
