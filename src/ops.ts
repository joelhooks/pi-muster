import { createHash, randomUUID } from "node:crypto";
import { turnLog, turnUnsupported } from "./turn-wake.ts";
import { WORKER_SCOPE_SCRIPT } from "./worker-scope.ts";
import { armDeskWake, deskWake, needsRenewal } from "./desk-wake-gate.ts";
import { deskWakeConfigRefusal, deskWakeRefusal, DRAIN_ENV, MIN_DESK_IDLE_MS, readSleepDrain, UNREADABLE_SLEEP_JOURNAL, WAKE_PROMPT, sleepJournal, sleepRefusals, wakeNoticeText } from "./desk-sleep.ts";
import { WAKE_MODEL_ERROR } from "../bin/muster-restore-args.mjs";
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, chmodSync, fsyncSync, closeSync, openSync, readSync, fstatSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { availableParallelism, homedir, loadavg, tmpdir } from "node:os";
import { stripVTControlCharacters } from "node:util";
import { fileURLToPath } from "node:url";

import { Cause, Effect, Schema } from "effect";
import { parseSessionEntries } from "@earendil-works/pi-coding-agent";
import { PaneInfoSchema } from "@joelhooks/pi-bellwether/herdr-client";

import {
  agentEnv,
  buildArgv,
  compactAlarm,
  extensionsFor,
  keepsSessionsPrivate,
  localScopeEnv,
  mintSessionId,
  profileFor,
  sessionDirFor,
  sessionIdFromFile,
  shellPrelude,
  shellQuote,
  slimProblem,
  slimWatchNote,
} from "./argv.ts";
import type { LaunchKind, ProfileInput } from "./argv.ts";
import { appendDesk, deskRecord, queuePath, readDesk } from "./desk.ts";
import { DESK_MIRROR_TIMEOUT_MS, deskMirrorAskId, deskMirrored, deskMirrorItem, sendDeskMirrorItem, withDeskAsker, type DeskPostChoice } from "./desk-inbox.ts";
import type { DeskDecisionFields } from "./domain.ts";
import { AUTOLAND_CAP, autolandDue, autolandEligible, findLanding, landingEvidence } from "./autoland.ts";
import type { LaunchJob, RetainedLaunchFile, AgentRow, CheckOutcome, DeskItem, DeskKind, Lane, LaunchProfile, Mode, Packet, PacketGate, PeonPacketSource, PeonExportReceipt, PaneBinding, Project, RestoreCommand, Role, ScratchVerdict, Thinking } from "./domain.ts";
import { decodeWatchdogProbes, decodeWatchdogTails, decodePacketCorrection, decodePacketReportText, decodePeonIntake, GateReceipt, Project as ProjectSchema, SessionId, CACHE_WARM_CADENCE_MINUTES, MAX_CADENCE_MINUTES, TERMINAL_PACKET_STATES, decodeAgentName, decodeDeployLevel, decodeDeployRule, DEPLOY_RULE_CAPS, decodePolicy, decodeSlug, effectivePolicy, isTempPath, mergePolicy, policyComms, silenceLimits, unknownCommsNote } from "./domain.ts";
import { GuardFailed, IllegalTransition, InputError, NotFound, PacketCheckFailed, ProcError, StoreError } from "./errors.ts";
import { busyQueue, gatesLine } from "./fleet.ts";
import { fleetRunner, fleetStatus } from "./fleet-gate.ts";
import {
  agentRename,
  agentGet,
  inheritedStartEntries,
  proveStartedPrompt,
  paneWorking,
  writeLaunchFile,
  retireLaunchFile,
  settleLauncher,
  paneClose,
  paneGet,
  paneList,
  paneRead,
  paneRename,
  paneRun,
  paneSendKeys,
  paneSplit,
  promptWithProof,
  snapshotRestartSession,
  piReceiptSuffix,
  readPiReceipt,
  reportTokens,
  tabCreate,
  tabList,
  workspaceCreate,
  workspaceList,
  workspaceRename,
} from "./herdr.ts";
import type { PaneInfo, Proof } from "./herdr.ts";
import { untilJournalLines } from "./restart-snapshot.ts";
import { effectiveDistill, fleetDistill, restartDistill, restartToolsSettled } from "./restart-distill.ts";
import type { AgentEvent } from "./machines.ts";
import { PANE_GONE_STATES, PROCESS_STATES, stepPacket, stepLaunchJob, stepAgent, stepDelivery, stepLane, stepProject } from "./machines.ts";
import { basePathsExceptLanding, blindReviewNote, changedLines, evidenceNote, reviewBrief, staleEvidence } from "./packet-evidence.ts";
import { peonCurrentReceipt, peonCustodyAlarm, peonKey, peonLocalProc, peonSourceRepo, samePeonReceipt, withPeonBundle, withSourceLandLock } from "./peon-packet.ts";
import { DEFAULT_GENERATED, isGenerated, isTranscriptPath, transcriptRescueScript, failures, parsePorcelainZ, sha256File, sourceOf, verifyCommitBranch, verifyGoneClone, verifyPacket } from "./packet.ts";

import { localWakeRefusal, localWorkerWrap, wrapForName, savedMachines, remotePullReceipt, sidecarRoots, sidecarRootsScript, cleanupRemoteBrief, cloneUrl, transferredBriefSource, decodeRemoteNote, defaultCloneMachine, machineConfig, mapPath, mapWorkerPath, onRemote, prerequisites, readyForRemoteLaunch, remoteNode, sshProc, syncRemoteBrief, withMachineLaunchLock, launchReservationKey, liveLaunchReservations, reserveLaunch } from "./remote.ts";
import { DEFAULT_GATE_TIMEOUT_MIN, placeAgent, codemodeNote, laneLaunchPolicy, badToolNames, decodeCallsignClaim, decodeCallsignRelease, decodeToolLoadout, withRoleLaunch } from "./domain.ts";
import { decodeAgentRow, decodeRemotePacket, decodeAgentLaunchRequest, decodeLaunchJob, decodeLaunchJobId, decodeRetainedLaunchFiles, decodeWakeIdentity, decodeCrashFiles, decodePiProcessVerdict } from "./domain.ts";
import { remoteCommsEnvironment } from "./comms.ts";
import { OWNER_ALIASES, ownerName, ownerSelfName, registeredCatalogs, rowRatkingName, subscribedSwitchboards } from "./comms-ratking.ts";
import { readerJournalBinding, type ReaderJournalBinding } from "./comms-probe.ts";
import { type LaunchMailResult, launchOwnerRatkingName, ratkingCliPath, sendLaunchMail } from "./launch-mail.ts";
import { BOT_EMAIL, BOT_NAME, Comms, MusterEnv, Proc, git, must, type ProcShape } from "./runtime.ts";
import { CACHE_TTL_MS, readSessionCost, sessionMtimeMs } from "./session-file.ts";
import type { SessionCost } from "./session-file.ts";
import { CRASH_FILES_SCRIPT, PI_ATTEMPT_SCRIPT, PI_PROCESS_SCAN, PI_PROCESS_SCRIPT, PI_ROW_SCRIPT, crashLogMatch, lastSessionEntry, localCrashFiles } from "./pane-crash.ts";
import { nudgeSwitchboards } from "./switchboard-ops.ts";
import { deliverOwnerItem } from "./owner-queue.ts";
import { probeOrder, reusableJudgment, watchdogHead, remoteWatchdogScript, artifactMtime, judgeProgress, previousJudgment, progressFlags, sessionProgress, watchdogFingerprint, watchdogLimits, watchdogTail, workingRow, type WatchdogJudge } from "./watchdog.ts";
import { CAPTURE_REFRESH_MARK, captureRefreshNote, nudgeKeys, nudgeNote, silenceAlarm, silenceDecision } from "./silence.ts";
import { loadRoster } from "./roster.ts";
import { launchDefaults } from "./fleet-steer.ts";
import { retroJudgeModel } from "./retro-cadence.ts";
import { checkRunnableModel, checkRestoreContext, deskModelRefusal, modelAliases, resolveModel, modelOutputIssue } from "./models.ts";
import { parseSessionModel, restoreProfile, SESSION_MODEL_READ_SCRIPT } from "./session-model.ts";
import { readToolLoadout, TOOL_LOADOUT_READ_SCRIPT, toolLoadoutVerdict } from "./tool-loadout.ts";
import { resolveSkills, skillIndex, withHiddenSkills } from "./skills.ts";
import { registerProject } from "./switchboard-ops.ts";
import { ARCHIVE_AFTER_MS, archiveFinished, openArchive, recall } from "./archive.ts";
import { dataDir, projectPath, closedDir, create, exists, load, mutate, reportsDir } from "./store.ts";
import { readRegistry } from "./registry.ts";
import { watchFallback } from "./desk-local.ts";
import { pushRemoteBinding, stderrClass, syncRemoteBindings } from "./remote.ts";
import { TOKEN_SOURCE, TOKEN_TTL_MS, awaitingProof, deriveTokens, lacksTurnEvidence, deployPosture, deployPostureLine, laneDeployLevel, flowLine, landedNotLive, openDeskItems, parkedOnJoel, wipRefusal } from "./tokens.ts";
import { forkSessionAt } from "./session-tree.ts";
import { traceProjectTasks, type TaskTrace } from "./task-status.ts";
import type { LiveCounts } from "./tokens.ts";
import type { DeployLevel, ScopeLease } from "./domain.ts";
import { TEMP_ROOTS, decodeScratchVerdict } from "./domain.ts";
import { SCRATCH_OWNED, SCRATCH_REMOVED, SCRATCH_REMOVE_FILE, SCRATCH_ROW_CHANGED, ownedScratch, placeScratch, recordedScratch, removingPath, scratchLaunchNote, scratchOutcome, scratchRoot, scratchRoots } from "./scratch.ts";
import { PR_DISPOSITION_EVENT, closeSupersededPull, dispositionDetail, githubRepo, prCloseoutPlan, type CloseoutPlan, type PrCloseoutInput } from "./pr-disposition.ts";
import { acquireWorkScope, mirrorPrDisposition, releaseWorkScope, workHostConfig } from "./work-host.ts";

const MAX_WORKERS_PER_TAB = 4;
/**
 * A full lane tab, as a prompt. Asked before any clone is allocated (rule hunt, 2026-10-17; drovr, 2026-10-12: the refusal
 * came after the clone, and every retry failed on "already exists"). Pi will not start in a narrower pane.
 */
const tabFullPrompt = (lane: string, workers: readonly AgentRow[], where = "") =>
  `lane ${lane}${where} already has ${workers.length} worker panes (${workers.map(agent => agent.name).join(", ")}); Pi will not start in a narrower pane, so nothing was allocated. ` +
  `Next: agent_close a finished worker, or lane_open a new lane (e.g. slug "${lane}-2") and launch there.`;
/** pi-notes' own runtime state in any repo a Pi runs in (session binding, status, trace log). Other bridge files, such as receipts, may hold review work. */
const NOTES_BRIDGE_RUNTIME: readonly string[] = [".pi/notes-bridge/events.jsonl", ".pi/notes-bridge/session.json", ".pi/notes-bridge/status.json"];
/**
 * pi-notes' render cache (README: "Generated SVGs live in ignored local cache `.pi/notes-cache/diagrams/`"); it rebuilds
 * on its own, on any machine. Fleet-desk census, 2026-12-14: 184 drovr judge clones were kept only for its diagrams.
 */
const NOTES_CACHE = ".pi/notes-cache/";
/**
 * A gate's time limit comes from project policy (rule hunt, 2026-10-17: a fixed 45 minutes cut off slower suites).
 * Running past it is a prompt naming the policy to raise, not a bare timeout.
 */
/** Lines Muster reads from a worker-worktree create receipt, wherever they fall in it. */
export const CLONE_RECEIPT_KEYS = "^(allocation-intent|allocation-source|base|worktree|branch|backend|slim|source|author|harvest|remove):";
export const lastLineMatch = (text: string, pattern: RegExp): RegExpExecArray | undefined => [...text.matchAll(pattern)].at(-1) as RegExpExecArray | undefined;

export const gateTimeoutMs = (project: Project) => (project.policy?.gateTimeoutMin ?? DEFAULT_GATE_TIMEOUT_MIN) * 60_000;
const gateTimedOut = (project: Project) => (error: { readonly message: string }) => /^timed out after/.test(error.message)
  ? new GuardFailed({ guard: "gate-timeout", message: `gate ran past ${gateTimeoutMs(project) / 60_000} minutes and was stopped; nothing was landed. If the suite is slow rather than hung, raise it with project_update policy: { gateTimeoutMin: N } and packet_land again.` })
  : null;
const CLOSE_READ_LINES = 40;
/** Pi expands @files before its first message; extra instructions travel in one complete file. */
const startPrompt = (row: AgentRow, prompt: string | undefined, dir: string, attempt: string) => Effect.gen(function* () {
  let text = workPrompt(row, prompt);
  if (!text) return { expected: undefined };
  // An explicit prompt stands alone when the row's brief was retired since launch (tailscale/desk, 2026-12-18).
  const proc = yield* Proc;
  const attach = !!row.brief && (prompt === undefined || (yield* proc.run("test", ["-f", row.brief], { cwd: row.cwd, timeoutMs: 10_000 })).code === 0);
  if (row.brief && attach) {
    const contents = yield* must("node", ["-e", "process.stdout.write(require('node:fs').readFileSync(process.argv[1],'utf8'))", row.brief], { cwd: row.cwd, timeoutMs: 10_000 });
    if (prompt === undefined && !row.side) return { promptFile: row.brief, expected: `<file name="${row.brief}">\n${contents}\n</file>\n`, repairPrompt: `Read the complete work prompt at ${row.brief}. Do the work it describes.` };
    text = `${text}\n\n<file name="${row.brief}">\n${contents}\n</file>`;
  }
  if (text.length > 800 || text.includes("\n") || text.startsWith("@")) {
    const allocation = yield* writeLaunchFile(dir, text, "prompt.txt", attempt);
    const path = allocation.path;
    return { allocation, promptFile: path, expected: `<file name="${path}">\n${text}\n</file>\n`, repairPrompt: `Read the complete work prompt at ${path}. Do the work it describes.` };
  }
  return { prompt: text, expected: text, repairPrompt: text };
});


/** The role policy in force now, with its prompt files mapped onto the row's machine. A bad value refuses the launch. */
const roleLaunchProfile = <P extends LaunchProfile>(profile: P, project: Project, role: Role, lane: string | undefined, map: (path: string) => string = path => path) =>
  Effect.try({ try: () => withRoleLaunch(profile, laneLaunchPolicy(project.policy, project.lanes.find(candidate => candidate.slug === lane), role), role), catch: error => new InputError({ message: `role policy: ${error instanceof Error ? error.message : String(error)}` }) })
    .pipe(Effect.map(next => next.policy?.appendSystemPrompt ? { ...next, policy: { ...next.policy, appendSystemPrompt: next.policy.appendSystemPrompt.map(map) } } : next));

const readSessionText = (file: string | null, remote: boolean): Effect.Effect<string, InputError | ProcError, Proc> => !file ? Effect.succeed("") : remote
  ? must("node", ["--input-type=module", "-e", SESSION_MODEL_READ_SCRIPT, file], { cwd: "/", timeoutMs: 20_000 })
  : Effect.try({ try: () => readFileSync(file, "utf8"), catch: error => new InputError({ message: String(error) }) });

/**
 * Pi silently clamps a thinking level its model catalog does not list. 14 Sol workers launched at xhigh ran at high
 * because models.json had no thinkingLevelMap (Overthruster, 2026-10-16). The session's newest thinking_level_change is the truth.
 */
export function thinkingClampNote(requested: Thinking | null | undefined, effective: Thinking | undefined): string | null {
  if (!requested || !effective || requested === effective) return null;
  return `⚠ thinking clamped: requested ${requested}, effective ${effective}. Pi's model catalog does not list ${requested} for this model (check models.json thinkingLevelMap), then restart the row with thinking: "${requested}".`;
}

/** Best effort after the first turn: an unreadable session says so instead of failing a live launch. */
const thinkingClamp = (file: string | null, requested: Thinking | null | undefined, remote: boolean) =>
  !file || !requested ? Effect.succeed(null) : readSessionText(file, remote).pipe(
    Effect.map(text => thinkingClampNote(requested, parseSessionModel(text).thinking)),
    Effect.catch(error => Effect.succeed(`thinking level unchecked: ${error.message}`)));

/** A role policy's listed tool that the session never activated fails the launch or restart; see tool-loadout.ts. */
const toolLoadoutCheck = (file: string | null, requested: readonly string[] | undefined, remote: boolean): Effect.Effect<{ failure: string | null; note: string | null }, never, Proc> =>
  !file || !requested?.length ? Effect.succeed({ failure: null, note: null }) : (remote
    ? must("node", ["--input-type=module", "-e", TOOL_LOADOUT_READ_SCRIPT, file], { cwd: "/", timeoutMs: 20_000 }).pipe(Effect.flatMap(text => decodeJsonWith(decodeToolLoadout, text)))
    : Effect.try({ try: () => readToolLoadout(file), catch: error => new InputError({ message: String(error) }) })).pipe(
    Effect.map(loadout => toolLoadoutVerdict(requested, loadout)),
    Effect.catch(error => Effect.succeed({ failure: null, note: `tool loadout unchecked: ${error.message}` })));

/** Where a row's tool list came from, so a loadout refusal names the setting to fix (Tin-Tin, #50 review). */
const toolListSource = (project: Project, row: Pick<AgentRow, "role" | "lane">) =>
  row.role === "worker" && project.lanes.find(lane => lane.slug === row.lane)?.workerTools?.length
    ? `lane ${row.lane} workerTools with lane_open` : `policy.roles.${row.role}.tools with project_update`;
const toolLoadoutNext = (project: Project, row: AgentRow) => `fix ${toolListSource(project, row)} (or the extension that registers the tool), then close this row with agent_close ${JSON.stringify(row.name)} and launch again`;

const sessionRestore = (profile: LaunchProfile, file: string | null, project: Project, role: Role, roster?: import("./domain.ts").Roster, params: Pick<AgentLaunchInput, "model" | "thinking"> = {}, remote = false) => Effect.gen(function* () {
  const notes: string[] = [];
  const text = yield* readSessionText(file, remote).pipe(Effect.catch(error => Effect.sync(() => { notes.push(`session model unavailable: ${error.message}; warning: using launch profile`); return ""; })));
  const live = parseSessionModel(text);
  const selected = yield* decodeWith(() => restoreProfile({ profile, live, roster, project: project.slug, role, ...params }), null);
  return { ...selected, live, notes: [...notes, selected.note] };
});

/**
 * The remote row's scratch note names the cleanup method. dcg denies `rm -rf` and `find -delete` under home, and a
 * path-scoped dcg allow doesn't scope its target, so a worker told only "clean it" piled scratch up (remote1, 2026-10-15).
 */
export function scratchCleanupNote(scratch: string): string {
  return `Your scratch path is ${scratch}. This row owns it. Leave disposable scratch there: agent_close deletes the whole directory when the row closes, unless it holds git metadata. Move anything that must survive out of it before you report, and say where. Do not delete or trash scratch yourself: no \`rm -rf\`, no \`find -delete\`, no \`gio trash\` (the Trash is never emptied and fills the host's disk). Testing planted faults? Reuse one copy: plant a fault, run, save the result, put the file back, then plant the next. If faults must run side by side, share a few copies between them and have the test script remove its own copies when it ends. Don't keep copies from an earlier round.`;
}

/** Deletes a closed row's remote scratch on its host (pennywise, 2026-12-14: rows told to \`gio trash\` their scratch piled
 * 150 GiB into a Trash nothing empties). Walks without following links; any \`.git\` keeps the whole directory. Prints one JSON line. */
export const SCRATCH_REMOVE_SCRIPT = `import {existsSync,lstatSync,readdirSync,rmSync} from 'node:fs';
const dir=process.argv[1]; const out=v=>console.log(JSON.stringify(v));
if(!existsSync(dir)) { out({result:'absent'}); process.exit(0); }
const top=lstatSync(dir); if(!top.isDirectory()||top.isSymbolicLink()) { out({result:'kept',why:'not a plain directory'}); process.exit(0); }
let files=0, bytes=0; const stack=[Buffer.from(dir)];
while(stack.length){ const cur=stack.pop(); for(const name of readdirSync(cur,{encoding:'buffer'})){ const path=Buffer.concat([cur,Buffer.from('/'),name]);
  if(name.toString()==='.git') { out({result:'kept',why:'git metadata at '+path.toString().slice(dir.length+1)}); process.exit(0); }
  const st=lstatSync(path); if(st.isDirectory()) stack.push(path); else { files++; bytes+=st.size; } } }
rmSync(dir,{recursive:true}); out({result:'removed',files,bytes});`;
const scratchReceipt = (scratch: string, raw: string) => {
  try {
    const got = JSON.parse(raw.trim().split("\n").at(-1) ?? "") as { result?: string; why?: string; files?: number; bytes?: number };
    if (got.result === "removed") return `owned scratch removed: ${scratch} (${got.files ?? 0} files, ${Math.round((got.bytes ?? 0) / 1048576)} MiB)`;
    if (got.result === "absent") return `no scratch left: ${scratch}`;
    return `scratch kept: ${scratch}: ${got.why ?? "unknown"}; remove it by hand if it is disposable`;
  } catch { return `scratch kept: ${scratch}: no readable receipt from the host`; }
};

/** Current and legacy scratch note paths. This filters profile inputs; it does not authorize deletion. */
export const isScratchNote = (path: string, promptDir: string) => dirname(path) === promptDir && /^m-[0-9a-f-]{36}\.(?:context\.)?prompt\.txt$/.test(basename(path));

/** A brief written in the same tool batch can land a moment after the launch reads it; wait briefly before refusing. */
export const readableBrief = (brief: string) => Effect.gen(function* () {
  const check = () => { const fd = openSync(brief, "r"); try { if (!fstatSync(fd).isFile()) throw new Error("brief is not a file"); } finally { closeSync(fd); } };
  for (let attempt = 0; ; attempt++) {
    const failure = yield* Effect.try({ try: check, catch: error => error }).pipe(Effect.match({ onFailure: error => error, onSuccess: () => null }));
    if (failure === null) return;
    const missing = typeof failure === "object" && failure !== null && "code" in failure && failure.code === "ENOENT";
    if (!missing || attempt >= 10) return yield* new InputError({ message: `brief is not readable: ${String(failure)}` });
    yield* Effect.sleep("300 millis");
  }
});

const suspectWakeShell = (pane: PaneInfo) => pane.agent_status === "working" || pane.terminal_title?.startsWith("π") || pane.terminal_title_stripped?.startsWith("π");
const guardLaunchShell = (paneId: string, terminalId?: string, prior?: AgentRow) => Effect.gen(function* () {
  const pane = yield* paneGet(paneId);
  if (!pane) return yield* input(`launch pane ${paneId} is gone`);
  const changed = () => input("wake pane is no longer the reserved shell");
  if (terminalId !== undefined && (pane.terminal_id !== terminalId || !idleRestoreShell(pane, prior))) return yield* changed();
  // Manual recovery can encounter the previous Pi's cached session path after the process has gone.
  if (terminalId !== undefined && pane.agent_session && prior) {
    if ((yield* probePiProcess("", paneId, `${pane.workspace_id}:${paneId}`, prior.pane?.paneId ?? "")) !== "absent") return yield* changed();
    const confirmed = yield* paneGet(paneId);
    if (confirmed?.terminal_id !== terminalId || !idleRestoreShell(confirmed, prior)) return yield* changed();
  }
  if (pane.agent) return yield* input(`launch pane ${paneId} still hosts agent ${pane.agent}; close or adopt it before starting another Pi`);
});

/** An error raised before the launch command was typed into the pane. No Pi of ours can be in that pane: whatever
 * Herdr shows there is foreign, so a launch job never credits it as a started Pi. The mark is the error's own tag, so
 * it survives any layer that maps the error and keeps it. */
export class LaunchNotTyped extends Schema.TaggedError<LaunchNotTyped>()("LaunchNotTyped", {
  message: Schema.String,
}) {}
export const failedBeforeTyping = (error: unknown) => typeof error === "object" && error !== null && (error as { _tag?: unknown })._tag === "LaunchNotTyped";
/** Job launches only: the foreground tool keeps the original error and tag. */
const markBeforeTyping = (jobId: string | undefined) => (error: { readonly message: string }) => jobId === undefined ? error : new LaunchNotTyped({ message: error.message });

// ---------- remote lanes (the owner catalog always stays local) ----------

const remoteAgentEnv = (project: Project, row: AgentRow, machine: import("./domain.ts").MachineConfig) => ({
  ...agentEnv(project, row), ...machine.env, ...remoteCommsEnvironment(project, machine),
});

interface WakeLaunch { reason: string; minutes: number; onInput: (row: AgentRow) => void; localSnapshot?: AgentRow; chargeLocalAttempt?: Effect.Effect<void, WakeRestoreStop> }
const remoteLaunch = (dir: string, catalog: Project, params: Omit<AgentLaunchInput, "action"> & { action: LaunchKind | "adopt" }, nameOfMachine: string, jobId?: string, wake?: WakeLaunch) => {
  const lockNotes: string[] = [];
  const key = launchReservationKey(catalog.dir, params.name);
  // The machine lock covers only this count and, below, pane allocation. The probe, clone and Pi start run outside it;
  // the reservation keeps this launch counted until it ends.
  const admit = withMachineLaunchLock(nameOfMachine, Effect.gen(function* () {
    const env = yield* MusterEnv;
    const machine = yield* machineConfig(nameOfMachine);
    const live = yield* liveLaunchReservations(nameOfMachine);
    if (live.has(key)) {
      if (wake) return yield* new WakeRestoreStop({ result: "failed", message: "a launch already holds this row's reservation" });
      return yield* input(`row ${params.name}: another launch of it is in progress on ${nameOfMachine}; wait for its result before retrying`);
    }
    if (machine.maxPanes !== undefined) {
      const catalogs = [yield* load(dir)];
      const registered = yield* decodeWith(() => [...readRegistry(env.home).values()], null);
      for (const entry of registered) if (entry.dir !== catalog.dir && exists(entry.dir)) catalogs.push(yield* load(entry.dir));
      // A queued job's row is launching with no pane before it reaches this count; it counts by reservation once admitted.
      const open = new Set(catalogs.flatMap(catalog => catalog.agents
        .filter(row => row.machine === nameOfMachine && row.state !== "closed" && (row.pane || (row.state !== "launching" && row.state !== "restoring")))
        .map(row => launchReservationKey(catalog.dir, row.name))));
      for (const reserved of live) open.add(reserved);
      open.delete(key);
      if (open.size >= machine.maxPanes) return yield* input(`machine ${nameOfMachine}: maxPanes ${machine.maxPanes} reached (${open.size} open Muster rows or launches); close one before launching`);
    }
    return yield* reserveLaunch(nameOfMachine, key);
  }), text => lockNotes.push(text));
  return Effect.acquireUseRelease(admit, () => Effect.gen(function* () {
  const env = yield* MusterEnv;
  // A wake must re-read under the normal launch reservation, not launch from the initial probe's snapshot.
  const project = wake ? yield* load(dir) : catalog;
  const machine = yield* machineConfig(nameOfMachine);
  const wrap = wrapForName(machine.wrap, params.name);
  if (params.action === "adopt" || params.side || params.pane) return yield* input("remote launch does not adopt supplied panes or side desks");
  const name = yield* decodeWith(decodeAgentName, params.name);
  let existing = project.agents.find(row => row.name === name);
  const wakeSnapshot = wake ? existing : undefined;
  let wakeShell: PaneInfo | null = null;
  const callerProc = yield* Proc;
  if (wake) {
    if (!existing || project.slug !== catalog.slug || existing.machine !== nameOfMachine || existing.owner !== env.sessionId) return yield* new WakeRestoreStop({ result: "failed", message: "row changed during wake; probe again" });
    const inspected = yield* inspectWakeRestore(project, existing);
    existing = inspected.row;
    wakeShell = inspected.shell;
  } else if (params.action === "restore" && existing) existing = yield* recoverRestoreOnMachine(existing, project.dir);
  const parent = params.action === "fork" ? yield* findRow(project, params.from ?? "") : null;
  const role = params.role ?? parent?.role ?? existing?.role;
  const lane = yield* findLane(project, params.lane ?? parent?.lane ?? existing?.lane ?? "");
  if (lane.state !== "open") return yield* input(`lane ${lane.slug} is ${lane.state}`);
  if (!role) return yield* input("a remote agent needs a role");
  const standing = standingMetadata(role, params, existing);
  if (params.action === "restore" && !existing) return yield* input(`no row ${name} to restore`);
  if (params.action !== "restore" && existing && !["planned", "failed"].includes(existing.state) && !(existing.state === "interrupted" && !existing.sessionFile)) return yield* input(`row ${name} is ${existing.state}; restore it or choose another name`);
  if (parent && !parent.sessionFile) return yield* input("fork needs a parent session file");
  const custodyNotes: string[] = [];

  const source = lane.repo ?? project.dir;
  const remoteSource = mapPath(source, machine);
  const baseFetch = params.clone && params.action !== "restore" ? yield* baseRemoteFetch(source, lane.base) : null;
  custodyNotes.push(...lockNotes);
  const roster = (yield* loadRoster).roster;
  const label = params.label ?? claimedLabel(env.home, project.slug, name, role) ?? parent?.profile.label ?? existing?.profile.label;
  if (!label) return yield* input("a remote agent needs a label");
  const retroChoice = params.action === "restore" ? null : retroJudgeModel(roster, { kind: lane.kind, role, model: params.model });
  const model = params.model ?? retroChoice?.model ?? parent?.profile.model;
  const workerChoice = yield* launchDefaults({ home: env.home, now: env.now().getTime(), action: params.action, roster, policy: project.policy, role, model, slug: project.slug, workType: params.workType, critical: params.critical });
  const profile = profileFor(role, { ...(parent?.profile ?? existing?.profile), label,
    ...(retroChoice?.model ? { thinking: undefined } : {}),
    ...(params.action === "launch" && role === "worker" ? { model: workerChoice.defaults.model } : model !== undefined ? { model } : {}),
    ...(params.workType !== undefined ? { thinking: workerChoice.defaults.thinking } : {}),
    ...(params.thinking !== undefined ? { thinking: params.thinking } : {}),
    ...(params.skills !== undefined ? { skills: params.skills } : {}),
    ...(params.noSkills !== undefined ? { noSkills: params.noSkills } : {}), ...(params.slim !== undefined ? { slim: params.slim } : {}),
    ...(params.extensions !== undefined ? { extensions: params.action === "restore" ? mergedExtensions(existing?.profile.extensions, params.extensions) : params.extensions } : {}),
    ...(params.env !== undefined ? { env: params.env } : {}),
    ...(params.appendSystemPrompt !== undefined ? { appendSystemPrompt: params.appendSystemPrompt } : {}),
    ...(params.compactAt !== undefined ? { compactAt: params.compactAt } : {}),
  }, workerChoice.defaults);
  // Restore resolves too: a row or param may carry an alias (opus) that a remote probe cannot read.
  const selected = yield* decodeWith(() => resolveModel(profile.model, roster, project.slug, role), null);
  const inheritedSkills = params.skills === undefined && (parent !== null || (params.action === "restore" && existing !== undefined));
  const discovered = inheritedSkills ? { paths: [...profile.skills], notes: [] as string[], hidden: [] as string[] } : yield* Effect.tryPromise({ try: async () => resolveSkills({ skills: profile.skills, index: await skillIndex({ cwd: source }) }), catch: (error) => input(String(error instanceof Error ? error.message : error)) });
  // Absolute remote paths cannot be discovered on the owner filesystem. Validate them over SSH below.
  const remoteOnly = inheritedSkills ? [] : profile.skills.filter(path => isAbsolute(path) && !existsSync(path));
  const resolved = { paths: [...new Set([...discovered.paths, ...remoteOnly])], notes: [...custodyNotes, ...workerChoice.notes, ...(retroChoice?.notes ?? []), ...discovered.notes.filter(note => !remoteOnly.some(path => note.includes(JSON.stringify(path))))] };
  // A machine can serve a provider under another name (remote1 runs openai-codex models through cliproxy-codex).
  const [provider, ...modelRest] = selected.model.split("/");
  const mappedProvider = provider ? machine.providerMap?.[provider] : undefined;
  const remoteModel = mappedProvider && modelRest.length ? [mappedProvider, ...modelRest].join("/") : selected.model;
  let remoteProfile: LaunchProfile = { ...profile, model: remoteModel, thinking: params.thinking ?? selected.thinking ?? profile.thinking,
    skills: [...new Set(resolved.paths.map(path => mapWorkerPath(path, machine)))], extensions: profile.extensions.map(path => mapWorkerPath(path, machine)),
    appendSystemPrompt: withHiddenSkills(profile.appendSystemPrompt, discovered.hidden).map(path => mapWorkerPath(path, machine)), env: { ...profile.env, ...machine.env } };
  remoteProfile = yield* roleLaunchProfile(remoteProfile, project, role, lane.slug, path => mapWorkerPath(path, machine));
  resolved.notes.push(...(yield* prerequisites(nameOfMachine, machine, remoteSource, params.hydrate === true, remoteProfile.env)));
  resolved.notes.push(...(yield* readyForRemoteLaunch(nameOfMachine, machine, remoteSource, `${remoteModel}${remoteProfile.thinking ? `:${remoteProfile.thinking}` : ""}`, 300_000, remoteProfile.env)));
  const remoteHome = machine.env.HOME ?? (yield* remoteNode(nameOfMachine, machine, "process.stdout.write(process.env.HOME ?? '')")).trim();
  if (!isAbsolute(remoteHome)) return yield* input(`machine ${nameOfMachine}: remote HOME is not absolute`);
  const scratch = join(remoteHome, ".cache", project.slug, name);
  const transferDir = join(remoteHome, ".cache/muster-transfers", project.slug, name);
  const briefSource = params.brief ?? (params.action === "restore" && existing?.brief ? transferredBriefSource(existing.brief, transferDir, machine) : null);
  const syncedBrief = briefSource ? yield* syncRemoteBrief(nameOfMachine, machine, briefSource, transferDir) : null;
  if (syncedBrief) resolved.notes.push(syncedBrief.note);
  // onRemote labels transport errors; retain the launch's typed model-proof refusal.
  let modelFailure: GuardFailed | null = null;
  let liveWake: WakeRestoreStop | null = null;
  let changedDuringWake = false;
  let raisedBeforeTyping = false;
  const liveOwner = yield* liveSelfName;
  let checkpoint: AgentRow | undefined;
  let cloneReady = false;
  return yield* onRemote(nameOfMachine, machine, Effect.gen(function* () {
    if (mappedProvider) {
      // Fail closed: never let a missing model on the target silently fall back to another one.
      const served = `const fs=require("node:fs"),p=require("node:path");try{const d=JSON.parse(fs.readFileSync(p.join(process.env.HOME,".pi/agent/models.json"),"utf8"));process.exit((d.providers?.[process.argv[1]]?.models??[]).some(m=>m.id===process.argv[2])?0:3)}catch{process.exit(4)}`;
      yield* must("node", ["-e", served, mappedProvider, modelRest.join("/")], { cwd: "/", timeoutMs: 15_000 }).pipe(Effect.mapError(error => new ProcError({ ...error,
        message: `model ${selected.model} maps to ${remoteModel} on ${nameOfMachine}, which its ~/.pi/agent/models.json does not serve; pick a served model or add it there` })));
    }
    // Skills are optional guidance: one missing on the target (an unmapped home path) is dropped with a note, not fatal.
    const skillNotes: string[] = [];
    const readableSkills: string[] = [];
    for (const path of remoteProfile.skills) {
      const ok = yield* must("test", ["-r", path], { cwd: "/", timeoutMs: 10_000 }).pipe(Effect.as(true), Effect.catch(() => Effect.succeed(false)));
      if (ok) readableSkills.push(path); else skillNotes.push(`skill ${path} is not readable on ${nameOfMachine}; launched without it`);
    }
    remoteProfile = { ...remoteProfile, skills: readableSkills };
    const requiredPaths = [...remoteProfile.extensions, ...remoteProfile.appendSystemPrompt,
      ...(syncedBrief ? [syncedBrief.brief] : []), ...(params.action === "restore" && existing?.sessionFile ? [existing.sessionFile] : [])];
    for (const path of requiredPaths) {
      yield* must("test", ["-r", path], { cwd: "/", timeoutMs: 10_000 }).pipe(Effect.mapError(error => new ProcError({ ...error,
        message: `${path} is not readable on ${nameOfMachine}` })));
    }
    // Tin-Tin, #56 review: the same two-Pis-on-one-session guard as a local restore, read from this machine's Herdr.
    if (params.action === "restore" && existing?.sessionFile) {
      const holder = restoreSessionHolder(existing, yield* paneList());
      if (holder && wake) {
        liveWake = new WakeRestoreStop({ result: "alreadyLive", message: "Herdr pane or session is live", pane: holder.pane_id });
        return yield* liveWake;
      }
      if (holder) return yield* new GuardFailed({ guard: "session", message: `row ${name}'s session still runs in pane ${holder.pane_id} on ${nameOfMachine}; restoring would put two Pis on one session file. Quit that Pi (/quit in the pane), then restore without pane` });
    }
    let cwd = params.cwd ? mapPath(yield* requireAbsolute("cwd", params.cwd), machine) : existing?.cwd ?? parent?.cwd ?? remoteSource;
    let clone = existing?.clone ?? null;
    const cloneNotes: string[] = [...skillNotes];
    // drovr, 2026-10-12: "lane tab is full" was found only after the clone existed, and every retry then failed on
    // "already exists". Refuse before allocating; a retry reuses the failed attempt's clone, as a local launch does.
    if (params.action !== "restore" && params.action !== "adopt") {
      const laneRows = project.agents.filter(other => other.machine === nameOfMachine && other.lane === lane.slug && other.name !== name && other.state !== "closed" && other.pane);
      if (laneRows.length >= MAX_WORKERS_PER_TAB && (yield* locatePane(laneRows[0]!.pane!))) return yield* input(tabFullPrompt(lane.slug, laneRows, ` on ${nameOfMachine}`));
    }
    const reusable = params.clone && params.action !== "restore" && existing?.clone && existing.lane === lane.slug && !params.cwd
      && (yield* must("test", ["-d", existing.cwd], { cwd: "/", timeoutMs: 10_000 }).pipe(Effect.as(true), Effect.catch(() => Effect.succeed(false))));
    // Barnum and KITT, 2026-10-20: a launch recorded failed while its Pi was starting, and the retry put a second Pi in the
    // same clone. Harm: two Pis writing one clone. While the earlier attempt's pane still hosts a Pi, adopt it instead.
    const earlier = reusable ? yield* paneHostsPi(existing!.pane) : false;
    if (earlier !== false) return yield* input(`row ${name}: ${earlier ? "its earlier attempt is still running" : "Herdr could not say whether its earlier attempt is still running"} in pane ${existing!.pane!.paneId} on ${nameOfMachine}, in the clone this launch would reuse; two Pis must not write one clone. Adopt it: agent_launch ${JSON.stringify({ action: "adopt", name, pane: existing!.pane!.paneId })}, or close it first`);
    if (params.action !== "restore" && existing && incompleteClone(existing)) return yield* input(cloneCloseNote(existing));
    if (reusable) {
      cwd = existing!.cwd;
      cloneNotes.push(`reused clone ${cwd} from ${name}'s earlier attempt`);
    } else if (params.clone && params.action !== "restore") {
      // onRemote supplies the remote Proc, so branch selection reads the remote source.
      cloneNotes.push(...(yield* ensureBaseRef(remoteSource, baseFetch)));
      const allocated = yield* cloneFor(remoteSource, name, lane, project.mode, allocation => Effect.gen(function* () {
        const now = iso(env);
        checkpoint = yield* persistClone(dir, { name, machine: nameOfMachine, intercomAddress: `${name}@${machine.herdr}`, role, ...standing, lane: lane.slug, side: null,
          cwd: allocation.path, clone: recordedClone(source, allocation), profile: remoteProfile, owner: env.sessionId,
          ...launchOwnerName(env.home, dir, env.sessionId, liveOwner), sessionId: existing?.sessionId ?? mintSessionId(name, env.now()),
          sessionFile: null, parentSessionFile: parent?.sessionFile ?? null, pane: null, brief: syncedBrief?.brief ?? existing?.brief ?? null,
          state: yield* stepAgent(name, existing?.state ?? "planned", { type: "LAUNCH" }), delivery: "none", restarts: existing?.restarts ?? 0,
          restore: null, createdAt: existing?.createdAt ?? now, updatedAt: now, ...allocationAudit(existing, allocation, now) }, existing, jobId);
      }), { home: remoteHome, script: machine.workerWorktree, hydrate: params.hydrate === true });
      cwd = yield* requireAbsolute("remote clone", allocated.path);
      clone = { source, branch: allocated.branch, base: allocated.base };
      cloneNotes.push(...allocated.notes);
      // A private/local base may not exist on GitHub: retain the mapped checkout as the fetch remote.
      // Keep rift's real origin for pushes; private base objects come from the mapped source.
      yield* git(cwd, "remote", "set-url", "source", remoteSource).pipe(Effect.catch(() => git(cwd, "remote", "add", "source", remoteSource)));
      // A source seeded from a bundle may have no origin at all.
      if (!(yield* git(cwd, "remote", "get-url", "origin").pipe(Effect.orElseSucceed(() => ""))).trim())
        yield* git(cwd, "remote", "add", "origin", remoteSource);
      yield* must("git", ["fetch", "--no-tags", "--", remoteSource, allocated.base.sha], { cwd, timeoutMs: 30_000 });
      cloneReady = true;
    }
    yield* must("test", ["-d", cwd], { cwd: "/", timeoutMs: 10_000 });
    yield* guardDurable(project, "remote cwd", cwd);
    const sessionFile = params.action === "restore" ? existing?.sessionFile ?? null : null;
    if (params.action === "restore" && !sessionFile) return yield* input(`machine ${nameOfMachine}: no session file to restore`);
    let parentSessionFile = parent?.sessionFile ?? null;
    if (params.at) {
      const script = `import {forkSessionAt} from ${JSON.stringify(`${machine.musterExtension}/src/session-tree.ts`)}; console.log(forkSessionAt(process.argv[1], process.argv[2], process.argv[3]));`;
      // This Proc is already SSH-backed; do not nest SSH.
      parentSessionFile = (yield* must("node", ["--input-type=module", "-e", script, parentSessionFile ?? "", params.at, `${cwd}/.pi/muster/forks`], { cwd, timeoutMs: 30_000 })).trim();
    }
    const restoreNotes: string[] = (existing?.events ?? []).filter(event => event.type === "PANE_GONE" && event.detail.startsWith("restore:")).slice(-1).map(event => event.detail);
    if (params.action === "restore") {
      const selected = yield* sessionRestore(remoteProfile, sessionFile, project, role, roster, params, true);
      remoteProfile = selected.profile;
      restoreNotes.push(...selected.notes);
      const note = yield* checkRestoreContext(remoteProfile.model, cwd, selected.live.contextTokens);
      if (note) restoreNotes.push(note);
    }
    const now = iso(env);
    let row: AgentRow = restoreSleepMode({ name, machine: nameOfMachine, intercomAddress: `${name}@${machine.herdr}`, role, ...standing, lane: lane.slug, side: null, cwd, clone,
      profile: remoteProfile, owner: params.action === "restore" && existing ? existing.owner : env.sessionId,
      ...(params.action === "restore" && existing ? (existing.ownerName ? { ownerName: existing.ownerName } : {}) : launchOwnerName(env.home, dir, env.sessionId, liveOwner)),
      sessionId: checkpoint?.sessionId ?? existing?.sessionId ?? mintSessionId(name, env.now()), sessionFile, parentSessionFile,
      pane: params.action === "restore" ? existing?.pane ?? null : null,
      brief: syncedBrief?.brief ?? existing?.brief ?? null,
      state: yield* stepAgent(name, existing?.state ?? "planned", { type: params.action === "restore" ? "RESTORE" : "LAUNCH" }), delivery: "none", restarts: existing?.restarts ?? 0,
      restore: null, ...(existing?.sleep ? { sleep: existing.sleep } : {}), ...(wake ? { events: [...(existing?.events ?? []), { type: "WAKE_RESTORE", at: now, detail: wake.reason }] }
        : existing?.events ? { events: existing.events } : {}), createdAt: existing?.createdAt ?? now, updatedAt: now }, wake);
    const promptDir = (yield* git(cwd, "rev-parse", "--path-format=absolute", "--git-path", "muster-launch")
      .pipe(Effect.orElseSucceed(() => join(cwd, ".pi/muster")))).trim();
    yield* must("mkdir", ["-p", scratch], { cwd, timeoutMs: 10_000 });
    const scratchNote = `${scratchCleanupNote(scratch)}${syncedBrief ? `\n${syncedBrief.note}` : ""}`;
    const piReceiptId = randomUUID();
    const contextFile = yield* writeLaunchFile(promptDir, scratchNote, "context.prompt.txt", piReceiptId);
    // A retried or restored row inherits the last attempt's scratch note; replace it, never stack another.
    row = { ...row, profile: { ...row.profile, appendSystemPrompt: [...row.profile.appendSystemPrompt.filter(path => !isScratchNote(path, promptDir)), contextFile.path] } };
    const launchProfile = extensionsFor({ ...project, musterExtension: machine.musterExtension, deskExtension: project.deskExtension ? mapPath(project.deskExtension, machine) : null }, row);
    const message = wake ? { prompt: WAKE_PROMPT, expected: undefined } : params.action === "restore" && params.prompt === undefined && params.brief === undefined ? { expected: undefined } : yield* startPrompt(row, params.prompt, promptDir, piReceiptId);
    cloneNotes.push(scratchNote);
    const inheritedEntries = message.expected ? yield* inheritedStartEntries(params.action === "fork" ? parentSessionFile : params.action === "restore" ? sessionFile : existing?.cwd === cwd ? existing.sessionFile : null) : 1;
    const argv = buildArgv({ kind: params.action === "adopt" ? "launch" : params.action, sessionId: row.sessionId, sessionFile, parentSessionFile, profile: launchProfile, musterExtension: machine.musterExtension, ...message });
    const agentEnvironment: Record<string, string> = { ...remoteAgentEnv(project, row, machine), MUSTER_MACHINE: nameOfMachine, MUSTER_PROJECT_SLUG: project.slug, MUSTER_REMOTE_ROW: JSON.stringify(row) };
    // Read the remote environment, never transplant the owner's machine-specific PATH.
    const remotePath = agentEnvironment.PATH ?? (yield* must("printenv", ["PATH"], { cwd, timeoutMs: 10_000 })).trim();
    agentEnvironment.PATH = [join(machine.musterExtension, "bin"), remotePath].filter(Boolean).join(":");
    let wroteWake = false;
    const wakeEvent = wake ? row.events?.at(-1) : undefined;
    const prepareRow = mutate(dir, current => Effect.gen(function* () {
      if (wake) {
        const matching = current.agents.filter(agent => agent.name === row.name);
        const latest = matching[0];
        if (matching.length !== 1 || !latest || !wakeSnapshot || latest.state !== wakeSnapshot.state || latest.machine !== wakeSnapshot.machine ||
            latest.owner !== wakeSnapshot.owner || latest.sessionId !== wakeSnapshot.sessionId || latest.sessionFile !== wakeSnapshot.sessionFile || latest.retirePending ||
            JSON.stringify(latest.pane) !== JSON.stringify(wakeSnapshot.pane) || latest.lane !== wakeSnapshot.lane ||
            current.lanes.find(candidate => candidate.slug === lane.slug)?.state !== lane.state) {
          changedDuringWake = true;
          return yield* input("row or lane changed during wake; probe again");
        }
      }
      const latest = current.agents.find(agent => agent.name === row.name);
      if (checkpoint && !ownsCloneCheckpoint(latest, checkpoint)) return yield* input("clone row changed while preparing the launch");
      if (jobId && latest?.state === "closed") return yield* input("launch row was closed while preparing the job");
      wroteWake = !!wake;
      return [withRow(current, row), row] as const;
    }));
    let typed = false;
    const shells = restoreShells(dir, nameOfMachine, params.action === "restore");
    const launch = Effect.gen(function* () {
      // Two launches must not create two same-label workspaces or overfill a tab: look up, allocate and record the pane
      // under the machine lock, reading lane rows from the catalog as it is now, not as it was when this launch began.
      const binding = yield* withMachineLaunchLock(nameOfMachine, Effect.gen(function* () {
        const spaces = yield* workspaceList();
        const matches = spaces.filter(space => space.label === project.label);
        if (matches.length > 1) return yield* input(`machine ${nameOfMachine}: multiple workspaces labelled ${project.label}; resolve ambiguity first`);
        if (wakeShell && !matches.length) {
          liveWake = boundWakeUncertain();
          return yield* liveWake;
        }
        const spaceId = matches[0]?.workspace_id ?? (yield* shells.track(workspaceCreate(project.label, remoteSource), result => result.root_pane)).workspace.workspace_id;
        const laneRows = (yield* load(dir)).agents.filter(other => other.machine === nameOfMachine && other.lane === lane.slug && other.name !== name && other.state !== "closed" && other.pane);
        const sibling = laneRows[0]?.pane ? yield* locatePane(laneRows[0].pane) : null;
        if (sibling && laneRows.length >= MAX_WORKERS_PER_TAB) return yield* input(tabFullPrompt(lane.slug, laneRows, ` on ${nameOfMachine}`));
        // A desk's tab or owned shell can survive its Pi. Reuse the shell without a split.
        let anchor = sibling;
        let reuse: PaneInfo | null = null;
        if (wake && matches.length && (!anchor || wakeShell)) {
          const panes = yield* paneList(spaceId);
          // A tab with no surviving pane cannot anchor a split or make a live match ambiguous.
          const tabs = (yield* tabList(spaceId)).filter(tab => tab.label === lane.label && panes.some(pane => pane.tab_id === tab.tab_id));
          if (tabs.length > 1) return yield* input("multiple remote tabs match the wake lane");
          if (wakeShell && wakeSnapshot?.pane) {
            reuse = yield* locatePane(wakeSnapshot.pane).pipe(Effect.mapError(() => {
              liveWake = boundWakeUncertain();
              return liveWake;
            }));
            const candidate = reuse;
            if (!candidate) wakeShell = null; // It exited after admission; allocate normally instead of touching the old pane ID.
            else if (hostsPi(candidate) || suspectWakeShell(candidate) || candidate.workspace_id !== spaceId || candidate.tab_id !== tabs[0]?.tab_id ||
                laneRows.some(other => other.pane?.terminalId === candidate.terminal_id || other.pane?.paneId === candidate.pane_id)) {
              liveWake = boundWakeUncertain();
              return yield* liveWake;
            }
          }
          if (!anchor && tabs[0]) anchor = panes.find(pane => pane.tab_id === tabs[0]!.tab_id) ?? null;
        }
        if (!wake && params.action === "restore" && row.pane?.openedByMuster) {
          const kept = yield* locatePane(row.pane);
          if (kept) {
            if (!idleRestoreShell(kept, existing) || kept.workspace_id !== spaceId ||
                (yield* probePiProcess("", kept.pane_id, `${kept.workspace_id}:${kept.pane_id}`, row.pane.paneId)) !== "absent") {
              return yield* input(`restore pane ${kept.pane_id} is not a verified idle Muster shell; inspect or quit it before restoring`);
            }
            reuse = kept;
          }
        }
        const pane = reuse ?? (anchor ? yield* shells.track(paneSplit(anchor.pane_id, "right", cwd), pane => pane)
          : (yield* shells.track(tabCreate(spaceId, cwd, lane.label), result => result.root_pane)).root_pane);
        const binding = ownedPaneBinding(pane);
        if (reuse) yield* guardPaneBinding(yield* load(dir), row, binding);
        row = yield* patchRow(dir, name, row.state, [], { pane: binding });
        return binding;
      }), text => cloneNotes.push(text));
      agentEnvironment.MUSTER_REMOTE_ROW = JSON.stringify(row);
      // Shell execution is required for the owner's argv prefix; Herdr agent.start always executes pi directly.
      // Keep exec's normal pane lifecycle, but retain stderr independently of the terminal.
      // Git metadata keeps diagnostics out of the clone's work tree and close/land guards.
      const logDir = promptDir;
      yield* must("mkdir", ["-p", logDir], { cwd, timeoutMs: 10_000 });
      const launchLog = (yield* must("mktemp", [join(logDir, `launch-${name}-XXXXXXXX`)], { cwd, timeoutMs: 10_000 })).trim();
      if (params.action !== "restore") yield* guardLaunchShell(binding.paneId);
      const spawnEnv = wake ? { ...agentEnvironment, MUSTER_OWNER: row.owner, [DRAIN_ENV]: String(row.sleep?.minutes ?? wake.minutes) } : agentEnvironment;
      // MUSTER_START marks this start's Pi for remoteStartProbe; launcher only, never the row's restore env.
      const script = yield* writeLaunchFile(logDir, `#!/bin/sh\nset -e\n${shellPrelude(cwd, { ...spawnEnv, MUSTER_START: piReceiptId })}${piReceiptSuffix(piReceiptId)}\nexec ${[...wrap, "pi", ...argv].map(shellQuote).join(" ")} 2> ${shellQuote(launchLog)}`, "launch.sh", piReceiptId);
      // The pane never shows Pi's start line (stderr goes to launchLog) and the session file is on the remote, so read both.
      // A restore's file predates this start: only one that grew since the baseline is evidence. Growth cannot come from a
      // second Pi on the same session because restore refuses first while any pane on this machine still runs it: the
      // restoreSessionHolder check above ("Tin-Tin, #56 review"), read from this machine's Herdr. A Pi Herdr cannot see is
      // the one case that check misses.
      const { probe, load: hostLoad } = yield* remoteStartProbe({ dirs: [sessionDirFor(cwd, remoteHome), ...(row.sessionFile ? [dirname(row.sessionFile)] : [])],
        sessionId: row.sessionId, nonce: piReceiptId, log: launchLog });
      if (wake && wakeShell && wakeSnapshot) {
        const checked = yield* inspectWakeRestore(project, wakeSnapshot).pipe(Effect.provideService(Proc, callerProc),
          Effect.mapError(error => {
            liveWake = error instanceof WakeRestoreStop && error.result === "alreadyLive" ? error : boundWakeUncertain();
            return liveWake;
          }));
        if (checked.shell?.pane_id !== binding.paneId || checked.shell.terminal_id !== binding.terminalId) {
          liveWake = boundWakeUncertain();
          return yield* liveWake;
        }
      }
      if (params.action === "restore") yield* guardLaunchShell(binding.paneId, binding.terminalId, wake ? undefined : existing).pipe(Effect.mapError(error => {
        if (!wakeShell) return error;
        liveWake = boundWakeUncertain();
        return liveWake;
      }));
      // The request can time out after Herdr accepted it. From this point onward do not invite a second launch.
      if (wake) {
        wake.onInput(row);
        typed = true;
      }
      yield* paneRun(binding.paneId, `exec sh ${shellQuote(script.path)}`);
      typed = true;

      const wait = yield* waitForSession(binding.paneId, null, () => null, undefined, probe, hostLoad);
      if (wait.state !== "ready") {
        const { tail, issue, modelLine } = yield* launchFailureTail(launchLog, cwd, wait.tail, remoteProfile.env, "remote");
        // Barnum and KITT, 2026-10-20: a slow start is a delay, not a failure. Keep the row launching with its pane, as a
        // local launch does; the owner pass or an adopt binds the session once it appears.
        if (issue?.severity !== "error" && (wake || wait.state === "pending" || (yield* paneHostsPi(binding)) === true)) {
          const adopt = `Inspect the pane, then adopt it: agent_launch ${JSON.stringify({ action: "adopt", name, pane: binding.paneId })}`;
          const pending = wake
            ? `wake input sent to ${binding.paneId} on ${nameOfMachine}; readiness unproven, row left restoring. ${adopt}`
            : `slow start: Pi still starting in ${binding.paneId} on ${nameOfMachine} after ${Math.ceil(wait.elapsed / 1_000)} s (load ${wait.load}); row left launching, delivery: none (pending). ${adopt}`;
          row = yield* patchRow(dir, name, row.state, [], { delivery: "none", events: [...(row.events ?? []), { type: "FIRST_TURN", at: iso(env), detail: pending }] });
          return { row, argv, readiness: "unknown" as const, proof: null, sessionIdMatched: null, notes: [...resolved.notes, ...cloneNotes, ...restoreNotes, pending] };
        }
        const detail = `machine ${nameOfMachine}: Pi session not ready in ${binding.paneId}; inspect it before retrying (${wait.state}). Launch tail (UNTRUSTED):\n${tail}`;
        row = yield* patchRow(dir, name, row.state, [{ type: "LAUNCH_FAILED" }], {
          ...(issue?.severity === "error" ? { delivery: "unproven" as const } : {}),
          events: [...(row.events ?? []), { type: "LAUNCH_FAILED", at: iso(env), detail },
            ...(issue?.severity === "error" ? [{ type: "MODEL_ERROR" as const, at: iso(env), detail: modelLine }] : [])],
        });
        if (issue?.severity === "error") {
          if (wake) {
            liveWake = new WakeRestoreStop({ result: "failed", message: WAKE_MODEL_ERROR, pane: binding.paneId });
            return yield* liveWake;
          }
          modelFailure = new GuardFailed({ guard: "model-proof", message: `machine ${nameOfMachine}: pane ${binding.paneId}: delivery: unproven (model error: ${modelLine})` });
          return yield* modelFailure;
        }
        return yield* input(detail);
      }
      const named = yield* renameWhenRegistered(binding.paneId, row.name);
      if (named.note) cloneNotes.push(`machine ${nameOfMachine}: ${named.note}`);
      const requestedId = row.sessionId;
      const actual = sessionIdFromFile(wait.sessionFile) ?? requestedId;
      const liveRestore = yield* sessionRestore(launchProfile, wait.sessionFile, project, role, roster, params.action === "restore" ? params : {}, true);
      const restoreArgv = buildArgv({ kind: "restore", sessionId: actual, sessionFile: wait.sessionFile, parentSessionFile: null, profile: liveRestore.profile, musterExtension: machine.musterExtension });
      const followsSession = params.action === "restore" && existing?.owner === existing?.sessionId;
      const restore = { cwd, argv: [...wrap, "pi", ...restoreArgv], env: agentEnvironment };
      row = yield* patchRow(dir, name, row.state, [{ type: "STARTED" }], { sessionId: actual, sessionFile: wait.sessionFile, restore, ...(followsSession ? { owner: actual } : {}) });
      yield* paneRename(binding.paneId, label);
      const prompt = message.expected;
      const proof = prompt ? yield* proveStartedPrompt(wait.sessionFile, prompt, inheritedEntries, "repairPrompt" in message ? message.repairPrompt : undefined, false, false, wake ? undefined : paneWorking(binding.paneId)) : null;
      if (proof) row = yield* patchRow(dir, name, row.state, [], { delivery: proof.state === "proven" ? "proven" : "unproven", ...(proof.state === "unproven" ? { events: [...(row.events ?? []), { type: "FIRST_TURN", at: iso(env), detail: proof.detail }] } : {}) });
      const clamp = proof ? yield* thinkingClamp(wait.sessionFile, launchProfile.thinking, true) : null;
      if (clamp) cloneNotes.push(`machine ${nameOfMachine}: ${clamp}`);
      const loadout = yield* toolLoadoutCheck(wait.sessionFile, launchProfile.policy?.tools, true);
      if (loadout.note) cloneNotes.push(`machine ${nameOfMachine}: ${loadout.note}`);
      if (loadout.failure) {
        row = yield* patchRow(dir, name, row.state, [{ type: "FAIL" }], { events: [...(row.events ?? []), { type: "TOOLS_MISSING", at: iso(env), detail: loadout.failure }] });
        return yield* new GuardFailed({ guard: "tool-loadout", message: `machine ${nameOfMachine}: pane ${binding.paneId}: ${loadout.failure}. Its Pi is still running; ${toolLoadoutNext(project, row)}` });
      }
      const repair = proof?.state === "unproven" ? { tool: "herdr_agent", args: { action: "prompt", target: binding.paneId, prompt: proof.repairPrompt ?? prompt } } : null;
      const receiptHome = agentEnvironment.HOME ?? remoteHome;
      let piReceipt: string;
      if (proof?.state !== "unproven" && (yield* launchReadProven(binding, wait.sessionFile))) {
        yield* settlePriorLaunchFiles(dir, row, { kind: "system-prompt", file: contextFile, pane: binding, nonce: piReceiptId, machine: row.machine });
        if ("allocation" in message && message.allocation) yield* retireLaunchFile(message.allocation);
        piReceipt = yield* settleLauncher(script, receiptHome, piReceiptId);
      } else piReceipt = yield* readPiReceipt(receiptHome, piReceiptId);
      return { row, argv, readiness: "proven", proof, ...(repair ? { repair } : {}), sessionIdMatched: actual === requestedId, notes: [...resolved.notes, ...cloneNotes, ...restoreNotes, piReceipt, ...remotePullReceipt(policyComms(project.policy)), ...(repair ? [`delivery: unproven: ${proof?.state === "unproven" ? proof.detail : ""}; inspect before repair: ${JSON.stringify(repair)}`] : [])] };
    });
    // A later error leaves a row whose pane already hosts a Pi launching, not failed: its Pi is starting or running.
    const runLaunch = launch.pipe(Effect.tapError(() => Effect.gen(function* () {
      if (wake && typed) return;
      if (!typed) raisedBeforeTyping = true;
      const latest = (yield* load(dir)).agents.find(agent => agent.name === name);
      if (typed && (yield* paneHostsPi(latest?.pane)) === true) return;
      yield* patchRow(dir, name, null, [{ type: "LAUNCH_FAILED" }]);
    }).pipe(Effect.catch(() => Effect.void))));
    return yield* prepareRow.pipe(Effect.andThen(runLaunch), Effect.onInterrupt(() => Effect.suspend(() => {
      if (!wroteWake || typed || !wakeEvent) return Effect.void;
      return mutate(dir, current => Effect.gen(function* () {
        const latest = current.agents.find(agent => agent.name === name);
        const audit = latest?.events?.at(-1);
        if (!latest || latest.state !== "restoring" || latest.sessionId !== row.sessionId || latest.owner !== row.owner || latest.machine !== row.machine ||
            audit?.type !== wakeEvent.type || audit.at !== wakeEvent.at || audit.detail !== wakeEvent.detail) return [current, undefined] as const;
        const state = yield* stepAgent(name, latest.state, { type: "LAUNCH_FAILED" });
        const event = { type: "LAUNCH_FAILED", at: iso(env), detail: "wake interrupted before launch input" };
        return [withRow(current, { ...latest, state, events: [...(latest.events ?? []), event], updatedAt: event.at }), undefined] as const;
      })).pipe(Effect.catchCause(() => Effect.sync(() => console.error("muster-restore: could not settle interrupted wake in catalog"))));
    })), Effect.ensuring(shells.settle));
  }), !!wake).pipe(
    Effect.tapError(error => checkpoint ? failCloneSetup(dir, checkpoint, error.message, !cloneReady) : Effect.void),
    Effect.mapError(error => checkpoint ? Object.assign(error, { message: `${error.message}; ${cloneCloseNote(checkpoint)}` }) : error),
    Effect.mapError(error => liveWake ?? (changedDuringWake ? new WakeRestoreStop({ result: "failed", message: "row or lane changed during wake; probe again" }) : null) ?? modelFailure ?? (raisedBeforeTyping ? markBeforeTyping(jobId)(error as { message: string }) : error)));
}), release => release);
};

/** Proc and Herdr are machine-scoped by onRemote for remote rows.
 * A missing pane directory falls back to raw paths; missing root/list evidence blocks retirement. */
const cloneRetirementNotes = (row: AgentRow) => Effect.gen(function* () {
  const panes = yield* paneList();
  const resolved = row.machine === "local"
    ? yield* Effect.try({
        try: () => ({ root: realpathSync(row.cwd), paths: panes.map(pane => {
          try { return pane.cwd ? realpathSync(pane.cwd) : null; } catch { return null; }
        }) }),
        catch: error => new InputError({ message: `cannot resolve clone root ${row.cwd}: ${String(error)}` }),
      })
    : yield* decodeJsonWith(Schema.decodeUnknownSync(Schema.Struct({ root: Schema.String, paths: Schema.Array(Schema.NullOr(Schema.String)) })),
        yield* must("node", ["-e", "const {realpathSync}=require('node:fs'); const root=realpathSync(process.argv[1]); const paths=JSON.parse(require('node:fs').readFileSync(0).toString('utf8')).map(path=>{try{return path?realpathSync(path):null}catch{return null}}); process.stdout.write(JSON.stringify({root,paths}));", row.cwd], { cwd: "/", timeoutMs: 10_000, input: JSON.stringify(panes.map(pane => pane.cwd ?? null)) }));
  if (resolved.paths.length !== panes.length) return yield* input("pane resolution count differs from pane list");
  const within = (cwd: string, root: string) => cwd === root || cwd.startsWith(`${root.replace(/\/$/, "")}/`);
  const notes: string[] = [];
  let keep = false;
  for (const [index, pane] of panes.entries()) {
    if (!pane.cwd) {
      notes.push(`pane ${pane.pane_id} skipped: no cwd`);
      continue;
    }
    const cwd = resolved.paths[index];
    const matches = cwd !== null && cwd !== undefined
      ? within(cwd, resolved.root)
      : within(resolve(pane.cwd), resolve(row.cwd)) || within(resolve(pane.cwd), resolved.root);
    if (matches) {
      keep = true;
      notes.push(`clone kept: ${pane.pane_id} (${pane.agent ?? "shell"} ${pane.agent_status}) still runs in ${pane.cwd}; close that pane, then agent_close again to retire the clone`);
    }
  }
  return { keep, notes };
}).pipe(Effect.catch(error => Effect.succeed({ keep: true, notes: [`clone kept: cannot establish pane safety: ${error.message}; close any panes in ${row.cwd}, then agent_close again to retire the clone`] })));

// Unchanged proof plus a script failure must not retry every pass, but a fixed script must not be
// shadowed forever: rats-nest, 2026-12-14, kept two harvested clones for four weeks on a Nov 16
// transcript-rescue refusal the rescue script had long since fixed. Each retry records a fresh
// CLONE_KEPT, so an unchanged failure retries at most once a day.
/** Row events are written with every catalog save, so a note names a few items and counts the rest: about 310 full lists
 * were 60 MB of the 160 MB of rows and packets (2026-12-30). `git status` in the kept clone has the whole list. */
export const firstFew = (items: readonly string[], limit = 20) => {
  const sorted = [...items].sort();
  return `${sorted.slice(0, limit).join(", ")}${sorted.length > limit ? ` and ${sorted.length - limit} more` : ""}`;
};
export const KEPT_CLONE_RETRY_MS = 24 * 60 * 60_000;
export const retryKeptClone = (prior: { readonly at: string; readonly detail: string }, detail: string, now: number) =>
  !prior.detail.startsWith(detail) || !(now - Date.parse(prior.at) < KEPT_CLONE_RETRY_MS);
const latestCloneEvent = (row: AgentRow) => [...(row.events ?? [])].reverse().find(event => event.type === "CLONE_KEPT" || event.type === "CLONE_REMOVED");

type ReapSources = Map<string, { readonly origin: boolean; readonly fetched: boolean }>;

/** Runs through the same Proc on the clone's machine. Verification is not
 * preservation: require harvest proof or an exact external rescue, and
 * classify every dirty path before ordinary or forced retirement. */
const cloneReapAssessment = (project: Project, row: AgentRow, source: string, rescue = false, sources?: ReapSources, preservedTranscripts: readonly string[] = []) => Effect.gen(function* () {
  const proc = yield* Proc;
  const run = (cwd: string, ...args: string[]) => proc.run("git", args, { cwd, timeoutMs: 30_000 });
  const head = (yield* git(row.cwd, "rev-parse", "HEAD")).trim();
  const dirtyOutput = yield* git(row.cwd, "status", "--porcelain=v1", "-z", "--untracked-files=all");
  // Include both sides of renames: moving user work into a harness path is not safe.
  const fields = dirtyOutput.split("\0");
  const dirty: string[] = [];
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i]!;
    if (field.length < 4) continue;
    dirty.push(field.slice(3));
    if (/[RC]/.test(field.slice(0, 2))) dirty.push(fields[++i]!);
  }
  const lane = project.lanes.find(lane => lane.slug === row.lane);
  const provenSidecars: string[] = [];
  if (row.machine !== "local") {
    const paths = dirty.filter(path => /^\.pi\/muster\/(?:packets\/[a-f0-9]{40,64}\/(?:packet\.json|report\.svx)|notes\/[a-f0-9]{64}\.json)$/.test(path));
    const contents = paths.length ? yield* decodeJsonWith(Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ path: Schema.String, text: Schema.String }))),
      yield* must("node", ["-e", `const fs=require('node:fs'),p=require('node:path');const root=process.argv[1];process.stdout.write(JSON.stringify(JSON.parse(fs.readFileSync(0).toString('utf8')).flatMap(path=>{try{const file=p.join(root,path);return fs.lstatSync(file).isFile()?[{path,text:fs.readFileSync(file,'utf8')}]:[]}catch{return []}})));`, row.cwd], { cwd: source, timeoutMs: 10_000, input: JSON.stringify(paths) })) : [];
    for (const file of contents) {
      try {
        if (file.path.startsWith(".pi/muster/notes/")) {
          const sidecar = decodeRemoteNote(JSON.parse(file.text));
          if (file.text === JSON.stringify(sidecar) && sidecar.project === project.slug && sidecar.machine === row.machine && sidecar.agent === row.name && sidecar.lane === row.lane) provenSidecars.push(file.path);
          continue;
        }
        const id = file.path.split("/")[3];
        const packet = project.packets.find(packet => !packet.peon && packet.id === id && packet.agent === row.name && packet.lane === row.lane);
        if (!packet || !existsSync(packet.report)) continue;
        const report = readFileSync(packet.report, "utf8");
        if (file.path.endsWith("/report.svx")) { if (file.text === report) provenSidecars.push(file.path); continue; }
        const sidecar = decodeRemotePacket(JSON.parse(file.text));
        // The catalog mutates packet lifecycle fields after ingestion. Prove immutable identity/checks and the exact accepted report instead.
        if (sidecar.project === project.slug && sidecar.machine === row.machine && sidecar.packet.id === packet.id && sidecar.packet.agent === row.name && sidecar.packet.lane === row.lane && sidecar.packet.kind === packet.kind && sidecar.packet.artifact === packet.artifact && sidecar.packet.reportedAt === packet.reportedAt && JSON.stringify(sidecar.packet.checks) === JSON.stringify(packet.checks) && sidecar.reportText === report) provenSidecars.push(file.path);
      } catch { /* Unreadable or undecodable dirt remains user work. */ }
    }
  }
  const generated = [...DEFAULT_GENERATED, ...(lane?.generated ?? []), ".wzrrd/"];
  // Lane declarations and the small runtime-junk list are disposable even
  // when the source differs. Everything else needs a byte comparison.
  const candidates = dirty.filter(path => !preservedTranscripts.includes(path) && (isTranscriptPath(path) ||
    (!provenSidecars.includes(path) && !isGenerated(path, lane?.generated ?? []) &&
    !isGenerated(path, [".rift", ".wzrrd/", NOTES_CACHE, ...(row.machine === "local" ? [".pi/notes-bridge/"] : [])]) && !NOTES_BRIDGE_RUNTIME.includes(path) && !/\.(log|pid)$/.test(path) &&
    !/^\.brain\/data\/[^/]+-status\.json$/.test(path))));
  const comparable = candidates.filter(path => !isTranscriptPath(path) && (isGenerated(path, generated) || path.startsWith(".pi/notes-bridge/")));
  // Exact templates from pi-notes initLocalBrain: 8a8c3da, then the index from f172bc1 (2026-11-29), which added .mdfx (fleet
  // issue #483). Never allow a tracked edit by template hash.
  const scaffoldHashes = Object.fromEntries(fields.filter(field => field.startsWith("?? ")).map(field => field.slice(3)).flatMap(path =>
    path === "BRAIN.md" ? [[path, ["f501d733ce49d5995ab33b42b189e02518144905be3aa4b32007e1811c9fce07"]]] :
    path === ".brain/index.svx" ? [[path, ["0c946be7234d6669e2f349a4b9f1e964e379441a95c195d67afcc077e51ac777", "12663eb1f39aee9248ffc9c6b48fbb73dec18bea678ee1e0d95b2d6d61665f4c"]]] : []));
  // Run on the row's machine, not the desk's filesystem. Missing paths,
  // directories, symlinks and read failures do not establish byte equality.
  const identical = comparable.length ? yield* decodeJsonWith(Schema.decodeUnknownSync(Schema.Array(Schema.String)),
    yield* must("node", ["-e", `const fs=require('node:fs'), {join}=require('node:path');
const [clone,source]=process.argv.slice(1), {paths,hashes:templates}=JSON.parse(fs.readFileSync(0).toString('utf8')), crypto=require('node:crypto');
const same=paths.filter(path=>{try{
  const a=join(clone,path), b=join(source,path);
  if(!fs.lstatSync(a).isFile())return false;
  const bytes=fs.readFileSync(a);
  if(templates[path] && templates[path].includes(crypto.createHash('sha256').update(bytes).digest('hex')))return true;
  return fs.lstatSync(b).isFile() && bytes.equals(fs.readFileSync(b));
}catch{return false}});
process.stdout.write(JSON.stringify(same));`, row.cwd, source], { cwd: source, timeoutMs: 10_000, input: JSON.stringify({ paths: comparable, hashes: scaffoldHashes }) })) : [];
  const other = candidates.filter(path => !identical.includes(path));
  if (other.length) return { safe: false, force: false, detail: `dirty: ${row.cwd}; non-harness paths ${firstFew(other.map(path => JSON.stringify(path)))}; HEAD ${head}` };
  // Immutable per-HEAD refs keep earlier rescues when a restored worker advances.
  const rescueRef = `refs/muster/rescue/${row.name}-${head}`;
  const sourceGitDir = (yield* git(source, "rev-parse", "--path-format=absolute", "--git-common-dir")).trim();
  const roots = yield* decodeJsonWith(Schema.decodeUnknownSync(Schema.Array(Schema.String)),
    yield* must("node", ["-e", "const fs=require('node:fs'); process.stdout.write(JSON.stringify(process.argv.slice(1).map(p=>fs.realpathSync(p))));", row.cwd, sourceGitDir], { cwd: source, timeoutMs: 10_000 }));
  const [cloneRoot, retainedRoot] = roots;
  if (!cloneRoot || !retainedRoot || retainedRoot === cloneRoot || retainedRoot.startsWith(`${cloneRoot}/`)) {
    return { safe: false, force: false, detail: `rescue repository is inside clone: ${row.cwd}; HEAD ${head}` };
  }
  // fleet issue #18, 2026-12-14: worker-worktree.sh remove proved only HEAD, and commits on a clone's other branches went to
  // trash. Every local branch and tag tip HEAD does not already contain must be reachable from a source ref (rescue refs
  // included) before a reap, and a forced close rescues each one beside HEAD.
  const sideTips: { name: string; sha: string }[] = [];
  for (const line of (yield* git(row.cwd, "for-each-ref", "--format=%(refname)%09%(objectname)%09%(objecttype)%09%(*objectname)%09%(*objecttype)", "refs/heads", "refs/tags")).split("\n")) {
    const [refname, object, type, peeled, peeledType] = line.split("\t");
    if (!refname) continue;
    const sha = peeled ? peeled : object!;
    if ((peeled ? peeledType : type) !== "commit" || sha === head) continue;
    if ((yield* run(row.cwd, "merge-base", "--is-ancestor", sha, head)).code === 0) continue;
    sideTips.push({ name: refname.startsWith("refs/heads/") ? refname.slice("refs/heads/".length) : `tag-${refname.slice("refs/tags/".length)}`, sha });
  }
  const unharvestedTips = Effect.gen(function* () {
    const missing: { name: string; sha: string }[] = [];
    for (const tip of sideTips) {
      const present = (yield* run(source, "cat-file", "-e", `${tip.sha}^{commit}`)).code === 0;
      const holder = present ? yield* run(source, "for-each-ref", "--contains", tip.sha, "--count=1", "--format=%(refname)", "refs/") : null;
      if (!holder || holder.code !== 0 || !holder.stdout.trim()) missing.push(tip);
    }
    return missing;
  });
  const branchRefusal = (missing: readonly { name: string; sha: string }[]) =>
    ({ safe: false, force: false, detail: `unharvested branches: ${missing.map(tip => tip.name).sort().join(", ")}: ${row.cwd}; HEAD ${head}; their commits are on no source ref; land them, or agent_close force: true to keep each in a rescue ref and retire the clone` });
  for (const ref of [rescueRef, `refs/muster/rescue/${row.name}`]) {
    const retained = yield* run(source, "rev-parse", "--verify", `${ref}^{commit}`);
    if (retained.code === 0 && retained.stdout.trim() === head) {
      const missing = rescue ? [] : yield* unharvestedTips;
      if (missing.length) return branchRefusal(missing);
      if (!rescue || !sideTips.length) return { safe: true, force: true, detail: `rescued: ${source} ${ref}; HEAD ${head}` };
    }
  }
  if (rescue) {
    const missing = yield* unharvestedTips;
    // Fetch objects without updating any existing ref or FETCH_HEAD. Atomic
    // create-only update refuses a conflicting rescue, even from another closer.
    yield* must("git", ["fetch", "--no-write-fetch-head", "--no-tags", "-q", "--", row.cwd, head, ...missing.map(tip => tip.sha)], { cwd: source, timeoutMs: 30_000 });
    const headKept = yield* run(source, "rev-parse", "--verify", `${rescueRef}^{commit}`);
    if (headKept.code !== 0) yield* git(source, "update-ref", rescueRef, head, "");
    const tipRefs = missing.map(tip => ({ ...tip, ref: `refs/muster/rescue/${row.name}-${tip.name}-${tip.sha}` }));
    if (tipRefs.length) yield* must("git", ["update-ref", "--stdin"], { cwd: source, timeoutMs: 30_000, input: tipRefs.map(tip => `create ${tip.ref} ${tip.sha}\n`).join("") });
    const retained = yield* run(source, "rev-parse", "--verify", `${rescueRef}^{commit}`);
    let kept = retained.code === 0 && retained.stdout.trim() === head;
    for (const tip of tipRefs) {
      const check = yield* run(source, "rev-parse", "--verify", `${tip.ref}^{commit}`);
      if (check.code !== 0 || check.stdout.trim() !== tip.sha) kept = false;
    }
    const branches = tipRefs.length ? `; branches ${tipRefs.map(tip => tip.ref).join(", ")}` : "";
    return { safe: kept, force: true,
      detail: kept
        ? `rescued: ${source} ${rescueRef}; HEAD ${head}${branches}`
        : `rescue verification failed: ${rescueRef}; HEAD ${head}${branches}` };
  }
  // One refresh per source/machine per status pass, including failed refreshes.
  // Individual clone-object fetches below remain necessary for reachability proof.
  const key = JSON.stringify([row.machine, source]);
  let refreshed = sources?.get(key);
  if (!refreshed) {
    const origin = (yield* run(source, "remote", "get-url", "origin")).code === 0;
    // rats-nest, 2026-10-26: an explicit refspec overrode the repo's own remote.origin.fetch, negative entries included,
    // and re-imported a branch rat-king excludes, which tripped its pre-push fence on every close. Honour the configured
    // refspecs only when every positive one writes under refs/remotes/origin/, because --prune with a mirror-style
    // destination would delete local branches (Tin-Tin, #43). Otherwise fetch the default refspec plus the negatives.
    const specs = origin ? (yield* run(source, "config", "--get-all", "remote.origin.fetch")).stdout.split("\n").map(spec => spec.trim()).filter(Boolean) : [];
    const positives = specs.filter(spec => !spec.startsWith("^"));
    const tracking = positives.length > 0 && positives.every(spec => spec.split(":")[1]?.startsWith("refs/remotes/origin/") === true);
    const refspecs = tracking ? [] : ["+refs/heads/*:refs/remotes/origin/*", ...specs.filter(spec => spec.startsWith("^"))];
    const fetched = !origin || (yield* run(source, "fetch", "--no-write-fetch-head", "-q", "--prune", "origin", ...refspecs)).code === 0;
    refreshed = { origin, fetched };
    sources?.set(key, refreshed);
  }
  if (!refreshed.fetched) return { safe: false, force: false, detail: `unreachable: ${row.cwd}; HEAD ${head}; origin fetch failed` };
  let ref = lane?.base ?? row.clone?.base?.ref ?? "HEAD";
  // Labels worker-worktree.sh prints for a clone started from the source's own HEAD, not refs.
  if (ref === "default branch" || ref === "source-HEAD") ref = "HEAD";
  if (refreshed.origin && !ref.startsWith("origin/")) {
    const remote = yield* run(source, "rev-parse", "--verify", `origin/${ref}^{commit}`);
    if (remote.code === 0) ref = `origin/${ref}`;
  }
  const bases = [(yield* git(source, "rev-parse", "--verify", `${ref}^{commit}`)).trim()];
  // front-desk/fdboss2b, 2026-12-23: a lane pinned to a commit or tag never contains its own later landings, so close
  // refused three clones whose every packet had landed. Try the pin, then the branch those landings go to.
  if (branchBase(ref) === null || (yield* tagBase((yield* Proc).run, source, ref)) !== null) {
    const landing = yield* landingBase(source, null);
    const tip = yield* run(source, "rev-parse", "--verify", `${landing.hasRemote ? `${landing.remote}/` : ""}${landing.branch}^{commit}`);
    if (tip.code === 0 && !bases.includes(tip.stdout.trim())) bases.push(tip.stdout.trim());
  }
  let base = bases[0]!;
  let proof: string | null = null;
  for (base of bases) {
  // Bring only the base object into the clone, never change its checkout or refs.
  yield* must("git", ["fetch", "--no-write-fetch-head", "-q", "--", source, base], { cwd: row.cwd, timeoutMs: 30_000 });
  for (const packet of project.packets.filter(packet => !packet.peon && packet.agent === row.name && (packet.state === "committed" || packet.state === "no_changes") && packet.landedAs)) {
    // A landed packet does not license deleting newer commits from the worker.
    if ((yield* run(row.cwd, "merge-base", "--is-ancestor", head, packet.id)).code === 0 &&
        (yield* run(source, "merge-base", "--is-ancestor", packet.landedAs!, base)).code === 0) { proof = `landedAs ${packet.landedAs}`; break; }
  }
  if (!proof) {
    const contained = yield* run(source, "for-each-ref", "--contains", head, "--format=%(refname)", "refs/heads/", "refs/remotes/origin/");
    if (contained.code === 0 && contained.stdout.trim()) proof = `reachable from ${firstFew(contained.stdout.trim().split("\n"))}`;
  }
  if (!proof && (yield* run(row.cwd, "merge-base", "--is-ancestor", head, base)).code === 0) proof = `reachable on ${base}`;
  if (!proof) {
    const cherry = yield* run(row.cwd, "cherry", base, head);
    if (cherry.code === 0 && !cherry.stdout.split("\n").some(line => line.startsWith("+"))) proof = `patch-equivalent on ${base}`;
  }
  if (!proof) {
    const mergeBase = yield* run(row.cwd, "merge-base", base, head);
    if (mergeBase.code === 0) {
      const paths = (yield* git(row.cwd, "diff", "--name-only", "--no-renames", "-z", mergeBase.stdout.trim(), head)).split("\0").filter(Boolean);
      const diff = paths.length ? yield* run(row.cwd, "--literal-pathspecs", "diff", "--quiet", "--no-ext-diff", "--no-textconv", head, base, "--", ...paths) : { code: 0 };
      if (diff.code === 0) proof = `squash-equivalent on ${base}`;
    }
  }
  if (proof) break;
  }
  if (proof) {
    const missing = yield* unharvestedTips;
    if (missing.length) return branchRefusal(missing);
  }
  const dirt = dirty.length ? `; harness-only paths ${firstFew(dirty.map(path => JSON.stringify(path)))}` : "";
  // aih-support-sweep, 2026-10-26: a bare "unreachable" read as a dead host. It means no landing holds this HEAD.
  const packet = project.packets.find(packet => !packet.peon && packet.agent === row.name && packet.id === head);
  const next = proof ? "" : `; HEAD is unreachable from base ${base.slice(0, 12)} (no landed packet, branch or equivalent squash holds it); record its landing with packet_land id:${packet?.id ?? "<packet>"} outcome:committed landedAs:<sha>, or agent_close force: true to keep HEAD in a rescue ref and retire the clone`;
  return { safe: proof !== null, force: proof !== null, detail: `${proof ? `harvested: ${proof}` : "unreachable"}: ${row.cwd}; HEAD ${head}${dirt}${next}` };
});

/** A lane base `<remote>/<branch>` whose remote the desk's source has; null for any other base. Runs on the desk. */
export const baseRemoteFetch = (localSource: string, base: string | null | undefined) => Effect.gen(function* () {
  const match = base ? /^([\w.-]+)\/(.+)$/.exec(base) : null;
  if (!match) return null;
  // ratstack desk, 2026-11-15: a row whose clone.source was recorded as the remote machine's own path has no checkout
  // here; git spawned in that missing cwd (spawn git ENOENT) and aborted close before it saw the clone was gone. With no
  // local checkout there is no URL to lend, so the row's host keeps its own fetch.
  if (!existsSync(localSource)) return null;
  const proc = yield* Proc;
  const url = yield* proc.run("git", ["remote", "get-url", "--", match[1]!], { cwd: localSource, timeoutMs: 10_000 });
  return url.code === 0 && url.stdout.trim() ? { remote: match[1]!, branch: match[2]!, url: url.stdout.trim() } : null;
});

/** KITT, 2026-10-12: a walgit lane base resolved on Flagg, but remote1's checkout has only origin, so clone create
 * and close's harvest check failed on it. The row's host fetches just that branch from the desk's URL into the same
 * remote-tracking ref. It never adds a remote and never pushes; a host that has the remote keeps its own fetch. */
export const ensureBaseRef = (remoteSource: string, fetch: { remote: string; branch: string; url: string } | null) => Effect.gen(function* () {
  if (!fetch) return [] as string[];
  const proc = yield* Proc;
  if ((yield* proc.run("git", ["remote", "get-url", "--", fetch.remote], { cwd: remoteSource, timeoutMs: 10_000 })).code === 0) return [];
  const got = yield* proc.run("git", ["fetch", "-q", "--no-write-fetch-head", "--no-tags", "--", fetch.url, `+refs/heads/${fetch.branch}:refs/remotes/${fetch.remote}/${fetch.branch}`], { cwd: remoteSource, timeoutMs: 120_000 });
  return [got.code === 0
    ? `base ${fetch.remote}/${fetch.branch} fetched from ${fetch.url}; this checkout has no ${fetch.remote} remote`
    : `base ${fetch.remote}/${fetch.branch} not fetched from ${fetch.url}: ${got.stderr.trim().slice(-300)}`];
});

const cloneOnMachine = <A, E, R>(row: AgentRow, operation: (source: string, script: string) => Effect.Effect<A, E, R>, base?: string | null) => Effect.gen(function* () {
  const env = yield* MusterEnv;
  if (row.machine === "local") return yield* operation(row.clone!.source, env.workerWorktree);
  const machine = yield* machineConfig(row.machine);
  const fetch = yield* baseRemoteFetch(row.clone!.source, base);
  const remoteSource = mapPath(row.clone!.source, machine);
  return yield* onRemote(row.machine, machine, ensureBaseRef(remoteSource, fetch).pipe(Effect.andThen(operation(remoteSource, machine.workerWorktree))));
});
const reapBase = (project: Project, row: AgentRow) => project.lanes.find(lane => lane.slug === row.lane)?.base ?? row.clone?.base?.ref ?? null;

const clonePresent = (row: AgentRow) => cloneOnMachine(row, () => Effect.gen(function* () {
  const proc = yield* Proc;
  return (yield* proc.run("test", ["-d", row.cwd], { cwd: "/", timeoutMs: 10_000 })).code === 0;
}));

/** What a removal that worked said beyond its usual lines: a folder it couldn't look in, a repo it had to repoint. */
const removalWarnings = (said: string) => said.split("\n").map(line => line.trim()).filter(line => line && !/^(trashed|removed|transcripts rescued):/.test(line)).map(line => `worker-worktree.sh: ${line.slice(0, 500)}`);
/** Removal attempts, a second apart, while a just-closed session still has its cwd in the clone. */
const CLONE_HOLDER_TRIES = 6;
/** cliproxy desk, 2026-12-23: three rows launched with cwd in a clone made outside Muster closed without a word, and the
 * clones sat on pennywise for 12 days. Close can't tell whose such a folder is, so it says so and leaves it. A judge
 * working in another row's clone is ordinary, and that row's own close removes it. */
export const unownedCloneNotes = (project: Project, row: AgentRow): string[] =>
  !row.cwd.includes("/.worktrees/") || project.agents.some(other => other.clone && other.machine === row.machine && other.cwd === row.cwd) ? []
    : [`folder not removed: ${row.cwd} on ${row.machine}. This row has no clone of its own on record, so close leaves it. If nobody else uses it, run there: worker-worktree.sh remove ${row.cwd}`];
const retireClone = (dir: string, row: AgentRow, force: boolean, takeover = false, sources?: ReapSources) => Effect.gen(function* () {
  const project = yield* load(dir);
  if (!row.clone) return { cloneError: null, notes: unownedCloneNotes(project, row) };
  const env = yield* MusterEnv;
  const notes: string[] = [];
  const result = yield* cloneOnMachine(row, (source, script) => Effect.gen(function* () {
    const proc = yield* Proc;
    const present = () => proc.run("test", ["-d", row.cwd], { cwd: "/", timeoutMs: 10_000 }).pipe(Effect.map(result => result.code === 0));
    if (!(yield* present())) return { removed: true, detail: `clone absent: ${row.cwd}` };
    const kept = yield* cloneRetirementNotes(row);
    notes.push(...kept.notes);
    if (kept.keep) return { removed: false, detail: kept.notes.join("; ") };
    const headBefore = yield* git(row.cwd, "rev-parse", "HEAD");
    const dirtBefore = yield* git(row.cwd, "status", "--porcelain=v1", "-z", "--untracked-files=all");
    const rescueArgs = [row.cwd, row.machine === "local" ? env.home : "", project.slug, row.name, env.now().toISOString().replace(/[:.]/g, "-")];
    const receipt = yield* decodeJsonWith(Schema.decodeUnknownSync(Schema.Struct({
      dir: Schema.NullOr(Schema.String), bytes: Schema.Number,
      files: Schema.Array(Schema.Struct({ path: Schema.String, bytes: Schema.Number, sha256: Schema.String })),
    })), yield* must("node", ["-e", transcriptRescueScript(), "rescue", ...rescueArgs], { cwd: source, timeoutMs: 120_000 }));
    const transcriptNote = receipt.dir ? `transcripts rescued: ${receipt.dir}; ${receipt.files.length} files; ${receipt.bytes} bytes; sha256 verified` : "";
    if (transcriptNote) notes.push(transcriptNote);
    const assessment = yield* cloneReapAssessment(project, row, source, force, sources, receipt.files.map(file => file.path));
    const detail = [assessment.detail, transcriptNote].filter(Boolean).join("; ");
    if (!assessment.safe) return { removed: false, detail };
    if ((yield* git(row.cwd, "rev-parse", "HEAD")) !== headBefore ||
        (yield* git(row.cwd, "status", "--porcelain=v1", "-z", "--untracked-files=all")) !== dirtBefore) {
      return { removed: false, detail: `clone changed during preservation: ${row.cwd}; retry agent_close` };
    }
    yield* must("node", ["-e", transcriptRescueScript(), "verify", ...rescueArgs], { cwd: source, timeoutMs: 120_000, input: JSON.stringify(receipt) });
    // worker-worktree.sh refuses while any process has its cwd inside the clone (dark-wizard 22c7f59). A Pi this close
    // just ended can take seconds to exit (Rat King waits up to 2 s for its lease release), so retry briefly.
    // The script warns on stderr and still exits 0, so keep both streams (#967).
    let said = "";
    const removing: typeof proc = { ...proc, run: (command, args, options) => proc.run(command, args, options).pipe(Effect.tap(result => Effect.sync(() => { said = `${result.stdout}\n${result.stderr}`; }))) };
    const remove = () => must(script, ["remove", ...(force || assessment.force ? ["--force"] : []), row.cwd], { cwd: source, timeoutMs: 120_000 }).pipe(Effect.provideService(Proc, removing), Effect.result);
    let removal = yield* remove();
    for (let attempt = 1; attempt < CLONE_HOLDER_TRIES && removal._tag === "Failure" && removal.failure.message.includes("still runs inside"); attempt++) {
      yield* env.sleep(1000);
      removal = yield* remove();
    }
    if (removal._tag === "Failure" && removal.failure.message.includes("still runs inside")) {
      return { removed: false, detail: `${detail}; clone kept: a process still runs inside it (a pane shell Muster did not open, or a session still exiting); end it, then agent_close again: ${removal.failure.message}` };
    }
    if (removal._tag === "Failure") return { removed: false, detail: `${detail}; removal failed: ${removal.failure.message}` };
    if (yield* present()) return { removed: false, detail: `${detail}; removal left clone on disk` };
    notes.push(...removalWarnings(said));
    return { removed: true, detail: `clone removed: ${row.cwd}; ${detail}` };
  }), reapBase(project, row)).pipe(Effect.catch(error => Effect.succeed({ removed: false, detail: `clone kept: ${row.cwd}; ${error.message}` })));
  yield* mutate(dir, current => Effect.gen(function* () {
    const latest = yield* findRow(current, row.name);
    yield* requireOwner(latest, env.sessionId, takeover, project.slug);
    if (latest.cwd !== row.cwd || latest.state !== "closed") return yield* input("clone row changed during retirement");
    const type = result.removed ? "CLONE_REMOVED" : "CLONE_KEPT";
    const prior = latestCloneEvent(latest);
    if (prior?.type === type && prior.detail === result.detail) return [current, undefined] as const;
    return [withRow(current, { ...latest, events: [...(latest.events ?? []), { type, detail: result.detail, at: iso(env) }] }), undefined] as const;
  }));
  return { cloneError: result.removed ? null : result.detail, notes: [...notes, ...(result.removed ? [result.detail] : [])] };
});

/** What a packet names inside a scratch folder. Links are followed: evidence outside that leads in would dangle too. */
const packetFilesIn = (project: Project, scratch: string) => {
  const real = (path: string) => { try { return realpathSync(path); } catch { return resolve(path); } };
  const within = (file: string) => [[resolve(file), scratch], [real(file), real(scratch)]].some(([at, dir]) => at!.startsWith(`${dir}/`));
  return project.packets.flatMap(packet => (["artifact", "report", "review"] as const).flatMap(field => {
    const file = packet[field];
    return file && within(file) ? [{ packet, field, file }] : [];
  }));
};
const unfinishedIn = (project: Project, scratch: string) => {
  const open = packetFilesIn(project, scratch).find(({ packet }) => !TERMINAL_PACKET_STATES.includes(packet.state));
  return open ? `packet ${open.packet.id.slice(0, 12)} is still ${open.packet.state} and names ${open.file}` : null;
};

const SCRATCH_REMOVE_TIMEOUT_MS = 600_000;
/** Removes a closed local row's scratch, or records why it stays. Judges left 159 GB of checkouts in ~/.cache/tmp because
 * no row owned them (2026-12). The row keeps a kept folder's path, so the janitor and a second close can find it. */
const settleScratch = (dir: string, name: string, { takeover = false, dryRun = false, minAgeMs = 0 }: { takeover?: boolean; dryRun?: boolean; minAgeMs?: number } = {}) => Effect.gen(function* () {
  const env = yield* MusterEnv;
  const proc = yield* Proc;
  const project = yield* load(dir);
  const row = yield* findRow(project, name);
  const path = recordedScratch(row);
  if (!path || row.machine !== "local" || row.state !== "closed" || (!ownedScratch(row) && !existsSync(path) && !existsSync(removingPath(path)))) return null;
  // Read fresh: a sweep can reach this row long after it listed it. An unreadable time counts as new.
  if (minAgeMs > 0 && !(env.now().getTime() - Date.parse(row.updatedAt) >= minAgeMs)) return null;
  const copied: string[] = [];
  const kept = (why: string) => ({ result: "kept" as const, why });
  // Unreadable: the empty list matches no place, so the check refuses the path and says why below.
  const known = yield* Effect.result(Effect.try({ try: () => scratchRoots(env.home), catch: error => error instanceof Error ? error.message : String(error) }));
  const roots = known._tag === "Success" ? known.success : [];
  const root = roots.find(at => dirname(dirname(path)) === at) ?? scratchRoot(env.home);
  const request = { path, root, home: env.home, slug: project.slug, name: row.name, source: sourceOf(project, project.lanes.find(lane => lane.slug === row.lane), row),
    temporary: [...TEMP_ROOTS, "/var/tmp", "/dev/shm", tmpdir(), join(env.home, ".cache"), ...roots.filter(at => at !== scratchRoot(env.home)).map(at => dirname(at)), ...(row.clone ? [row.cwd] : [])],
    clones: project.agents.filter(other => other.name !== name && other.machine === "local" && other.clone).map(other => other.cwd) };
  const script = (action: "prove" | "remove") => Effect.gen(function* () {
    const run = yield* proc.run(process.execPath, ["--import", import.meta.resolve("tsx"), SCRATCH_REMOVE_FILE], { cwd: "/", timeoutMs: SCRATCH_REMOVE_TIMEOUT_MS, input: JSON.stringify({ action, ...request, sessions: dryRun ? "count" : "copy" }) });
    return yield* decodeWith(() => decodeScratchVerdict(run.stdout), null);
  });
  const remove = script("remove").pipe(Effect.map(verdict => verdict.result === "proved" ? kept("the removal answered with a proof") : verdict));
  /** The proof can run for minutes, so each step that acts rechecks the row under the lock. A closed row with the same path
   * is not enough: a restore and a second close in between leave exactly that, with new work in the folder. */
  const whileUnchanged = <A>(act: (current: Project) => readonly [Project, A]) => mutate(dir, current => Effect.gen(function* () {
    const latest = yield* findRow(current, name);
    if (latest.state !== "closed" || latest.updatedAt !== row.updatedAt || recordedScratch(latest) !== path) return [current, null] as const;
    yield* requireOwner(latest, env.sessionId, takeover, project.slug);
    return yield* Effect.try({ try: () => act(current), catch: error => input(error instanceof Error ? error.message : String(error)) });
  }));
  const verdict = yield* Effect.gen(function* () {
    if (known._tag === "Failure") return kept(`the places with scratch folders are unknown: ${known.failure}`);
    // Close leaves a Pi running in a pane Muster did not open; it may still use the folder.
    const holder = restoreSessionHolder(row, yield* paneList());
    if (holder) return kept(`its Pi still runs in pane ${holder.pane_id}`);
    if (dryRun && existsSync(removingPath(path))) return { result: "proved" as const, files: 0, bytes: 0 };
    // A removal that died halfway comes first: its rename target must be free, and it was already proved.
    const leftover = existsSync(removingPath(path)) ? yield* remove : { result: "absent" as const };
    if (leftover.result === "kept" || !existsSync(path)) return leftover;
    const open = unfinishedIn(project, path);
    if (open) return kept(open);
    const proof = yield* script("prove");
    if (proof.result !== "proved" || dryRun) return proof;
    if (proof.sessions) copied.push(`${proof.sessions.count} agent session file${proof.sessions.count === 1 ? "" : "s"} copied out of scratch: ${proof.sessions.dir}`);
    // Finished packets keep their evidence: copy it out and point the packet at the copy.
    const saved = yield* whileUnchanged(current => {
      const files = packetFilesIn(current, path).filter(({ packet, file }) => TERMINAL_PACKET_STATES.includes(packet.state) && existsSync(file));
      if (files.length === 0) return [current, true] as const;
      let packets = current.packets;
      for (const { packet, field, file } of files) {
        const to = join(closedDir(dir), `${name}-${packet.id.slice(0, 12)}-${field}-${basename(file)}`.replace(/[^\w.-]/g, "_"));
        mkdirSync(dirname(to), { recursive: true });
        copyFileSync(file, to);
        if (sha256File(to) !== sha256File(file)) throw new Error(`copy of ${file} does not match`);
        packets = packets.map(other => other.id === packet.id ? { ...other, [field]: to } : other);
        copied.push(`packet ${packet.id.slice(0, 12)} ${field} copied out of scratch: ${to}`);
      }
      return [{ ...current, packets }, true] as const;
    });
    if (!saved) return kept(SCRATCH_ROW_CHANGED);
    const moved = yield* whileUnchanged(current => {
      const late = unfinishedIn(current, path) ?? packetFilesIn(current, path).filter(({ file }) => existsSync(file)).map(({ packet, file }) => `packet ${packet.id.slice(0, 12)} now names ${file}`)[0];
      if (late) return [current, late] as const;
      // Another close or sweep of the same row finished first.
      if (!existsSync(path)) return [current, "gone" as const] as const;
      renameSync(path, removingPath(path));
      return [current, "moved" as const] as const;
    });
    if (moved === "gone") return { result: "absent" as const };
    if (moved !== "moved") return kept(moved ?? SCRATCH_ROW_CHANGED);
    return yield* remove;
  }).pipe(Effect.catch(error => Effect.succeed(kept(`the check failed: ${error.message.slice(-200)}`))));
  if (dryRun || verdict.result === "proved") return { path, verdict, notes: [] as string[] };
  const { type, note } = scratchOutcome(path, verdict);
  // A row restored since then has its own folder at this path; what happened to the old one is not its story.
  yield* whileUnchanged(current => {
    const latest = current.agents.find(agent => agent.name === name)!;
    const prior = latest.events?.filter(event => event.type.startsWith("SCRATCH_")).at(-1);
    if (prior?.type === type && (type === SCRATCH_REMOVED || prior.detail === note)) return [current, true] as const;
    return [withRow(current, { ...latest, events: [...(latest.events ?? []), { type, at: iso(env), detail: note }] }), true] as const;
  });
  return { path, verdict, notes: [note, ...copied] };
});
const retireScratch = (dir: string, name: string, takeover?: boolean) => settleScratch(dir, name, { takeover }).pipe(Effect.map(settled => settled?.notes ?? []));

const SWEEP_AFTER_MS = 3_600_000;
/** Settles the scratch of rows that are already closed. A close runs inside its desk's Pi, so a desk on older code never
 * cleans up: 171 closed rows held 236 GB on sloat a day after the clean-up landed (2026-12-23). A timer runs this in a
 * fresh process. It acts for every owner, because a closed row's folder is Muster's to remove and nothing else here is.
 * `until` starts no folder after that time, so a long run ends between two folders and the next run does the rest. */
export const sweepScratch = (dir: string, dryRun: boolean, until = Infinity) => Effect.gen(function* () {
  const project = yield* load(dir);
  const env = yield* MusterEnv;
  let stopped = false;
  const settled: Array<{ row: string; path: string; verdict: ScratchVerdict; notes: string[] }> = [];
  const failed: Array<{ row: string; why: string }> = [];
  for (const row of project.agents) {
    if (row.state !== "closed") continue;
    stopped = env.now().getTime() >= until;
    if (stopped) break;
    // A recent close may still be at work on its own folder.
    const one = yield* settleScratch(dir, row.name, { takeover: true, dryRun, minAgeMs: SWEEP_AFTER_MS }).pipe(
      Effect.catch(error => Effect.sync(() => { failed.push({ row: row.name, why: error.message }); return null; })));
    if (one) settled.push({ row: row.name, ...one });
  }
  return { slug: project.slug, settled, failed, stopped };
});

/** Run on the pane's host (the restart caller already supplies that host's Proc). */
const scopeProvesRestart = (project: Project, row: AgentRow, pane: PaneInfo) => Effect.gen(function* () {
  if (!row.sessionFile || !row.pane?.openedByMuster || pane.pane_id !== row.pane.paneId || pane.terminal_id !== row.pane.terminalId ||
    (pane.agent !== undefined && pane.agent !== "pi") ||
    (pane.agent_session?.kind === "path" && (pane.agent === "pi" || pane.agent_session.agent === "pi"))) return false;
  if (row.machine === "local" && (process.platform !== "linux" || !row.restore?.env.MUSTER_REMOTE_ROW)) return false;
  const proc = yield* Proc;
  const result = yield* proc.run("node", ["--input-type=module", "-e", WORKER_SCOPE_SCRIPT], { cwd: "/", timeoutMs: 30_000, input: JSON.stringify({ row, project: project.slug, action: "restart" }) });
  return result.code === 0 && result.stdout.trim() === "proven";
}).pipe(Effect.orElseSucceed(() => false));

const stopWorkerScope = (project: Project, row: AgentRow, localWrap: readonly string[] = []) => Effect.gen(function* () {
  const local = row.machine === "local";
  if (local && (process.platform !== "linux" || row.role !== "worker" || (!localWrap.length && !row.restore?.env.MUSTER_REMOTE_ROW))) return [];
  const runner = yield* Proc;
  const env = yield* MusterEnv;
  const proc = local ? runner : sshProc(row.machine, yield* machineConfig(row.machine), runner, env.home);
  const result = yield* proc.run("node", ["--input-type=module", "-e", WORKER_SCOPE_SCRIPT], { cwd: "/", timeoutMs: 30_000, input: JSON.stringify({ row, project: project.slug, action: "close" }) });
  return [result.code === 0 && result.stdout.trim() ? result.stdout.trim() : `scope cleanup incomplete for ${row.name}: inspection or stop failed; inspect its scope manually`];
}).pipe(Effect.catch(() => Effect.succeed([`scope cleanup incomplete for ${row.name}: inspection or stop failed; inspect its scope manually`])));

const remoteClose = (dir: string, project: Project, row: AgentRow, params: AgentCloseInput) => Effect.gen(function* () {
  const env = yield* MusterEnv;
  const machine = yield* machineConfig(row.machine);
  const notes: string[] = [];
  const roster = (yield* loadRoster).roster;
  const restore = yield* onRemote(row.machine, machine, Effect.gen(function* () {
    const profile = yield* roleLaunchProfile(extensionsFor({ ...project, musterExtension: machine.musterExtension, deskExtension: project.deskExtension ? mapPath(project.deskExtension, machine) : null }, row), project, row.role, row.lane, path => mapWorkerPath(path, machine));
    const selected = yield* sessionRestore(profile, row.sessionFile, project, row.role, roster, {}, true);
    notes.push(...selected.notes);
    const restore = { cwd: row.cwd, argv: [...wrapForName(machine.wrap, row.name), "pi", ...buildArgv({ kind: "restore", sessionId: row.sessionId, sessionFile: row.sessionFile, parentSessionFile: null, profile: selected.profile, musterExtension: machine.musterExtension })], env: withRatkingName(project, row, row.restore?.env ?? agentEnv(project, row)) };
    if (row.state !== "closed") {
      yield* stepAgent(row.name, row.state, { type: "CLOSE" });
      const holder = project.agents.find(other => other.machine === row.machine && other.name !== row.name && other.state !== "closed" && row.pane && sharesPane(row.pane, other.pane));
      if (row.pane && !holder) {
        const pane = yield* locatePaneToClose(row.name, row.pane);
        if (pane) {
          yield* refuseWorkingJudge(row, pane, params.force);
          const tail = yield* paneRead(pane.pane_id, CLOSE_READ_LINES);
          const saved = join(closedDir(dir), `${row.name}-${env.now().getTime()}.txt`);
          mkdirSync(dirname(saved), { recursive: true }); writeFileSync(saved, tail);
          notes.push(`pane log saved to ${saved}`);
          // Do not broadcast a remote pane id onto the local Bellwether bus.
          if (row.pane.openedByMuster) yield* paneClose(pane.pane_id);
          else {
            notes.push("left adopted pane open");
            if (paneProvesSession(pane, row)) notes.push(`⚠ Pi still runs session ${row.sessionId} in pane ${pane.pane_id} on ${row.machine}, which Muster did not open, so it stays. Its Rat King name is retired, so it gets no mail. Quit it (/quit in that pane) before any restore; restore then without pane`);
          }
        }
      }
    }
    return restore;
  }));
  const remoteHome = machine.env.HOME ?? (yield* remoteNode(row.machine, machine, "process.stdout.write(process.env.HOME ?? '')")).trim();
  if (isAbsolute(remoteHome)) {
    notes.push(...(yield* cleanupRemoteBrief(row.machine, machine, join(remoteHome, ".cache/muster-transfers", project.slug, row.name))));
    const scratch = join(remoteHome, ".cache", project.slug, row.name);
    notes.push(yield* remoteNode(row.machine, machine, SCRATCH_REMOVE_SCRIPT, [scratch], 120_000).pipe(
      Effect.map(raw => scratchReceipt(scratch, raw)),
      Effect.catch(error => Effect.succeed(`scratch kept: ${scratch}: ${error.message.slice(-200)}`))));
  }

  const closed = yield* mutate(dir, current => Effect.gen(function* () {
    const latest = yield* findRow(current, row.name);
    yield* requireOwner(latest, env.sessionId, params.takeover, project.slug);
    if (latest.sessionId !== row.sessionId || latest.pane?.terminalId !== row.pane?.terminalId) return yield* input("remote row changed during close; re-read it");
    const next = { ...withoutSleep(latest), restore, pane: null, state: latest.state === "closed" ? latest.state : yield* stepAgent(latest.name, latest.state, { type: "CLOSE" }), updatedAt: iso(env) };
    return [withRow(current, next), next] as const;
  }));
  // #37 live proof, 2026-10-26: an orphan left in the scope also runs inside the clone, so worker-worktree refused to
  // remove the clone until a second close. Stop the scope first; its guards still keep a live Pi or another row's.
  notes.push(...yield* stopWorkerScope(project, row));
  const retirement = yield* retireClone(dir, closed, params.force === true, params.takeover);
  return { row: (yield* load(dir)).agents.find(agent => agent.name === row.name)!, restore: closed.restore ?? { cwd: row.cwd, argv: [], env: {} }, cloneError: retirement.cloneError, notes: [...notes, ...retirement.notes, ...(retirement.cloneError ? [retirement.cloneError] : [])] };
});

/** A reported commit must exist in the reporting checkout; a bare rev-parse failure names neither the commit nor the way out (fleet #329). */
const reportCommit = (cwd: string, commit: string) =>
  git(cwd, "rev-parse", "--verify", `${commit}^{commit}`).pipe(
    Effect.map(found => found.trim()),
    Effect.catch(() => input(`packet_report could not find commit ${commit} in ${cwd}. Report from the checkout that holds it: commit the work in your own lane clone, or fetch it there first (git -C ${cwd} fetch <other checkout> ${commit}), then call packet_report again.`)));

const openPacketsOf = (project: Project, agent: string) => [...project.packets].reverse()
  .filter(packet => !packet.peon && packet.agent === agent && !TERMINAL_PACKET_STATES.includes(packet.state));

/** The newest open packet a new commit builds on lands with it. A separate change or another verdict file stands on its own (fleet #804, #806). */
const packetBuiltOn = <E, R>(open: readonly Packet[], next: { readonly id: string; readonly kind: Packet["kind"] },
  isAncestor: (earlier: string) => Effect.Effect<boolean, E, R>) => Effect.gen(function* () {
  if (next.kind === "commit") for (const packet of open) if (packet.kind === "commit" && (yield* isAncestor(packet.id))) return packet;
  return undefined;
});

const separateNote = (separate: readonly Packet[]) => separate.length
  ? `Still open from the same row, as separate reports: ${separate.map(packet => packet.id.slice(0, 12)).join(", ")}. Record each one's own outcome; if this report replaces it, that is \`rejected\`.` : null;

const remoteReport = (params: PacketReportInput) => Effect.gen(function* () {
  const env = yield* MusterEnv;
  const comms = yield* Comms;
  const row = yield* decodeJsonWith(decodeAgentRow, process.env.MUSTER_REMOTE_ROW ?? "null");
  if (row.machine !== process.env.MUSTER_MACHINE || row.name !== params.agent || row.cwd !== params.cwd) return yield* input("remote report identity differs from the launch row");
  const artifact = params.artifact ? yield* requireAbsolute("artifact", params.artifact) : null;
  const id = params.commit ? yield* reportCommit(params.cwd, params.commit) : yield* decodeWith(() => sha256File(artifact!), null);
  const commitPlace = params.commit ? yield* reportedCommitPlace(row, params.cwd, id) : undefined;
  const root = yield* decodeWith(() => join(sidecarRoots(params.cwd)[0]!, "packets", id), null);
  const report = join(root, "report.svx");
  const packet: Packet = { id, kind: params.commit ? "commit" : "artifact", artifact, lane: row.lane, agent: row.name, report, checks: [...params.checks], state: "reported", verification: null, landedAs: null, gate: null, supersedes: null, reportedAt: iso(env), updatedAt: iso(env) };
  const sidecar = yield* decodeWith(decodeRemotePacket, { project: process.env.MUSTER_PROJECT_SLUG, machine: row.machine, packet, reportText: reportMarkdown(row, packet, params.summary, params.body, params, commitPlace) });
  mkdirSync(root, { recursive: true });
  writeFileSync(report, sidecar.reportText);
  // Publishing the sidecar last makes an interrupted report invisible to ingestion.
  const temporary = join(root, `packet-${env.createId()}.tmp`);
  writeFileSync(temporary, JSON.stringify(sidecar));
  renameSync(temporary, join(root, "packet.json"));
  const message = `Packet ${id.slice(0, 12)} from ${row.intercomAddress}: ${params.summary.trim().split("\n")[0]}. Remote sidecar: ${root}/packet.json. Run project_status to ingest it.`;
  const notice = yield* deliverOwnerItem({ owner: params.owner, home: env.home, session: env.sessionId, project: sidecar.project, item: { author: env.sessionId, lane: row.lane, kind: "action", title: `Packet ${id.slice(0,12)} from ${row.name}`, refs: [report], body: message }, comms, send: comms.send, message });
  return { packet, delivery: notice.delivery, notice };
});

export const ingestRemotePackets = (dir: string, owner?: string, timeoutMs = 30_000) => Effect.gen(function* () {
  const env = yield* MusterEnv;
  const project = yield* load(dir);
  const notes: string[] = [];
  const failedMachines = new Set<string>();
  const archive = openArchive(dir);
  for (const row of project.agents.filter(row => row.machine !== "local" && row.state !== "closed" && (!owner || row.owner === owner))) {
    const skipped = (reason: string) => notes.push(`machine ${row.machine}: ingest skipped for ${row.name}: ${reason}`);
    if (failedMachines.has(row.machine)) { skipped("machine unavailable earlier in this pass"); continue; }
    const fetched = yield* Effect.gen(function* () {
      const machine = yield* machineConfig(row.machine);
      // One bounded call per row reads both kinds; a row whose clone is gone has nothing to read.
      const output = yield* remoteNode(row.machine, machine, `${sidecarRootsScript}\nimport {existsSync,readdirSync,readFileSync} from 'node:fs'; const roots=existsSync(process.argv[1])?sidecarRoots(process.argv[1]):[]; const values=[]; for(const root of roots) for(const kind of ['packet','note']) { const dir=root+'/'+(kind==='packet'?'packets':'notes'); const files=existsSync(dir)?readdirSync(dir).filter(n=>kind==='packet'?/^[a-f0-9]{40,64}$/.test(n):/^[a-f0-9]{24,64}\\.json$/.test(n)):[]; for(const id of files){const p=dir+'/'+id+(kind==='packet'?'/packet.json':'');if(!existsSync(p))continue;try{values.push({kind,id,value:JSON.parse(readFileSync(p,'utf8')),error:null})}catch(error){values.push({kind,id,value:null,error:String(error)})}} } console.log(JSON.stringify(values));`, [row.cwd], timeoutMs);
      const values = yield* decodeJsonWith(Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ kind: Schema.Literals(["packet", "note"]), id: Schema.String, value: Schema.Unknown, error: Schema.NullOr(Schema.String) }))), output);
      return { machine, values };
    }).pipe(Effect.catch(error => Effect.sync(() => {
      // Only a transport failure (ssh exit 255 or no exit) marks the machine down; one row's bad clone skips only that row.
      if (error._tag === "ProcError" && (error.code === null || error.code === 255)) failedMachines.add(row.machine);
      skipped(error.message); return null;
    })));
    if (!fetched) continue;
    const { machine, values } = fetched;
    for (const entry of values) {
      if (failedMachines.has(row.machine)) break;
      if (entry.error) { skipped(`sidecar ${entry.id}: ${entry.error}`); continue; }
      yield* Effect.gen(function* () {
        // A closed row's sidecars travel with its checkout: a reused worktree, or a source checkout a row ran in, which
        // every later clone copies (rubicon-fitness and codetv-workshop, 2026-10-13). Note them; never let them block close.
        const leftByClosed = (agent: string) => agent !== row.name && (project.agents.some(other => other.name === agent && other.state === "closed" && other.machine === row.machine)
          || (!project.agents.some(other => other.name === agent) && archive.row(agent)?.row.machine === row.machine));
        // content-grill, 2026-10-20: two live rows ran in one source checkout, so each row's pass saw the other's sidecars,
        // failed their identity and refused close. A live row sharing this checkout ingests its own sidecars on its pass.
        const sharedLive = (agent: string) => agent !== row.name && project.agents.some(other => other.name === agent && other.state !== "closed" && other.machine === row.machine && other.cwd === row.cwd);
        const ignoreLeft = (agent: string) => notes.push(`${entry.kind} sidecar ${entry.id.slice(0, 12)} was left by closed row ${agent} and never ingested; ignored for ${row.name} (check it landed if that work matters)`);
        // A clone copies its source's .git/muster, so a row of another project that once ran in that source leaves its
        // sidecars in every later clone; one naming another agent can't be this row's report (aih-support-sweep, 2026-10-14).
        // One naming this row with a foreign project still fails identity: it may be this row's own report under a drifted slug.
        const ignoreForeign = (other: string) => notes.push(`${entry.kind} sidecar ${entry.id.slice(0, 12)} belongs to project ${other}, copied from the clone's source; ignored for ${row.name} (that project's owner should check it landed)`);
        // Slice 5 retired the owner queue these fed. A remote worker now retries its Rat King send and fails loudly; a
        // note sidecar left by an older worker is not delivered.
        if (entry.kind === "note") return;
        // A packet the catalog already holds is done, whichever row left it: a clone reused by a later row still
        // carries the earlier row's sidecars, and checking them against the new row refused close (🧠, 2026-10-12).
        if (project.packets.some(prior => prior.id === entry.id) || archive.packets(entry.id).length) return;
        const sidecar = yield* decodeWith(decodeRemotePacket, entry.value);
        const packet = sidecar.packet;
        if (sidecar.project !== project.slug && packet.agent !== row.name) return ignoreForeign(sidecar.project);
        if (sidecar.project === project.slug && leftByClosed(packet.agent)) return ignoreLeft(packet.agent);
        if (sidecar.project === project.slug && sharedLive(packet.agent)) return;
        if (packet.peon || sidecar.project !== project.slug || sidecar.machine !== row.machine || packet.agent !== row.name || packet.lane !== row.lane || packet.id !== entry.id || !/^[a-f0-9]{40,64}$/.test(packet.id) || packet.state !== "reported" || packet.verification !== null || packet.landedAs !== null) return yield* input(`machine ${row.machine}: invalid packet sidecar identity`);
        const report = join(reportsDir(dir), row.lane, `${row.name}-${packet.id.slice(0,12)}.svx`);
        yield* mutate(dir, current => Effect.gen(function* () {
          if (current.packets.some(prior => prior.id === packet.id)) return [current, false] as const;
          const latest = yield* findRow(current, row.name);
          const open = openPacketsOf(current, latest.name);
          const runner = yield* Proc;
          const earlier = yield* packetBuiltOn(open, packet, id => sshProc(row.machine, machine, runner, env.home)
            .run("git", ["merge-base", "--is-ancestor", id, packet.id], { cwd: row.cwd, timeoutMs: 15_000 }).pipe(Effect.flatMap(ancestry => ancestry.code === 0 ? Effect.succeed(true)
              : ancestry.code === 1 ? Effect.succeed(false) : input(`machine ${row.machine}: could not compare ${id.slice(0, 12)} with ${packet.id.slice(0, 12)} (exit ${ancestry.code}); the next pass tries again`))));
          const separate = separateNote(earlier ? [] : open);
          if (separate) notes.push(`packet ${packet.id.slice(0, 12)} from ${row.name}: ${separate}`);
          const reportingAgain = ["reported", "verified", "landed"].includes(latest.state);
          const live = reportingAgain && latest.pane ? yield* onRemote(row.machine, machine, locatePane(latest.pane)) : null;
          // rubicon-fitness, 2026-10-26: a worker whose row was marked failed still reported, and "REPORT is not allowed
          // from failed" left its packet unread and the row unclosable. The packet stands on its own; the row keeps its state.
          const state = yield* stepAgent(latest.name, latest.state, { type: "REPORT", paneLive: !!live?.agent }).pipe(Effect.orElseSucceed(() => latest.state));
          yield* Effect.try({ try: () => { mkdirSync(dirname(report), { recursive: true }); writeFileSync(report, sidecar.reportText); }, catch: error => new StoreError({ path: report, message: String(error) }) });
          const ingested: Packet = { ...packet, report, verification: null, gate: null, landedAs: null, supersedes: earlier?.id ?? null };
          return [withPacket(withRow(current, { ...latest, state, updatedAt: iso(env) }), ingested), true] as const;
        }));
      }).pipe(Effect.catch(error => Effect.sync(() => {
        skipped(`sidecar ${entry.id}: ${error.message}`);
        if (error._tag === "ProcError" && (error.code === null || error.code === 255)) failedMachines.add(row.machine);
      })));
    }
  }
  return { notes, failedMachines };
});

/** Every session a row has run as, current first: restarts, foreign adopts and rebinds record `<old> -> <new>` on the row. */
export function sessionChain(row: Pick<AgentRow, "sessionId" | "events">): string[] {
  const ids = [row.sessionId];
  for (const event of [...(row.events ?? [])].reverse()) {
    if (!["RESTARTED", "ADOPT_FOREIGN", SESSION_REBOUND].includes(event.type)) continue;
    const match = /^(\S+) -> (\S+?):?(?:\s|$)/.exec(event.detail ?? "");
    for (const id of match ? [match[2]!, match[1]!] : []) if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** MacLeod, 2026-12-23: a status pass moved a row to another Pi session with no record, and Dream reads this history to
 * decide which sessions hold Joel's words. Its own type, never RESTARTED: nothing here proves the new session continues the old. */
const SESSION_REBOUND = "SESSION_REBOUND";
const reboundEvents = (from: string, to: string, at: string, why: string) =>
  from === to ? [] : [{ type: SESSION_REBOUND, at, detail: `${from} -> ${to}: ${why}` }];

const watchdogProbeRows = (project: Project, rows: readonly AgentRow[], sessionId: string) => rows.map(row => {
  const packets = project.packets.filter(packet => !packet.peon && packet.agent === row.name);
  return { name: row.name, cwd: row.cwd, sessionFile: row.sessionFile, brief: row.brief, clone: row.clone ? { base: row.clone.base } : null,
    watchdog: workingRow(row) && ["worker", "boss"].includes(row.role) && row.sessionId !== sessionId,
    artifactAt: Math.max(Date.parse(row.createdAt), ...packets.map(packet => Date.parse(packet.reportedAt))),
    artifact: packets.map(packet => packet.id).join(","), files: packets.flatMap(packet => [packet.report, ...(packet.artifact ? [packet.artifact] : [])]) };
});
const remoteSessionTimes = (project: Project, failedMachines: Set<string>, notes: string[], probes: Map<string, ReturnType<typeof decodeWatchdogProbes>[number]>) => Effect.gen(function* () {
  const env = yield* MusterEnv;
  const result = new Map<string, number | null>();
  const names = [...new Set(project.agents.filter(row => row.machine !== "local" && row.state !== "closed").map(row => row.machine))];
  for (const name of names) {
    if (failedMachines.has(name)) continue;
    yield* Effect.gen(function* () {
      const machine = yield* machineConfig(name);
      const rows = watchdogProbeRows(project, probeOrder(project.agents.filter(row => row.machine === name)).slice(0, 100), env.sessionId);
      const raw = yield* remoteNode(name, machine, remoteWatchdogScript(false), [JSON.stringify({ rows, limits: watchdogLimits(project.policy) })]);
      const entries = yield* decodeJsonWith(decodeWatchdogProbes, raw);
      for (const probe of entries) {
        const row = rows.find(row => row.name === probe.name);
        if (row?.sessionFile) result.set(`${name}:${row.sessionFile}`, probe.mtime ?? null);
        probes.set(`${name}:${probe.name}`, probe);
      }
    }).pipe(Effect.catch(error => Effect.sync(() => { failedMachines.add(name); notes.push(`machine ${name}: session stats skipped: ${error.message}`); })));
  }
  return result;
});

/** Re-adoption is evidence-only: no launch, input, or silence actions. */
const READOPT_STATES: readonly AgentRow["state"][] = ["interrupted", "silent", "nudged", "restarted"];
const sameSessionFile = (row: AgentRow, file: string) => file === row.sessionFile || file.endsWith(`_${row.sessionId}.jsonl`);
const adoptionBinding = (row: AgentRow, pane: PaneInfo): PaneBinding => ({
  paneId: pane.pane_id, tabId: pane.tab_id, terminalId: pane.terminal_id,
  openedByMuster: row.pane?.terminalId === pane.terminal_id && row.pane.openedByMuster,
});
const adoptionHolder = (project: Project, row: AgentRow, pane: PaneInfo) => project.agents.find(other =>
  other.machine === row.machine && other.name !== row.name && other.state !== "closed" && sharesPane(adoptionBinding(row, pane), other.pane));

/** Pi's read-only parser owns the header format; never open/migrate a live transcript. */
/** `foreign`: an explicit session id the pane's live journal header must carry, for adopting an unrelated session. */
const adoptionSession = (row: AgentRow, pane: PaneInfo, foreign?: string) => Effect.gen(function* () {
  const file = pane.agent_session?.kind === "path" ? pane.agent_session.value : null;
  if (!pane.agent || !(pane.agent === "pi" || pane.agent_session?.agent === "pi") || !file) return null;
  if (!foreign && sameSessionFile(row, file)) return { sessionFile: file, sessionId: sessionIdFromFile(file) ?? row.sessionId };
  const headerText = row.machine === "local"
    ? yield* Effect.try({ try: () => readFileSync(file, "utf8").split("\n", 1)[0] ?? "", catch: error => input(String(error)) })
    : yield* Effect.gen(function* () {
        const proc = yield* Proc;
        const result = yield* proc.run("node", ["--input-type=module", "-e", "import {readFileSync} from 'node:fs';process.stdout.write(readFileSync(process.argv[1],'utf8').split('\\n',1)[0]??'');", file], { cwd: "/", timeoutMs: 30_000 });
        if (result.code !== 0) return yield* input("cannot read the live session header");
        return result.stdout;
      });
  const header = yield* Effect.try({ try: () => parseSessionEntries(headerText).find(entry => entry.type === "session"), catch: error => input(String(error)) });
  if (foreign) return header?.id === foreign ? { sessionFile: file, sessionId: foreign } : null;
  if (!header || typeof header.parentSession !== "string" || !sameSessionFile(row, header.parentSession)) return null;
  const sessionId = yield* decodeWith(Schema.decodeUnknownSync(SessionId), header.id);
  return { sessionFile: file, sessionId };
}).pipe(Effect.orElseSucceed(() => null));

/**
 * Rats Nest, 2026-12-04 (3n3ufn2i5pu26): Magellan's row was adopted onto a bare Pi and restarted, and lost its mail. The
 * restart names the adopted session as the one it succeeds, but the name's reader journal still belonged to the old
 * session, so pi-ratking refused the reader (SuccessorUnproven) and queued mail stopped reaching the desk. A foreign
 * adopt now refuses before the catalog moves unless the journal is absent or already belongs to the adopted session.
 * No warning-only bypass: Rat King owns any journal rebind.
 */
const FOREIGN_READER_SCRIPT = `import {homedir} from 'node:os'; import {pathToFileURL} from 'node:url';
const {readerJournalBinding}=await import(pathToFileURL(process.argv[1]).href);
process.stdout.write(JSON.stringify(readerJournalBinding(homedir(),process.argv[2],process.argv[3]||undefined)));`;
const guardForeignReader = (project: Project, row: AgentRow, foreignSession: string) => Effect.gen(function* () {
  if (project.policy?.comms && project.policy.comms !== "ratking") return;
  const env = yield* MusterEnv;
  const name = row.restore?.env.RATKING_NAME ?? rowRatkingName(project, row);
  const binding: ReaderJournalBinding = row.machine === "local"
    ? readerJournalBinding(env.home, name, row.restore?.env.RATKING_CONFIG || process.env.RATKING_CONFIG || undefined)
    : yield* Effect.gen(function* () {
        const config = yield* machineConfig(row.machine);
        const raw = yield* remoteNode(row.machine, config, FOREIGN_READER_SCRIPT, [join(config.musterExtension, "src/comms-probe.ts"), name, row.restore?.env.RATKING_CONFIG ?? config.env.RATKING_CONFIG ?? ""]);
        return JSON.parse(raw) as ReaderJournalBinding;
      }).pipe(Effect.orElseSucceed((): ReaderJournalBinding => ({ kind: "unreadable", why: `${row.machine} unreachable` })));
  if (binding.kind === "absent" || (binding.kind === "session" && binding.session === foreignSession)) return;
  const held = binding.kind === "session" ? `belongs to session ${binding.session}` : `cannot be read (${binding.why})`;
  return yield* input(`adopt refused before any catalog change: ${name}'s Rat King reader journal ${held}, not ${foreignSession}. A restart from the adopted Pi could not take the name (pi-ratking refuses SuccessorUnproven), and mail would stop reaching the row. Restore or restart the row from its own session instead, or have Rats Nest rebind the journal through Rat King's supported path, then adopt again`);
});

/**
 * KITT, 2026-12-30: capture hooks send a session to the searchable store unless its environment or a mark says it's
 * private. A Pi that already runs never gets the row's environment, so an adopt into a private project marks the session
 * itself, on the row's machine, before the catalog moves. The folder belongs to the hooks' installer: Muster never creates
 * it, never removes a mark, and refuses the adopt without one, because a private session that was sent can't be unsent.
 */
const PRIVATE_MARK_SCRIPT = `import {createHash} from 'node:crypto'; import {closeSync,fchmodSync,lstatSync,openSync} from 'node:fs'; import {homedir} from 'node:os'; import {join} from 'node:path';
const [session,home]=process.argv.slice(1), dir=join(home||homedir(),'.joelclaw/memory-hooks/private');
let kind; try { kind=lstatSync(dir).isDirectory() } catch {}
if(!kind){ process.stderr.write(dir+' is missing'); process.exit(3) }
const mark=join(dir,createHash('sha256').update(session.toLowerCase()).digest('hex'));
try { const fd=openSync(mark,'wx',0o600); try { fchmodSync(fd,0o600) } finally { closeSync(fd) } } catch(error) { if(error.code!=='EEXIST') throw error }
const found=lstatSync(mark);
if(!found.isFile()||found.size!==0||found.uid!==process.getuid()||(found.mode&0o777)!==0o600){ process.stderr.write(mark+' is damaged: a mark is an empty file of mode 0600, owned by this user'); process.exit(4) }`;
const PRIVATE_MARK = "private-mark";
const markPrivate = (project: Pick<Project, "policy">, row: AgentRow, sessionId: string) => Effect.gen(function* () {
  const own = row.sessionId === sessionId && row.sessionFile !== null; // Muster launched it with the row's environment
  if (own || !keepsSessionsPrivate(project, row)) return;
  const env = yield* MusterEnv;
  yield* must("node", ["--input-type=module", "-e", PRIVATE_MARK_SCRIPT, sessionId, ...(row.machine === "local" ? [env.home] : [])], { cwd: "/", timeoutMs: 15_000 }).pipe(
    Effect.mapError(error => new GuardFailed({ guard: PRIVATE_MARK, message: `${row.name} keeps its sessions private, but session ${sessionId} could not be marked private on ${row.machine}: ${error.message.slice(-300)}. Nothing was adopted. Install the capture hooks' private lock there (capture-perf/capture-perf-desk), then try again` })));
});

const readoptRow = (dir: string, row: AgentRow, pane: PaneInfo, session: { sessionFile: string; sessionId: string }, preserveState = false, audit?: string) => Effect.gen(function* () {
  const env = yield* MusterEnv;
  const adopted = yield* mutate(dir, project => Effect.gen(function* () {
    const latest = yield* findRow(project, row.name);
    // Exact identity repair records evidence, not pane control or ownership.
    if (!paneProvesSession(pane, latest)) yield* requireOwner(latest, env.sessionId, false, project.slug, false);
    if (latest.state !== row.state || latest.sessionId !== row.sessionId || latest.sessionFile !== row.sessionFile ||
        latest.pane?.terminalId !== row.pane?.terminalId || latest.machine !== row.machine) return yield* input("row changed during adoption; retry");
    const holder = adoptionHolder(project, latest, pane);
    if (holder) return yield* input(`pane ${pane.pane_id} already bound to ${holder.name}`);
    if (latest.sessionId !== session.sessionId && project.agents.some(other => other.name !== latest.name && other.state !== "closed" && other.sessionId === latest.sessionId)) {
      return yield* input("adopt refused: previous session is still bound to another row; resolve the duplicate before retrying");
    }
    yield* markPrivate(project, latest, session.sessionId);
    const withAdoptedRow = (next: AgentRow) => movePeonOwners(withRow(project, next), latest.sessionId, next.sessionId, next.updatedAt);
    const events = [...(latest.events ?? []), ...(audit
      ? [{ type: "ADOPT_FOREIGN", at: iso(env), detail: `${latest.sessionId} -> ${session.sessionId}: ${audit}` }]
      : reboundEvents(latest.sessionId, session.sessionId, iso(env), `adopted a fork of the row's own session in pane ${pane.pane_id}`))];
    if (preserveState) {
      const next: AgentRow = { ...latest, ...session, pane: adoptionBinding(latest, pane), ...(events.length ? { events } : {}), updatedAt: iso(env) };
      return [withAdoptedRow(next), next] as const;
    }
    const event: AgentEvent[] = latest.state === "running" ? [] : latest.state === "closed" ? [{ type: "REBIND" }] : [{ type: READOPT_STATES.includes(latest.state) && latest.state !== "interrupted" ? "ACTIVE" : "ADOPT" }];
    const state = yield* advance(latest, event);
    const selected = yield* sessionRestore(latest.profile, session.sessionFile, project, latest.role, (yield* loadRoster).roster, {}, latest.machine !== "local");
    const restore = latest.restore ? { ...latest.restore, argv: latest.restore.argv.map((arg, index, argv) =>
      argv[index - 1] === "--session" ? session.sessionFile : argv[index - 1] === "--session-id" ? session.sessionId : argv[index - 1] === "--model" ? `${selected.profile.model}:${selected.profile.thinking}` : arg) } : null;
    const next: AgentRow = { ...latest, ...session, pane: adoptionBinding(latest, pane), state, restore, ...(events.length ? { events } : {}), updatedAt: iso(env) };
    return [withAdoptedRow(next), next] as const;
  }));
  if (row.sessionId !== adopted.sessionId) {
    const notes = yield* moveOwnedRows(dir, row.sessionId, adopted.sessionId, "peons");
    if (notes.length) yield* Effect.logInfo(notes.join("; "));
  }
  return adopted;
});
/** A status pass covers many rows: one that can't be marked private stays as it is and says why, and the pass goes on. */
const readoptInPass = (row: AgentRow, readopt: ReturnType<typeof readoptRow>) => readopt.pipe(
  Effect.map(current => ({ current, refused: undefined as string | undefined })),
  Effect.catch(error => error._tag === "GuardFailed" && error.guard === PRIVATE_MARK ? Effect.succeed({ current: row, refused: `⚠ ${error.message}` }) : Effect.fail(error)));

/**
 * Switchboard, 2026-12-06 (3n3zwaps4ezgr): the cliproxy desk ran in the project's space with no catalog row, so Joel's
 * "move them, gpt cant be a desl only task workers" could not reach it: adopt bound only existing rows. A rowless live
 * Pi now becomes a row through the same foreign-session proof, then restart moves it. Local only; every check runs
 * before the catalog moves.
 */
const adoptRowless = (dir: string, project: Project, params: AgentLaunchInput) => Effect.gen(function* () {
  const env = yield* MusterEnv;
  const reason = params.reason?.trim();
  if (!reason) return yield* input("adopt of a Pi with no row needs a reason; it is recorded on the new row");
  if (!params.role || !params.lane) return yield* input(`no agent row named ${params.name}; to adopt a Pi with no row, supply role and lane with pane, session and reason`);
  if ((params.machine ?? "local") !== "local") return yield* input("adopting a Pi with no row is local only");
  const lane = project.lanes.find(lane => lane.slug === params.lane);
  if (!lane || lane.state !== "open") return yield* input(`lane ${params.lane} is not open in ${project.slug}`);
  const other = project.agents.find(agent => agent.state !== "closed" && agent.sessionId === params.session);
  if (other) return yield* input(`session ${params.session} is already row ${other.name}'s`);
  const pane = (project.spaceId ? yield* paneList(project.spaceId) : []).find(pane => pane.pane_id === params.pane);
  if (!pane) return yield* input("adopt needs a pane in the project's workspace");
  const { roster } = yield* loadRoster;
  const choice = yield* launchDefaults({ home: env.home, now: env.now().getTime(), action: "launch", roster, policy: project.policy, role: params.role, model: params.model, slug: project.slug });
  const resolved = yield* decodeWith(() => resolveModel(params.model ?? choice.defaults.model, roster, project.slug, params.role), null);
  const profile = profileFor(params.role, { label: params.label ?? pane.label ?? params.name, model: resolved.model, thinking: params.thinking ?? resolved.thinking ?? choice.defaults.thinking }, choice.defaults);
  const candidate: AgentRow = { machine: "local", ...launchOwnerName(env.home, dir, env.sessionId, yield* liveSelfName), name: params.name, role: params.role, side: null, lane: lane.slug,
    cwd: pane.cwd ?? lane.repo ?? project.dir, clone: null, profile, sessionId: params.session!, sessionFile: null, parentSessionFile: null, pane: null, owner: env.sessionId,
    brief: null, state: "interrupted", delivery: "none", restarts: 0, restore: null, createdAt: iso(env), updatedAt: iso(env) };
  const holder = adoptionHolder(project, candidate, pane);
  if (holder) return yield* input(`pane ${pane.pane_id} already bound to ${holder.name}`);
  const foreign = yield* adoptionSession(candidate, pane, params.session);
  if (!foreign) return yield* input(`adopt refused: pane ${pane.pane_id} is not a Pi whose live session is ${params.session}`);
  yield* guardForeignReader(project, candidate, foreign.sessionId);
  const row = yield* mutate(dir, current => Effect.gen(function* () {
    if (current.agents.some(row => row.name === params.name)) return yield* input(`row ${params.name} appeared during adoption; retry`);
    if (current.agents.some(row => row.state !== "closed" && row.sessionId === foreign.sessionId)) return yield* input(`session ${foreign.sessionId} was bound during adoption; retry`);
    yield* markPrivate(current, candidate, foreign.sessionId);
    const next: AgentRow = { ...candidate, ...foreign, pane: adoptionBinding(candidate, pane), state: yield* stepAgent(params.name, candidate.state, { type: "ADOPT" }),
      events: [{ type: "ADOPT_FOREIGN", at: iso(env), detail: `no row -> ${foreign.sessionId}: ${reason}` }] };
    return [withRow(current, next), next] as const;
  }));
  return { row, argv: [] as string[], readiness: "not checked (catalog adoption)", proof: null, sessionIdMatched: true, notes: [`adopted rowless session ${foreign.sessionId} in ${pane.pane_id} as new row ${row.name} (${row.role}, lane ${row.lane}): ${reason}`,
    `that Pi still runs with its own environment and Rat King name; run agent_launch action:"restart" name:"${row.name}" to fork it into a pane with this row's Muster environment and the name ${project.slug}/${row.name}`] };
});

/** Search only the project's space (remote launches use its label on that machine). */
const readoptionPanes = (project: Project, row: AgentRow) => Effect.gen(function* () {
  if (row.machine === "local") return project.spaceId ? yield* paneList(project.spaceId) : [];
  const spaces = (yield* workspaceList()).filter(space => space.label === project.label);
  if (spaces.length !== 1) return [];
  return yield* paneList(spaces[0]!.workspace_id);
});

const paneProvesSession = (pane: PaneInfo, row: AgentRow) => pane.agent === "pi" && pane.agent_session?.kind === "path" && sameSessionFile(row, pane.agent_session.value);

const restoreSessionHolder = (row: AgentRow, panes: readonly PaneInfo[]) => panes.find(pane => paneProvesSession(pane, row));

/** Catalog-only recovery. A live session anywhere on this machine vetoes interruption. */
const recoverGoneRestore = (row: AgentRow, dir: string, snapshot?: readonly PaneInfo[], shell?: PaneInfo | null) => Effect.gen(function* () {
  if (row.state === "asleep" || !PANE_GONE_STATES.includes(row.state)) return row;
  // A reported, verified or landed row keeps its state when its Pi stops, so a manual restore settles it here. After a
  // whole-machine stop the pane is back as a bare shell; an owner pass may already have dropped the binding. A process
  // state without a pane is a launch in flight, never a stopped row.
  const manual = !snapshot && !PROCESS_STATES.includes(row.state);
  if (!row.pane && !manual) return row;
  const bound = snapshot ? snapshot.find(pane => pane.terminal_id === row.pane!.terminalId && pane !== shell) : row.pane ? yield* locatePane(row.pane) : null;
  const emptied = manual && bound && row.pane?.openedByMuster && idleRestoreShell(bound, row) ? row.pane : null;
  if (bound && !emptied) return row;
  if (restoreSessionHolder(row, (snapshot ?? (yield* paneList())).filter(pane => !emptied || pane.terminal_id !== emptied.terminalId))) return row;
  // Harm: two Pis appending to one session file. Herdr can miss a Pi, so the process table must agree before a finished row moves.
  if (manual && (emptied || !row.pane)) {
    const probe = row.machine === "local" ? [PI_ROW_SCRIPT, dir, row.name] : [PI_PROCESS_SCRIPT, row.sessionId, ...(bound ? [bound.pane_id, `${bound.workspace_id}:${bound.pane_id}`] : [])];
    const verdict = yield* must("node", ["-e", ...probe], { cwd: "/", timeoutMs: 5_000 }).pipe(
      Effect.flatMap(text => decodeJsonWith(decodePiProcessVerdict, text)), Effect.orElseSucceed(() => "unverified" as const));
    if (verdict !== "absent") return yield* input(`row ${row.name} is ${row.state} and its Pi is ${verdict === "live" ? "still running; quit it before restoring" : "not proven gone (another Pi may be starting); call restore again in a few seconds"}`);
  }
  const env = yield* MusterEnv;
  const detail = `restore: ${row.pane ? `pane ${row.pane.paneId} ${shell || emptied ? "no longer hosts Pi" : "gone"}` : "no pane bound and no live session"}; interrupted before restore`;
  return { ...restoreSleepMode(row), pane: emptied, state: yield* stepAgent(row.name, row.state, { type: "PANE_GONE" }),
    events: [...(row.events ?? []), { type: "PANE_GONE", at: iso(env), detail }], updatedAt: iso(env) };
});
const recoverRestoreOnMachine = (row: AgentRow, dir: string) => Effect.gen(function* () {
  const recovery = recoverGoneRestore(row, dir);
  return row.machine === "local" ? yield* recovery : yield* onRemote(row.machine, yield* machineConfig(row.machine), recovery);
});

export class WakeRestoreStop extends Schema.TaggedError<WakeRestoreStop>()("WakeRestoreStop", {
  result: Schema.Literals(["refused", "alreadyLive", "failed"]), message: Schema.String, pane: Schema.optionalKey(Schema.String), permanent: Schema.optionalKey(Schema.Boolean),
}) {}

const boundWakeUncertain = () => new WakeRestoreStop({ result: "failed", message: "bound pane may host a live Pi" });
const decodeWakePanes = Schema.decodeUnknownSync(Schema.Struct({ result: Schema.Struct({ panes: Schema.Array(PaneInfoSchema) }) }));

const liveWakeLease = (project: Project, row: AgentRow, machine: import("./domain.ts").MachineConfig | null) => Effect.gen(function* () {
  const env = yield* MusterEnv;
  const name = (machine ? remoteAgentEnv(project, row, machine) : agentEnv(project, row)).RATKING_NAME;
  const unavailable = row.pane ? boundWakeUncertain() : new WakeRestoreStop({ result: "failed", message: "could not read Rat King identity and lease" });
  if (!name) return yield* unavailable;
  const identity = yield* must(process.execPath, [ratkingCliPath(process.env, env.home), "whoami", "--json"], { cwd: project.dir, timeoutMs: 30_000, env: { RATKING_NAME: name } }).pipe(
    Effect.flatMap(stdout => Effect.try({ try: () => decodeWakeIdentity(JSON.parse(stdout)), catch: () => unavailable })),
    Effect.mapError(() => unavailable),
  );
  const expiry = identity.lease ? Date.parse(identity.lease.expiresAt) : null;
  if (identity.name !== name || (expiry !== null && !Number.isFinite(expiry))) return yield* unavailable;
  return identity.lease?.live === true && expiry !== null && expiry > env.now().getTime();
});

const wakeSessionHolder = (row: AgentRow, panes: readonly PaneInfo[]) => restoreSessionHolder(row, panes) ??
  panes.find(pane => pane.agent_session?.agent === "pi" && pane.agent_session.kind === "id" && pane.agent_session.value === row.sessionId);
const boundWakePi = (pane?: PaneInfo) => pane && (pane.agent === "pi" || pane.agent_session?.agent === "pi") ? pane : undefined;

/** Probe liveness before admitting a wake. A real first probe may record a proven local drain. */
export const inspectWakeRestore = (project: Project, row: AgentRow, reconcile?: { act: boolean }) => Effect.gen(function* () {
  const env = yield* MusterEnv;
  const runner = yield* Proc;
  const refuse = (message: string, permanent = false) => new WakeRestoreStop({ result: "refused", message, permanent });
  if (row.state === "closed") return yield* refuse("row is closed", true);
  if (row.retirePending) return yield* refuse("row retirement is pending", true);
  if (!row.sessionFile) return yield* refuse("row has no session file to restore", true);
  const local = row.machine === "local";
  const machine = local ? null : yield* machineConfig(row.machine).pipe(Effect.orElseSucceed(() => null));
  const configRefusal = local ? deskWakeConfigRefusal(row, env) : machine?.wake === true ? null : `machine ${row.machine} is not wake-enabled`;
  if (configRefusal) return yield* refuse(configRefusal);
  if (local && row.role !== "desk") return yield* refuse("local wake requires an asleep desk");
  if (local && project.state === "archived") return yield* refuse("project is archived");
  const lane = project.lanes.find(lane => lane.slug === row.lane);
  if (lane?.state !== "open") return yield* refuse(`lane ${row.lane} is ${lane?.state ?? "missing"}`, false);
  const placed = placeAgent(project.slug, project.policy, "restore", undefined, row.machine, undefined);
  if ("refusal" in placed) return yield* refuse("project policy refuses restore on this machine");
  const lease = yield* liveWakeLease(project, row, machine).pipe(Effect.result);
  if (!local && lease._tag === "Failure") return yield* lease.failure;
  if (lease._tag === "Success" && lease.success) return yield* new WakeRestoreStop({
    result: "alreadyLive", message: "Rat King lease is live",
  });
  // A missing lease is not proof that Pi is gone. Read Herdr in-place over a one-shot SSH call, not a persistent forward.
  const unknownPane = row.pane ? boundWakeUncertain() : new WakeRestoreStop({ result: "failed", message: "could not verify Herdr liveness" });
  const panes = machine ? yield* Effect.gen(function* () {
    const direct = sshProc(row.machine, machine, runner, env.home, true);
    const checked = yield* direct.run(isAbsolute(machine.herdr) ? machine.herdr : "herdr", ["pane", "list"], {
      cwd: "/", timeoutMs: 15_000, ...(machine.socket ? { env: { HERDR_SOCKET_PATH: machine.socket, HERDR_CLIENT_SOCKET_PATH: machine.socket } } : {}),
    }).pipe(Effect.mapError(() => unknownPane));
    if (checked.code !== 0) return yield* unknownPane;
    return (yield* Effect.try({ try: () => decodeWakePanes(JSON.parse(checked.stdout)), catch: () => unknownPane })).result.panes;
  }) : yield* paneList().pipe(Effect.mapError(() => unknownPane));
  const bound = panes.find(pane => pane.terminal_id === row.pane?.terminalId);
  const live = wakeSessionHolder(row, panes) ?? boundWakePi(bound);
  if (live) return yield* new WakeRestoreStop({ result: "alreadyLive", message: "Herdr pane or session is live", pane: live.pane_id });
  if (lease._tag === "Failure") return yield* lease.failure;
  const eligible = local && reconcile ? yield* reconcileLocalDeskSleep(project.dir, row, reconcile.act, panes).pipe(
    Effect.mapError(error => new WakeRestoreStop({ result: "failed", message: error.message })),
  ) : row;
  if (local) {
    if (eligible.state !== "asleep" || !eligible.sleep) return yield* refuse("local wake requires an asleep desk");
    const journal = readSleepDrain(eligible);
    if (journal.kind === "missing") return yield* refuse("session journal is missing");
    if (journal.kind === "unreadable") return yield* new WakeRestoreStop({ result: "failed", message: UNREADABLE_SLEEP_JOURNAL });
  }
  if (bound) {
    if (!row.pane?.openedByMuster) return yield* refuse("bound shell was not opened by Muster");
    if (local && (bound.workspace_id !== project.spaceId || bound.tab_id !== lane.tabId)) return yield* boundWakeUncertain();
    if (hostsPi(bound) || suspectWakeShell(bound) || !isAbsolute(row.sessionFile)) return yield* boundWakeUncertain();
    // Use the remote clock with the remote mtime: skew between hosts must not certify a stale journal.
    const file = row.sessionFile;
    const journal = machine
      ? yield* remoteNode(row.machine, machine, "import {statSync} from 'node:fs'; const s=statSync(process.argv[1]); process.stdout.write(s.isFile() && Date.now()-s.mtimeMs >= 120000 ? 'stale' : 'fresh');", [file], 10_000, true).pipe(Effect.mapError(boundWakeUncertain))
      : yield* Effect.try({ try: () => {
        const stat = statSync(file);
        return stat.isFile() && env.now().getTime() - stat.mtimeMs >= 120_000 ? "stale" : "fresh";
      }, catch: boundWakeUncertain });
    if (journal !== "stale") return yield* boundWakeUncertain();
  }
  const recovered = yield* recoverGoneRestore(eligible, project.dir, panes, bound);
  yield* stepAgent(row.name, recovered.state, { type: "RESTORE" }).pipe(Effect.mapError(() => refuse(`row is ${recovered.state}`, false)));
  return { row: recovered, shell: bound ?? null };
});

/** Exact identity repair is independent of lifecycle and ownership. Duplicates keep the binding. */
const findRebinding = (project: Project, row: AgentRow, bound: PaneInfo | null | undefined) => Effect.gen(function* () {
  if (row.state === "closed") return { kind: "none" } as const;
  const matches = (yield* paneList()).filter(pane => paneProvesSession(pane, row));
  if (matches.length > 1) return { kind: "refused", note: `duplicate session ${row.name}: binding unchanged; unbound panes must /fork (or agent_launch action:fork from:${row.name}); second network reader refused: ${matches.map(pane => pane.pane_id).join(", ")}` } as const;
  if (bound && paneProvesSession(bound, row) && row.pane?.paneId === bound.pane_id && row.pane.terminalId === bound.terminal_id) return { kind: "none" } as const;
  const pane = matches[0];
  if (!pane) return { kind: "none" } as const;
  const holder = adoptionHolder(project, row, pane);
  if (holder) return { kind: "refused", note: `rebind refused ${row.name}: pane ${pane.pane_id} already bound to ${holder.name}` } as const;
  return { kind: "match", pane, session: { sessionFile: pane.agent_session!.value, sessionId: row.sessionId } } as const;
});
/** The saved launcher environment certifies capability only on its original terminal.
 * A session path survives Herdr resume; launcher provenance does not. */
const statusEvidence = (row: AgentRow, pane: PaneInfo | null | undefined) => {
  if (pane?.agent !== "pi" || pane.agent_session?.kind !== "path" || pane.agent_session.value !== row.sessionFile) return {};
  const launched = row.pane?.terminalId === pane.terminal_id && row.pane.openedByMuster &&
    row.restore?.env.MUSTER_AGENT === row.name && !!row.restore.env.MUSTER_PROJECT && !!row.restore.env.MUSTER_OWNER;
  return {
    identity: "proven (session path match)",
    capability: launched ? "launch-profile receipt (Muster launcher, bound terminal)" : "unknown (resumed outside Muster)",
    ...(!launched && ["running", "silent", "nudged", "restarted", "reported", "verified", "landed"].includes(row.state)
      ? { recovery: `agent_launch action:"restart" name:${row.name}; re-check until list and herdr_watch list and re-arm still-needed watches` } : {}),
  };
};
const reboundNote = (row: AgentRow, pane: PaneInfo) => `rebound ${row.name} → ${pane.pane_id} (identity: session path match)`;

const findReadoption = (project: Project, row: AgentRow) => Effect.gen(function* () {
  const matches: Array<{ pane: PaneInfo; session: { sessionFile: string; sessionId: string } }> = [];
  for (const pane of yield* readoptionPanes(project, row)) {
    if (adoptionHolder(project, row, pane)) continue;
    const session = yield* adoptionSession(row, pane);
    if (session && (row.state === "interrupted" || pane.pane_id !== row.pane?.paneId || pane.terminal_id !== row.pane?.terminalId || session.sessionFile !== row.sessionFile)) matches.push({ pane, session });
  }
  // Multiple live copies are ambiguous; leave the row alone and require an explicit pane.
  return matches.length === 1 ? matches[0] : undefined;
});

/** A relaunch keeps old events but resets delivery to none, and every MODEL_ERROR write sets it unproven, so an earlier
 * attempt's model error does not decide this one. LAUNCH_FAILED is left out: a job and the status pass add one after it. */
const FAILURE_EVENTS = ["MODEL_ERROR", "TOOLS_MISSING", "CLONE_SETUP_FAILED", "CRASH"];
export const failedOnModel = (row: Pick<AgentRow, "state" | "delivery" | "events">) => row.state === "failed" && row.delivery === "unproven" &&
  row.events?.filter(event => FAILURE_EVENTS.includes(event.type)).at(-1)?.type === "MODEL_ERROR";
const failureDetail = (error: unknown) => (error instanceof Error ? error.message : typeof error === "object" && error && "message" in error ? String(error.message) : String(error ?? "launch failed")).slice(-1500);

const restoreCrashed = (dir: string, row: AgentRow) => `agent_launch ${JSON.stringify({ project: dir, action: "restore", name: row.name })}`;
const crashAction = (dir: string, row: AgentRow) => row.state === "crashed"
  ? `${row.events?.filter(event => event.type === "CRASH").at(-1)?.detail ?? "crashed"}; restore: ${restoreCrashed(dir, row)}` : null;

/** Uses the ambient Proc, which onRemote binds to the pane's host. */
const probePiProcess = (sessionId: string, ...paneIds: string[]) =>
  must("node", ["-e", PI_PROCESS_SCRIPT, sessionId, ...paneIds], { cwd: "/", timeoutMs: 5_000 }).pipe(
    Effect.flatMap(text => decodeJsonWith(decodePiProcessVerdict, text)), Effect.orElseSucceed(() => "unverified" as const));

/** A pre-existing restore journal (or cached path) alone cannot prove sh has read this attempt's launcher. */
const launchReadProven = (binding: PaneBinding, sessionFile: string) => paneGet(binding.paneId).pipe(
  Effect.map(pane => pane?.terminal_id === binding.terminalId && pane.agent === "pi" &&
    pane.agent_session?.kind === "path" && pane.agent_session.value === sessionFile), Effect.orElseSucceed(() => false));

const referencedLaunchFile = (project: Project, machine: string, path: string) => project.agents.some(row => row.machine === machine && (
  row.brief === path || row.profile.appendSystemPrompt.includes(path) || row.profile.policy?.appendSystemPrompt?.includes(path) ||
  row.restore?.argv.some(arg => arg === path || arg === `@${path}`)));

/** Existing launch/close hands settle exact receipts. Older catalog writers need not know about this private sidecar. */
const settlePriorLaunchFiles = (dir: string, row: AgentRow, added?: RetainedLaunchFile) => Effect.gen(function* () {
  const env = yield* MusterEnv;
  const path = join(env.home, ".local/state/muster/launch-files", createHash("sha256").update(dir).digest("hex"), `${row.name}.json`);
  const read = () => existsSync(path) ? decodeRetainedLaunchFiles(JSON.parse(readFileSync(path, "utf8"))) : [];
  const write = (files: readonly RetainedLaunchFile[]) => {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temp = `${path}.${randomUUID()}.tmp`;
    writeFileSync(temp, JSON.stringify(files), { mode: 0o600, flag: "wx" });
    try { renameSync(temp, path); } finally { if (existsSync(temp)) unlinkSync(temp); }
  };
  const sameRow = (project: Project) => project.agents.some(agent => agent.name === row.name && agent.machine === row.machine &&
    agent.sessionId === row.sessionId && agent.pane?.terminalId === row.pane?.terminalId);
  const files = yield* mutate(dir, project => Effect.try({
    try: () => {
      const files = read();
      if (!sameRow(project)) return [project, []] as const;
      if (added) write([...files, added]);
      return [project, files] as const;
    }, catch: () => input("launch file receipts unavailable"),
  }));
  const retired = new Set<string>();
  for (const item of files) {
    if (item.machine !== row.machine) continue;
    const project = yield* load(dir);
    if (!sameRow(project) || referencedLaunchFile(project, row.machine, item.file.path)) continue;
    const location = yield* locatePane(item.pane).pipe(Effect.result);
    if (location._tag === "Failure" || (location.success && !idleRestoreShell(location.success))) continue;
    const verdict = yield* must("node", ["-e", PI_ATTEMPT_SCRIPT, item.nonce], { cwd: "/", timeoutMs: 5000 }).pipe(
      Effect.flatMap(text => decodeJsonWith(decodePiProcessVerdict, text)), Effect.orElseSucceed(() => "unverified" as const));
    if (verdict !== "absent") continue;
    const latest = yield* load(dir);
    if (!sameRow(latest) || referencedLaunchFile(latest, row.machine, item.file.path)) continue;
    if (yield* retireLaunchFile(item.file)) retired.add(item.nonce);
  }
  if (retired.size) yield* mutate(dir, project => Effect.try({
    try: () => { write(read().filter(item => !retired.has(item.nonce))); return [project, undefined] as const; },
    catch: () => input("launch file receipts unavailable"),
  }));
}).pipe(Effect.catch(() => Effect.sync(() => console.error("muster: could not settle launch-file receipts; files kept when unverified"))));

/** Both passes observe Herdr; neither sends input nor closes a pane to declare a crash. */
const observeCrash = (dir: string, row: AgentRow, pane: PaneInfo | null | undefined, act: boolean) => Effect.gen(function* () {
  if (pane) {
    // An invisible or mislabelled agent under a scope wrapper can still be live. Neither an old crash
    // log nor an unavailable process probe permits another Pi to be restored on this row.
    const verdict = yield* probePiProcess(row.sessionId, pane.pane_id, `${pane.workspace_id}:${pane.pane_id}`, row.pane?.paneId ?? "");
    if (verdict !== "absent") return { row, action: verdict === "live" ? "Pi process live (not identified by Herdr)" : "Pi process unverified; row unchanged" };
  }
  const env = yield* MusterEnv;
  const agentDir = row.restore?.env.PI_CODING_AGENT_DIR || row.profile.env.PI_CODING_AGENT_DIR;
  const files = row.machine === "local" ? localCrashFiles(env.home, row.sessionFile, agentDir)
    : yield* must("node", ["--input-type=module", "-e", CRASH_FILES_SCRIPT, row.sessionFile ?? "", agentDir ?? ""], { cwd: "/", timeoutMs: 5_000 }).pipe(
      Effect.flatMap(text => decodeJsonWith(decodeCrashFiles, text)), Effect.orElseSucceed(() => ({ log: "", journal: "" })));
  const log = crashLogMatch(files.log, row);
  const cause = pane ? "Pi exited; shell remains" : "pane gone";
  const detail = `${cause}${log ? `; Pi crash log matched (${log.kind})` : ""}; last session entry: ${lastSessionEntry(files.journal)}`;
  if (!act) return { row, action: `crash detected (preview; act: false): ${detail}; restore: ${restoreCrashed(dir, row)}` };
  // The catalog transaction is the claim: only its winner may mail. Never replay an uncertain send.
  const claim = yield* mutate<{ row: AgentRow; won: boolean }, IllegalTransition | NotFound, never>(dir, project => Effect.gen(function* () {
    const latest = yield* findRow(project, row.name);
    if (latest.state !== row.state || latest.sessionId !== row.sessionId || latest.sessionFile !== row.sessionFile ||
        latest.updatedAt !== row.updatedAt || latest.owner !== row.owner || latest.machine !== row.machine ||
        latest.pane?.terminalId !== row.pane?.terminalId) return [project, { row: latest, won: false }] as const;
    const at = iso(env);
    const next: AgentRow = { ...withoutSleep(latest), state: yield* stepAgent(row.name, row.state, { type: "CRASH" }),
      pane: pane && latest.pane ? { ...latest.pane, paneId: pane.pane_id, tabId: pane.tab_id } : null,
      events: [...(latest.events ?? []), { type: "CRASH", at, detail }], updatedAt: at };
    return [withRow(project, next), { row: next, won: true }] as const;
  }));
  const action = crashAction(dir, claim.row);
  if (!claim.won) return { row: claim.row, action };
  const comms = yield* Comms;
  const title = `${row.name} crashed`;
  const delivery = yield* comms.send(row.owner, `${title}\n${detail}\nRestore: ${restoreCrashed(dir, row)}`, { wake: true, summary: title });
  return { row: claim.row, action: `${action}${delivery.status === "delivered" || delivery.status === "accepted" ? "" : `; wake not confirmed (${delivery.status}; see Rat King)`}` };
});

const remoteStatusRow = (dir: string, project: Project, row: AgentRow, act: boolean, mtimes: Map<string, number | null>) => Effect.gen(function* () {
  const env = yield* MusterEnv;
  const machine = yield* machineConfig(row.machine);
  return yield* onRemote(row.machine, machine, Effect.gen(function* () {
    let pane = row.pane ? yield* locatePane(row.pane) : null;
    let current = row;
    let refused: string | undefined;
    let action = crashAction(dir, row);
    const mine = row.owner === env.sessionId;
    const rebinding = yield* findRebinding(project, row, pane);
    const reAdoption = rebinding.kind === "none" && act && mine && READOPT_STATES.includes(row.state) ? yield* findReadoption(project, row) : undefined;
    if (rebinding.kind === "match") {
      if (act) ({ current, refused } = yield* readoptInPass(row, readoptRow(dir, row, rebinding.pane, rebinding.session, !READOPT_STATES.includes(row.state))));
      pane = rebinding.pane;
      action = refused ?? `${reboundNote(row, pane)}${act ? "" : " (preview; act: false)"}`;
    } else if (rebinding.kind === "refused") {
      action = rebinding.note;
    } else if (reAdoption) {
      ({ current, refused } = yield* readoptInPass(row, readoptRow(dir, row, reAdoption.pane, reAdoption.session)));
      pane = reAdoption.pane;
      action = refused ?? `re-adopted ${pane.pane_id}`;
    } else if (row.pane && workingRow(row) && pane?.agent !== "pi") {
      ({ row: current, action } = yield* observeCrash(dir, row, pane, act));
    } else if (act && !pane && row.pane && PROCESS_STATES.includes(row.state) && !(yield* paneList()).some(candidate => paneProvesSession(candidate, row))) {
      current = yield* patchRow(dir, row.name, row.state, [{ type: "PANE_GONE" }], { pane: null }); action = "remote pane gone: interrupted";
    } else if (pane && row.pane && row.state !== "interrupted" && row.state !== "crashed") {
      const file = pane.agent_session?.kind === "path" ? pane.agent_session.value : null;
      const matches = file !== null && (file === row.sessionFile || file.endsWith(`_${row.sessionId}.jsonl`));
      const failedModel = failedOnModel(row);
      const adopt = !failedModel && matches && ["launching", "failed"].includes(row.state);
      if (adopt && act && mine) current = yield* patchRow(dir, row.name, row.state, [{ type: "ADOPT" }], { sessionFile: file });
      if (act && mine && (pane.pane_id !== row.pane.paneId || (file && file !== current.sessionFile && !["launching", "failed"].includes(current.state)))) {
        current = yield* patchRow(dir, row.name, current.state, [], { pane: { ...row.pane, paneId: pane.pane_id, tabId: pane.tab_id }, ...(file ? { sessionFile: file, sessionId: sessionIdFromFile(file) ?? row.sessionId } : {}) },
          `a status pass found this session in the row's pane ${pane.pane_id} on ${row.machine}`);
      }
    }
    const mtime = current.sessionFile ? mtimes.get(`${row.machine}:${current.sessionFile}`) ?? null : null;
    const silent = mtime === null ? null : Math.max(0, env.now().getTime() - mtime);
    if (rebinding.kind === "none" && !reAdoption && pane?.agent === "pi" && silent !== null && ["running", "silent", "nudged", "restarted"].includes(current.state)) {
      const decision = silenceDecision(current.state, silent, silenceLimits(project.policy), pane.agent_status);
      if (decision.action === "alarm") action = `${silenceAlarm(silent)} (${row.machine})`;
      else if (decision.action !== "none") {
        action = `${decision.action} due on ${row.machine}`;
        if (act && mine && (decision.action !== "nudge" || current.pane?.openedByMuster)) {
          if (decision.action === "nudge") {
            const keys = nudgeKeys(pane.agent_status);
            if (keys.length) yield* paneSendKeys(pane.pane_id, keys);
            yield* paneRun(pane.pane_id, nudgeNote(silent));
            current = yield* patchRow(dir, row.name, current.state, decision.events);
          } else {
            const result = yield* restartByFork(dir, project, current).pipe(Effect.result);
            if (result._tag === "Failure") action = `restart failed: ${result.failure.message}`;
            else { current = result.success.row; pane = current.pane ? yield* locatePane(current.pane) : null; action = `restarted by fork on ${row.machine}; first turn proven`; }
          }
          if (decision.action === "nudge") action = `${decision.action} on ${row.machine}`;
        }
      }
    }
    return { ...statusEvidence(current, pane), name: row.name, role: row.role, lane: row.lane, state: current.state, pane: pane?.pane_id ?? null, silentMin: silent === null ? null : Math.floor(silent/60_000), cache: null, cost: null, intercom: "unknown" as const, sessionId: row.intercomAddress ?? `${row.name}@${machine.herdr}`, action } satisfies AgentLine;
  }));
});

const verifyRemotePacket = (project: Project, lane: Lane | undefined, row: AgentRow, packet: Packet) => Effect.gen(function* () {
  const env = yield* MusterEnv;
  const runner = yield* Proc;
  const machine = yield* machineConfig(row.machine);
  const remote = sshProc(row.machine, machine, runner, env.home);
  const checks: CheckOutcome[] = [{ name: "report exists", outcome: existsSync(packet.report) && statSync(packet.report).size > 0 ? "pass" : "fail", detail: packet.report }];
  const probe = (name: string, args: string[]) => remote.run("git", args, { cwd: row.cwd, timeoutMs: 30_000 }).pipe(Effect.map(result => ({ name, outcome: result.code === 0 ? "pass" as const : "fail" as const, detail: (result.stdout + result.stderr).trim() })));
  if (packet.kind === "artifact") {
    const raw = yield* remoteNode(row.machine, machine, `import {readFileSync} from 'node:fs';import {createHash} from 'node:crypto';console.log(createHash('sha256').update(readFileSync(process.argv[1])).digest('hex'));`, [packet.artifact ?? ""]);
    checks.push({ name: "artifact hash", outcome: raw.trim() === packet.id ? "pass" : "fail", detail: `sha256 is ${raw.trim()}` });
    return { checks, branch: null };
  }
  const cloneExists = (yield* remote.run("test", ["-d", row.cwd], { cwd: "/", timeoutMs: 30_000 })).code === 0;
  if (!cloneExists) {
    const source = mapPath(sourceOf(project, lane, row), machine);
    const sourceExists = (yield* remote.run("test", ["-d", source], { cwd: "/", timeoutMs: 30_000 })).code === 0;
    const fallback = yield* verifyGoneClone(remote, source, lane, row, packet.id, sourceExists);
    return { checks: [...checks, ...fallback.checks], branch: null };
  }
  checks.push(yield* probe("commit exists", ["cat-file", "-e", `${packet.id}^{commit}`]));
  const branchEvidence = yield* verifyCommitBranch(remote, row.cwd, packet.id, row.clone?.branch ?? "HEAD");
  checks.push(branchEvidence.check);
  if (row.clone?.base) checks.push(yield* probe("clone base", ["merge-base", "--is-ancestor", row.clone.base.sha, packet.id]));
  const roots = yield* remote.run("git", ["rev-list", "--max-parents=0", packet.id], { cwd: row.cwd, timeoutMs: 30_000 });
  // Servo, 2026-10-20 (content-grill): a lane whose repo exists only on the worker's machine failed with spawn git ENOENT
  // here. Read the source's roots where the source is.
  const source = sourceOf(project, lane, row);
  const sourceRead = existsSync(source) ? { code: 0, stdout: yield* git(source, "rev-list", "--max-parents=0", "HEAD"), stderr: "" }
    : yield* remote.run("git", ["rev-list", "--max-parents=0", "HEAD"], { cwd: mapPath(source, machine), timeoutMs: 30_000 });
  const sourceRoots = sourceRead.stdout.split("\n");
  // A failed read names its cause (Switchboard, #10 review): which side failed, its exit code and first stderr line.
  const rootsFailure = roots.code !== 0 ? `clone roots: exit ${roots.code}: ${stderrClass(roots.stderr)}`
    : sourceRead.code !== 0 ? `source roots on ${row.machine}: exit ${sourceRead.code}: ${stderrClass(sourceRead.stderr)}` : undefined;
  checks.push(rootsFailure ? { name: "expected repo", outcome: "fail", detail: rootsFailure }
    : { name: "expected repo", outcome: roots.stdout.split("\n").filter(Boolean).some(root => sourceRoots.includes(root)) ? "pass" : "fail" });
  const dirty = yield* remote.run("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all"], { cwd: row.cwd, timeoutMs: 30_000 });
  const generated = [...(lane?.generated ?? []), ...DEFAULT_GENERATED];
  const paths = parsePorcelainZ(dirty.stdout).filter(path => !isGenerated(path, generated));
  // Compare hashes, not file contents; private files never cross the transport. Paths go on stdin: a clone holding an
  // untracked store or cache tree has more paths than ssh argv can carry (cliproxy, 2026-12-11: E2BIG at 790 KB).
  const hashes = paths.length ? yield* remoteNode(row.machine, machine, `import {readFileSync} from 'node:fs';import {createHash} from 'node:crypto';const paths=JSON.parse(readFileSync(0).toString('utf8'));console.log(JSON.stringify(paths.map(p=>{try{return createHash('sha256').update(readFileSync(process.argv[1]+'/'+p)).digest('hex')}catch{return null}})));`, [row.cwd], 120_000, false, JSON.stringify(paths)) : "[]";
  const remoteHashes = yield* decodeJsonWith(Schema.decodeUnknownSync(Schema.Array(Schema.NullOr(Schema.String))), hashes);
  const differing = paths.filter((path, i) => {
    const local = join(sourceOf(project, lane, row), path);
    return remoteHashes[i] === null ? existsSync(local) : !existsSync(local) || statSync(local).isDirectory() || sha256File(local) !== remoteHashes[i];
  });
  checks.push({ name: "dirty paths", outcome: dirty.code === 0 && differing.length === 0 ? "pass" : "fail", detail: differing.join(", ") });
  return { checks, branch: branchEvidence.branch };
});

// ---------- small pure helpers ----------

const iso = (env: { now: () => Date }) => env.now().toISOString();


const input = (message: string) => new InputError({ message });

const requireLocalPath = (field: string, path: string, fix: string, resolved = path, kind?: "directory" | "file") => Effect.gen(function* () {
  const found = yield* Effect.try({
    try: () => statSync(resolved, { throwIfNoEntry: false }),
    catch: error => input(`${field} ${path} could not be checked on this host: ${String(error)}; ${fix}`),
  });
  if (!found) return yield* input(`${field} ${path} does not exist on this host; ${fix}`);
  if (kind && !(kind === "directory" ? found.isDirectory() : found.isFile())) return yield* input(`${field} ${path} is not a ${kind} on this host; ${fix}`);
});
const requireLocalCwd = (cwd: string) => requireLocalPath("row cwd", cwd, "pass cwd for a fresh clone or fix the row's checkout", cwd, "directory");
const requireLocalProjectDir = (project: Project) => requireLocalPath("project dir", project.dir, "fix the project file or open the project on this host", project.dir, "directory");

/** Check what Pi will actually load, not unused settings (e.g. the Muster extension of a slim row). */
const requireLocalArgvPaths = (project: Project, row: AgentRow, profile: LaunchProfile, argv: readonly string[]) => Effect.gen(function* () {
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--") break;
    if (flag !== "-e" && flag !== "--append-system-prompt") continue;
    const path = argv[++i]!; // buildArgv emits a value for both flags.
    if (flag === "-e") {
      const field = !profile.slim && path === project.musterExtension ? "musterExtension" : row.role === "desk" && path === project.deskExtension ? "deskExtension" : null;
      const source = field ? `project ${field}` : "profile extensions";
      const fix = field ? `fix the project file or run project_open with ${field}` : "fix the row or launch extensions";
      // Named Pi package sources are not paths on this host. Pi still owns their resolution.
      const spec = path.trim();
      if (!field && /^(?:npm|git|github|https?|ssh):/.test(spec)) continue;
      const home = profile.env.HOME ?? homedir();
      const local = yield* Effect.try({
        try: () => resolve(row.cwd, spec.startsWith("file://") ? fileURLToPath(spec) : spec === "~" ? home : spec.startsWith("~/") ? join(home, spec.slice(2)) : spec),
        catch: () => input(`${source} ${path} is not a valid path; ${fix}`),
      });
      yield* requireLocalPath(source, path, fix, local);
    } else {
      const field = profile.policy?.appendSystemPrompt?.includes(path) ? `policy.roles.${row.role}.appendSystemPrompt` : "profile appendSystemPrompt";
      yield* requireLocalPath(field, path, `fix ${field}`, resolve(row.cwd, path), "file");
    }
  }
});

export function findRow(project: Project, name: string) {
  const row = project.agents.find((agent) => agent.name === name);
  return row ? Effect.succeed(row) : Effect.fail(new NotFound({ kind: "agent", id: name, message: `no agent row named ${name}` }));
}

export function findLane(project: Project, slug: string) {
  const lane = project.lanes.find((candidate) => candidate.slug === slug);
  return lane ? Effect.succeed(lane) : Effect.fail(new NotFound({ kind: "lane", id: slug, message: `no lane named ${slug}` }));
}

export function findPacket(project: Project, id: string): Effect.Effect<Packet, NotFound | InputError> {
  const matches = project.packets.filter((packet) => packet.id === id || (id.length >= 7 && packet.id.startsWith(id)));
  if (matches.length === 1) return Effect.succeed(matches[0] as Packet);
  return Effect.fail(
    matches.length === 0
      ? new NotFound({ kind: "packet", id, message: `no packet ${id}` })
      : new InputError({ message: `packet id ${id} is ambiguous: ${matches.map((packet) => packet.id.slice(0, 12)).join(", ")}` }),
  );
}

/** The launching owner's Rat King name. Recorded on the row, so a rowless owner stays addressable by name. */
const launchOwnerName = (home: string, dir: string, owner: string, live?: string): { ownerName?: string } => {
  const name = ownerName(owner, { catalogs: registeredCatalogs(home, dir), recorded: ownerSelfName(process.env) ?? live, self: { session: owner, name: process.env.RATKING_NAME } });
  return name ? { ownerName: name } : {};
};

/**
 * This Pi's own Rat King name: RATKING_NAME, else the name its live pi-ratking reader holds (a Pi started without
 * RATKING_NAME still reads mail under a session or pane name). Tin-Tin's slice 5 re-audit, 2026-10-28: 867 owner posts
 * since 10-14 failed "no Rat King name for session" and were parked in the JSONL queue, because rowless owners started
 * without RATKING_NAME recorded no ownerName on their rows.
 */
const liveSelfName = Effect.gen(function* () {
  if (process.env.RATKING_NAME) return process.env.RATKING_NAME;
  const comms = yield* Comms;
  const status = comms.status ? yield* comms.status() : undefined;
  return status?.reader === "live" && status.name ? status.name : undefined;
});

/**
 * Rows launched before ownerName existed, or by a rowless owner with no alias, name no owner, so a worker's post to
 * it has no Rat King name. The owner records its own RATKING_NAME on every live row it owns that lacks it or names
 * another. An ordinary row patch, so it rides the usual binding push; no RATKING_NAME, no change.
 */
export const backfillOwnerNames = (dir: string) => Effect.gen(function* () {
  const env = yield* MusterEnv;
  const name = yield* liveSelfName;
  if (!name) return 0;
  const stale = (row: AgentRow) => row.state !== "closed" && row.owner === env.sessionId && row.ownerName !== name;
  if (!(yield* load(dir)).agents.some(stale)) return 0;
  const changed = yield* mutate(dir, current => {
    const rows = current.agents.filter(stale);
    return Effect.succeed([{ ...current, agents: current.agents.map(row => stale(row) ? { ...row, ownerName: name, updatedAt: iso(env) } : row) }, rows.map(row => row.name)] as const);
  });
  const project = yield* load(dir);
  for (const row of project.agents.filter(row => changed.includes(row.name) && row.machine !== "local")) yield* pushRemoteBinding(project, row);
  return changed.length;
});
/** Saved restore commands from before pi-ratking lack the row's name. */
const withRatkingName = (project: Project, row: AgentRow, env: Readonly<Record<string, string>>): Record<string, string> => ({ ...env, RATKING_NAME: `${project.slug}/${row.name}` });
const withoutOwnerName = ({ ownerName: _, ...row }: AgentRow): AgentRow => row;

/** A saved restore command must hand the row back to its current owner, not a past one. */
const ownerSynced = (row: AgentRow): AgentRow =>
  row.restore?.env.MUSTER_OWNER !== undefined && row.restore.env.MUSTER_OWNER !== row.owner
    ? { ...row, restore: { ...row.restore, env: { ...row.restore.env, MUSTER_OWNER: row.owner } } }
    : row;
/** Is a closed row's owner session dead? Fleet-wide, from Rat King's lease on the owner's name: the lease names the session
 * that holds it, so a name a successor now holds (Switchboard's) proves the old session gone, and a live lease held by the
 * owner itself, on any host, proves it alive. Unknown (no recorded name, lease unreadable) is not dead: a live desk elsewhere must never look dead. */
const closedOwnerVerdict = (project: Project, row: AgentRow, cache?: Map<string, OwnerVerdict>): Effect.Effect<OwnerVerdict, never, MusterEnv | Proc> => Effect.gen(function* () {
  const cacheKey = `${row.owner}\0${row.ownerName ?? ""}`;
  const cached = cache?.get(cacheKey);
  if (cached) return cached;
  const verdict = yield* closedOwnerVerdictOnce(project, row);
  cache?.set(cacheKey, verdict);
  return verdict;
});
const closedOwnerVerdictOnce = (project: Project, row: AgentRow) => Effect.gen(function* () {
  const env = yield* MusterEnv;
  const keep = (why: string) => ({ dead: false, why }) as const;
  if (row.state !== "closed" || row.owner === env.sessionId) return keep("not a closed row of another owner");
  if (!row.ownerName) return keep(`owner ${row.owner} has no recorded Rat King name, so its liveness is unknown`);
  const identity = yield* must(process.execPath, [ratkingCliPath(process.env, env.home), "whoami", "--json"], { cwd: project.dir, timeoutMs: 30_000, env: { RATKING_NAME: row.ownerName } }).pipe(
    Effect.flatMap(stdout => Effect.try({ try: () => decodeWakeIdentity(JSON.parse(stdout)), catch: () => undefined })),
    Effect.orElseSucceed(() => undefined),
  );
  if (!identity || identity.name !== row.ownerName) return keep(`Rat King could not say whether owner ${row.owner} (${row.ownerName}) is live`);
  // whoami reads the lease through the name's own key; without that key on this host it prints lease: null, which means unknown, not free.
  if (identity.key?.held !== true) return keep(`this host holds no Rat King key for ${row.ownerName}, so its lease cannot be read`);
  const lease = identity.lease;
  if (!lease) return { dead: true, why: `no lease on ${row.ownerName}` } as const;
  const expiry = Date.parse(lease.expiresAt);
  if (!Number.isFinite(expiry)) return keep(`lease on ${row.ownerName} is unreadable`);
  if (!lease.live || expiry <= env.now().getTime()) return { dead: true, why: `lease on ${row.ownerName} is expired` } as const;
  if (lease.session === undefined || lease.session === "unknown") return keep(`${row.ownerName} holds a live lease and Rat King did not say which session`);
  return lease.session === row.owner ? keep(`owner ${row.owner} (${row.ownerName}) is live`) : { dead: true, why: `${row.ownerName} is now held by session ${lease.session}` } as const;
});
type OwnerVerdict = { readonly dead: boolean; readonly why: string };

/** A closed row moves to a new owner when the old one is dead. The row keeps its restore command and saved pane lines; the move is an event. */
const movedClosedRow = (row: AgentRow, owner: string, at: string, why: string, name: { ownerName?: string } = {}): AgentRow =>
  ownerSynced({ ...withoutOwnerName(row), ...name, owner, updatedAt: at, events: [...(row.events ?? []), { type: "TAKEOVER", at, detail: `${row.owner} -> ${owner}: ${why}` }] });
const withRow = (project: Project, input: AgentRow): Project => {
  const row = ownerSynced(input);
  return {
    ...project,
    agents: project.agents.some((agent) => agent.name === row.name)
      ? project.agents.map((agent) => (agent.name === row.name ? row : agent))
      : [...project.agents, row],
  };
};
const withLane = (project: Project, lane: Lane): Project => ({
  ...project,
  lanes: project.lanes.some((candidate) => candidate.slug === lane.slug)
    ? project.lanes.map((candidate) => (candidate.slug === lane.slug ? lane : candidate))
    : [...project.lanes, lane],
});
const withPacket = (project: Project, packet: Packet): Project => ({
  ...project,
  packets: project.packets.some((candidate) => candidate.id === packet.id)
    ? project.packets.map((candidate) => (candidate.id === packet.id ? packet : candidate))
    : [...project.packets, packet],
});

const advance = (row: AgentRow, events: readonly AgentEvent[]) =>
  Effect.gen(function* () {
    let state = row.state;
    for (const event of events) state = yield* stepAgent(row.name, state, event);
    return state;
  });

/** Apply events to a row inside a locked mutation, only if the row is still in the state the caller read. */
const withoutSleep = ({ sleep: _, ...row }: AgentRow): AgentRow => row;
const restoreSleepMode = (row: AgentRow, wake?: WakeLaunch): AgentRow => {
  if (!wake) return withoutSleep(row);
  if (!row.sleep) return row;
  const { wakeBlock: _block, journalReadFailures: _failures, ...sleep } = row.sleep;
  return { ...row, sleep };
};
const patchRow = (dir: string, name: string, expected: AgentRow["state"] | null, events: readonly AgentEvent[], patch: Partial<AgentRow> = {}, rebound?: string) =>
  Effect.gen(function* () {
    const env = yield* MusterEnv;
    return yield* mutate(dir, (project) =>
      Effect.gen(function* () {
        const row = yield* findRow(project, name);
        if (expected !== null && row.state !== expected) {
          return yield* new IllegalTransition({
            machine: "agent",
            id: name,
            from: row.state,
            event: events.map((event) => event.type).join(","),
            message: `agent ${name} moved to ${row.state} while this operation expected ${expected}`,
          });
        }
        const state = yield* advance(row, events);
        const moved = rebound ? reboundEvents(row.sessionId, patch.sessionId ?? row.sessionId, iso(env), rebound) : [];
        // The session already runs in the row's pane, so it is recorded either way: the capture export marks what the catalog lists.
        if (moved.length) yield* markPrivate(project, row, patch.sessionId!).pipe(Effect.catch(error => Effect.logWarning(error.message)));
        const next: AgentRow = { ...(state === "interrupted" || state === "closed" ? withoutSleep(row) : row), ...patch, state, updatedAt: iso(env),
          ...(moved.length ? { events: [...(patch.events ?? row.events ?? []), ...moved] } : {}) };
        return [withRow(project, next), next] as const;
      }),
    );
  });

const requireAbsolute = (label: string, path: string) =>
  isAbsolute(path) ? Effect.succeed(resolve(path)) : Effect.fail(input(`${label} must be an absolute path, got ${path}`));

const guardDurable = (project: Pick<Project, "ephemeral">, label: string, path: string) =>
  !project.ephemeral && isTempPath(path)
    ? Effect.fail(
        new GuardFailed({
          guard: "durable-state",
          message: `${label} ${path} is under a temp dir, which dies on reboot. Use a durable path, or open the project with ephemeral: true for a throwaway run.`,
        }),
      )
    : Effect.void;

const decodeJsonWith = <A>(decode: (value: unknown) => A, raw: string) => Effect.try({ try: () => decode(JSON.parse(raw)), catch: error => input(`invalid remote JSON: ${String(error)}`) });

const decodeWith = <A>(decode: (value: unknown) => A, value: unknown) =>
  Effect.try({ try: () => decode(value), catch: (error) => input(String(error instanceof Error ? error.message : error)) });

// ---------- tokens and Brain projection ----------

/** Display only. A failed publish is a warning, never a failed operation. */
export const publishTokens = (project: Project, live: LiveCounts = {}) =>
  Effect.gen(function* () {
    const env = yield* MusterEnv;
    if (!project.spaceId) return "no space bound; tokens not published";
    const desk = readDesk(queuePath(project.slug, env.home));
    const turns = turnLog().snapshot();
    const tokens = deriveTokens(project, desk, live, turns);
    // A stuck warning rides $agents and comes only from the owner's pass, so it always publishes.
    const keepAgents = !live.stuck && !project.agents.some(row => row.state === "asleep" || row.sleep) && lacksTurnEvidence(project, turns, env.sessionId);
    const shown = `now=${tokens.now ?? "-"} progress=${tokens.progress ?? "-"} agents=${keepAgents ? "(kept: no turn records in this process)" : tokens.agents ?? "-"} needs=${tokens.needs ?? "-"}`;
    if (project.sidebar === "off") return `sidebar off (shared space); would publish ${shown}`;
    const { agents, ...rest } = tokens;
    return yield* reportTokens(project.spaceId, TOKEN_SOURCE, keepAgents ? rest : { ...rest, agents }, env.now().getTime(), TOKEN_TTL_MS).pipe(
      Effect.as(`tokens: ${shown}`),
      Effect.catch((error) => Effect.succeed(`tokens not published: ${error.message}`)),
    );
  });

const BRAIN_MARKER = "generated_by: pi-muster";

/** How many lines one section of the page shows before it counts the rest. */
export const PAGE_SECTION_LINES = 20;

/**
 * One page on what is going on now: what runs, what waits and on whom, what is stuck, what comes next. It used to list
 * every lane, packet and agent there ever was, 3.7 MB in one project (2026-12-30); the records keep all of that. The page
 * depends on the records and the desk queue alone, never on the clock, so a pass that changed nothing leaves the file as it was.
 */
/** `desk` is null when the queue could not be read: the page then says so, never that nothing waits. */
export function brainSummary(project: Project, desk: readonly DeskItem[] | null = []): string {
  const line = (text: string, limit = 200) => { const flat = text.replace(/\s+/g, " ").trim(); return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat; };
  const day = (at: string) => at.slice(0, 10);
  const section = (title: string, items: readonly string[], none: string, limit = PAGE_SECTION_LINES) => [
    `## ${title}${items.length ? ` (${items.length})` : ""}`, "",
    ...(items.length ? items.slice(0, limit).map(item => `- ${item}`) : [none]),
    ...(items.length > limit ? [`- and ${items.length - limit} more`] : []), "",
  ];
  const lanes = project.lanes.filter(lane => !lane.archived);
  const label = (slug: string) => line(lanes.find(lane => lane.slug === slug)?.label ?? slug, 60);
  const rows = new Map(project.agents.map(row => [row.name, row]));
  const byAge = <T extends { readonly updatedAt: string }>(items: readonly T[]) => [...items].sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
  const live = byAge(project.agents.filter(row => row.state !== "closed"));
  const stuck = live.filter(row => row.state === "crashed" || row.state === "failed" || row.state === "interrupted");
  const running = live.filter(row => PROCESS_STATES.includes(row.state) || row.state === "asleep");
  const open = byAge(project.packets.filter(packet => !TERMINAL_PACKET_STATES.includes(packet.state)));
  const waitsOn = (packet: Packet) => { const row = rows.get(packet.agent); return packet.peon?.owner ?? row?.ownerName ?? row?.owner ?? "its owner"; };
  const busy = new Set([...live.map(row => row.lane), ...open.map(packet => packet.lane)]);
  const empty = byAge(lanes.filter(lane => lane.kind === "work" && (lane.state === "open" || lane.state === "draining") && !busy.has(lane.slug)));
  const asks = (desk ?? []).filter(item => item.kind === "decision" || item.kind === "approval" || item.kind === "blocked");
  const next = lanes.filter(lane => lane.state === "proposed").sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity) || a.createdAt.localeCompare(b.createdAt));
  const done = lanes.filter(lane => lane.state === "closed" && !lane.discarded).sort((a, b) => (b.closedAt ?? b.updatedAt).localeCompare(a.closedAt ?? a.updatedAt));
  return [
    "---",
    `title: ${JSON.stringify(`${project.label}: Muster board`)}`,
    `type: ${JSON.stringify(project.boardType)}`,
    `status: ${JSON.stringify(project.state === "archived" ? "archived" : "active")}`,
    `created_at: ${JSON.stringify(project.createdAt.slice(0, 10))}`,
    `privacy: ${JSON.stringify("private")}`,
    BRAIN_MARKER,
    "tags:",
    "  - muster",
    "---",
    "",
    `# ${project.label}`,
    "",
    `Muster writes this page on each owner pass; hand edits are overwritten. Records last changed ${project.updatedAt}. Everything ever done is in \`.brain/data/muster/project.json\`.`,
    "",
    ...(project.headline ? [`- Now: ${line(project.headline, 400)}`] : []),
    `- Next action: ${line(project.nextAction, 600)}`,
    `- Outcome: ${line(project.outcome, 600)}`,
    `- Review trigger: ${line(project.reviewTrigger, 300)}`,
    `- Mode: ${project.mode}; state: ${project.state}`,
    "",
    ...section("Running", running.map(row => `${label(row.lane)}: \`${row.name}\`, ${row.role}, ${row.state} since ${day(row.updatedAt)}`), "Nobody.", 60),
    ...section("Waiting on Joel", asks.map(item => `${line(item.title)} (\`${item.id}\`, ${item.kind}, ${day(item.ts)})`), desk ? "Nothing." : "Unknown: the desk queue could not be read."),
    ...section("Finished, waiting for a ruling, newest first", [...open].reverse().map(packet => `\`${packet.id.slice(0, 12)}\` from \`${packet.peon ? `peon:${packet.peon.peon}` : packet.agent}\` in ${label(packet.lane)}, ${packet.state} ${day(packet.updatedAt)}, waits on ${waitsOn(packet)}`), "Nothing."),
    ...section("Stuck", stuck.map(row => `${label(row.lane)}: \`${row.name}\` ${row.state} since ${day(row.updatedAt)}, waits on ${row.ownerName ?? row.owner}`), "Nothing."),
    ...section("Open lanes with nobody in them", empty.map(lane => `${label(lane.slug)} (\`${lane.slug}\`), quiet since ${day(lane.updatedAt)}`), "None."),
    ...section("Next", next.map(lane => `${label(lane.slug)}: ${line(lane.goal)}`), "Nothing queued.", 10),
    "## Critical path", "",
    ...(project.criticalPath.length ? project.criticalPath.slice(0, PAGE_SECTION_LINES).map((step, index) => `${index + 1}. ${line(step.replace(/^\s*\d+[.)]\s+/, ""), 400)}`) : ["(none recorded)"]),
    ...(project.criticalPath.length > PAGE_SECTION_LINES ? ["", `And ${project.criticalPath.length - PAGE_SECTION_LINES} more steps.`] : []),
    "",
    ...section("Finished lanes, newest first", done.map(lane => `${label(lane.slug)}, ${day(lane.closedAt ?? lane.updatedAt)}, delivery: ${lane.delivery}`), "None yet.", 10),
  ].join("\n");
}

export const writeBrain = (project: Project) =>
  Effect.gen(function* () {
    const env = yield* MusterEnv;
    return yield* Effect.sync(() => {
      const path = join(project.dir, ".brain", "projects", "muster", `${project.slug}.svx`);
      const before = existsSync(path) ? readFileSync(path, "utf8") : null;
      if (before !== null && !before.includes(BRAIN_MARKER)) return `kept hand-written ${path}`;
      const desk = (() => { try { return openDeskItems(readDesk(queuePath(project.slug, env.home))); } catch { return null; } })();
      const page = brainSummary(project, desk);
      if (page !== before) {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, page);
      }
      return path;
    });
  });

// ---------- project_open ----------

export interface ProjectOpenInput {
  readonly boardType?: string | undefined;
  readonly dir: string;
  readonly slug?: string | undefined;
  readonly label?: string | undefined;
  readonly outcome?: string | undefined;
  readonly reviewTrigger?: string | undefined;
  readonly criticalPath?: readonly string[] | undefined;
  readonly nextAction?: string | undefined;
  readonly mode?: Mode | undefined;
  readonly space?: string | undefined;
  readonly createSpace?: boolean | undefined;
  readonly desk?: boolean | undefined;
  /** Publish sidebar tokens in an adopted space. A created space always gets them. */
  readonly sidebar?: boolean | undefined;
  readonly cadenceMinutes?: number | null | undefined;
  readonly ephemeral?: boolean | undefined;
  readonly musterExtension?: string | null | undefined;
  readonly deskExtension?: string | null | undefined;
}

export const DEFAULT_DESK_EXTENSION =
  process.env.MUSTER_DESK_EXTENSION ?? join(process.env.HOME ?? "", "Code", "joelhooks", "dark-wizard", "herdr", "desk", "desk-queue.ts");

export function cadenceCall(project: Project) {
  if (!project.cadenceMinutes) return null;
  return {
    tool: "until",
    args: {
      action: "repeat",
      intervalSeconds: project.cadenceMinutes * 60,
      timeoutSeconds: 14 * 24 * 3600,
      label: `🐑 ${project.slug} pass`,
      quickRef: `project_status ${project.dir}`,
      instruction: `Muster owner pass for ${project.slug}. Call project_status for ${project.dir}. Verify and land any reported packets, answer blocks from source, open or close lanes the critical path needs, and post Joel items with desk_post. An empty pass ends in one line.`,
    },
  };
}

export const projectOpen = (params: ProjectOpenInput) =>
  Effect.gen(function* () {
    const env = yield* MusterEnv;
    const dir = yield* requireAbsolute("dir", params.dir);
    if (!existsSync(dir) || !statSync(dir).isDirectory()) return yield* input(`project dir ${dir} does not exist`);
    if (params.cadenceMinutes != null && (params.cadenceMinutes < 1 || params.cadenceMinutes > MAX_CADENCE_MINUTES)) {
      return yield* input(`cadenceMinutes must be 1-${MAX_CADENCE_MINUTES} (pi-until's longest fixed cadence); got ${params.cadenceMinutes}. Next: project_open with cadenceMinutes in range, or null for no cadence.`);
    }
    const now = iso(env);
    const adopted = exists(dir);
    if (!adopted) {
      const slug = yield* decodeWith(decodeSlug, params.slug);
      for (const [key, value] of [
        ["outcome", params.outcome],
        ["reviewTrigger", params.reviewTrigger],
        ["nextAction", params.nextAction],
      ] as const) {
        if (!value?.trim()) return yield* input(`a new project needs ${key}`);
      }
      const ephemeral = params.ephemeral === true;
      yield* guardDurable({ ephemeral }, "project dir", dir);
      yield* create({
        version: 1,
        slug,
        label: params.label?.trim() || slug,
        dir,
        outcome: params.outcome as string,
        reviewTrigger: params.reviewTrigger as string,
        boardType: params.boardType ?? "project",
        criticalPath: [...(params.criticalPath ?? [])],
        nextAction: params.nextAction as string,
        mode: params.mode ?? "rift-merge",
        spaceId: null,
        sidebar: params.sidebar ? "owned" : "off",
        ephemeral,
        musterExtension: params.musterExtension === undefined ? env.musterRoot : params.musterExtension,
        deskExtension:
          params.deskExtension === undefined ? (existsSync(DEFAULT_DESK_EXTENSION) ? DEFAULT_DESK_EXTENSION : null) : params.deskExtension,
        cadenceMinutes: params.cadenceMinutes ?? null,
        // A new project records ratking. Existing files are never given a comms value they lack.
        policy: { comms: "ratking" },
        state: "setup",
        lanes: [],
        agents: [],
        packets: [],
        reviews: [],
        createdAt: now,
        updatedAt: now,
      });
    } else {
      const existing = yield* load(dir);
      if (params.slug && params.slug !== existing.slug) return yield* input(`project at ${dir} is ${existing.slug}, not ${params.slug}`);
      yield* guardDurable({ ephemeral: existing.ephemeral || params.ephemeral === true }, "project dir", dir);
    }

    let spaceId: string | null = (yield* load(dir)).spaceId;
    let createdRoot: string | null = null;
    let adoptedLabel: string | null = null;
    if (params.space) {
      const spaces = yield* workspaceList();
      const space = spaces.find((candidate) => candidate.workspace_id === params.space);
      if (!space) return yield* input(`no Herdr workspace ${params.space}`);
      spaceId = params.space;
      adoptedLabel = space.label.trim() || null;
    } else if (!spaceId && params.createSpace) {
      const label = (yield* load(dir)).label;
      const created = yield* workspaceCreate(label, dir);
      spaceId = created.workspace.workspace_id;
      createdRoot = created.root_pane.pane_id;
    }

    const project = yield* mutate(dir, (current) =>
      Effect.gen(function* () {
        let state = current.state;
        if (spaceId && state === "setup") state = yield* stepProject(current.slug, state, { type: "ACTIVATE" });
        const next: Project = {
          ...current,
          // An adopted space already has a name; the slug is only a fallback.
          label: params.label?.trim() || (adoptedLabel && current.label === current.slug ? adoptedLabel : current.label),
          boardType: params.boardType ?? current.boardType,
          outcome: params.outcome?.trim() || current.outcome,
          reviewTrigger: params.reviewTrigger?.trim() || current.reviewTrigger,
          criticalPath: params.criticalPath ? [...params.criticalPath] : current.criticalPath,
          nextAction: params.nextAction?.trim() || current.nextAction,
          mode: params.mode ?? current.mode,
          spaceId,
          sidebar: createdRoot || params.sidebar === true ? "owned" : params.sidebar === false ? "off" : current.sidebar,
          ephemeral: current.ephemeral || params.ephemeral === true,
          cadenceMinutes: params.cadenceMinutes === undefined ? current.cadenceMinutes : params.cadenceMinutes,
          musterExtension: params.musterExtension === undefined ? current.musterExtension : params.musterExtension,
          deskExtension: params.deskExtension === undefined ? current.deskExtension : params.deskExtension,
          state,
        };
        return [next, next] as const;
      }),
    );

    const notes: string[] = [];
    const visibility = yield* publicCheckout(dir);
    if (visibility === "public") notes.push(`⚠ ${dir} is a public GitHub checkout; Muster state there is one commit from being published. Use a private dir.`);
    if (visibility === "unknown") notes.push("GitHub checkout visibility unknown (git/gh unavailable or failed).");
    if (params.desk && !project.lanes.some((lane) => lane.slug === "desk" && lane.state !== "closed")) {
      const desk = yield* laneOpen(dir, { slug: "desk", kind: "role", label: "💬 desk", goal: "Joel's gateway: answers from evidence and turns feedback into dispatches" });
      notes.push(`desk tab ${desk.lane.tabId}${createdRoot ? " (first tab)" : " (appended; an adopted space keeps its tab order)"}`);
      if (createdRoot) yield* paneClose(createdRoot).pipe(Effect.catch(() => Effect.void));
    }
    const final = yield* load(dir);
    yield* registerProject(final);
    notes.push(yield* publishTokens(final));
    notes.push(`brain: ${yield* writeBrain(final)}`);
    notes.push(deployPostureLine(final));
    // Cost, not a wall: past the one-hour TTL each wake rebuilds the prompt prefix cold (rule hunt, 2026-10-17).
    if (final.cadenceMinutes && final.cadenceMinutes > CACHE_WARM_CADENCE_MINUTES) notes.push(`⚠ cadence ${final.cadenceMinutes} min is past the one-hour prompt cache: each wake rebuilds the whole prefix cold. Fine when waiting is cheaper than polling; ${CACHE_WARM_CADENCE_MINUTES} min or less keeps it warm.`);
    return { project: final, adopted, cadence: cadenceCall(final), notes };
  });

// ---------- project_move ----------

export type CheckoutVisibility = "public" | "private" | "unknown" | "not-github";

/** Pure boundary decisions; only github.com origins qualify. */
export function githubOrigin(origin: string): string | null {
  const match = /^(?:git@github\.com:|(?:https?|ssh):\/\/(?:git@)?github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(origin.trim());
  return match?.[1] ?? null;
}

export function checkoutVisibility(origin: string, response: unknown): CheckoutVisibility {
  if (!githubOrigin(origin)) return "not-github";
  if (typeof response !== "object" || response === null || !("visibility" in response)) return "unknown";
  return response.visibility === "PUBLIC" ? "public" : response.visibility === "PRIVATE" || response.visibility === "INTERNAL" ? "private" : "unknown";
}

export const publicCheckout = (dir: string) =>
  Effect.gen(function* () {
    const proc = yield* Proc;
    const repo = yield* proc.run("git", ["rev-parse", "--show-toplevel"], { cwd: dir, timeoutMs: 10_000 });
    if (repo.code !== 0) return "unknown" as const;
    const origin = yield* proc.run("git", ["remote", "get-url", "origin"], { cwd: dir, timeoutMs: 10_000 });
    if (origin.code !== 0) return "unknown" as const;
    const name = githubOrigin(origin.stdout);
    if (!name) return "not-github" as const;
    const result = yield* proc.run("gh", ["repo", "view", name, "--json", "visibility"], { cwd: dir, timeoutMs: 10_000 });
    if (result.code !== 0) return "unknown" as const;
    return yield* Effect.try({ try: () => checkoutVisibility(origin.stdout, JSON.parse(result.stdout) as unknown), catch: () => input("invalid gh visibility response") });
  }).pipe(Effect.catch(() => Effect.succeed("unknown" as const)));

/** Check a not-yet-created target using its nearest existing parent checkout. */
const existingParent = (path: string): string => {
  let parent = path;
  while (!existsSync(parent)) parent = dirname(parent);
  return parent;
};

const guardMoveTree = (root: string, paths: readonly string[]) => {
  for (const path of paths) {
    let at = path;
    while (at !== root) {
      if (existsSync(at) && lstatSync(at).isSymbolicLink()) throw new Error(`refusing symlinked state path ${at}`);
      at = dirname(at);
    }
  }
};

const moveIO = <A>(path: string, run: () => A) =>
  Effect.try({ try: run, catch: (error) => new StoreError({ path, message: `project move failed: ${String(error)}` }) });

export const projectMove = (dir: string, destination: string) =>
  Effect.gen(function* () {
    const toInput = yield* requireAbsolute("to", destination);
    const old = yield* moveIO(dir, () => realpathSync(dir));
    yield* moveIO(old, () => guardMoveTree(old, [dataDir(old)]));
    const initial = yield* load(old);
    yield* guardDurable(initial, "to", toInput);
    const parent = existingParent(toInput);
    const visibility = yield* publicCheckout(parent);
    if (visibility === "public") return yield* input(`target ${toInput} is inside a public GitHub checkout; use a private dir`);
    yield* moveIO(toInput, () => mkdirSync(toInput, { recursive: true }));
    const to = yield* moveIO(toInput, () => realpathSync(toInput));
    yield* guardDurable(initial, "to", to);
    if (to === old || to.startsWith(`${dataDir(old)}/`) || old.startsWith(`${dataDir(to)}/`)) return yield* input("source and target Muster state overlap");
    if (exists(to)) return yield* input(`target ${to} already holds a Muster project`);

    const result = yield* mutate(old, (current) => Effect.gen(function* () {
        yield* moveIO(to, () => {
          guardMoveTree(to, [dataDir(to), join(to, ".brain", "projects", "muster")]);
          guardMoveTree(old, [join(old, ".brain", "projects", "muster")]);
          mkdirSync(dataDir(to), { recursive: true });
        });
        const targetLock = `${projectPath(to)}.lock`;
        return yield* Effect.acquireUseRelease(
          moveIO(to, () => mkdirSync(targetLock)),
          () => Effect.gen(function* () {
            if (exists(to)) return yield* input(`target ${to} already holds a Muster project`);
            const oldBoard = join(old, ".brain", "projects", "muster", `${current.slug}.svx`);
            const newBoard = join(to, ".brain", "projects", "muster", `${current.slug}.svx`);
            if (existsSync(newBoard)) return yield* input(`target board already exists: ${newBoard}`);
            const rewrittenPaths: Array<{ from: string; to: string }> = [];
            const rewritePath = (value: string) => {
              const next = value === oldBoard ? newBoard : value.startsWith(`${dataDir(old)}/`) ? `${dataDir(to)}/${value.slice(dataDir(old).length + 1)}` : value;
              if (next !== value && !rewrittenPaths.some((entry) => entry.from === value)) rewrittenPaths.push({ from: value, to: next });
              return next;
            };
            const rewrite = (value: unknown, key = ""): unknown => {
              if (key === "cwd" || key === "repo") return value;
              if (typeof value === "string") return rewritePath(value);
              if (Array.isArray(value)) return value.map((entry) => rewrite(entry));
              if (typeof value === "object" && value !== null) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, rewrite(v, k)]));
              return value;
            };
            const next = yield* decodeWith(Schema.decodeUnknownSync(ProjectSchema), rewrite(current));
            const lanesGivenRepo = current.lanes.filter((lane) => lane.repo === null).map((lane) => lane.slug);
            const moved: Project = {
              ...next, dir: to,
              lanes: next.lanes.map((lane) => ({ ...lane, repo: lane.repo ?? old })),
              agents: next.agents.map((row) => ({ ...row, restore: row.restore ? { ...row.restore, env: { ...row.restore.env, MUSTER_PROJECT: to } } : null })),
            };
            const manifest = yield* moveIO(old, () => {
              const files: Array<{ from: string; to: string; hash: string }> = [];
              const walk = (source: string, target: string) => {
                for (const entry of readdirSync(source, { withFileTypes: true })) {
                  const from = join(source, entry.name);
                  const dest = join(target, entry.name);
                  if (from === `${projectPath(old)}.lock`) continue;
                  if (entry.isDirectory()) walk(from, dest);
                  else if (entry.isFile()) files.push({ from, to: dest, hash: sha256File(from) });
                  else throw new Error(`refusing non-regular state file ${from}`);
                }
              };
              walk(dataDir(old), dataDir(to));
              if (existsSync(oldBoard)) {
                if (!lstatSync(oldBoard).isFile()) throw new Error(`refusing non-regular board ${oldBoard}`);
                files.push({ from: oldBoard, to: newBoard, hash: sha256File(oldBoard) });
              }
              // Never overwrite pre-existing target files, including a hand-written board.
              for (const file of files) {
                guardMoveTree(to, [file.to]);
                if (existsSync(file.to)) throw new Error(`target file already exists: ${file.to}`);
              }
              for (const file of files) {
                mkdirSync(dirname(file.to), { recursive: true });
                copyFileSync(file.from, file.to);
                if (sha256File(file.to) !== file.hash) throw new Error(`copy hash mismatch: ${file.to}`);
              }
              return files;
            });
            yield* moveIO(to, () => writeFileSync(projectPath(to), `${JSON.stringify(Schema.encodeSync(ProjectSchema)(moved), null, 2)}\n`));
            const verified = yield* load(to);
            yield* moveIO(to, () => {
              for (const packet of verified.packets) {
                if (rewrittenPaths.some((entry) => entry.to === packet.report) && !existsSync(packet.report)) throw new Error(`missing rewritten report ${packet.report}`);
              }
              // Before any removal, ensure the source hasn't changed since copying.
              for (const file of manifest) if (sha256File(file.from) !== file.hash) throw new Error(`source changed during move: ${file.from}`);
            });
            yield* writeBrain(verified);
            yield* moveIO(to, () => {
              for (const file of manifest) {
                // Catalog and board are the deliberate rewrites; every other copied file stays byte-identical.
                if (file.to !== projectPath(to) && file.to !== newBoard && sha256File(file.to) !== file.hash) throw new Error(`final copy hash mismatch: ${file.to}`);
              }
            });
            yield* registerProject(verified);
            yield* moveIO(old, () => {
              for (const file of manifest) unlinkSync(file.from);
              const prune = (path: string) => {
                for (const entry of readdirSync(path, { withFileTypes: true })) if (entry.isDirectory() && join(path, entry.name) !== `${projectPath(old)}.lock`) prune(join(path, entry.name));
                if (readdirSync(path).length === 0) rmdirSync(path);
              };
              prune(dataDir(old));
              const boardDir = dirname(oldBoard);
              if (existsSync(boardDir) && readdirSync(boardDir).length === 0) rmdirSync(boardDir);
            });
            const agentsToRestore = moved.agents.filter((row) => row.pane !== null && row.state !== "closed").map((row) => `restore ${row.name} to pick up the new project dir`);
            return [current, { project: verified, copiedFiles: manifest.length, rewrittenPaths, lanesGivenRepo, agentsToRestore,
              notes: [...(visibility === "unknown" ? ["Target GitHub visibility unknown (git/gh unavailable or failed)."] : []), "A live desk's cadence still points at the old dir until it restores; replace its old cadence with the new project dir."] }] as const;
          }),
          () => moveIO(to, () => rmdirSync(targetLock)),
        );
      }));
    yield* moveIO(old, () => { if (existsSync(dataDir(old)) && readdirSync(dataDir(old)).length === 0) rmdirSync(dataDir(old)); });
    return result;
  });

// ---------- lanes ----------

export interface LaneOpenInput {
  readonly slug: string;
  readonly label?: string | undefined;
  readonly goal?: string | undefined;
  readonly kind?: Lane["kind"] | undefined;
  readonly writeScope?: readonly string[] | undefined;
  readonly repo?: string | undefined;
  readonly base?: string | undefined;
  readonly generated?: readonly string[] | undefined;
  /** False records the lane as proposed without a tab. */
  readonly open?: boolean | undefined;
  readonly override?: string | undefined;
  readonly deployLevel?: number | undefined;
  readonly deployRule?: string | undefined;
  /** Tools for this lane's workers instead of the worker role list; null or [] clears. */
  readonly workerTools?: readonly string[] | null | undefined;
}

/** A lane with workerTools set, or cleared when the value is null or empty; undefined leaves the lane alone. */
const withWorkerTools = (lane: Lane, tools: readonly string[] | null | undefined): Lane => {
  if (tools === undefined) return lane;
  const { workerTools: _old, ...rest } = lane;
  return tools === null || tools.length === 0 ? rest : { ...rest, workerTools: [...tools] };
};

/** Path lists a caller may amend on any lane; an omitted one keeps what the lane has. */
const lanePaths = (params: LaneOpenInput, latest: Lane) => ({
  generated: params.generated ? [...params.generated] : latest.generated,
  writeScope: params.writeScope ? [...params.writeScope] : latest.writeScope,
});

const guardLaneRepo = (project: Project, slug: string, repo: string | undefined) => {
  const lane = project.lanes.find(lane => lane.slug === slug);
  if (repo === undefined || repo === (lane?.repo ?? project.dir)) return Effect.void;
  const active = project.agents.filter(row => row.lane === slug && row.state !== "closed" &&
    (row.clone || row.state === "launching" || row.state === "restoring"));
  return active.length ? input(`lane ${slug} repo change refused: active clone or launch (${active.map(row => row.name).join(", ")}); close those workers before changing the source`) : Effect.void;
};

const laneFieldChanges = (latest: Lane, next: Lane) => {
  const changes: string[] = [];
  if (next.generated.join("\n") !== latest.generated.join("\n")) changes.push(`generated ${next.generated.join(",") || "cleared"}`);
  if (next.writeScope.join("\n") !== latest.writeScope.join("\n")) changes.push(`writeScope ${next.writeScope.join(",") || "cleared"}`);
  if (next.repo !== latest.repo) changes.push("repo updated");
  if (next.base !== latest.base) changes.push("base updated");
  if (next.deployLevel !== latest.deployLevel) changes.push("deployLevel updated");
  if (next.deployRule !== latest.deployRule) changes.push("deployRule updated");
  if ((next.workerTools ?? []).join(",") !== (latest.workerTools ?? []).join(",")) changes.push(next.workerTools?.length ? `workerTools ${next.workerTools.join(",")}` : "workerTools cleared");
  return changes;
};

/**
 * The project's live space id. A reboot or a closed space leaves a dead id, and every tab create then failed with
 * "workspace not found" (Flagg reboot, 2026-10-14). Rebuild the space once under the catalog lock and rebind it.
 */
type SpaceBinding = { readonly spaceId: string | null; readonly note: string | null };
export const ensureSpace = (dir: string, shells?: RestoreShells) => Effect.gen(function* () {
  const env = yield* MusterEnv;
  const project = yield* load(dir);
  if (!project.spaceId) return { spaceId: null, note: null } as SpaceBinding;
  const live = (ids: readonly { readonly workspace_id: string }[], id: string) => ids.some(space => space.workspace_id === id);
  if (live(yield* workspaceList(), project.spaceId)) return { spaceId: project.spaceId, note: null } as SpaceBinding;
  return yield* mutate(dir, current => Effect.gen(function* () {
    // Another launch may have rebuilt it while this one waited for the lock.
    if (current.spaceId && current.spaceId !== project.spaceId && live(yield* workspaceList(), current.spaceId)) {
      const kept: SpaceBinding = { spaceId: current.spaceId, note: null };
      return [current, kept] as const;
    }
    const create = workspaceCreate(current.label, current.dir);
    const created = yield* (shells ? shells.track(create, result => result.root_pane) : create);
    const spaceId = created.workspace.workspace_id;
    const note = `space ${project.spaceId} was gone; rebuilt as ${spaceId}`;
    const next: Project = { ...current, spaceId, sidebar: current.sidebar === "off" ? "off" : "owned", updatedAt: iso(env) };
    const rebuilt: SpaceBinding = { spaceId, note };
    return [next, rebuilt] as const;
  }));
});

export const laneOpen = (dir: string, params: LaneOpenInput & { readonly rank?: number | undefined }, shells?: RestoreShells) =>
  Effect.gen(function* () {
    const env = yield* MusterEnv;
    const slug = yield* decodeWith(decodeSlug, params.slug);
    const project = yield* load(dir);
    yield* guardSideDesk(project, env.sessionId, "lane_open");
    const posture = deployPosture(project);
    const requestedLevel = params.deployLevel === undefined ? undefined : yield* decodeWith(decodeDeployLevel, params.deployLevel);
    if (requestedLevel === undefined && params.deployRule !== undefined) return yield* input("deployRule requires deployLevel");
    const requestedRule = requestedLevel === undefined ? undefined : yield* decodeWith(decodeDeployRule, params.deployRule);
    if (requestedLevel !== undefined) {
      if (requestedLevel > posture.level) return yield* input(`deployLevel cannot raise project level ${posture.level}`);
      if (requestedRule !== undefined && requestedLevel > DEPLOY_RULE_CAPS[requestedRule]) return yield* input(`deployRule ${requestedRule} caps deployLevel at ${DEPLOY_RULE_CAPS[requestedRule]}`);
    }
    const deployPatch = requestedLevel !== undefined ? { deployLevel: requestedLevel, deployRule: requestedRule } : {};
    const rank = params.rank;
    if (rank !== undefined && !Number.isSafeInteger(rank)) return yield* input("rank must be a safe integer");
    const badTools = badToolNames(params.workerTools ?? []);
    if (badTools.length) return yield* input(`workerTools: ${badTools.map(tool => JSON.stringify(tool)).join(", ")} ${badTools.length === 1 ? "is not a tool name" : "are not tool names"}`);
    if (params.repo) yield* requireAbsolute("repo", params.repo);
    const existing = project.lanes.find((lane) => lane.slug === slug);
    if (params.workerTools?.length && (existing?.kind ?? params.kind ?? "work") !== "work") return yield* input("workerTools applies only to work lanes: it replaces the worker role's tools for that lane's workers");
    if (params.kind === "retro" && existing && existing.kind !== "retro") return yield* input(`lane ${slug} is kind ${existing.kind}, not retro; choose a fresh slug for the retro lane`);
    const wantOpen = params.open !== false;
    const label = params.label ?? existing?.label;
    const goal = params.goal ?? existing?.goal;
    if (label === undefined || goal === undefined) return yield* input(`new lane ${slug} requires goal and label`);
    if (wantOpen && existing?.state === "proposed" && params.goal === undefined) return yield* input(`first opening lane ${slug} requires goal`);
    yield* guardLaneRepo(project, slug, params.repo);
    if (existing?.state === "open" && existing.root) {
      const live = yield* locatePane(existing.root);
      if (live && live.pane_id === existing.root.paneId && live.tab_id === existing.tabId) {
        const requestedBase = params.base;
        // An open lane is never archived; this also repairs a lane reopened before reopening cleared the flag.
        const asked = [requestedBase, params.repo, params.deployLevel, params.workerTools, params.generated, params.writeScope, params.goal, rank];
        const kept = params.label !== undefined && params.label !== existing.label ? `label kept as ${JSON.stringify(existing.label)}: an open lane's tab isn't renamed` : null;
        const { lane, note } = asked.every(value => value === undefined) && !existing.archived
          ? { lane: existing, note: null } : yield* mutate(dir, current => Effect.gen(function* () {
            yield* guardLaneRepo(current, slug, params.repo);
            const latest = current.lanes.find((candidate) => candidate.slug === slug) ?? existing;
            const next = withWorkerTools({ ...latest, ...deployPatch, ...lanePaths(params, latest), goal: params.goal || latest.goal, ...(rank !== undefined ? { rank } : {}),
              repo: params.repo ?? latest.repo, base: requestedBase ?? latest.base, archived: false, updatedAt: iso(env) }, params.workerTools);
            const changes = [...laneFieldChanges(latest, next), ...(next.goal !== latest.goal ? ["goal updated"] : []), ...(next.rank !== latest.rank ? [`rank ${latest.rank ?? "unset"}→${next.rank}`] : [])];
            return [withLane(current, next), { lane: next, note: `changed: ${changes.join(", ") || "none"}` }] as const;
          }));
        return { lane, created: false, note: [note, kept].filter(Boolean).join("; ") || null, outcome: project.outcome };
      }
    }
    if (wantOpen && !project.spaceId) return yield* input("the project has no space; run project_open with space or createSpace first");

    const refusal = wantOpen ? wipRefusal(project, slug, existing?.kind ?? params.kind ?? "work", env.now().getTime()) : null;
    if (params.override !== undefined && !params.override.trim()) return yield* input("override must say why");
    if (refusal && ((existing?.kind ?? params.kind) === "retro" || !params.override?.trim())) return yield* input(refusal);
    const base: Lane = existing ?? {
      slug,
      kind: params.kind ?? "work",
      label,
      goal,
      writeScope: [...(params.writeScope ?? [])],
      repo: params.repo ?? null,
      base: params.base ?? null,
      generated: [...(params.generated ?? [])],
      ...(params.rank !== undefined ? { rank: params.rank } : {}),
      tabId: null,
      root: null,
      state: "proposed",
      delivery: "none",
      archived: false,
      createdAt: iso(env),
      updatedAt: iso(env),
    };
    if (!wantOpen) {
      const { lane, note } = yield* mutate(dir, current => Effect.gen(function* () {
        yield* guardLaneRepo(current, slug, params.repo);
        const stored = current.lanes.find((candidate) => candidate.slug === slug);
        const latest = stored ?? base;
        const next = withWorkerTools({
          ...latest,
          ...deployPatch,
          ...lanePaths(params, latest),
          ...(rank !== undefined ? { rank } : {}),
          repo: params.repo ?? latest.repo,
          base: params.base ?? latest.base,
          goal: latest.state === "proposed" ? params.goal ?? latest.goal : latest.goal,
          label: latest.state === "proposed" ? params.label ?? latest.label : latest.label,
        }, params.workerTools);
        const changes: string[] = [];
        if (next.rank !== latest.rank) changes.push(`rank ${latest.rank ?? "unset"}→${next.rank}`);
        if (next.goal !== latest.goal) changes.push("goal updated");
        if (next.label !== latest.label) changes.push("label updated");
        changes.push(...laneFieldChanges(latest, next));
        // A pure re-rank preserves the brief timestamp; amendments share one locked write.
        const rankOnly = stored?.state === "proposed" && rank !== undefined && changes.every(change => change.startsWith("rank "));
        const lane = rankOnly ? next : { ...next, updatedAt: iso(env) };
        const note = lane.state === "proposed"
          ? `changed: ${stored ? changes.join(", ") || "none" : "created"}; stored goal: ${lane.goal.slice(0, 200)}`
          : null;
        return [withLane(current, lane), { lane, note }] as const;
      }));
      return { lane, created: !existing, note, outcome: project.outcome };
    }
    const event = base.state === "open" ? null : base.state === "proposed" ? ({ type: "OPEN" } as const) : ({ type: "REOPEN" } as const);
    // Reserve WIP under the catalog lock before opening any pane. Other callers see it immediately.
    yield* mutate(dir, current => Effect.gen(function* () {
      yield* guardLaneRepo(current, slug, params.repo);
      const latest = current.lanes.find(lane => lane.slug === slug) ?? base;
      if (params.kind === "retro" && latest.kind !== "retro") return yield* input(`lane ${slug} is kind ${latest.kind}, not retro; choose a fresh slug for the retro lane`);
      const refusal = wipRefusal(current, slug, latest.kind, env.now().getTime());
      if (refusal && (latest.kind === "retro" || !params.override?.trim())) return yield* input(refusal);
      const next: Lane = withWorkerTools({ ...latest, ...deployPatch, repo: params.repo ?? latest.repo, state: event ? yield* stepLane(slug, latest.state, event) : latest.state,
        ...(params.override ? { override: params.override.trim() } : {}), archived: false, updatedAt: iso(env) }, params.workerTools);
      return [withLane(current, next), next] as const;
    }));
    let tabId = base.tabId;
    let root = base.root;
    const liveRoot = root ? yield* locatePane(root) : null;
    let note: string | null = null;
    if (!liveRoot) {
      const space = yield* ensureSpace(dir, shells);
      const create = tabCreate(space.spaceId ?? project.spaceId as string, params.repo ?? base.repo ?? project.dir, base.label);
      const tab = yield* (shells ? shells.track(create, result => result.root_pane) : create).pipe(Effect.tapError(() =>
        mutate(dir, current => Effect.gen(function* () {
          const latest = yield* findLane(current, slug);
          const state = base.state === "open" ? latest.state : yield* stepLane(slug, latest.state, { type: "OPEN_FAILED", prior: base.state });
          return [withLane(current, { ...latest, state, updatedAt: iso(env) }), null] as const;
        }))));
      tabId = tab.tab.tab_id;
      root = { paneId: tab.root_pane.pane_id, terminalId: tab.root_pane.terminal_id, tabId, openedByMuster: true };
      if (base.root) note = `root pane was gone; opened tab ${tabId} pane ${root.paneId}`;
      if (space.note) note = note ? `${space.note}; ${note}` : space.note;
    } else if (root) {
      tabId = liveRoot.tab_id;
      root = { ...root, paneId: liveRoot.pane_id, tabId };
    }
    const lane = yield* mutate(dir, (current) =>
      Effect.gen(function* () {
        yield* guardLaneRepo(current, slug, params.repo);
        const latest = current.lanes.find((candidate) => candidate.slug === slug) ?? base;
        const state = latest.state;
        const next: Lane = {
          ...latest,
          label: params.label || latest.label,
          goal: params.goal || latest.goal,
          ...lanePaths(params, latest),
          repo: params.repo ?? latest.repo,
          base: params.base ?? latest.base,
          tabId,
          root,
          state,
          ...(params.rank !== undefined ? { rank: params.rank } : {}),
          ...(event ? { openedAt: iso(env) } : {}),
          // A reopened lane is live work again; the weekly review archived it only because it was closed.
          archived: false,
          updatedAt: iso(env),
        };
        return [withLane(current, next), next] as const;
      }),
    );
    if (existing) {
      const changes = laneFieldChanges(existing, lane);
      if (changes.length) note = [note, `changed: ${changes.join(", ")}`].filter(Boolean).join("; ");
    }
    yield* publishTokens(yield* load(dir));
    return { lane, created: !existing, note, outcome: project.outcome };
  });

export const laneDeliver = (dir: string, params: { slug: string; stage: "deployed" | "proven" | "waived"; evidence: string }) =>
  Effect.gen(function* () {
    const env = yield* MusterEnv;
    if (!params.evidence.trim()) return yield* input("lane_deliver needs evidence in plain words");
    const lane = yield* mutate(dir, current => Effect.gen(function* () {
      yield* guardSideDesk(current, env.sessionId, "lane_deliver");
      const latest = yield* findLane(current, params.slug);
      const level = laneDeployLevel(latest, deployPosture(current).level);
      if (params.stage === "deployed") {
        if (level >= 2 && !/^rollback:[ \t]*\S.+$/im.test(params.evidence)) return yield* input(`deploy level ${level} needs a rollback line (Rollback: ...)`);
        if (level === 2 && !/^watch(?: signal)?:[ \t]*\S.+$/im.test(params.evidence)) return yield* input("deploy level 2 needs a watch signal (Watch: ...)");
        if (level === 0) {
          const items = readDesk(queuePath(current.slug, env.home));
          const cited = new Set(params.evidence.split(/[^a-zA-Z0-9_-]+/));
          const approved = items.some(item => item.kind === "approval" && cited.has(item.id) && items.some(resolution => resolution.resolves === item.id));
          if (!approved) return yield* input("deploy level 0 needs a cited resolved approval desk item");
        }
      }
      const stage = yield* stepDelivery(latest.slug, latest.delivery ?? "none", params.stage);
      const at = iso(env);
      const evidence = params.evidence.trim();
      const next: Lane = { ...latest, delivery: stage, deliveryAt: at, deliveryEvidence: evidence,
        deliveryHistory: [...(latest.deliveryHistory ?? []), { stage, at, evidence }], updatedAt: at };
      return [withLane(current, next), next] as const;
    }));
    yield* publishTokens(yield* load(dir));
    return lane;
  });

const laneCounts = (project: Project, slug: string) => ({
  liveAgents: project.agents.filter((agent) => agent.lane === slug && agent.state !== "closed"),
  openPackets: project.packets.filter((packet) => packet.lane === slug && !TERMINAL_PACKET_STATES.includes(packet.state)),
});

/** Close a pane only when it is still the terminal Muster opened. Never by name. */
export const closeOwnedPane = (binding: PaneBinding | null, dir: string, reason: string) =>
  Effect.gen(function* () {
    if (!binding) return "no pane";
    if (!binding.openedByMuster) return `left ${binding.paneId} open: Muster did not open it`;
    const located = yield* locatePane(binding);
    if (!located) return `pane ${binding.paneId} already gone`;
    const env = yield* MusterEnv;
    const retired = yield* Effect.sync(() => env.emitPaneClose({
      paneId: located.pane_id, terminalId: binding.terminalId, reason,
    }));
    if (retired !== undefined) {

    }
    yield* paneClose(located.pane_id);
    const watches = retired === undefined
      ? watchFallback([binding.paneId, located.pane_id])
      : `watches retired: ${retired.length ? retired.join(", ") : "none"}`;
    return `closed ${located.pane_id}; ${watches}`;
  });

/** Pane ids change on moves; the terminal id does not. */
const locatePane = (binding: PaneBinding) =>
  Effect.gen(function* () {
    const direct = yield* paneGet(binding.paneId);
    if (direct && direct.terminal_id === binding.terminalId) return direct;
    const all = yield* paneList();
    return all.find((pane) => pane.terminal_id === binding.terminalId) ?? null;
  });

/** Whiskers, 2026-12-27: one EPIPE from Herdr read as "already gone", so the row closed over a Pi that was still running. */
const locatePaneToClose = (name: string, binding: PaneBinding) => Effect.gen(function* () {
  for (let tries = 1; ; tries++) {
    const looked = yield* locatePane(binding).pipe(Effect.result);
    if (looked._tag === "Success") return looked.success;
    if (tries === 3) return yield* input(`agent_close refused: Herdr could not say whether pane ${binding.paneId} is still open (${looked.failure.message}), so ${name} may still be running. Nothing was closed. Call agent_close again once Herdr answers`);
    yield* Effect.sleep("300 millis");
  }
});

/** drovr, 2026-12-29: a desk closed a judge 26 s after it wrote that three claims in its verdict file were still unchecked; the file stayed wrong. */
const refuseWorkingJudge = (row: AgentRow, pane: PaneInfo, force: boolean | undefined) =>
  row.role === "judge" && row.pane?.openedByMuster && pane.agent === "pi" && pane.agent_status === "working" && !force
    ? input(`agent_close refused: judge ${row.name} is still working, so its verdict can still change. Nothing was closed. Wait until its turn ends, read the verdict again, then close. If it hangs, close with force: true`)
    : Effect.void;

export const laneClose = (dir: string, slug: string, params: { discard?: boolean } = {}) =>
  Effect.gen(function* () {
    const env = yield* MusterEnv;
    const project = yield* load(dir);
    const lane = yield* findLane(project, slug);
    const { liveAgents, openPackets } = laneCounts(project, slug);
    if (lane.state === "proposed" && !params.discard) return yield* input(`lane ${slug} was never opened; lane_open starts it (open: false keeps it parked). Pass discard: true to drop it from the backlog.`);
    if (liveAgents.length > 0 || openPackets.length > 0) {
      const drained =
        lane.state === "open"
          ? yield* mutate(dir, (current) =>
              Effect.gen(function* () {
                const latest = yield* findLane(current, slug);
                const next: Lane = { ...latest, state: yield* stepLane(slug, latest.state, { type: "DRAIN" }), updatedAt: iso(env) };
                return [withLane(current, next), next] as const;
              }),
            )
          : lane;
      const pendingResult: { lane: Lane; closed: false; pending: string[]; paneNote?: string; retro?: string } = {
        lane: drained,
        closed: false,
        pending: [
          ...liveAgents.map((agent) => `agent ${agent.name} is ${agent.state}`),
          ...openPackets.map((packet) => `packet ${packet.id.slice(0, 12)} is ${packet.state}`),
        ],
      };
      return pendingResult;
    }
    yield* stepLane(slug, lane.state, { type: "CLOSE", liveAgents: 0, openPackets: 0, discard: params.discard === true });
    const paneNote = lane.root ? yield* closeOwnedPane(lane.root, dir, `lane_close ${slug}`) : "no root pane";
    const closed = yield* mutate(dir, (current) =>
      Effect.gen(function* () {
        const latest = yield* findLane(current, slug);
        if (latest.state === "proposed" && !params.discard) return yield* input(`lane ${slug} was never opened; lane_open starts it (open: false keeps it parked). Pass discard: true to drop it from the backlog.`);
        const counts = laneCounts(current, slug);
        const state = yield* stepLane(slug, latest.state, {
          type: "CLOSE",
          liveAgents: counts.liveAgents.length,
          openPackets: counts.openPackets.length,
          discard: params.discard === true,
        });
        const next: Lane = { ...latest, state, root: null, discarded: latest.state === "proposed", closedAt: latest.closedAt ?? iso(env), updatedAt: iso(env) };
        return [withLane(current, next), next] as const;
      }),
    );
    const latest = yield* load(dir);
    const mailboxNotes = yield* retireClosedStandingNames(dir, latest, slug);
    yield* publishTokens(latest);
    return { lane: closed, closed: true, pending: [] as string[], paneNote: [paneNote, ...mailboxNotes].join("; ") };
  });

// ---------- agents ----------

export interface AgentLaunchInput {
  readonly action: LaunchKind | "adopt" | "restart";
  readonly machine?: string | undefined;
  readonly side?: boolean | undefined;
  readonly name: string;
  readonly role?: Role | undefined;
  readonly risk?: string | undefined;
  readonly until?: string | undefined;
  readonly lane?: string | undefined;
  readonly label?: string | undefined;
  readonly cwd?: string | undefined;
  readonly clone?: boolean | undefined;
  readonly hydrate?: boolean | undefined;
  readonly from?: string | undefined;
  readonly at?: string | undefined;
  readonly model?: string | undefined;
  readonly workType?: string | undefined;
  readonly critical?: boolean | undefined;
  readonly thinking?: Thinking | undefined;
  readonly appendSystemPrompt?: readonly string[] | undefined;
  readonly skills?: readonly string[] | undefined;
  readonly noSkills?: boolean | undefined;
  readonly slim?: boolean | undefined;
  readonly extensions?: readonly string[] | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly compactAt?: number | null | undefined;
  readonly brief?: string | undefined;
  readonly prompt?: string | undefined;
  readonly pane?: string | undefined;
  readonly slot?: "root" | "split" | undefined;
  /** adopt: an unrelated live session to bind, with a recorded reason. */
  readonly session?: string | undefined;
  readonly reason?: string | undefined;
  /** restart: act on a row another owner launched; moves only that row, needs reason. */
  readonly takeover?: boolean | undefined;
  readonly sleepMinutes?: number | undefined;
}

/** Keep warm selection independent of side-desk fork topology. */
/**
 * A fork's parent is a catalog row, or the calling session itself when it has no row: the Switchboard owns its project
 * but is not a row (Ernestine, 2026-10-17). `from` is then the caller's session id or absolute session file, never
 * another session's. The stand-in parent carries the journal's cwd and live model; role, lane and label come from the
 * call. The fork's own RATKING_NAME is `<project>/<name>`, and pi-ratking takes the env name over a restored one.
 */
const SIDE_ROWLESS = "side: true forks a desk row; a session with no row forks without it, and the fork splits into its lane's tab";
const forkParent = (project: Project, params: AgentLaunchInput) => Effect.gen(function* () {
  const env = yield* MusterEnv;
  const from = params.from ?? "";
  if (project.agents.some(row => row.name === from) || !(from === env.sessionId || isAbsolute(from))) return yield* findRow(project, from);
  const file = isAbsolute(from) ? from : findSessionFile(process.cwd(), from, env.home);
  if (!file || !existsSync(file)) return yield* input(`fork from session ${from}: no session file found`);
  if (sessionIdFromFile(file) !== env.sessionId) return yield* input("a fork from a session with no row must come from that session itself");
  if (params.side) return yield* input(SIDE_ROWLESS);
  if (!params.role || !params.lane || !params.label) return yield* input("a fork from a session with no row needs role, lane and label");
  const text = yield* Effect.try({ try: () => readFileSync(file, "utf8"), catch: error => new InputError({ message: `fork from ${file}: ${String(error)}` }) });
  const header = yield* Effect.try({ try: () => JSON.parse(text.slice(0, text.indexOf("\n"))) as { cwd?: unknown }, catch: () => new InputError({ message: `fork from ${file}: unreadable session header` }) });
  if (typeof header.cwd !== "string") return yield* input(`fork from ${file}: the session header has no cwd`);
  const live = parseSessionModel(text);
  const model = params.model ?? live.model;
  if (!model) return yield* input(`fork from ${file}: no model in the session; pass model`);
  const at = iso(env);
  return yield* decodeWith(decodeAgentRow, { name: "self", role: params.role, lane: params.lane, cwd: header.cwd, clone: null,
    profile: { label: params.label, model, thinking: live.thinking ?? null, appendSystemPrompt: [], noSkills: false, skills: [], extensions: [], env: {}, compactAt: null },
    sessionId: env.sessionId, sessionFile: file, parentSessionFile: null, pane: null, owner: env.sessionId, brief: null,
    state: "running", delivery: "none", restarts: 0, restore: null, createdAt: at, updatedAt: at });
});

const withDistillExtensions = (profile: LaunchProfile, extensions: readonly string[] | undefined): LaunchProfile =>
  extensions?.length ? { ...profile, extensions: [...new Set([...profile.extensions, ...extensions])] } : profile;

/** Distill a standing fork's parent when the effective policy says so; otherwise the parent journal, untouched. */
const distillFork = (project: Project, parent: AgentRow, source: string, role: Role, name: string) =>
  Effect.gen(function* () {
    const env = yield* MusterEnv;
    const fleet = fleetDistill(env.home);
    const notes = fleet.note ? [fleet.note] : [];
    const policy = effectiveDistill(project.policy, fleet.policy);
    if (!policy || !["desk", "hawk", "boss"].includes(role)) return { source, notes } as { source: string; notes: string[]; extensions?: readonly string[] };
    if (parent.machine !== "local") return { source, notes: [...notes, "distill skipped: local rows only"] };
    const snapshotDir = join(env.home, ".local/state/muster/restart-snapshots");
    const stamp = `${name}-${randomUUID().slice(0, 8)}`;
    const snapshot = join(snapshotDir, `fork-${stamp}.jsonl`);
    const copied = yield* Effect.try({ try: () => { mkdirSync(snapshotDir, { recursive: true }); snapshotRestartSession(source, snapshot, undefined); return true; },
      catch: error => new InputError({ message: String(error) }) }).pipe(Effect.catch(error => Effect.succeed(error.message)));
    if (copied !== true) return { source, notes: [...notes, `distill skipped: fork snapshot failed (${copied})`] };
    const distilled = yield* restartDistill({ policy, role, remote: false, self: false, paneId: parent.pane?.paneId ?? "", sessionFile: parent.sessionFile ?? source,
      snapshot, childOut: join(snapshotDir, `distilled-fork-${stamp}.jsonl`), cwd: parent.cwd });
    if (distilled.parentSessionFile === snapshot) {
      // No descendant points into this copy, so it is scratch: drop it and fork the parent as before.
      yield* Effect.sync(() => { try { unlinkSync(snapshot); } catch { /* already gone */ } });
      return { source, notes: [...notes, ...(distilled.note ? [distilled.note] : [])] };
    }
    return { source: distilled.parentSessionFile, notes: [...notes, `fork ${distilled.detail ?? "distilled"}`], ...(distilled.extensions ? { extensions: distilled.extensions } : {}) };
  });

const warmForkSource = (dir: string, parent: AgentRow | null, at: string | undefined) =>
  at === undefined ? Effect.succeed(parent?.sessionFile ?? null) : Effect.try({
    try: () => {
      if (!parent?.sessionFile) throw new Error("at requires action fork and a parent session file");
      return forkSessionAt(parent.sessionFile, at, join(dataDir(dir), "forks"));
    },
    catch: error => input(String(error instanceof Error ? error.message : error)),
  });

type CloneAllocation =
  | { kind: "certified"; path: string; branch: string; base: NonNullable<NonNullable<AgentRow["clone"]>["base"]> }
  | { kind: "uncertified"; path: string; detail: string };

const recordedClone = (source: string, allocation: CloneAllocation) => allocation.kind === "certified" ? { source, branch: allocation.branch, base: allocation.base } : null;
const allocationAudit = (prior: AgentRow | undefined, allocation: CloneAllocation, at: string) => allocation.kind === "uncertified"
  ? { events: [...(prior?.events ?? []), { type: "CLONE_UNCERTIFIED", at, detail: allocation.detail }] }
  : prior?.events ? { events: prior.events } : {};
const cloneSetupEvent = (row: AgentRow, ...types: string[]) => row.events?.filter(event => types.includes(event.type) || event.type === "CLONE_SETUP_CLEARED").at(-1);
const uncertifiedClone = (row: AgentRow) => {
  const event = cloneSetupEvent(row, "CLONE_UNCERTIFIED");
  return event?.type === "CLONE_UNCERTIFIED" ? event.detail : undefined;
};

const cloneCloseNote = (row: AgentRow) => uncertifiedClone(row) ??
  `clone kept at ${row.cwd} on ${row.machine}; retire through agent_close ${JSON.stringify({ name: row.name })}`;

const incompleteClone = (row: AgentRow) => {
  const event = cloneSetupEvent(row, "CLONE_SETUP_FAILED", "CLONE_UNCERTIFIED");
  return event !== undefined && event.type !== "CLONE_SETUP_CLEARED";
};

/** A retry may proceed only on positive absence from the original host. A broken symlink, SSH
 * failure or inaccessible path is not absence. This never removes a checkout. */
const recoverRemovedClone = (project: Project, row: AgentRow) => Effect.gen(function* () {
  if (!incompleteClone(row) || !["failed", "closed", "interrupted"].includes(row.state) || row.pane || row.sessionFile) return row;
  const env = yield* MusterEnv;
  yield* requireOwner(row, env.sessionId, false, project.slug, false);
  const local = yield* Proc;
  const proc = row.machine === "local" ? local : sshProc(row.machine, yield* machineConfig(row.machine), local, env.home);
  const probe = `try { require('node:fs').lstatSync(process.argv[1]); process.exit(1) } catch (error) { process.exit(error.code === 'ENOENT' ? 0 : 2) }`;
  const gone = yield* proc.run("node", ["-e", probe, row.cwd], { cwd: "/", timeoutMs: 10_000 }).pipe(Effect.map(result => result.code === 0), Effect.orElseSucceed(() => false));
  if (!gone) return yield* input(cloneCloseNote(row));
  const state = row.state === "closed" ? yield* stepAgent(row.name, row.state, { type: "CLONE_TARGET_GONE" }) : row.state;
  if (row.state === "closed") yield* retireRatkingName(project, row, "unretire");
  const { retirePending: _retired, ...rest } = row;
  const at = iso(env);
  return { ...rest, clone: null, state, restore: null, updatedAt: at,
    events: [...(row.events ?? []), { type: "CLONE_SETUP_CLEARED", at, detail: `cleared clone setup failure after verifying ${row.cwd} is absent on ${row.machine}` }] };
});
const ownsCloneCheckpoint = (latest: AgentRow | undefined, checkpoint: AgentRow): latest is AgentRow =>
  latest?.state === "launching" && latest.owner === checkpoint.owner && latest.sessionId === checkpoint.sessionId && latest.cwd === checkpoint.cwd;

/** Keep the allocation in the existing row lifecycle, including jobs with a reserved launching row. */
const persistClone = (dir: string, row: AgentRow, prior: AgentRow | undefined, jobId: string | undefined) => mutate(dir, current => Effect.gen(function* () {
  const latest = current.agents.find(agent => agent.name === row.name);
  if (jobId ? !latest || latest.state !== "launching" || latest.sessionId !== row.sessionId || latest.owner !== row.owner
    : latest?.state !== prior?.state || latest?.sessionId !== prior?.sessionId || (latest && latest.owner !== row.owner)) {
    return yield* input(`row ${row.name} changed during clone allocation`);
  }
  return [withRow(current, row), row] as const;
}));

const failCloneSetup = (dir: string, row: AgentRow, reason: string, incomplete: boolean) => mutate(dir, current => Effect.gen(function* () {
  const latest = current.agents.find(agent => agent.name === row.name);
  if (!ownsCloneCheckpoint(latest, row) || latest.pane) return [current, undefined] as const;
  const env = yield* MusterEnv;
  const state = yield* stepAgent(row.name, latest.state, { type: "LAUNCH_FAILED" });
  const events = [...(latest.events ?? []), { type: incomplete ? "CLONE_SETUP_FAILED" : "LAUNCH_FAILED", at: iso(env), detail: `${reason}; ${cloneCloseNote(row)}` }];
  return [withRow(current, { ...latest, state, events, updatedAt: iso(env) }), undefined] as const;
}));

const cloneFor = <E, R>(source: string, name: string, lane: Lane, mode: Mode, record: (allocation: CloneAllocation) => Effect.Effect<unknown, E, R>,
  { home, script, hydrate }: { home: string; script?: string; hydrate: boolean }) =>
  Effect.gen(function* () {
    const env = yield* MusterEnv;
    const proc = yield* Proc;
    const workerWorktree = script ?? env.workerWorktree;
    const slug = name.replace(/_/g, "-");
    const notes: string[] = [];
    let requestedBase = lane.base;
    let localBase = false;
    if (requestedBase === null && mode === "rift-merge") {
      const branch = yield* proc.run("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: source });
      if (branch.code === 0 && branch.stdout.trim()) {
        requestedBase = branch.stdout.trim();
        localBase = true;
      } else if (branch.code === 1) {
        notes.push("source HEAD is detached; using worker-worktree.sh default base");
      } else {
        return yield* input(`cannot resolve source local branch in ${source}: ${branch.stderr.trim()}`);
      }
    }
    // The helper prints path, branch and base *before* its offline install. Redirect stdout to a private
    // launch receipt on that host, not a buffered pipe that loses all evidence on timeout or SSH loss.
    const receiptDir = join(home, ".local/state/muster/clone-receipts");
    const receipt = join(receiptDir, `${slug}-${randomUUID()}.clone-receipt`);
    // worker-worktree's target_for is deterministic on the launch host. Record the intent even if
    // rift copies the tree but worker-worktree fails before it can certify the checkout/base.
    const capture = `umask 077
dir=$(dirname "$1")
mkdir -p "$dir" && [ ! -L "$dir" ] && chmod 700 "$dir" || exit
receipt=$1; shift
root=\${CODE_ROOT:-$HOME/Code}
source=$(cd "$3" && pwd) || exit
repo=\${source##*/}
rel=\${source#"$root"/}
case "$rel" in
  "$source") owner=other ;;
  .worktrees/*/*/*) rel=\${rel#.worktrees/}; owner=\${rel%%/*}; rel=\${rel#*/}; repo=\${rel%%/*} ;;
  *) owner=\${rel%%/*} ;;
esac
target="$root/.worktrees/$owner/$repo/$4"
if [ ! -e "$target" ] && [ ! -L "$target" ]; then
  printf 'allocation-intent: %s\\nallocation-source: %s\\n' "$target" "$source" >"$receipt" || exit
else
  : >"$receipt" || exit
fi
"$@" >>"$receipt"
status=$?
# Key lines anywhere in the receipt (a hydrate prints the whole install log first), then the tail for error context.
grep -E ${shellQuote(CLONE_RECEIPT_KEYS)} "$receipt"
tail -n 12 "$receipt"
exit "$status"`;
    const args = ["create", source, slug, ...(requestedBase !== null ? ["--base", requestedBase] : []), ...(hydrate ? ["--hydrate"] : [])];
    const result = yield* proc.run("sh", ["-c", capture, "muster-clone", receipt, workerWorktree, ...args], { cwd: source, timeoutMs: hydrate ? 900_000 : 300_000 }).pipe(Effect.result);
    const out = result._tag === "Success" ? result.success.stdout : yield* must("grep", ["-E", CLONE_RECEIPT_KEYS, receipt], { cwd: "/", timeoutMs: 10_000 }).pipe(Effect.orElseSucceed(() => ""));
    // worker-worktree prints its result block last, so the last match wins over any install-log line.
    const path = lastLineMatch(out, /^worktree:[ \t]+(.+)$/gm)?.[1]?.trim();
    const branch = lastLineMatch(out, /^branch:[ \t]+(.+)$/gm)?.[1]?.trim();
    const reported = lastLineMatch(out, /^base:[ \t]+(.+)[ \t]+([0-9a-f]{40}|[0-9a-f]{64})[ \t]*$/gm);
    const base = reported?.[1] && reported[2] ? { ref: reported[1].trim(), sha: reported[2] } : null;
    let allocation: CloneAllocation | undefined;
    if (path && isAbsolute(path) && branch && base) {
      allocation = { kind: "certified", path, branch, base };
    } else {
      const candidate = path ?? /^allocation-intent: (.+)$/m.exec(out)?.[1];
      // An intent isn't proof of ownership (another checkout could win the same path). Keep it
      // visible without attaching a clone that agent_close could remove on an assumption.
      if (candidate && isAbsolute(candidate) && (path || (yield* proc.run("test", ["-d", candidate], { cwd: "/", timeoutMs: 10_000 }).pipe(Effect.map(found => found.code === 0), Effect.orElseSucceed(() => true))))) {
        allocation = { kind: "uncertified", path: candidate, detail: `uncertified clone target ${candidate}; confirm its rift source is ${source} and check holders, then remove by hand on the launch host: ${[workerWorktree, "remove", candidate].map(shellQuote).join(" ")}` };
      }
    }
    if (allocation) {
      const allocatedPath = allocation.path;
      yield* record(allocation).pipe(Effect.mapError(error => input(`${String(error)}; allocation at ${allocatedPath}; clone receipt: ${receipt}`)));
    }
    // Keep a sidecar only when we lost the transport and could not recover its contents.
    if (allocation || result._tag === "Success") yield* proc.run("rm", ["-f", "--", receipt], { cwd: source, timeoutMs: 10_000 }).pipe(Effect.ignore);
    if (result._tag === "Failure") return yield* input(allocation ? result.failure.message : `${result.failure.message}; clone receipt: ${receipt}`);
    if (result.success.code !== 0) return yield* input(`${workerWorktree} create exited ${result.success.code}: ${(result.success.stderr || out).trim().slice(-500)}`);
    if (!path || !isAbsolute(path) || !branch) return yield* input(`worker-worktree.sh create printed no absolute worktree/branch:\n${out}`);
    if (!base) return yield* input(`${workerWorktree} create printed no valid base: line; cannot prove clone base for lane ${lane.slug}. Update the script.`);
    const head = (yield* git(path, "rev-parse", "HEAD")).trim();
    if (head !== base.sha) return yield* new GuardFailed({
      guard: "clone-base",
      message: `lane ${lane.slug} clone HEAD ${head} differs from base ${base.ref} ${base.sha}`,
    });
    notes.push(`base: ${base.ref} ${base.sha.slice(0, 7)} (${localBase ? "local, rift-merge" : lane.base !== null ? "explicit" : "script default"})`);
    if (localBase) {
      // create fetches origin first; compare its fresh default ref with the proven clone base.
      const origin = (yield* git(source, "symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD").pipe(Effect.orElseSucceed(() => ""))).trim();
      if (origin) {
        const behind = (yield* git(source, "rev-list", "--count", `${base.sha}..${origin}`).pipe(Effect.orElseSucceed(() => ""))).trim();
        if (/^\d+$/.test(behind) && Number(behind) > 0) notes.push(`source ${base.ref} is ${behind} behind ${origin}`);
      }
    }
    return { path, branch, base, notes };
  });

/** Tail text is UNTRUSTED: it can buy time, never prove a session or prompt delivery. */
// oxlint-disable-next-line no-control-regex -- strips terminal escapes
const piStarting = (tail: string, launchCommand?: string) => tail.replace(/\u001b\[[0-9;]*m/g, "").split(/\r?\n/).some(line =>
  (!!launchCommand && line.includes(launchCommand)) ||
  /^(?:pi\s*[:·-]\s*)?creating a new session(?:\s|[.…]|$)/i.test(line.trim()) ||
  /^Warning: No project session found with id '[^'\r\n]+'; creating a new session with that id\.$/.test(line.trim()) ||
  /^pi v\d+\.\d+\.\d+(?:\s|$)/i.test(line.trim()));

/** Off-pane start evidence: a remote launch keeps Pi's stderr in a log and its session file on the remote. */
type StartProbe = Effect.Effect<{ sessionFile: string | null; starting: boolean }, never, Proc>;
type HostLoad = { readonly load: number; readonly cpus: number };

/** Read on the row's machine: every session file for an id with its size and mtime, whether a Pi process carries this
 * start's nonce, Pi's stderr tail, and host load. Pi overwrites its argv with its title ("pi"), so a start is recognised
 * by MUSTER_START in its environment, never by argv. Linux reads /proc; macOS reads `ps -E`. Its input is base64 so this
 * probe's own argv never carries the nonce. */
const REMOTE_START_SCRIPT = `// muster start probe
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), { execFileSync } = require('node:child_process');
const { dirs, id, nonce, log } = JSON.parse(Buffer.from(process.argv[1], 'base64').toString('utf8'));
const files = [];
for (const dir of dirs) { try { for (const name of fs.readdirSync(dir)) if (name.endsWith('_' + id + '.jsonl')) { const file = path.join(dir, name); try { const st = fs.statSync(file); files.push({ path: file, size: st.size, mtimeMs: st.mtimeMs }); } catch {} } } catch {} }
${PI_PROCESS_SCAN}
const running = !!nonce && scanPiEnv(has => has('MUSTER_START=' + nonce)) === 'live';
let tail = ''; try { if (log) tail = fs.readFileSync(log, 'utf8').split(/\\r?\\n/).slice(-13).join('\\n'); } catch {}
const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
process.stdout.write(JSON.stringify({ files, running, tail, load: os.loadavg()[0], cpus }));
`;

type RemoteSessionCandidate = { path: string; size: number; mtimeMs: number };
type RemoteStartSeen = { files: RemoteSessionCandidate[]; running: boolean; tail: string; load: number; cpus: number };

/** The candidate this start wrote: absent from the baseline or grown since it, newest mtime first. An unchanged duplicate never wins. */
export const freshSessionFile = (before: readonly RemoteSessionCandidate[], now: readonly RemoteSessionCandidate[]) => {
  const sizes = new Map(before.map(file => [file.path, file.size]));
  const grown = now.filter(file => !sizes.has(file.path) || file.size > sizes.get(file.path)!);
  return grown.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.path < b.path ? 1 : a.path > b.path ? -1 : 0))[0]?.path ?? null;
};

/**
 * Remote start evidence for launch, restore and restart. Herdr can register a Pi long after it started, and a fork or a
 * resume redraws history over Pi's start line, so neither the pane nor local files can tell a slow start from none.
 * Take the baseline before typing the launcher: only a session file that is new or grew since then proves this start.
 * A live Pi carrying this start's nonce (MUSTER_START, set in the launcher only), or Pi's start line in its stderr,
 * buys time and never proves a session. A failed baseline drops session-file evidence for the wait.
 */
const remoteStartProbe = (options: { dirs: readonly string[]; sessionId: string; nonce: string; log?: string }) => Effect.gen(function* () {
  const request = Buffer.from(JSON.stringify({ dirs: [...new Set(options.dirs)], id: options.sessionId, nonce: options.nonce, log: options.log ?? "" })).toString("base64");
  const look = must("node", ["-e", REMOTE_START_SCRIPT, request], { cwd: "/", timeoutMs: 10_000 }).pipe(
    Effect.flatMap(out => Effect.try({ try: () => JSON.parse(out) as RemoteStartSeen, catch: error => new InputError({ message: `remote start probe: ${String(error)}` }) })));
  const before = yield* look.pipe(Effect.map(seen => ({ known: true as const, seen })), Effect.orElseSucceed(() => ({ known: false as const, seen: null })));
  const probe: StartProbe = look.pipe(
    Effect.map(seen => ({ sessionFile: before.known ? freshSessionFile(before.seen.files, seen.files) : null, starting: seen.running || piStarting(seen.tail) })),
    Effect.orElseSucceed(() => ({ sessionFile: null, starting: false })));
  const load: HostLoad | undefined = before.seen && Number.isFinite(before.seen.load) && Number.isFinite(before.seen.cpus) ? { load: before.seen.load, cpus: before.seen.cpus } : undefined;
  return { probe, load };
});

/** Shared launch/restart wait: budget → evidenced extension → ready, missing or pending. hostLoad is the row's host when remote. */
const readLaunchStderr = (log: string, cwd: string) =>
  must("tail", ["-n", "12", log], { cwd, timeoutMs: 10_000 }).pipe(Effect.orElseSucceed(() => ""));

const launchFailureTail = (log: string, cwd: string, paneTail: string, environment: Readonly<Record<string, string>>, host: "local" | "remote") => Effect.gen(function* () {
  const stderr = yield* readLaunchStderr(log, cwd);
  const source = stderr.trim() ? "stderr" : "pane";
  // Classify before redacting: a short env value can also occur in a model error code.
  const evidence = stripVTControlCharacters(source === "stderr" ? stderr : paneTail)
    .split(/\r?\n/).filter(line => !/\bexport\s|MUSTER_REMOTE_ROW/.test(line))
    .slice(-12).join("\n");
  const redact = (text: string) => Object.values(environment).filter(value => value.length > 0)
    .reduce((safe, value) => safe.replaceAll(value, `[${host} env redacted]`), text);
  const logIssue = modelOutputIssue(evidence);
  const issue = host === "local" && source === "stderr" && logIssue?.severity !== "error" ? modelOutputIssue(paneTail) ?? logIssue : logIssue;
  return { source, issue, modelLine: issue ? redact(issue.line) : "", tail: redact(evidence).trim().slice(-1500) || "(launch tail unavailable)" };
});

const waitForSession = (paneId: string, previous: string | null, fallback: () => string | null = () => null, launchCommand?: string, probe?: StartProbe, hostLoad?: HostLoad, localLog?: string) =>
  Effect.gen(function* () {
    const env = yield* MusterEnv;
    const sample = env.startupLoad?.() ?? hostLoad ?? { load: loadavg()[0] ?? 0, cpus: availableParallelism() };
    const load = Number.isFinite(sample.load) ? Math.max(0, sample.load) : 0;
    const cpus = Number.isFinite(sample.cpus) ? Math.max(1, sample.cpus) : 1;
    const budget = Math.min(60_000, Math.max(10_000, 10_000 * Math.ceil(load / cpus)));
    const started = env.now().getTime();
    let slept = 0;
    let extended = false;
    let nextTail = budget;
    let nextProbe = 0;
    let starting = false;
    while (true) {
      const elapsed = Math.max(slept, env.now().getTime() - started);
      const pane = yield* paneGet(paneId);
      const value = pane?.agent_session?.kind === "path" ? pane.agent_session.value : null;
      const sessionFile = value && value !== previous ? value : fallback();
      if (sessionFile) return { state: "ready" as const, sessionFile, elapsed, load, slow: extended || elapsed > 10_000 };
      if (elapsed >= nextTail) {
        if (probe && elapsed >= nextProbe) {
          const seen = yield* probe;
          if (seen.sessionFile && seen.sessionFile !== previous) return { state: "ready" as const, sessionFile: seen.sessionFile, elapsed, load, slow: extended || elapsed > 10_000 };
          // Current, not sticky: a Pi process that has exited no longer buys time.
          starting = seen.starting;
          nextProbe = elapsed + 10_000;
        }
        const tail = yield* paneRead(paneId, 12).pipe(Effect.orElseSucceed(() => "(pane unreadable)"));
        // Off-pane evidence buys time only while the pane lives: once it closes, its Pi has exited.
        const stderr = localLog && pane ? yield* readLaunchStderr(localLog, "/") : "";
        if (modelOutputIssue(tail)?.severity === "error" || modelOutputIssue(stderr)?.severity === "error" || !((starting && pane !== null) || piStarting(tail, launchCommand) || piStarting(stderr))) {
          return { state: "missing" as const, tail, elapsed, load };
        }
        if (elapsed >= 120_000) return { state: "pending" as const, tail, elapsed, load };
        extended = true;
        nextTail = Math.min(120_000, elapsed + 1_000);
      }
      const pause = Math.min(250, nextTail - elapsed);
      yield* env.sleep(pause);
      slept += pause;
    }
  });

/** Session files can predate Herdr's agent registration, especially on restore. */
const renameWhenRegistered = (paneId: string, name: string) => Effect.gen(function* () {
  const env = yield* MusterEnv;
  const retry = `herdr agent rename ${shellQuote(paneId)} ${shellQuote(name)}`;
  const started = env.now().getTime();
  let slept = 0;
  while (true) {
    const agent = yield* agentGet(paneId).pipe(Effect.orElseSucceed(() => null));
    if (agent?.agent) {
      const named = yield* agentRename(paneId, name).pipe(Effect.result);
      return named._tag === "Success" ? { agent: named.success, note: null } :
        { agent, note: `agent rename refused (${named.failure.code ?? "transport"}): ${named.failure.message}; retry: ${retry}` };
    }
    const elapsed = Math.max(slept, env.now().getTime() - started);
    if (elapsed >= 15_000) return { agent: null, note: `agent registration not proven after 15 s; name unchanged; retry: ${retry}` };
    const pause = Math.min(250, 15_000 - elapsed);
    yield* env.sleep(pause);
    slept += pause;
  }
});

const slowStartNote = (wait: { elapsed: number; load: number }) =>
  `slow start: Pi session appeared after ${Math.ceil(wait.elapsed / 1_000)}s (load ${wait.load})`;

const findSessionFile = (cwd: string, sessionId: string, home: string) => {
  const dir = sessionDirFor(cwd, home);
  if (!existsSync(dir)) return null;
  const hit = readdirSync(dir)
    .filter((file) => file.endsWith(`_${sessionId}.jsonl`))
    .sort()
    .pop();
  return hit ? join(dir, hit) : null;
};

/** Herdr sees a Pi in the pane: a launch that got this far is starting or running, never failed. */
const hostsPi = (pane: PaneInfo | null | undefined) => Boolean(pane?.agent) || pane?.agent_session?.kind === "path";
/** true: Herdr shows a Pi in the pane; false: it does not; null: Herdr could not be asked. Run it on the row's machine. */
const paneHostsPi = (binding: PaneBinding | null | undefined) =>
  binding ? locatePane(binding).pipe(Effect.map((pane): boolean | null => hostsPi(pane)), Effect.orElseSucceed(() => null)) : Effect.succeed(false as boolean | null);
const rowHostsPi = (row: AgentRow | undefined) => !row?.pane ? Effect.succeed(false as boolean | null)
  : row.machine === "local" ? paneHostsPi(row.pane)
  : machineConfig(row.machine).pipe(Effect.flatMap(machine => onRemote(row.machine, machine, paneHostsPi(row.pane))), Effect.orElseSucceed(() => null));

/** Pane ids can change; either identity is enough to protect another row's binding. */
const sharesPane = (binding: PaneBinding, other: PaneBinding | null) =>
  other !== null && (other.paneId === binding.paneId || other.terminalId === binding.terminalId);

const blocksPane = (row: AgentRow) => !["failed", "interrupted", "crashed", "closed"].includes(row.state);

const guardPaneBinding = (project: Project, row: AgentRow, binding: PaneBinding) => {
  const holder = project.agents.find((other) => other.machine === row.machine && other.name !== row.name && blocksPane(other) && sharesPane(binding, other.pane));
  return holder ? input(`pane ${binding.paneId} already bound to ${holder.name} (${holder.state}); choose another pane`) : Effect.void;
};

const ownedPaneBinding = (pane: PaneInfo): PaneBinding => ({ paneId: pane.pane_id, terminalId: pane.terminal_id, tabId: pane.tab_id, openedByMuster: true });
const idleRestoreShell = (pane: PaneInfo, prior?: AgentRow) => !pane.agent && !pane.display_agent &&
  (pane.agent_status === "unknown" || pane.agent_status === "idle") && !suspectWakeShell(pane) &&
  (!pane.agent_session || (prior?.pane?.openedByMuster === true && prior.pane.terminalId === pane.terminal_id &&
    pane.agent_session.kind === "path" && pane.agent_session.agent === "pi" && sameSessionFile(prior, pane.agent_session.value)));

/** Keep receipts only for panes created by this attempt. Bound panes belong to the catalog;
 * unclaimed bootstrap and aborted allocations are disposable, but never if identity or liveness is uncertain. */
const restoreShells = (dir: string, machine: string, enabled: boolean) => {
  const opened: PaneBinding[] = [];
  return {
    track: <A, E, R>(allocate: Effect.Effect<A, E, R>, paneFrom: (result: A) => PaneInfo) => enabled
      ? allocate.pipe(Effect.tap(result => Effect.sync(() => { opened.push(ownedPaneBinding(paneFrom(result))); })), Effect.uninterruptible)
      : allocate,
    settle: Effect.gen(function* () {
      // Close the lane/split before its bootstrap if neither made it into the catalog.
      for (const binding of opened.reverse()) {
        yield* Effect.gen(function* () {
          const claimed = load(dir).pipe(Effect.map(project => (machine === "local" && project.lanes.some(lane => sharesPane(binding, lane.root))) ||
            project.agents.some(row => row.machine === machine && sharesPane(binding, row.pane))));
          if (yield* claimed) return;
          const current = yield* paneGet(binding.paneId);
          if (!current || current.terminal_id !== binding.terminalId || !idleRestoreShell(current)) return;
          if ((yield* probePiProcess("", current.pane_id, `${current.workspace_id}:${current.pane_id}`)) !== "absent" || (yield* claimed)) return;
          // Herdr closes by pane id. Recheck its terminal and shell state immediately before sending close.
          const confirmed = yield* paneGet(binding.paneId);
          if (confirmed?.terminal_id !== binding.terminalId || !idleRestoreShell(confirmed)) return;
          yield* paneClose(binding.paneId);
        }).pipe(Effect.catch(() => Effect.sync(() => console.error("muster-restore: could not settle an unclaimed shell"))));
      }
    }),
  };
};
type RestoreShells = ReturnType<typeof restoreShells>;

const pickPane = (project: Project, lane: Lane, row: AgentRow, params: AgentLaunchInput, shells: RestoreShells) =>
  Effect.gen(function* () {
    if (params.action === "fork" && row.side) {
      const parent = yield* findRow(project, row.side.parent);
      const root = parent.pane ? yield* locatePane(parent.pane) : null;
      if (!root || root.tab_id !== lane.tabId) return yield* input("side fork needs its desk parent's live pane in the lane tab");
      const pane = yield* paneSplit(root.pane_id, "right", row.cwd);
      return { paneId: pane.pane_id, terminalId: pane.terminal_id, tabId: pane.tab_id, openedByMuster: true } satisfies PaneBinding;
    }
    if (params.pane) {
      const pane = yield* paneGet(params.pane);
      // Bastion, 2026-10-28: Herdr closes a pane when its Pi quits, so a restore naming the old pane found nothing.
      if (!pane) return yield* input(`no pane ${params.pane}: it is gone (Herdr closes a pane when its Pi quits). Call again without pane and Muster opens a fresh one`);
      const binding = { paneId: pane.pane_id, terminalId: pane.terminal_id, tabId: pane.tab_id, openedByMuster: false } satisfies PaneBinding;
      yield* guardPaneBinding(project, row, binding);
      return binding;
    }
    if (row.pane) {
      const kept = yield* locatePane(row.pane);
      if (kept) return { ...row.pane, paneId: kept.pane_id, tabId: kept.tab_id } satisfies PaneBinding;
    }
    if (!lane.root) return yield* input(`lane ${lane.slug} has no tab; lane_open it first`);
    const root = yield* locatePane(lane.root);
    if (!root) return yield* input(`lane ${lane.slug}'s root pane is gone; lane_open it again`);
    const rootBinding = { ...lane.root, paneId: root.pane_id, tabId: root.tab_id };
    const rootInUse = project.agents.some(agent => agent.machine === row.machine && agent.name !== row.name && blocksPane(agent) && sharesPane(rootBinding, agent.pane));
    if (params.action === "restore" && params.slot === undefined && lane.root.openedByMuster && !rootInUse && idleRestoreShell(root) &&
        (yield* probePiProcess("", root.pane_id, `${root.workspace_id}:${root.pane_id}`, lane.root.paneId)) === "absent") return rootBinding;
    const slot = params.slot ?? (params.action === "restore" || row.role === "worker" ? "split" : "root");
    if (slot === "root") {
      if (rootInUse) return yield* input(`lane ${lane.slug}'s root pane already runs an agent; use slot split`);
      return rootBinding;
    }
    const workers = laneWorkers(project, lane, row.name, root.terminal_id);
    if (workers.length >= MAX_WORKERS_PER_TAB) return yield* input(tabFullPrompt(lane.slug, workers));
    const last = workers.at(-1)?.pane;
    const target = last ? yield* locatePane(last) : null;
    const pane = yield* shells.track(paneSplit(target ? target.pane_id : root.pane_id, target ? "down" : "right", row.cwd), pane => pane);
    return ownedPaneBinding(pane);
  });

const laneWorkers = (project: Project, lane: Lane, name: string, rootTerminal: string | undefined) => project.agents.filter(
  (agent) => agent.lane === lane.slug && agent.name !== name && agent.state !== "closed" && agent.pane && agent.pane.terminalId !== rootTerminal,
);

/** The first line of a session file, read without loading a journal that may run to tens of MB. */
const sessionHeader = (file: string): { id?: unknown; parentSession?: unknown } | null => {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const buffer = Buffer.alloc(16_384);
    const line = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0)).toString("utf8").split("\n")[0] ?? "";
    const header = JSON.parse(line) as unknown;
    return header && typeof header === "object" ? header as { id?: unknown; parentSession?: unknown } : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
};

/**
 * Switchboard, 2026-10-19: 17 of 29 restored rows came back under derived Rat King names. pi-ratking reads every
 * resume of a session that a restart forked as a fork of its parent, and keeps the row's name only when
 * RATKING_SUCCEEDS names that parent, which the saved environment drops. A restore names it again: the id in the
 * header of the file this session's header names as its parent, as pi-ratking reads it. Null for a session with no parent.
 */
export const resumeSuccession = (sessionFile: string | null | undefined): string | null => {
  const parentFile = sessionFile ? sessionHeader(sessionFile)?.parentSession : undefined;
  if (typeof parentFile !== "string" || !parentFile) return null;
  const id = sessionHeader(parentFile)?.id;
  return typeof id === "string" && id ? id : null;
};

/**
 * Extensions named on a restore or restart join the row's list. Replacing it dropped the bridge, ratking and until
 * (Switchboard, 2026-10-19). `!<path>` takes a path out: Whistler, 2026-10-20, could not drop a package root whose
 * tools clashed with its extension directory, and Pi refused to start with both.
 */
export const mergedExtensions = (kept: readonly string[] | undefined, named: readonly string[]) => {
  const dropped = new Set(named.filter(path => path.startsWith("!")).map(path => path.slice(1)));
  return [...new Set([...(kept ?? []), ...named.filter(path => !path.startsWith("!"))])].filter(path => !dropped.has(path));
};

/** A row's saved environment never claims succession: only the restart that forks the parent does, and a restore re-derives it. */
const withoutSuccession = (environment: Record<string, string>) => {
  const { RATKING_SUCCEEDS: _succeeds, PI_UNTIL_SUCCESSOR_ID: _successor, ...rest } = environment;
  return rest;
};

const sideDeskFence = (parent: string) =>
  `You are a side desk of ${parent}. Talk with Joel and evolve designs. Write briefs and decision notes, and hand them to the parent desk with ratking send. A side desk never prompts or launches lanes or workers, never lands packets, and never acts on prod.`;

/** The default first prompt fits the role; a supplied side-desk prompt cannot omit its fence. */
export const workPrompt = (row: AgentRow, prompt: string | undefined) => {
  if (row.side) return [sideDeskFence(row.side.parent), prompt ?? (row.brief ? `Read your brief at ${row.brief}.` : "Say hello in one line, then wait for Joel.")].join("\n\n");
  if (prompt !== undefined) return prompt;
  if (!row.brief) return undefined;
  switch (row.role) {
    case "desk":
      return `Read your brief at ${row.brief}. You are this project's desk: Joel talks to you here. Say hello in one line, then wait for him.`;
    case "hawk":
      return `Read your brief at ${row.brief} and take up the role it describes. Report only through the channels it names.`;
    case "judge":
      return `Read your brief at ${row.brief} and take up the role it describes. Report only through the channels it names. If the brief names a skill that isn't loaded, find it with skill_find.`;
    default:
      return `Read your brief at ${row.brief} and do the work it describes. Skills aren't preloaded: call skill_find with your task's key words and read any skill that matches before you start. FYI, progress and done go through owner_note; a blocking question uses owner_note kind=question; a broken environment uses owner_note kind=env. Answer threaded questions with ratking reply and the message id. Intercom ask/reply is only for live back-and-forth. When your result is committed, call packet_report once with the commit and your checks.`;
  }
};

const guardSideDesk = (project: Project, sessionId: string, tool: string) =>
  Effect.gen(function* () {
    // An explicit project argument must not let a side desk escape its own catalog's fence.
    const ownDir = process.env.MUSTER_PROJECT;
    const own = ownDir && resolve(ownDir) !== resolve(project.dir) ? yield* load(ownDir) : project;
    const side = own.agents.find(row => row.sessionId === sessionId && row.side);
    if (side) return yield* new GuardFailed({ guard: "side-desk", message: `side desk ${side.name} cannot use ${tool}; discuss designs and hand briefs to ${side.side?.parent} with ratking send` });
  });

const sideParent = (project: Project, from: string | undefined, sessionId: string) =>
  Effect.gen(function* () {
    if (from && !project.agents.some(row => row.name === from) && (from === sessionId || isAbsolute(from))) return yield* input(SIDE_ROWLESS);
    const parent = yield* findRow(project, from ?? "");
    if (parent.role !== "desk" || parent.side || parent.state === "closed") return yield* input("side desks need a live, non-side desk parent");
    if (parent.sessionId !== sessionId && parent.owner !== sessionId) return yield* input("only the parent desk or the session that owns it can create or adopt a side desk");
    return parent;
  });

/** Catalog-only adoption: verify the moved pane, and release its former lane's root. */
const adoptSideDesk = (dir: string, project: Project, params: AgentLaunchInput) =>
  Effect.gen(function* () {
    const env = yield* MusterEnv;
    if (params.side !== true) return yield* input("adopt requires side: true and from: the parent desk");
    const parent = yield* sideParent(project, params.from, env.sessionId);
    const row = yield* findRow(project, params.name);
    yield* requireOwner(row, env.sessionId, false, project.slug, false);
    if (row.name === parent.name || row.state !== "running" || !row.pane) return yield* input("adopt needs an existing running row with its own pane");
    const lane = yield* findLane(project, params.lane ?? parent.lane);
    if (lane.slug !== parent.lane || lane.state !== "open") return yield* input("adopt lane must be the parent desk's open lane");
    const pane = yield* locatePane(row.pane);
    const parentPane = parent.pane ? yield* locatePane(parent.pane) : null;
    if (!pane || !parentPane || pane.tab_id !== lane.tabId || parentPane.tab_id !== lane.tabId || pane.workspace_id !== project.spaceId || pane.agent !== "pi") return yield* input("adopt needs the running desk's live pane in its parent's lane tab");
    const liveSession = pane.agent_session?.kind === "path" ? sessionIdFromFile(pane.agent_session.value) : null;
    if (liveSession !== row.sessionId) return yield* input("adopt needs the catalog session to match the live pane's Pi session");
    const binding: PaneBinding = { ...row.pane, paneId: pane.pane_id, tabId: pane.tab_id };
    yield* guardPaneBinding(project, row, binding);
    const adopted = yield* mutate(dir, current => Effect.gen(function* () {
      const latest = yield* findRow(current, row.name);
      yield* requireOwner(latest, env.sessionId, false, project.slug, false);
      if (latest.state !== "running" || latest.lane !== row.lane || !latest.pane || !sharesPane(binding, latest.pane)) return yield* input("row changed during adoption; retry");
      const latestParent = yield* sideParent(current, parent.name, env.sessionId);
      const latestLane = yield* findLane(current, lane.slug);
      if (latestParent.lane !== lane.slug || latestLane.state !== "open" || latestLane.tabId !== pane.tab_id || latest.sessionId !== row.sessionId) return yield* input("parent lane or session changed during adoption; retry");
      yield* guardPaneBinding(current, latest, binding);
      const next: AgentRow = { ...latest, role: "desk", lane: lane.slug, side: { parent: parent.name }, pane: binding, restore: latest.restore ? { ...latest.restore, env: { ...latest.restore.env, MUSTER_LANE: lane.slug, MUSTER_ROLE: "desk" } } : null, updatedAt: iso(env) };
      const updated = withRow(current, next);
      return [{ ...updated, lanes: updated.lanes.map(old => old.slug === row.lane && old.slug !== lane.slug && old.root && sharesPane(binding, old.root) ? { ...old, root: null, updatedAt: iso(env) } : old) }, next] as const;
    }));
    return { row: adopted, argv: [] as string[], readiness: "not checked (catalog adoption)", proof: null, sessionIdMatched: null, notes: ["adopted without touching the pane", `Parent desk: deliver this fence on the next conversation turn: ${sideDeskFence(parent.name)}`] };
  });

/** Rename lifecycle: attempt → bounded wait → renamed | pending. Old Pi name release is asynchronous. */
const renameRestart = (pane: PaneBinding, name: string) => Effect.gen(function* () {
  const env = yield* MusterEnv;
  const replacement = `rename pending: replacement ${pane.paneId}/${pane.terminalId}`;
  const changed = `${replacement} is no longer the same live Pi`;
  for (let attempt = 0; attempt < 12; attempt++) {
    const live = yield* paneGet(pane.paneId);
    if (!live || live.terminal_id !== pane.terminalId) return changed;
    if (live.agent !== "pi") {
      // A matching session elsewhere does not prove this terminal hosts Pi.
      const verdict = yield* probePiProcess("", live.pane_id, `${live.workspace_id}:${live.pane_id}`);
      if (verdict !== "live") return verdict === "absent" ? changed : `${replacement} Pi process unverified`;
      if ((yield* paneGet(pane.paneId))?.terminal_id !== pane.terminalId) return changed;
    }
    const renamed = yield* agentRename(pane.paneId, name).pipe(Effect.result);
    if (renamed._tag === "Success") return `renamed ${pane.paneId} to ${name}`;
    if (attempt === 11) return `rename pending: ${renamed.failure.message}`;
    yield* env.sleep(250);
  }
  return "rename pending";
});

/** Retirement lifecycle: identity → quit requested → waiting → shell closed | safely left open.
 * The exception to openedByMuster is deliberately confined to restart: we quit this exact Pi,
 * and close only its now-agentless shell while its original terminal identity still holds. */
const closeRestartShell = (dir: string, old: PaneBinding, quitRequested: boolean, machine = "local") => Effect.gen(function* () {
  if (old.openedByMuster) return yield* closeOwnedPane(old, dir, "restart old pane");
  const env = yield* MusterEnv;
  const left = (why: string) => `left adopted shell ${old.paneId}/${old.terminalId} open: ${why}`;
  if (!quitRequested) return left("old Pi quit not confirmed");
  for (let attempt = 0; attempt < 12; attempt++) {
    const pane = yield* paneGet(old.paneId);
    if (!pane) return `old adopted pane ${old.paneId} already gone`;
    if (pane.terminal_id !== old.terminalId) return left("terminal changed; refusing close");
    if (!pane.agent) {
      const project = yield* load(dir);
      const holder = project.agents.find(row => row.state !== "closed" && row.machine === machine && sharesPane(old, row.pane));
      if (holder) return left(`now bound to ${holder.name}`);
      // This synthetic close authority exists only after the exact shutdown/shell checks above.
      return yield* closeOwnedPane({ ...old, openedByMuster: true }, dir, "restart agentless adopted shell");
    }
    if (attempt < 11) yield* env.sleep(250);
  }
  return left("agent still present; close only after it exits and the terminal still matches");
});

const adoptedSelfNote = (pane: PaneBinding) => `adopted shell ${pane.paneId}/${pane.terminalId}: close after its agent is gone: herdr_pane close ${pane.paneId} once herdr pane get shows no agent on terminal ${pane.terminalId}`;

// Helpers must not inherit Pi's cwd: a worktree swap can leave it pointing at a deleted directory.
const launchHelperCwd = (dir: string, home: string) =>
  isAbsolute(dir) && statSync(dir, { throwIfNoEntry: false })?.isDirectory() ? dir : home;

/** The child must outlive Pi so every later extension can finish session_shutdown. */
export function spawnRestartCloser(root: string, dir: string, binding: PaneBinding, reason: string, start = spawn, home = homedir()) {
  if (!binding.openedByMuster) return;
  let log: number | undefined;
  try {
    const state = join(home, ".local/state/muster");
    mkdirSync(state, { recursive: true });
    log = openSync(join(state, "close-after.log"), "a", 0o600);
  } catch { /* Best effort: a logging failure must not prevent shutdown. */ }
  try {
    const child = start(process.execPath, ["--import", import.meta.resolve("tsx"), join(root, "bin/muster-close-after.ts"),
      String(process.pid), dir, JSON.stringify(binding), reason], { cwd: launchHelperCwd(dir, home), detached: true, stdio: log === undefined ? "ignore" : ["ignore", log, log] });
    child.on("error", error => { console.error("Muster restart closer failed to start:", error); });
    child.unref();
  } catch (error) { console.error("Muster restart closer failed to start:", error); }
  finally { if (log !== undefined) { try { closeSync(log); } catch { /* best effort */ } } }
}

/** Called only at session_shutdown after the old caller's agent_end. Never close this process's pane here. */
export const finishRestart = (dir: string, restart: { oldPane: PaneBinding; replacementPane: PaneBinding; name: string }, start = spawn) => Effect.gen(function* () {
  const renamed = yield* renameRestart(restart.replacementPane, restart.name);
  const env = yield* MusterEnv;
  const closed = restart.oldPane.openedByMuster
    ? yield* Effect.sync(() => {
      spawnRestartCloser(env.musterRoot, dir, restart.oldPane, `self restart ${restart.name}`, start, env.home);
      return `deferred close of ${restart.oldPane.paneId} until Pi ${process.pid} exits`;
    })
    : adoptedSelfNote(restart.oldPane);
  return { notes: [closed, renamed] };
});

/** Replacement is provisional until fresh fork evidence is proven. No catalog launch reservation
 * is needed: the per-name lock fences concurrent replacements while the old row stays live. */
/** The latest fleet callsign claim for this row, shaped `<emoji> <Callsign> · <role>`. A missing or bad line is skipped. */
export function claimedLabel(home: string, project: string, agent: string, role: string | undefined): string | undefined {
  let text: string;
  try { text = readFileSync(join(home, ".local/state/switchboard/callsigns.jsonl"), "utf8"); } catch { return undefined; }
  let found: { emoji: string; callsign: string } | undefined;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let value: unknown;
    try { value = JSON.parse(line); } catch { continue; } // another writer's partial line
    try { const claim = decodeCallsignClaim(value); if (claim.project === project && claim.agent === agent) found = claim; continue; } catch { /* not a claim */ }
    try { const release = decodeCallsignRelease(value); if (release.project === project && found?.callsign === release.released) found = undefined; } catch { /* neither */ }
  }
  return found ? `${found.emoji} ${found.callsign} · ${role ?? agent}` : undefined;
}

/** pi-until's proof that a quitting Pi suspended its watches: its own suspension file, or a successor's claim or receipt of it. */
export const untilHandoffWritten = (home: string, sessionId: string): boolean => {
  const dir = join(home, ".pi/agent/pi-until/handoff");
  if (existsSync(join(dir, `${sessionId}.json`))) return true;
  return ["claimed", "receipts"].some(sub => { try { return readdirSync(join(dir, sub)).some(name => name.startsWith(`${sessionId}!`)); } catch { return false; } });
};
/** pi-until's local telemetry, the one place a cancel is recorded (pi-until writes no session entry for it). */
const untilTelemetryPath = (home: string, env: Readonly<Record<string, string | undefined>> = process.env) =>
  env.PI_UNTIL_TELEMETRY_FILE?.trim() || join(home, ".pi/agent/pi-until/events.jsonl");
const readOrEmpty = (path: string) => { try { return readFileSync(path, "utf8"); } catch { return ""; } };
/** A journal's header and pi-until lines, streamed: a desk's journal can outgrow one string (drovr, 2026-10-22). */
const untilJournalText = (path: string) => { try { return untilJournalLines(path); } catch { return ""; } };
const untilFinishedLines = (text: string) => text.split("\n").filter(line => line.includes('"event":"finished"')).join("\n");
/** Prints only pi-until session entries, then the host's pi-until finish events: a remote journal never crosses ssh whole. */
export const UNTIL_LINES_SCRIPT = "const fs=require('node:fs');const read=p=>{try{return fs.readFileSync(p,'utf8')}catch{return ''}};"
  + "const t=(process.env.PI_UNTIL_TELEMETRY_FILE||'').trim()||require('node:path').join(require('node:os').homedir(),'.pi/agent/pi-until/events.jsonl');"
  // The journal streams in chunks: a desk's journal can outgrow one string (drovr, 2026-10-22). Telemetry stays small.
  + "const kept=[];try{const fd=fs.openSync(process.argv[1],'r'),n=Number(process.env.MUSTER_STREAM_CHUNK)||1048576,c=Buffer.alloc(n);let parts=[];"
  + "const emit=tail=>{const l=(parts.length?Buffer.concat([...parts,tail]):tail).toString('utf8');parts=[];if(l.trim()&&(kept.length===0||l.includes('\"pi-until-')))kept.push(l)};"
  + "for(let r=fs.readSync(fd,c,0,n,null);r>0;r=fs.readSync(fd,c,0,n,null)){let s=0;for(let e=c.indexOf(10,s);e!==-1&&e<r;e=c.indexOf(10,s)){emit(c.subarray(s,e));s=e+1}if(s<r)parts.push(Buffer.from(c.subarray(s,r)))}"
  + "emit(Buffer.alloc(0));fs.closeSync(fd)}catch{}"
  + "process.stdout.write([...kept,...read(t).split('\\n').filter(line=>line.includes('\"event\":\"finished\"'))].join('\\n'))";

/** pi-until watches a journal started and never finished, one short line each. A cancel writes no
 * receipt, so a listed watch may already be gone: the successor checks before re-arming. */
export function openUntilWatches(journal: string, now = Date.now(), all = false): string[] {
  const open = new Map<string, { label: string; line: string }>();
  const finished = new Set<string>();
  // A fork copies its ancestors' entries with their own timestamps, and pi-until carries no watch across a fork, so a
  // watch started before this journal's session header died with an ancestor (rats-nest-desk listed 12 for 2 live, 2026-10-14).
  let sessionStart = Number.NaN;
  const inherited = (at: unknown) => Number.isFinite(sessionStart) && typeof at === "string" && Date.parse(at) < sessionStart;
  // A watch past its deadline has ended, receipt or not (a timeout or a cancel can leave none).
  const expired = (at: unknown) => typeof at === "string" && Number.isFinite(Date.parse(at)) && Date.parse(at) <= now;
  const describe = (id: string, label: unknown, kind: unknown, interval: unknown, quickRef?: unknown) =>
    `${id} "${String(label ?? "").slice(0, 80)}" (${String(kind ?? "until")}${typeof interval === "number" ? `, every ${Math.round(interval / 1000)} s` : ""}${typeof quickRef === "string" && quickRef ? `; ${quickRef.slice(0, 120)}` : ""})`;
  for (const line of journal.split("\n")) {
    if (!line.includes("\"pi-until-") && !line.includes('"event":"finished"') && !line.includes('"type":"session"')) continue;
    let entry: { type?: unknown; customType?: unknown; data?: Record<string, unknown>; event?: unknown; id?: unknown; timestamp?: unknown };
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry.type === "session" && Number.isNaN(sessionStart) && typeof entry.timestamp === "string") { sessionStart = Date.parse(entry.timestamp); continue; }
    // A telemetry finish (any status, cancels included) ends the watch whichever session ran it: forks inherit
    // ancestors' start entries, so a watch cancelled days ago in an older session was still listed (2026-10-12).
    if (entry.event === "finished" && typeof entry.id === "string") { finished.add(entry.id); continue; }
    if (entry.type !== "custom" || typeof entry.data !== "object" || entry.data === null) continue;
    if (entry.customType !== "pi-until-finished" && inherited(entry.timestamp)) continue;
    const data = entry.data;
    if (entry.customType === "pi-until-started") {
      const receipt = data.receipt as Record<string, unknown> | undefined;
      const snapshot = data.snapshot as Record<string, unknown> | undefined;
      if (typeof receipt?.id === "string" && expired(receipt.expiresAt)) open.delete(receipt.id);
      else if (typeof receipt?.id === "string") open.set(receipt.id, { label: String(receipt.label ?? ""), line: describe(receipt.id, receipt.label, receipt.kind, receipt.intervalMs, snapshot?.quickRef) });
    } else if (entry.customType === "pi-until-suspended" && Array.isArray(data.watches)) {
      for (const watch of data.watches as Array<{ definition?: Record<string, unknown>; facts?: Record<string, unknown> }>) {
        const id = watch.facts?.id;
        const snapshot = watch.definition?.snapshot as Record<string, unknown> | undefined;
        if (typeof id === "string" && expired(watch.facts?.expiresAt)) open.delete(id);
        else if (typeof id === "string") open.set(id, { label: String(watch.definition?.label ?? ""), line: describe(id, watch.definition?.label, watch.definition?.kind, watch.definition?.intervalMs, snapshot?.quickRef) });
      }
    } else if (entry.customType === "pi-until-finished" && typeof data.id === "string") open.delete(data.id);
  }
  for (const id of finished) open.delete(id);
  if (all) return [...open.values()].map(watch => watch.line);
  // One line per label, the latest: re-arming a repeat twice would page twice.
  const byLabel = new Map<string, string>();
  for (const { label, line } of open.values()) { byLabel.delete(label); byLabel.set(label, line); }
  return [...byLabel.values()].slice(-12);
}

const causeMessage = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);
  return error instanceof Error ? error.message : String(error);
};

// Keep the persisted owner field (including rowless intake); move it with a proven rebind.
// Terminal packets move too: their new owner may need to audit a correction.
const movePeonOwners = (project: Project, from: string, to: string, at: string): Project => {
  if (from === to || !project.packets.some(packet => packet.peon?.owner === from)) return project;
  return { ...project, packets: project.packets.map(packet => packet.peon?.owner === from
    ? { ...packet, peon: { ...packet.peon, owner: to }, updatedAt: at } : packet) };
};

/** The replacement is already rebound, so each other catalog's failure is a repair note. */
const moveOwnedRows = (dir: string, from: string, to: string, scope: "all" | "peons" = "all", peonFrom = from) => Effect.gen(function* () {
  const env = yield* MusterEnv;
  const notes: string[] = [];
  const touched: string[] = scope === "all" ? [dir] : [];
  const entries = yield* Effect.sync(() => { try { return [...readRegistry(env.home).values()].filter(entry => resolve(entry.dir) !== resolve(dir)); } catch { return []; } });
  for (const entry of entries) {
    if (!existsSync(entry.dir)) {
      notes.push(`owner handover in ${entry.slug} skipped: ${entry.dir} does not exist on this host`);
      continue;
    }
    const moved = yield* mutate(entry.dir, current => Effect.sync(() => {
      const owned = scope === "all" ? current.agents.filter(other => other.owner === from && other.state !== "closed") : [];
      const at = iso(env);
      const next = movePeonOwners(current, peonFrom, to, at);
      const packetsMoved = next !== current;
      const updated = owned.length ? { ...next, agents: current.agents.map(other => other.owner === from && other.state !== "closed" ? ownerSynced({ ...other, owner: to, updatedAt: at }) : other) } : next;
      return [updated, { rows: owned.length, packetsMoved }] as const;
    })).pipe(Effect.exit);
    if (moved._tag === "Failure") {
      notes.push(`owner handover in ${entry.slug} needs repair: ${causeMessage(moved.cause)}; for peon corrections use packet_land with corrects and takeover: true${scope === "all" ? "; for rows run project_status takeover: true there" : ""}`);
      continue;
    }
    if (moved.value.rows) {
      touched.push(entry.dir);
      notes.push(`moved ${moved.value.rows} row(s) in ${entry.slug} to the new owner`);
    }
    if (moved.value.packetsMoved) notes.push(`moved peon packet ownership in ${entry.slug} to the new owner`);
  }
  notes.push(...yield* pushRemoteBindings(touched));
  return notes;
});

/** Push orchestration bindings after an owner restart so remote workers resolve the current owner name. */
const pushRemoteBindings = (dirs: readonly string[]) => Effect.gen(function* () {
  const notes: string[] = [];
  for (const dir of dirs) {
    const current = yield* load(dir).pipe(Effect.exit);
    if (current._tag === "Failure") { notes.push(`bindings in ${dir} need repair: ${causeMessage(current.cause)}`); continue; }
    for (const row of current.value.agents.filter(row => row.machine !== "local" && row.state !== "closed")) {
      const pushed = yield* Effect.suspend(() => pushRemoteBinding(current.value, row)).pipe(Effect.exit);
      if (pushed._tag === "Failure") notes.push(`binding ${row.name}: ${causeMessage(pushed.cause)} (catalog ${dir})`);
    }
  }
  return notes;
});

/** Best-effort: the previous owner's turn records stop reaching it, so say why. Liveness wins over the note. */
const tellTakenOwner = (project: Project, old: AgentRow, previous: string, reason: string) => Effect.gen(function* () {
  const env = yield* MusterEnv;
  const comms = yield* Comms;
  const title = `${old.name} taken over by restart`;
  const body = `Row ${project.slug}/${old.name} was restarted under takeover by session ${env.sessionId}${process.env.RATKING_NAME ? ` (${process.env.RATKING_NAME})` : ""}: ${reason}. It still answers to you; nothing about its ownership changed.`;
  const sent = yield* deliverOwnerItem({ owner: previous, home: env.home, session: env.sessionId, project: project.slug, item: { author: env.sessionId, ...(old.lane ? { lane: old.lane } : {}), kind: "fyi", title, body }, comms, send: comms.send }).pipe(Effect.result);
  if (sent._tag === "Failure") return `takeover: telling previous owner ${previous} failed (${sent.failure.message}); the restart stands${ownerGone(project)}`;
  return sent.success.lost ? `takeover: note to previous owner ${previous} not delivered (${sent.success.delivery.detail ?? "lost"}); the restart stands${ownerGone(project)}` : `takeover: told previous owner ${previous}`;
}).pipe(Effect.catch(error => Effect.succeed(`takeover: telling previous owner ${previous} failed (${String((error as { message?: unknown }).message ?? error)}); the restart stands${ownerGone(project)}`)));

/** Tin-Tin, 2026-11-07: a takeover keeps the owner, and takeovers often happen because the owner is gone. When the note
 * reached no reader, say so, so the row is not left answering to a session nobody runs. A warning, never a refusal. */
const ownerGone = (project: Project) =>
  `. The owner may be gone, so no silence check covers this row: run project_status with takeover: true on ${project.slug} to move ownership for good`;

/** One restart per project row at a time. Every project has a row named desk, so the key carries the project. */
export const restartLockName = (project: string, row: string) =>
  `r-${createHash("sha256").update(`${project}\0${row}`).digest("hex").slice(0, 8)}-${row.slice(0, 21)}`;

/** `overrides` switch the model or thinking at the fork. Switching providers mid-session (/model) can leave an orphaned
 * tool result that Sol rejects; a restart rebuilds the context from the session file (Ernestine SOP, 2026-10-12). */
/** `takeover` restarts a row another owner launched (Switchboard, 2026-11-03: Node CVE restart waves across every desk).
 * Only that row moves to the caller; its reason is recorded on the row and the previous owner is told. A self-restart
 * ignores it: the session already owns its own row. The per-row restart lock refuses a takeover while the row restarts itself. */
const restartByFork = (dir: string, project: Project, old: AgentRow, overrides: Pick<AgentLaunchInput, "model" | "thinking" | "extensions" | "env" | "compactAt" | "noSkills" | "sleepMinutes" | "pane" | "session"> & { takeover?: { reason: string } } = {}) => withMachineLaunchLock(restartLockName(project.slug, old.name), Effect.gen(function* () {
  const env = yield* MusterEnv;
  const recorded = old;
  if (old.machine === "local") {
    yield* requireLocalProjectDir(project);
    yield* requireLocalCwd(old.cwd);
  }
  const explicit = overrides.pane !== undefined || overrides.session !== undefined;
  if (explicit && (old.state !== "closed" || !overrides.pane || !overrides.session)) return yield* input("restart with pane and session is only for a closed row; supply both, or adopt the live Pi first");
  const takeover = overrides.takeover !== undefined && (explicit || old.sessionId !== env.sessionId);
  if (old.state === "closed" || old.sessionId !== env.sessionId) yield* requireOwner(old, env.sessionId, takeover, project.slug);
  const takenFrom = takeover && old.owner !== env.sessionId ? old.owner : undefined;
  if (!explicit && !old.sessionFile) return yield* input("restart needs a live pane and current session file");
  const panes = yield* paneList();
  let matches = panes.filter(pane => paneProvesSession(pane, old));
  let scopedPane: PaneInfo | undefined;
  if (explicit) {
    const candidate = (yield* readoptionPanes(project, old)).find(pane => pane.pane_id === overrides.pane);
    if (!candidate) return yield* input("restart of a closed row needs a pane in the project's workspace");
    const session = yield* adoptionSession(old, candidate, overrides.session);
    if (!session) return yield* input("restart of a closed row needs the live pane and its proven session id; nothing was restarted");
    if (project.agents.some(row => row.name !== old.name && row.state !== "closed" && row.sessionId === session.sessionId)) return yield* input("restart refused: that session is already bound to another row");
    old = { ...old, ...session };
    matches = panes.filter(pane => paneProvesSession(pane, old));
    if (matches.length !== 1 || matches[0]?.terminal_id !== candidate.terminal_id) return yield* input("restart refused: the supplied session does not have one proven live pane");
    yield* markPrivate(project, recorded, session.sessionId);
  }
  if (old.state !== "closed" && old.pane) {
    const bound = panes.find(pane => pane.pane_id === old.pane?.paneId && pane.terminal_id === old.pane.terminalId);
    if (bound && !matches.includes(bound) && (yield* scopeProvesRestart(project, old, bound))) { matches.push(bound); scopedPane = bound; }
  }
  const self = old.sessionId === env.sessionId;
  const pane = matches.length === 1 ? matches[0] : matches.find(pane => pane.pane_id === old.pane?.paneId && pane.terminal_id === old.pane?.terminalId);
  const scoped = pane !== undefined && pane === scopedPane;
  if (self && matches.length > 1 && env.paneId !== pane?.pane_id) return yield* input("duplicate session: this unbound pane must /fork before restarting the row");
  if (!pane) return yield* input(matches.length > 1 ? "restart refused: no unique live pane proves the catalog session; duplicate sessions must /fork" : old.state === "closed"
    ? "restart refused: no live pane proves the closed row's recorded session; supply pane and session to restart the live Pi, adopt it first, or restore the saved session if no Pi is live"
    : "restart refused: no live pane or worker scope proves the catalog session; inspect the row's pane and session before retrying");
  const holder = adoptionHolder(project, old, pane);
  if (holder) return yield* input(`restart refused: pane ${pane.pane_id} is bound to ${holder.name}`);
  const sleeping = overrides.sleepMinutes !== undefined;
  if (sleeping) {
    if (matches.length !== 1) return yield* input("sleep refused: desk has duplicate live panes");
    if (old.machine !== "local") return yield* input("sleep must run against the desk's local catalog on its own host");
    if (!self && !old.pane?.openedByMuster) return yield* input("sleep needs a Muster-opened pane for an owner-side restart");
    yield* requireSleepEligible(project, old, pane, overrides.env?.HOME);
    const unproven = yield* armDeskWake(wakeName(project, old), old.cwd);
    if (unproven) return yield* input(`sleep refused: ${unproven}; the desk stays awake`);
  }
  const oldPane = adoptionBinding(old, pane);
  // Prefer the live Herdr path; the scope proof instead ties the Pi to the recorded row and journal.
  const liveSessionFile = scoped ? old.sessionFile : pane.agent_session!.value;
  if (!liveSessionFile) return yield* input("restart needs a proven source session file");
  old = { ...old, sessionFile: liveSessionFile };
  const state = yield* stepAgent(old.name, old.state, { type: old.state === "closed" ? "REBIND" : "RESTARTED" });
  const remote = old.machine !== "local";
  const machine = remote ? yield* machineConfig(old.machine) : null;
  const wrap = machine ? wrapForName(machine.wrap, old.name) : yield* localWorkerWrap(old);
  // This runs on the row's machine, so a remote must reads its own HOME: where the replacement Pi writes its session.
  const remoteHome = machine ? machine.env.HOME ?? (yield* must("sh", ["-c", 'printf %s "$HOME"'], { cwd: old.cwd, timeoutMs: 10_000 })).trim() : null;
  if (remoteHome !== null && !isAbsolute(remoteHome)) return yield* input(`machine ${old.machine}: remote HOME is not absolute`);
  const launchProject = machine ? { ...project, musterExtension: machine.musterExtension, deskExtension: project.deskExtension ? mapPath(project.deskExtension, machine) : null } : project;
  // Tin-Tin, 2026-10-20: restart took extensions and env and dropped them without a word. Both join the row's own.
  // The role policy is read again, so clearing it and restarting rolls a Lean Loadout back.
  const requested: LaunchProfile = yield* roleLaunchProfile({ ...old.profile,
    ...(overrides.extensions !== undefined ? { extensions: mergedExtensions(old.profile.extensions, overrides.extensions) } : {}),
    ...(overrides.env !== undefined ? { env: { ...old.profile.env, ...overrides.env } } : {}),
    // Switchboard, 2026-10-26: the AIH desk restarted with compactAt 400000 and kept 120000. Fork-restart dropped it.
    ...(overrides.compactAt !== undefined ? { compactAt: overrides.compactAt } : {}),
    // Poppins, 2026-10-27: the lean desk restarted with noSkills true and kept its full skills section.
    ...(overrides.noSkills !== undefined ? { noSkills: overrides.noSkills } : {}) }, project, old.role, old.lane, machine ? path => mapWorkerPath(path, machine) : undefined);
  const selected = yield* sessionRestore(requested, old.sessionFile, project, old.role, (yield* loadRoster).roster, {
    ...(overrides.model !== undefined ? { model: overrides.model } : {}), ...(overrides.thinking !== undefined ? { thinking: overrides.thinking } : {}) }, remote);
  if (!remote) {
    const profile = extensionsFor(project, { ...old, profile: selected.profile });
    const argv = buildArgv({ kind: "fork", sessionId: old.sessionId, sessionFile: null, parentSessionFile: liveSessionFile, profile, musterExtension: project.musterExtension });
    yield* requireLocalArgvPaths(project, old, profile, argv);
  }
  const notes = [...selected.notes];
  if (scoped) notes.push(`restart source proven by worker scope and pane binding: ${pane.pane_id}/${pane.terminal_id}`);
  const deskRefusal = deskModelRefusal(old.role, selected.profile.model, modelAliases((yield* loadRoster).roster), { project: project.slug, row: old.name });
  if (deskRefusal) return yield* input(deskRefusal);
  const modelNote = yield* checkRunnableModel(selected.profile.model, old.cwd, { tokens: selected.live.contextTokens }, { ...selected.profile.policy?.env, ...selected.profile.env });
  if (modelNote) notes.push(modelNote);
  if (machine && old.clone) {
    const source = mapPath(old.clone.source, machine);
    yield* git(old.cwd, "remote", "set-url", "source", source).pipe(Effect.catch(() => git(old.cwd, "remote", "add", "source", source)));
    const origin = (yield* git(old.cwd, "remote", "get-url", "origin").pipe(Effect.orElseSucceed(() => ""))).trim();
    if (!origin) yield* git(old.cwd, "remote", "add", "origin", source);
    else if (origin === source) {
      // Heal only the old mapped-path overwrite, never a worker's deliberate origin.
      const upstream = (yield* git(source, "remote", "get-url", "origin").pipe(Effect.orElseSucceed(() => ""))).trim();
      if (/^[a-z][a-z\d+.-]*:\/\//i.test(upstream) || /^(?:[^/\s:]+@)?[^/\s:]+:.+/.test(upstream))
        yield* git(old.cwd, "remote", "set-url", "origin", upstream);
    }
    yield* must("git", ["fetch", "--no-tags", "--", source, "HEAD"], { cwd: old.cwd, timeoutMs: 30_000 });
    notes.push(`machine ${old.machine}: restart fetched its base objects from mapped source ${source}`);
  }
  // Name the code the replacement will run: the checkout it loads, not necessarily this owner's.
  const loadsFrom = machine?.musterExtension ?? project.musterExtension ?? env.musterRoot;
  const sha = (yield* git(loadsFrom, "rev-parse", "HEAD").pipe(Effect.catch(() => git(env.musterRoot, "rev-parse", "HEAD")))).trim();
  if (loadsFrom !== (machine?.musterExtension ?? env.musterRoot)) notes.push(`the replacement loads pi-muster from ${loadsFrom} at ${sha.slice(0, 7)}, not this owner's checkout`);
  let row: AgentRow = { ...old, ...(overrides.sleepMinutes !== undefined ? { sleep: { minutes: overrides.sleepMinutes, since: iso(env), by: env.sessionId } } : {}), profile: selected.profile, sessionId: `${mintSessionId(old.name, env.now())}-${randomUUID().slice(0, 8)}`, sessionFile: null, parentSessionFile: old.sessionFile, pane: null };
  if (row.owner === old.sessionId) row = { ...row, owner: row.sessionId };
  if (takenFrom !== undefined) {
    // fleet desk, 2026-11-07: moving the owner here leaked 24 rows to the wave runner in the 11-04 CVE wave, and every
    // later restart of the runner carried them, so the real owners' silence checks stopped covering them (one sat idle
    // 92 h). A takeover authorizes this restart only; the owner stays. project_status takeover moves ownership for good.
    const detail = `${env.sessionId} restarted it for ${takenFrom}${old.ownerName ? ` (${old.ownerName})` : ""}: ${overrides.takeover!.reason}`;
    row = { ...row, events: [...(old.events ?? []), { type: "TAKEOVER", at: iso(env), detail }] };
  }
  const profile = extensionsFor(launchProject, row);
  const watchToolNote = slimWatchNote(row.profile);
  if (watchToolNote) notes.push(watchToolNote);
  // provisional → proven → rebound → activated. Failed provisional forks never
  // acquire the identity lease. Network work is submitted only after activation.
  const environment: Record<string, string> = { ...agentEnv(project, row), ...(machine?.env ?? {}), ...(machine ? { MUSTER_MACHINE: old.machine, MUSTER_PROJECT_SLUG: project.slug, ...remoteCommsEnvironment(project, machine), MUSTER_REMOTE_ROW: JSON.stringify(row) } : wrap.length ? localScopeEnv(project, row) : {}) };
  if (sleeping) {
    const refusal = deskWakeConfigRefusal(row, env);
    if (refusal) return yield* input(sleepWakeRefusal(refusal));
  }
  // Ernestine, 2026-10-17: since rat-king 0b233bf a fork answering to its parent's name is renamed, and drovr's restarted
  // desk came up as drovr/drovr-desk-2-drovr-desk. A restart is a successor, not a sibling: pi-ratking (3b5dbc9) lets
  // RATKING_NAME stand when RATKING_SUCCEEDS names the parent session. Restart only; a fork or side desk never sets it.
  environment.RATKING_SUCCEEDS = old.sessionId;
  // flowing-pi, 2026-11-06: pi-until hands a restarted row's watches only to the session whose id matches, so child
  // Pis that inherit this environment (subagents, /resume) cannot claim them. The exact --session-id passed below.
  environment.PI_UNTIL_SUCCESSOR_ID = row.sessionId;
  const bin = join(machine?.musterExtension ?? env.musterRoot, "bin");
  if (machine || environment.PATH !== undefined) environment.PATH = [bin, environment.PATH ?? (yield* must("printenv", ["PATH"], { cwd: old.cwd })).trim()].join(":");
  const launchDir = remote ? (yield* git(old.cwd, "rev-parse", "--path-format=absolute", "--git-path", "muster-launch")).trim() : join(env.home, ".pi/agent");
  const syncDirectoryScript = `
function syncDirectory(path, allowForeign = false) {
  let fd;
  try { fd = fs.openSync(path, 'r'); }
  catch (error) {
    // An owned parent may contain an entry we just created, so it must sync.
    if (allowForeign && (error.code === 'EACCES' || error.code === 'EPERM') && fs.statSync(path).uid !== process.getuid()) return;
    throw error;
  }
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
`;
  // A previous attempt may have created the whole chain without syncing it.
  // Existing directories therefore need the same syncs as newly created ones.
  yield* must("node", ["-e", `
const fs = require('node:fs');
const { dirname, resolve } = require('node:path');
${syncDirectoryScript}
try {
  const dir = resolve(process.argv[1]);
  fs.mkdirSync(dir, { recursive: true });
  for (let current = dir;; current = dirname(current)) {
    syncDirectory(current, current !== dir);
    if (dirname(current) === current) break;
  }
} catch (error) {
  console.error('restart launch directory:', error.message);
  process.exitCode = 1;
}
`, launchDir], { cwd: old.cwd });
  // Never a .jsonl in the Pi agent root: Pi's startup migration moves those into sessions/,
  // so the replacement's own startup moved its --fork source away and it exited (2026-10-07).
  // A distilled child's stubs resolve back into this snapshot. It is an archive, not disposable scratch:
  // never prune it while any distilled descendant references it (until an immutable archive owns those bytes).
  const snapshotDir = remote ? launchDir : join(env.home, ".local/state/muster/restart-snapshots");
  if (!remote) yield* must("mkdir", ["-p", snapshotDir], { cwd: old.cwd });
  const snapshot = join(snapshotDir, `restart-${row.sessionId}.jsonl`);
  const snapshotScript = `import {snapshotRestartSession} from ${JSON.stringify(`${machine?.musterExtension ?? env.musterRoot}/src/restart-snapshot.ts`)}; snapshotRestartSession(process.argv[1], process.argv[2], process.argv[3] || undefined);`;
  // Use the executing checkout's helper locally (the install root can be older).
  // The fork starts at the thinking level it launches with; the snapshot records it (Pi would not).
  if (remote) yield* must("node", ["--input-type=module", "-e", snapshotScript, old.sessionFile!, snapshot, profile.thinking ?? ""], { cwd: old.cwd });
  else yield* Effect.try({ try: () => snapshotRestartSession(old.sessionFile!, snapshot, profile.thinking ?? undefined), catch: error => new InputError({ message: `restart snapshot: ${String(error)}` }) });
  const fleet = fleetDistill(env.home);
  if (fleet.note) notes.push(fleet.note);
  const distilled = sleeping ? { parentSessionFile: snapshot, extensions: [] as string[], note: undefined, detail: undefined } : yield* restartDistill({ policy: effectiveDistill(project.policy, fleet.policy), role: old.role, remote, self,
    paneId: pane.pane_id, sessionFile: old.sessionFile!, snapshot,
    childOut: join(snapshotDir, `distilled-${row.sessionId}.jsonl`), cwd: old.cwd });
  const forkSource = distilled.parentSessionFile;
  if (distilled.note) notes.push(distilled.note);
  // A distilled child's stubs resolve through the distiller's session_ref, so its successor and every later restart load it.
  const forkProfile = withDistillExtensions(profile, distilled.extensions);
  row = { ...row, profile: withDistillExtensions(row.profile, distilled.extensions) };
  // pi-until hands the parent's watches to the session named by PI_UNTIL_SUCCESSOR_ID when the old Pi quits (Zug,
  // 2026-12-06: all six of switchboard/ea's resumed, and a "re-arm" notice doubled every one). Name them so the
  // successor can check until list, and re-arm only what neither runs nor waits there.
  const watchLines = remote
    ? yield* must("node", ["-e", UNTIL_LINES_SCRIPT, forkSource], { cwd: old.cwd, timeoutMs: 10_000 }).pipe(Effect.catch(() => Effect.succeed("")))
    : yield* Effect.sync(() => [untilJournalText(forkSource), untilFinishedLines(readOrEmpty(untilTelemetryPath(env.home)))].join("\n"));
  const watches = openUntilWatches(watchLines);
  if (watches.length) notes.push(`pi-until watches hand off to the successor when the old Pi quits; the successor checks until list and re-arms only ids it neither runs nor shows as handoff-pending: ${watches.join("; ")}`);
  const prompt = sleeping ? "Muster restarted this desk in sleep mode. Acknowledge in one line and wait for Rat King mail. Do not start watches or launch work just to acknowledge this restart." : `You continue ${old.name} after a restart onto ${sha}. Re-read your brief${old.brief ? ` at ${old.brief}` : " (none recorded)"} and owner inbox before continuing. Do not mutate the catalog or launch work until your row points at your new session; the old owner is committing the handover.${watches.length ? ` Your parent session's pi-until watches hand off to this session when the old Pi quits. Run until action=list first, and do not re-arm any id it shows as active or handoff-pending; re-arm only those still needed that it shows neither way: ${watches.join("; ")}.` : ""}`;
  const inherited = yield* inheritedStartEntries(forkSource);
  const gate = join(launchDir, `restart-${row.sessionId}.ready`);
  environment.MUSTER_RESTART_GATE = gate;
  const argv = buildArgv({ kind: "fork", sessionId: row.sessionId, sessionFile: null, parentSessionFile: forkSource, profile: forkProfile, musterExtension: launchProject.musterExtension, prompt });
  if (!remote && distilled.extensions?.length) yield* requireLocalArgvPaths(project, row, forkProfile, argv);
  const receipt = randomUUID();
  const spawnEnv = row.sleep ? { ...environment, [DRAIN_ENV]: String(row.sleep.minutes) } : environment;
  // A desk replacement is also a split in its own tab, never a fresh desk tab.
  // The root binding transfers with the row so closing the old root cannot strand the lane.
  let phase: "provisional" | "rebound" = "provisional";
  return yield* Effect.acquireUseRelease(
    paneSplit(pane.pane_id, "right", old.cwd),
    fresh => Effect.gen(function* () {
      const binding: PaneBinding = { paneId: fresh.pane_id, terminalId: fresh.terminal_id, tabId: fresh.tab_id, openedByMuster: true };
      if (machine) spawnEnv.MUSTER_REMOTE_ROW = JSON.stringify({ ...row, pane: binding });
      else if (wrap.length) Object.assign(spawnEnv, localScopeEnv(project, { ...row, pane: binding }));
      // MUSTER_START marks this start's Pi for remoteStartProbe; launcher only, never the row's restore env.
      const log = remote ? undefined : yield* writeLaunchFile(launchDir, "", "stderr.log", receipt);
      const script = yield* writeLaunchFile(launchDir, `#!/bin/sh\nset -e\n${shellPrelude(old.cwd, { ...spawnEnv, MUSTER_START: receipt }, environment.PATH === undefined ? bin : undefined)}${piReceiptSuffix(receipt)}\nexec ${[...wrap, "pi", ...argv].map(shellQuote).join(" ")}${log ? ` 2> ${shellQuote(log.path)}` : ""}`, "launch.sh", receipt);
      yield* guardLaunchShell(binding.paneId, sleeping ? binding.terminalId : undefined);
      // fleet desk, 2026-11-30: on pennywise Herdr registered replacements late and the fork's history hid Pi's start line,
      // so restart closed live replacements at 11 s. A remote row reads its start evidence on its own machine.
      const started = remote ? yield* remoteStartProbe({ dirs: [sessionDirFor(row.cwd, remoteHome!), dirname(liveSessionFile)], sessionId: row.sessionId, nonce: receipt }) : null;
      const launchCommand = `exec sh ${shellQuote(script.path)}`;
      yield* paneRun(binding.paneId, launchCommand);
      const wait = yield* waitForSession(binding.paneId, null, remote ? undefined : () => findSessionFile(row.cwd, row.sessionId, env.home), launchCommand, started?.probe, started?.load, log?.path);
      if (wait.state !== "ready") {
        const detail = log ? yield* launchFailureTail(log.path, "/", wait.tail, row.profile.env, "local") : null;
        return yield* input(`restart failed before rebind: discovery timeout: replacement session ${wait.state}; old agent untouched; inspect the replacement launch before retrying${detail ? `\n${detail.source} tail (UNTRUSTED):\n${detail.tail}` : ""}`);
      }
      const id = sessionIdFromFile(wait.sessionFile);
      if (!id || id === old.sessionId || wait.sessionFile === old.sessionFile) return yield* input("restart failed before rebind: wrong boundary: replacement did not prove a new session; old agent untouched");
      let proof: Proof = yield* proveStartedPrompt(wait.sessionFile, prompt, inherited, prompt, false, true, paneWorking(binding.paneId));
      if (!sleeping && proof.state === "unproven" && proof.failureKind === "missing_prompt") {
        // Pi catches and drops an argv prompt if a session_start hook already
        // opened a turn. Retry only a genuinely absent user, then recheck the
        // ORIGINAL boundary so a real intervening reply still refuses.
        // Herdr prompt readiness requires a name. Do not claim the old name
        // while it is still alive; this provisional name belongs only to the fork.
        yield* agentRename(binding.paneId, `restart-${randomUUID().slice(0, 8)}`);
        const submitted = yield* promptWithProof(binding.paneId, prompt);
        proof = submitted.state === "proven" ? yield* proveStartedPrompt(wait.sessionFile, prompt, inherited, prompt, false, true, paneWorking(binding.paneId)) : submitted;
        if (proof.state === "proven" && submitted.state === "proven") proof = { ...proof, via: submitted.via };
        notes.push("startup omitted the argv continuation; submitted it once after readiness and rechecked the original fork boundary");
      }
      if (proof.state !== "proven") return yield* input(`restart failed before rebind: ${proof.detail}; old agent untouched`);
      const clamp = yield* thinkingClamp(wait.sessionFile, profile.thinking, Boolean(machine));
      if (clamp) notes.push(clamp);
      const loadout = yield* toolLoadoutCheck(wait.sessionFile, profile.policy?.tools, Boolean(machine));
      if (loadout.note) notes.push(loadout.note);
      if (loadout.failure) return yield* input(`restart failed before rebind: ${loadout.failure}; old agent untouched. Fix ${toolListSource(project, old)}, then restart again`);
      row = { ...row, state, sessionId: id, sessionFile: wait.sessionFile, pane: binding, restarts: old.restarts + 1, delivery: "proven", updatedAt: iso(env),
        events: [...(row.events ?? []), ...reboundEvents(recorded.sessionId, old.sessionId, iso(env), `restart of a closed row was given this session in pane ${oldPane.paneId}`),
          { type: "RESTARTED", at: iso(env), detail: `${old.sessionId} -> ${id} onto ${sha}${distilled.detail ? `; ${distilled.detail}` : ""}` },
          ...(sleeping ? [{ type: "SLEEP", at: iso(env), detail: `drain window ${row.sleep?.minutes} min; opted in by ${env.sessionId}` }] : [])],
        restore: { cwd: old.cwd, argv: [...(!machine && wrap.length ? [...wrap, "pi"] : []), ...buildArgv({ kind: "restore", sessionId: id, sessionFile: wait.sessionFile, parentSessionFile: null, profile, musterExtension: launchProject.musterExtension })], env: withoutSuccession({ ...environment, ...(!machine && wrap.length ? localScopeEnv(project, { ...row, sessionId: id, pane: binding }) : {}) }) } };
      const stillOld = yield* locatePane(oldPane);
      if (!stillOld || !(paneProvesSession(stillOld, old) || (scoped && (yield* scopeProvesRestart(project, old, stillOld))))) return yield* input("old Pi changed during restart; rebind refused");
      row = yield* mutate(dir, current => Effect.gen(function* () {
        const latest = yield* findRow(current, old.name);
        if (latest.sessionId !== recorded.sessionId || latest.sessionFile !== recorded.sessionFile || latest.owner !== old.owner || latest.state !== old.state || latest.machine !== recorded.machine || latest.cwd !== recorded.cwd || latest.pane?.terminalId !== recorded.pane?.terminalId) return yield* input("row changed during restart; old agent untouched, retry");
        if (!self || recorded.state === "closed") yield* requireOwner(latest, env.sessionId, takeover, project.slug, false);
        const sourceHolder = adoptionHolder(current, latest, stillOld);
        if (sourceHolder || current.agents.some(other => other.name !== old.name && other.state !== "closed" && (other.sessionId === old.sessionId || other.sessionId === recorded.sessionId))) return yield* input("restart source was bound to another row; rebind refused");
        if (sleeping) yield* requireSleepEligible(current, latest, stillOld, environment.HOME);
        yield* guardPaneBinding(current, latest, binding);
        const next = withRow(current, row);
        const agents = next.agents.map(other => other.owner === old.sessionId ? { ...other, owner: id, restore: other.restore ? { ...other.restore, env: { ...other.restore.env, MUSTER_OWNER: id } } : null, updatedAt: iso(env) } : other);
        const lanes = next.lanes.map(lane => old.machine === "local" && sharesPane(oldPane, lane.root) ? { ...lane, root: binding, tabId: binding.tabId, updatedAt: iso(env) } : lane);
        const moved = movePeonOwners({ ...next, agents, lanes }, recorded.sessionId, id, row.updatedAt);
        return [moved, yield* findRow(moved, row.name)] as const;
      })).pipe(Effect.catch(error => Effect.gen(function* () {
        // mutate can fail registering a project after its atomic catalog write.
        // In that case the replacement is already authoritative: never tear it down.
        const saved = yield* load(dir);
        const rebound = saved.agents.find(other => other.name === old.name && other.sessionId === id && other.pane?.terminalId === binding.terminalId);
        if (!rebound) return yield* error;
        notes.push(`catalog rebind committed; post-write bookkeeping failed: ${error.message}`);
        return rebound;
      })));
      phase = "rebound";
      // Activate on the successor's host as soon as the row is authoritative. An unrelated catalog or binding
      // failure must not leave the rebound Pi behind its gate. Never roll back the committed catalog here.
      const gateExit = { unpublished: 3, exists: 4, published: 5 };
      const activate = yield* must("node", ["-e", `
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { dirname } = require('node:path');
${syncDirectoryScript}
const [gate, id] = process.argv.slice(1);
let failureCode = ${gateExit.unpublished};
try {
  const temp = gate + '.' + randomUUID() + '.tmp';
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(id));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    // Publish only the complete file, and refuse to replace an existing gate.
    try { fs.linkSync(temp, gate); }
    catch (error) {
      if (error.code === 'EEXIST') failureCode = ${gateExit.exists};
      throw error;
    }
    failureCode = ${gateExit.published};
  } finally {
    fs.unlinkSync(temp);
  }
  syncDirectory(dirname(gate));
} catch (error) {
  console.error(error.code ?? '', error.message);
  process.exitCode = failureCode;
}
`, gate, id], { cwd: old.cwd }).pipe(Effect.result);
      if (activate._tag === "Failure") {
        const repair = activate.failure.code === gateExit.unpublished ? `write the session id as JSON to ${gate}`
          : activate.failure.code === gateExit.exists ? `a gate already exists at ${gate}; inspect its content and do not rewrite it`
          : activate.failure.code === gateExit.published ? `the gate is published at ${gate} but its durability is unconfirmed; inspect its content and do not rewrite it`
          : `gate publication is unconfirmed; inspect ${gate} and do not rewrite an existing gate`;
        const detail = `catalog rebound; consumer activation needs repair: ${activate.failure.message}; ${repair}`;
        notes.push(detail); proof = { state: "unproven", submission: "uncertain", detail };
      }
      // Under pi-ratking both Pis answer to one name and the old one holds its lease until it quits: a
      // continuation sent now would reach the old Pi. The argv continuation above is the proven brief.
      if (activate._tag === "Success") notes.push("ratking: no mailbox continuation; the replacement's reader takes the name when the old Pi quits");
      // Move other owned rows before releasing the old reader's lease, but never before activating the successor.
      notes.push(...yield* moveOwnedRows(dir, old.sessionId, id, "all", recorded.sessionId).pipe(Effect.catchCause(cause =>
        Effect.succeed([`owner handover needs repair: ${causeMessage(cause)}; run project_status takeover: true in affected projects`]))));
      if (!sleeping && takenFrom !== undefined) notes.push(yield* tellTakenOwner(project, old, takenFrom, overrides.takeover!.reason));
      if (proof.state !== "proven") {
        row = { ...row, delivery: "unproven" };
        yield* mutate(dir, current => Effect.gen(function* () {
          const latest = yield* findRow(current, old.name);
          if (latest.sessionId !== id) return [current, undefined] as const;
          return [withRow(current, { ...latest, delivery: "unproven" }), undefined] as const;
        })).pipe(Effect.catch(error => Effect.sync(() => { notes.push(`delivery catalog update needs repair: ${error.message}`); })));
      }
      if (self) notes.push(`Replacement proven and rebound. End this turn now; the old session must quit after agent_end, not reload or restart in place. An operator message that reaches this session from now on is carried verbatim to the replacement pane; do not answer it or ask for it again here.${oldPane.openedByMuster ? "" : ` ${adoptedSelfNote(oldPane)}`}`);
      else {
        // A resumed pane proves identity, not permission to type or close it.
        const idle = !sleeping || (yield* locatePane(oldPane).pipe(Effect.map(latest => !latest ||
          (paneProvesSession(latest, old) && ["idle", "done"].includes(latest.agent_status ?? "") &&
            (sessionMtimeMs(old.sessionFile!) ?? Infinity) < env.now().getTime() - MIN_DESK_IDLE_MS)), Effect.orElseSucceed(() => false)));
        notes.push(!idle ? `sleep handover: old pane ${oldPane.paneId}/${oldPane.terminalId} became active or uncertain; left it open, inspect before closing` : oldPane.openedByMuster
          ? yield* closeRestartShell(dir, oldPane, false, old.machine).pipe(Effect.catch(error => Effect.succeed(`old pane close failed: ${error.message}; close only ${oldPane.paneId}/${oldPane.terminalId}`)))
          : adoptedSelfNote(oldPane));
        // Bastion, 2026-12-12: two takeover restarts closed the old pane and pi-until never wrote its suspension, so the
        // successor waited on handoff-pending watches that could never arrive. Silent loss becomes a loud note.
        if (!remote && idle && oldPane.openedByMuster && watches.length) {
          let written = untilHandoffWritten(env.home, old.sessionId);
          for (let attempt = 0; !written && attempt < 10; attempt++) { yield* env.sleep(300); written = untilHandoffWritten(env.home, old.sessionId); }
          if (!written) notes.push(`⚠ pi-until handoff missing: the old Pi (${old.sessionId}) wrote no suspension after its pane closed, so its watches will never reach the successor, and until list there shows them handoff-pending until the deadline. Tell the successor to re-arm these now under new ids: ${watches.join("; ")}`);
        }
        notes.push(yield* renameRestart(binding, old.name));
        if (sleeping && takenFrom !== undefined) notes.push(yield* tellTakenOwner(project, old, takenFrom, overrides.takeover!.reason));
        if (sleeping) notes.push(yield* reRegisterDeskWake(project, row));
      }
      yield* paneRename(binding.paneId, row.profile.label).pipe(Effect.catch(() => Effect.void));
      if (proof.state === "proven") {
        yield* settlePriorLaunchFiles(dir, row, log ? { kind: "stderr", file: log, nonce: receipt, pane: binding, machine: row.machine } : undefined);
        notes.push(yield* settleLauncher(script, spawnEnv.HOME ?? remoteHome ?? env.home, receipt));
      }
      return { row, argv, readiness: proof.state === "proven" ? "proven" : "rebound; delivery unproven", proof, sessionIdMatched: argv.includes(id), notes, ...(self ? { endSession: { oldPane, replacementPane: binding, name: old.name } } : {}) };
    }),
    fresh => phase === "rebound" ? Effect.void : closeOwnedPane({ paneId: fresh.pane_id, terminalId: fresh.terminal_id, tabId: fresh.tab_id, openedByMuster: true }, dir, "failed restart replacement").pipe(Effect.catch(() => Effect.void)),
  );
}));

const launchJobPath = (home: string, id: string) => join(home, ".local/state/muster/launches", `${decodeLaunchJobId(id)}.json`);
export const readLaunchJob = (home: string, id: string): LaunchJob => {
  const job = decodeLaunchJob(JSON.parse(readFileSync(launchJobPath(home, id), "utf8")));
  if (job.id !== id || job.name !== job.request.name || job.request.action === "adopt" || job.request.action === "restart") throw new Error("launch sidecar identity or action mismatch");
  return job;
};
const writeLaunchJob = (home: string, job: LaunchJob) => Effect.try({
  try: () => {
    const path = launchJobPath(home, job.id);
    const decoded = decodeLaunchJob(job);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(decoded), { mode: 0o600 });
    renameSync(temporary, path);
  }, catch: error => new InputError({ message: `launch sidecar: ${String(error)}` }),
});
const readJob = (home: string, id: string) => Effect.try({ try: () => readLaunchJob(home, id), catch: error => new InputError({ message: `launch sidecar: ${String(error)}` }) });
const readLaunchJobs = (home: string): LaunchJob[] => {
  const dir = join(home, ".local/state/muster/launches");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(file => file.endsWith(".json")).map(file => readLaunchJob(home, file.slice(0, -5)));
};
const sleepWakeRefusal = (reason: string) => reason === "machine local is not wake-enabled"
  ? 'sleep refused: local wake is not enabled; set {"local":true} in ~/.config/muster/wake.json'
  : `sleep refused: ${reason}`;
/** The Rat King name the alarm watches for this row. */
const wakeName = (project: Project, row: AgentRow) => row.restore?.env.RATKING_NAME ?? rowRatkingName(project, row);
/** A live sleep-mode desk registers after its Pi is up: the alarm deregisters a desk whose lease came back after it lapsed. */
export const reRegisterDeskWake = (project: Project, row: AgentRow) => deskWake("sleep", wakeName(project, row), row.cwd).pipe(Effect.map(result => result.ok
  ? `desk wake registered for ${wakeName(project, row)}`
  : `⚠ desk wake registration failed for ${wakeName(project, row)}: ${result.error ?? "unknown"}; the board pass retries it`));
/** Board pass: keep each local sleep-mode desk registered, renewing a day before expiry. */
const renewDeskWake = (project: Project, row: AgentRow) => Effect.gen(function* () {
  const env = yield* MusterEnv;
  const probe = yield* deskWake("probe", wakeName(project, row), row.cwd);
  if (!needsRenewal(probe, env.now().getTime())) return null;
  return yield* reRegisterDeskWake(project, row);
});
const requireSleepEligible = (project: Project, row: AgentRow, pane: PaneInfo, launchHome?: string) => Effect.gen(function* () {
  const env = yield* MusterEnv;
  const refusal = deskWakeConfigRefusal(row, env) ?? (launchHome === undefined ? null : localWakeRefusal(env.home, env.wakeConfigHome, launchHome));
  if (refusal) return yield* input(sleepWakeRefusal(refusal));
  const now = env.now().getTime();
  const evidence = yield* Effect.try({ try: () => {
    if (!row.sessionFile || pane.agent_session?.value !== row.sessionFile) throw new Error("catalog session journal does not match the pane");
    const journal = sleepJournal(row.sessionFile, row.sessionId);
    let telemetry = "";
    try { telemetry = readFileSync(untilTelemetryPath(env.home, { ...process.env, ...row.profile.policy?.env, ...row.profile.env }), "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    return { journal, telemetry, jobs: readLaunchJobs(env.home), registry: readRegistry(env.home) };
  }, catch: () => input("sleep refused: could not read session journal, watch telemetry, launch jobs or project registry") });
  const catalogs = [project];
  for (const entry of evidence.registry.values()) if (entry.dir !== project.dir) catalogs.push(yield* load(entry.dir));
  const packets: string[] = [], launches: string[] = [];
  for (const catalog of catalogs) {
    const owned = new Set(catalog.agents.filter(other => other.owner === row.sessionId || (catalog.dir === project.dir && other.name === row.name)).map(other => other.name));
    for (const packet of catalog.packets) if ((packet.peon ? packet.peon.owner === row.sessionId : owned.has(packet.agent)) && !TERMINAL_PACKET_STATES.includes(packet.state)) packets.push(`${catalog.slug}/${packet.id}`);
    for (const other of catalog.agents) if (owned.has(other.name) && ["launching", "restoring"].includes(other.state)) launches.push(`${catalog.slug}/${other.name}`);
    for (const job of evidence.jobs) if (job.project === catalog.slug && (job.owner === row.sessionId || owned.has(job.name)) && ["queued", "running"].includes(job.state)) launches.push(`${catalog.slug}/${job.name} (${job.id})`);
  }
  const fresh = yield* paneGet(pane.pane_id);
  const reasons = sleepRefusals({
    desk: row.role === "desk",
    open: project.state !== "archived" && project.lanes.some(lane => lane.slug === row.lane && lane.state === "open") && ["running", "silent", "nudged", "restarted"].includes(row.state),
    idleMs: now - evidence.journal.mtimeMs,
    paneStatus: fresh?.terminal_id === pane.terminal_id && paneProvesSession(fresh, row) ? fresh.agent_status ?? null : null,
    packets, launches, watches: [...openUntilWatches(`${evidence.journal.until}\n${untilFinishedLines(evidence.telemetry)}`, now, true), ...evidence.journal.watches],
  });
  if (evidence.registry.get(project.slug)?.dir !== project.dir) reasons.push("project is not registered for wake on this host");
  if (reasons.length) return yield* input(`sleep refused: ${reasons.join("; ")}`);
  if (sessionMtimeMs(row.sessionFile!) !== evidence.journal.mtimeMs) return yield* input("sleep refused: session journal changed during eligibility check");
});

const sameSleepRow = (latest: AgentRow | undefined, snapshot: AgentRow) => latest !== undefined &&
  latest.state === snapshot.state && latest.owner === snapshot.owner && latest.machine === snapshot.machine && latest.role === snapshot.role &&
  latest.sessionId === snapshot.sessionId && latest.sessionFile === snapshot.sessionFile && latest.lane === snapshot.lane &&
  JSON.stringify(latest.pane) === JSON.stringify(snapshot.pane) && JSON.stringify(latest.sleep) === JSON.stringify(snapshot.sleep) &&
  latest.updatedAt === snapshot.updatedAt && !latest.retirePending;

const drainableDeskState = (row: AgentRow) => ["running", "silent", "nudged", "restarted", "restoring"].includes(row.state);

/** A gone pane alone is a crash, not proof of sleep. Keep the binding for the wake shell guard. */
const reconcileLocalDeskSleep = (dir: string, row: AgentRow, act: boolean, snapshot?: readonly PaneInfo[], drainedAt?: number) => Effect.gen(function* () {
  if (!row.sleep || row.machine !== "local" || row.role !== "desk" || !row.sessionFile || !drainableDeskState(row)) return row;
  const panes = snapshot ?? (yield* paneList());
  const bound = panes.find(pane => pane.terminal_id === row.pane?.terminalId);
  if (wakeSessionHolder(row, panes) || (bound && (hostsPi(bound) || suspectWakeShell(bound)))) return row;
  const journal = drainedAt === undefined ? readSleepDrain(row) : { kind: "read" as const, drainedAt };
  if (journal.kind !== "read") return yield* input("sleep journal unavailable; rechecking next pass");
  const drained = journal.drainedAt;
  const resumedAt = row.events?.filter(event => event.type === "WAKE_RESTORE" || event.type === "SLEEP" || event.type === "SLEEP_RESUMED" || event.type === "RESTARTED").at(-1)?.at ?? row.sleep.since;
  if (drained <= Date.parse(resumedAt)) return row;
  const env = yield* MusterEnv;
  const asleep: AgentRow = { ...row, state: yield* stepAgent(row.name, row.state, { type: "DRAINED" }), updatedAt: iso(env) };
  if (!act) return asleep;
  const saved = yield* mutate(dir, current => Effect.gen(function* () {
    const latest = yield* findRow(current, row.name);
    if (!sameSleepRow(latest, row)) return yield* input("desk changed during sleep reconciliation; recheck next pass");
    return [withRow(current, asleep), asleep] as const;
  }));
  yield* settlePriorLaunchFiles(dir, saved);
  return saved;
});

/** Record manual resumption without directing any input to its pane. */
const resumedByLease = "live Rat King lease; waiting for Herdr session evidence";
const reconcileResumedDesk = (project: Project, row: AgentRow, panes: readonly PaneInfo[], act: boolean) => Effect.gen(function* () {
  if (row.machine !== "local" || !row.sleep || (row.state !== "asleep" && !drainableDeskState(row))) return null;
  const exact = wakeSessionHolder(row, panes);
  const bound = panes.find(pane => pane.terminal_id === row.pane?.terminalId);
  // An explicitly different session on the old terminal is not this desk resuming.
  const pane = exact ?? (bound?.agent_session ? undefined : boundWakePi(bound));
  const lease = pane ? false : yield* liveWakeLease(project, row, null).pipe(Effect.orElseSucceed(() => null));
  if (row.state !== "asleep") return !pane && lease === true ? { row, action: resumedByLease } : null;
  if (!pane && lease !== true) return { row, action: null };
  const action = pane ? `sleep ended: live Pi in ${pane.pane_id}` : resumedByLease;
  const env = yield* MusterEnv;
  const state = yield* stepAgent(row.name, row.state, { type: "ADOPT" });
  const { wakeBlock: _block, journalReadFailures: _failures, ...sleep } = row.sleep;
  const next: AgentRow = { ...row, sleep, state, updatedAt: iso(env),
    events: [...(row.events ?? []), { type: "SLEEP_RESUMED", at: iso(env), detail: action }],
  };
  const resumed = act ? yield* mutate(project.dir, current => Effect.gen(function* () {
    const latest = yield* findRow(current, row.name);
    if (!sameSleepRow(latest, row)) return [current, latest] as const;
    const adopted = exact && !adoptionHolder(current, latest, exact) ? { ...next, pane: adoptionBinding(latest, exact) } : next;
    return [withRow(current, adopted), adopted] as const;
  })) : next;
  return { row: resumed, action };
});

const checkDeskSleepStatus = (project: Project, row: AgentRow, panes: readonly PaneInfo[], act: boolean) => Effect.gen(function* () {
  const resumed = yield* reconcileResumedDesk(project, row, panes, act);
  if (resumed && resumed.row.state !== "asleep") return { ...resumed, hold: true };
  if (!row.sleep || row.machine !== "local" || row.role !== "desk" || (row.state !== "asleep" && !drainableDeskState(row))) return { row, action: null, hold: false };
  const env = yield* MusterEnv;
  const save = (before: AgentRow, next: AgentRow) => act ? mutate(project.dir, current => Effect.gen(function* () {
    const latest = yield* findRow(current, before.name);
    if (!sameSleepRow(latest, before)) return [current, latest] as const;
    return [withRow(current, next), next] as const;
  })) : Effect.succeed(next);
  const bound = panes.find(pane => pane.terminal_id === row.pane?.terminalId);
  const live = wakeSessionHolder(row, panes) || (bound && (hostsPi(bound) || suspectWakeShell(bound)));
  const journal = live && row.state !== "asleep" ? null : readSleepDrain(row);
  const { journalReadFailures, wakeBlock, ...sleep } = row.sleep;
  const failures = journal?.kind === "unreadable" && !bound && row.state !== "asleep" ? (journalReadFailures ?? 0) + 1 : 0;
  if (!live && ((journal?.kind === "missing" && (!bound || row.state === "asleep")) || failures >= 3)) {
    const action = journal?.kind === "missing" ? "session journal is missing: interrupted" : "session journal unreadable for 3 owner passes: interrupted";
    const at = iso(env);
    const next = { ...withoutSleep(row), pane: null, state: yield* stepAgent(row.name, row.state, { type: "PANE_GONE" }), updatedAt: at,
      events: [...(row.events ?? []), { type: "PANE_GONE", at, detail: action }] };
    return { row: yield* save(row, next), action, hold: true };
  }
  const drained = journal?.kind === "read" ? yield* reconcileLocalDeskSleep(project.dir, row, act, panes, journal.drainedAt) : row;
  if (drained.state === "asleep") {
    const blocked = deskWakeRefusal(project, drained, env) ?? (journal?.kind === "unreadable" ? UNREADABLE_SLEEP_JOURNAL : journal?.kind === "missing" ? "session journal is missing" : null);
    const changed = blocked !== (wakeBlock ?? null);
    const action = changed && blocked ? `alarm: sleeping desk cannot be woken: ${blocked}` : null;
    if (!changed && !journalReadFailures) return { row: drained, action, hold: true };
    const at = iso(env);
    const next = { ...drained, sleep: { ...sleep, ...(blocked ? { wakeBlock: blocked } : {}) }, updatedAt: at,
      ...(changed && (blocked || wakeBlock) ? { events: [...(drained.events ?? []), { type: blocked ? "SLEEP_WAKE_BLOCKED" : "SLEEP_WAKE_AVAILABLE", at, detail: blocked ?? "local wake available again" }] } : {}) };
    return { row: yield* save(drained, next), action, hold: true };
  }
  const updated = failures !== (journalReadFailures ?? 0) ? yield* save(drained, { ...drained, sleep: { ...sleep, ...(failures ? { journalReadFailures: failures } : {}) }, updatedAt: iso(env) }) : drained;
  return { row: updated, action: journal && journal.kind !== "read" ? "sleep journal unavailable; rechecking next pass" : null, hold: journal !== null && journal.kind !== "read" };
});

const LOCAL_WAKE_NOTE = "headless wake (local receipt): ";
/** A day of launch results whose mail did not go out, for the owner that launched them. */
export const undeliveredLaunchNotes = (jobs: readonly LaunchJob[], project: string, owner: string, now: number) =>
  jobs.filter(job => job.project === project && job.owner === owner && job.outcome && job.undelivered && now - Date.parse(job.startedAt) < 86_400_000)
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
    .map(job => job.undelivered!.startsWith(LOCAL_WAKE_NOTE)
      ? `${job.name} ${job.undelivered}; read ${job.log}`
      : `launch ${job.name} ${job.outcome === "blocked" ? "failed" : "finished"}, but its result mail did not go out (${job.undelivered!.replace(/[\r\n]+/g, " ").slice(0, 160)}); read ${job.log}`);
const findLaunchJob = (jobs: readonly LaunchJob[], project: string, row: AgentRow): LaunchJob | undefined => {
  const latest = jobs.filter(job => job.project === project && job.name === row.name && job.sessionId === row.sessionId).sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
  return latest?.outcome ? undefined : latest;
};

const waitForLaunchExit = (child: ChildProcess, startupWindowMs: number) => Effect.callback<string | null>(resume => {
  const describeExit = (code: number | null, signal: NodeJS.Signals | null) => signal ? `signal ${signal}` : `exit code ${code}`;
  // Node records the exit before emitting it. The pid may have been saved after that event.
  if (child.exitCode != null || child.signalCode != null) return resume(Effect.succeed(describeExit(child.exitCode, child.signalCode)));
  const exited = (code: number | null, signal: NodeJS.Signals | null) => {
    clearTimeout(timer);
    resume(Effect.succeed(describeExit(code, signal)));
  };
  const timer = setTimeout(() => {
    child.off("exit", exited);
    resume(Effect.succeed(null));
  }, startupWindowMs);
  child.once("exit", exited);
}).pipe(Effect.ensuring(Effect.sync(() => child.unref())));

const earlyLaunchFailure = (job: LaunchJob, exit: string) => Effect.gen(function* () {
  const tail = yield* Effect.try(() => {
    // Read a bounded suffix: a runaway helper can write a lot even in the startup window.
    const fd = openSync(job.log, "r");
    try {
      const size = fstatSync(fd).size;
      const buffer = Buffer.alloc(Math.min(size, 16_384));
      const bytes = readSync(fd, buffer, 0, buffer.length, size - buffer.length);
      return stripVTControlCharacters(buffer.subarray(0, bytes).toString("utf8")).trimEnd().split("\n").slice(-20).join("\n") || "(empty log)";
    } finally { closeSync(fd); }
  }).pipe(Effect.orElseSucceed(() => "(log unavailable)"));
  const fix = /\buv_cwd\b/.test(tail)
    ? "The startup directory is gone; restart this session from an existing directory and retry agent_launch."
    : "Check the full log, fix the startup error, then retry agent_launch.";
  return yield* input(`launch ${job.name} (${job.id}) died during startup (${exit}) without an outcome. ${fix}\nLog: ${job.log}\nLog tail (UNTRUSTED):\n${tail}`);
});

/**
 * Why a new agent under this name could never send or get mail, or null. 2026-12-24: one worker's name was
 * retired in October with its key on another host, so the worker ran mute and its report never reached the owner.
 * Rat King not answering is no answer: the launch goes ahead.
 */
const muteNameRefusal = (project: Project, name: string, machine: string, retry: boolean): Effect.Effect<string | null, never, MusterEnv | Proc> => Effect.gen(function* () {
  const env = yield* MusterEnv;
  const local = yield* Proc;
  const bin = join(env.home, ".local/bin/ratking");
  if (!existsSync(bin)) return null;
  const said = (result: { readonly code: number | null; readonly stdout: string }) => result.code === 0 ? result.stdout : "";
  const mailName = rowRatkingName(project, { name });
  const next = `Nothing was launched. Pick a name ${project.slug} hasn't used, e.g. ${name.slice(0, 28)}-b.`;
  const status = standingStatus(yield* local.run(bin, ["standing", "--json", mailName], { cwd: env.home, timeoutMs: 15_000 }).pipe(Effect.map(said), Effect.orElseSucceed(() => "")), mailName);
  if (status === null || status === "notFound") return null;
  if (status === "retired") return `Rat King name ${mailName} was retired with an earlier agent, so a new one couldn't send or get mail. ${next}`;
  // The name exists. Only a host that holds its key can use it.
  const argv = ["whoami", "--as", mailName, "--json"];
  const held = yield* Effect.gen(function* () {
    if (machine === "local") return yield* local.run(bin, argv, { cwd: env.home, timeoutMs: 15_000 });
    return yield* sshProc(machine, yield* machineConfig(machine), local, env.home).run("sh", ["-c", 'exec "$HOME/.local/bin/ratking" "$@"', "ratking", ...argv], { cwd: "/", timeoutMs: 20_000 });
  }).pipe(Effect.map(result => keyHeld(said(result), mailName)), Effect.orElseSucceed(() => null));
  if (held === false) return `Rat King name ${mailName} belongs to an earlier agent and its key isn't on ${machine === "local" ? "this host" : machine}, so a new one couldn't send or get mail. ${next}`;
  // Owl, 2026-12-24: on the host that holds the key, a retired name can still stand as unknown, and no client command says
  // more. A row here means our own launch failed after minting the name; without one, it was an earlier agent's.
  return held && status === "unknown" && !retry ? `Rat King name ${mailName} belongs to an earlier agent and may be retired: Rat King can't say, and mail to a retired name fails. ${next}` : null;
});

/** A row whose agent was moved to another machine. Started here as well, one desk would do the same work twice (2027-01-01). */
const refuseMoved = (project: Project, name: string) => {
  const row = project.agents.find(agent => agent.name === name);
  return row?.movedTo === undefined ? Effect.void : input(`${project.slug}/${name} was moved to ${row.movedTo} and runs there; starting it here too would run one agent twice. Talk to it over Rat King, or move it back with the command that moved it`);
};

/** Admit and check helper startup only. Model and pane work stays in the background. */
export const agentLaunch = (dir: string, raw: AgentLaunchInput, { startupWindowMs = 3_000 } = {}) => Effect.gen(function* () {
  const params = yield* decodeWith(decodeAgentLaunchRequest, raw);
  if (params.sleepMinutes !== undefined && params.action !== "restart") return yield* input("sleepMinutes requires action: restart");
  // Also for a launch: an archived name is taken, and the answer names the restore.
  yield* recall(dir, { rows: [params.name, params.from] });
  yield* refuseMoved(yield* load(dir), params.name);
  if (params.action === "adopt" || params.action === "restart") {
    if (hasStandingMetadata(params)) return yield* input("risk and until require action: launch, fork, or restore");
    return yield* agentLaunchForeground(dir, params);
  }
  const env = yield* MusterEnv;
  const roster = (yield* loadRoster).roster;
  const id = randomUUID();
  const log = join(env.home, ".local/state/muster/launches", `${id}.log`);
  const modelNotes: string[] = [];
  let acquiredScopeLease: ScopeLease | undefined;
  if (workHostConfig() !== null && params.action === "launch") {
    const preProject = yield* load(dir).pipe(Effect.orElseSucceed(() => null));
    const preLane = preProject && params.lane ? preProject.lanes.find(candidate => candidate.slug === params.lane) : null;
    if (preProject && preLane && preLane.state === "open" && preLane.writeScope.length > 0) {
      const repoDir = preLane.repo ?? preProject.dir;
      const proc = yield* Proc;
      const origin = yield* proc.run("git", ["remote", "get-url", "origin"], { cwd: repoDir, timeoutMs: 3_000 }).pipe(
        Effect.orElseSucceed(() => ({ code: -1, stdout: "", stderr: "" })),
      );
      const scopeRepo = (origin.code === 0 ? githubRepo(origin.stdout) : null) ?? preProject.slug;
      const branch = params.clone ? `worker/${params.name.replace(/_/g, "-")}` : (preLane.base ?? "main");
      const leaseResult = yield* acquireWorkScope({
        repo: scopeRepo,
        branch,
        claimId: `muster:${preProject.slug}:${params.name}:${id}`,
        owner: `${preProject.slug}/${params.name}`,
        paths: preLane.writeScope,
      });
      if (leaseResult.kind === "conflict") return yield* input(leaseResult.message);
      if (leaseResult.kind === "acquired") acquiredScopeLease = leaseResult.lease;
      if (leaseResult.kind === "unavailable") modelNotes.push(leaseResult.note);
    }
  }
  // Asked before the catalog lock: it can take a network round trip. The reservation below still decides everything else.
  if (params.action !== "restore") {
    const project = yield* load(dir);
    const existing = project.agents.find(row => row.name === params.name);
    if (!existing || ["planned", "failed", "interrupted"].includes(existing.state)) {
      const previous = params.action === "fork" ? project.agents.find(row => row.name === params.from) ?? existing : existing;
      const placed = placeAgent(project.slug, project.policy, params.action, params.machine, previous?.machine, params.clone && params.action === "launch" ? yield* defaultCloneMachine : undefined);
      const refusal = "refusal" in placed ? null : yield* muteNameRefusal(project, params.name, placed.machine, existing !== undefined);
      if (refusal) {
        yield* releaseWorkScope(acquiredScopeLease);
        return yield* input(refusal);
      }
    }
  }
  const reserved = yield* mutate(dir, project => Effect.gen(function* () {
    yield* guardSideDesk(project, env.sessionId, "agent_launch");
    if (params.at !== undefined && params.action !== "fork") return yield* input("at is only valid with action fork");
    if (params.side && params.action !== "fork") return yield* input("side: true requires action: fork or adopt");
    let existing = project.agents.find(row => row.name === params.name);
    if (params.action === "restore" && existing) existing = yield* recoverRestoreOnMachine(existing, project.dir);
    if (params.action !== "restore" && existing) existing = yield* recoverRemovedClone(project, existing);
    const parent = params.action === "fork" ? yield* forkParent(project, params) : null;
    const previous = parent ?? existing;
    if (params.action === "launch" && params.machine !== undefined && existing && params.machine !== existing.machine) return yield* input(`explicit machine ${params.machine} differs from row ${existing.name}'s ${existing.machine}; cross-machine relaunch cannot reuse its cwd, clone or session. Choose a new row name on ${params.machine}; the old row is unchanged`);
    const placed = params.action === "adopt" ? { machine: params.machine ?? previous?.machine ?? "local" }
      : placeAgent(project.slug, project.policy, params.action, params.machine, previous?.machine, params.clone && params.action === "launch" ? yield* defaultCloneMachine : undefined);
    if ("refusal" in placed) return yield* input(placed.refusal);
    if (placed.note) modelNotes.push(placed.note);
    const machine = placed.machine;
    if (previous && params.action !== "launch" && machine !== previous.machine) return yield* input("fork and restore reuse the row's machine; cross-machine session transfer is not supported");
    if (machine !== "local") {
      yield* machineConfig(machine);
      if (params.side || params.pane) return yield* input("remote launch does not adopt supplied panes or side desks");
    } else yield* requireLocalProjectDir(project);
    const side = params.side ? yield* sideParent(project, params.from, env.sessionId) : null;
    if (params.action === "restore") {
      if (!existing) return yield* input(`no row ${params.name} to restore`);
      yield* stepAgent(params.name, existing.state, { type: "RESTORE" }).pipe(Effect.mapError(error => new InputError({ message: error.message })));
      if (!existing.sessionFile) return yield* input(`row ${params.name} has no session file to restore; use launch`);
    } else if (existing && !["planned", "failed"].includes(existing.state) && !(existing.state === "interrupted" && !existing.sessionFile)) {
      return yield* input(`row ${params.name} is ${existing.state}; restore it, or pick a new name`);
    }
    if (params.action !== "restore" && existing && incompleteClone(existing)) return yield* input(cloneCloseNote(existing));
    if (parent && !parent.sessionFile) return yield* input("fork needs a parent session file");
    const role = side ? "desk" : params.role ?? parent?.role ?? existing?.role;
    const lane = yield* findLane(project, side?.lane ?? params.lane ?? parent?.lane ?? existing?.lane ?? "");
    if (lane.state !== "open") return yield* input(`lane ${lane.slug} is ${lane.state}`);
    if (!role) return yield* input("a new agent needs role and lane");
    const standingRole = params.action === "restore" ? existing?.role : role;
    if (hasStandingMetadata(params) && !isRiskRole(standingRole)) return yield* input("risk and until are for hawk, boss, or judge rows");
    const standing = standingMetadata(standingRole, params, existing);
    const label = params.label ?? claimedLabel(env.home, project.slug, params.name, role) ?? parent?.profile.label ?? existing?.profile.label;
    if (!label) return yield* input("a new agent needs a label");
    const cwd = params.cwd ?? parent?.cwd ?? existing?.cwd ?? lane.repo ?? project.dir;
    yield* requireAbsolute("cwd", cwd);
    yield* guardDurable(project, "cwd", cwd);
    if (machine === "local" && !params.clone) yield* requireLocalCwd(cwd);
    if (!params.cwd && !parent?.cwd && !existing?.cwd && !params.clone) return yield* input("a new agent needs cwd or clone: true");
    // Clones come from the lane repo or, as in the launch path itself, the project dir.
    if (params.clone && !(lane.repo ?? project.dir)) return yield* input("clone: true needs a lane repo or project dir");
    if (params.hydrate && !params.clone) return yield* input("hydrate: true needs clone: true");
    const brief = params.brief ?? existing?.brief ?? null;
    // A restore sends no brief unless one is named, so a stored brief retired since launch must not block it
    // (tailscale/desk, 2026-12-18: its archived BRIEF.md refused the restore after its sleep wake failed).
    if (brief && (params.brief || (machine === "local" && params.action !== "restore"))) {
      yield* requireAbsolute("brief", brief);
      yield* guardDurable(project, "brief", brief);
      yield* readableBrief(brief);
    }
    for (const path of params.appendSystemPrompt ?? []) yield* guardDurable(project, "append-system-prompt", path);
    const choice = params.action === "restore" ? null : retroJudgeModel(roster, { kind: lane.kind, role, model: params.model });
    const model = params.model ?? choice?.model ?? parent?.profile.model ?? (params.action === "launch" && role === "worker" ? undefined : existing?.profile.model);
    const workerChoice = yield* launchDefaults({ home: env.home, now: env.now().getTime(), action: params.action, roster, policy: project.policy, role, model, slug: project.slug, workType: params.workType, critical: params.critical });
    const defaults = workerChoice.defaults;
    modelNotes.push(...workerChoice.notes);
    const resolved = yield* decodeWith(() => resolveModel(model ?? defaults.model, roster, project.slug, role), null);
    const profile = profileFor(role, { ...(parent?.profile ?? existing?.profile), label, model: resolved.model, thinking: params.thinking ?? resolved.thinking ?? defaults.thinking }, defaults);
    const priorState = existing?.state ?? "planned";
    const state = yield* stepAgent(params.name, priorState, { type: params.action === "restore" ? "QUEUE_RESTORE" : "LAUNCH" });
    const launchJob: LaunchJob = { id, project: project.slug, name: params.name, sessionId: existing?.sessionId ?? mintSessionId(params.name, env.now()), pid: null, log, startedAt: iso(env), state: "queued", priorState, owner: env.sessionId,
      // A stand-in parent is pinned to its session file, so the launch job forks the same journal.
      request: parent && !project.agents.includes(parent) && parent.sessionFile ? { ...params, from: parent.sessionFile } : params };
    // Switchboard, 2026-10-28: the reservation carried no ownerName, so a rowless owner's launch receipt had no name to mail.
    const reservedOwnerName = params.action === "restore" && existing ? (existing.ownerName ? { ownerName: existing.ownerName } : {}) : launchOwnerName(env.home, dir, env.sessionId, yield* liveSelfName);
    const reserved: AgentRow = { ...(existing ? restoreSleepMode(existing) : {}), ...reservedOwnerName, ...(acquiredScopeLease ? { scopeLease: acquiredScopeLease } : {}), machine, name: params.name, role, ...standing, side: side ? { parent: side.name } : null, lane: lane.slug,
      cwd: machine === "local" ? cwd : mapPath(cwd, yield* machineConfig(machine)), clone: existing?.clone ?? null, profile: params.action === "restore" && existing ? existing.profile : profile, sessionId: launchJob.sessionId,
      sessionFile: existing?.sessionFile ?? null, parentSessionFile: parent?.sessionFile ?? null, pane: existing?.pane ?? null,
      owner: params.action === "restore" && existing ? existing.owner : env.sessionId, brief, state, delivery: "none",
      restarts: existing?.restarts ?? 0, restore: existing?.restore ?? null, createdAt: existing?.createdAt ?? iso(env), updatedAt: iso(env) };
    yield* writeLaunchJob(env.home, launchJob);
    return [withRow(project, reserved), reserved] as const;
  })).pipe(
    Effect.tapError(() => releaseWorkScope(acquiredScopeLease).pipe(Effect.asVoid)),
    Effect.mapError(error => new InputError({ message: error.message })),
  );
  // Admission is durable before spawning. Hold the lock until the pid is saved;
  // the child claims that same lock before it reads the reserved job.
  const row = yield* mutate(dir, project => Effect.gen(function* () {
    const latest = yield* findRow(project, reserved.name);
    const job = yield* readJob(env.home, id);
    if (latest.sessionId !== job.sessionId || job.pid !== null || latest.state !== "launching") return yield* input("launch reservation changed before spawn");
    const { child, pid } = yield* Effect.callback<{ child: ChildProcess; pid: number }, InputError>(resume => {
      let fd: number | undefined;
      try {
        mkdirSync(dirname(log), { recursive: true, mode: 0o700 });
        fd = openSync(log, "a", 0o600);
        const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), join(env.musterRoot, "bin/muster-launch.ts"), dir, id], {
          cwd: launchHelperCwd(dir, env.home), detached: true, stdio: ["ignore", fd, fd],
          env: { ...process.env, HOME: env.home, MUSTER_MACHINE: "local", MUSTER_OWNER: env.sessionId, MUSTER_LAUNCH_PANE: env.paneId ?? "", MUSTER_WORKER_WORKTREE: env.workerWorktree },
        });
        child.once("error", error => resume(input(`launch spawn failed: ${error.message}`)));
        child.once("spawn", () => resume(child.pid ? Effect.succeed({ child, pid: child.pid }) : input("launch process has no pid")));
      } catch (error) { resume(input(`launch spawn failed: ${String(error)}`)); }
      finally { if (fd !== undefined) closeSync(fd); }
    });
    yield* writeLaunchJob(env.home, { ...job, pid }).pipe(Effect.tapError(() => Effect.sync(() => child.unref())));
    return [project, { row: latest, child }] as const;
  })).pipe(Effect.flatMap(({ row, child }) => Effect.gen(function* () {
    // Wait outside the catalog lock so the helper can claim and finish the job in this window.
    const exit = yield* waitForLaunchExit(child, startupWindowMs);
    if (exit !== null) {
      const job = yield* readJob(env.home, id);
      if (!job.outcome) return yield* earlyLaunchFailure(job, exit);
    }
    return row;
  })), Effect.tapError(error => mutate(dir, project => Effect.gen(function* () {
    const latest = yield* findRow(project, reserved.name);
    const job = yield* readJob(env.home, id);
    if (job.outcome || latest.sessionId !== job.sessionId || latest.state !== "launching") return [project, null] as const;
    const state = yield* stepAgent(latest.name, latest.state, { type: "LAUNCH_FAILED" });
    yield* releaseWorkScope(latest.scopeLease ?? acquiredScopeLease).pipe(Effect.asVoid);
    yield* writeLaunchJob(env.home, { ...job, state: yield* stepLaunchJob(id, job.state, { type: "FAIL" }), outcome: "blocked" });
    const { scopeLease: _droppedLease, ...withoutLease } = latest;
    return [withRow(project, { ...withoutLease, state, events: [...(latest.events ?? []), { type: "LAUNCH_FAILED", at: iso(env), detail: error.message }], updatedAt: iso(env) }), null] as const;
  }))), Effect.mapError(error => new InputError({ message: error.message })));
  return { row, job: yield* readJob(env.home, id), jobId: id, log, tab: (yield* load(dir)).lanes.find(lane => lane.slug === row.lane)?.tabId,
    argv: [] as string[], readiness: "not checked (background launch)", proof: null, sessionIdMatched: null,
    notes: [...modelNotes, "result arrives as Rat King mail from muster/launcher; its turns wake you through turn records (done, blocked, crashed), no herdr_watch needed"] };
}).pipe(Effect.uninterruptible);

export const launchResultText = (result: { row: AgentRow; argv: readonly string[]; readiness: string; proof: Proof | null; sessionIdMatched: boolean | null; notes: readonly string[] }) => [
  `${result.row.name} ${result.row.state} in pane ${result.row.pane?.paneId} (${result.row.pane?.openedByMuster ? "opened by Muster" : "caller's pane"}), readiness ${result.readiness}.`,
  `session ${result.row.sessionId}${result.sessionIdMatched === false ? " (differs from the minted id; Herdr's is recorded)" : ""}: ${result.row.sessionFile ?? "file not found yet"}`,
  ...(result.row.restore?.env.RATKING_NAME ? [`Rat King name: ${result.row.restore.env.RATKING_NAME} (send to this name; a row launched under another name has its own mailbox)`] : []),
  result.proof ? `delivery: ${result.proof.state}${result.proof.state === "unproven" ? ` — ${result.proof.detail}` : ` via ${result.proof.via}`}` : "no work prompt sent",
  ...(result.row.clone ? [`clone base: ${result.row.clone.base ? `${result.row.clone.base.ref} ${result.row.clone.base.sha}` : "unproven (old catalog)"}`] : []),
  ...[compactAlarm(result.row.profile.model, result.row.profile.compactAt), codemodeNote(result.row.profile.policy)].filter((note): note is string => note !== null),
  `argv: pi ${result.argv.join(" ")}`, ...result.notes,
].join("\n");

/** Routine launch prose an owner never acts on; the full text stays in the launch log (rats-nest, 2026-10-13). */
const ROUTINE_LAUNCH_NOTE = /^(?:machine \S+: FIFO launch lock|machine \S+: fleet capability ready|machine \S+: brief and \d+ mapped referenced file|Your scratch path is |Pi binary: |work type \S+: route |worker model: |base: )/;
/** The owner-queue form of a launch result: one 🐑 line, then what an owner needs to act. */
export const launchOwnerText = (result: { row: AgentRow; argv: readonly string[]; readiness: string; proof: Proof | null; sessionIdMatched: boolean | null; notes: readonly string[] }, log: string) => {
  const { row } = result;
  const model = row.profile.model ? `${row.profile.model.split("/").at(-1)}${row.profile.thinking ? ` ${row.profile.thinking}` : ""}` : null;
  const base = row.clone?.base ? `base ${row.clone.base.sha.slice(0, 7)}` : null;
  const notes = [...new Set(result.notes)].filter(note => !ROUTINE_LAUNCH_NOTE.test(note));
  return [
    ["🐑 launched", row.name, "·", [row.pane?.paneId ?? "no pane", row.machine !== "local" ? row.machine : null, model, base].filter(Boolean).join(" · ")].join(" "),
    `session ${row.sessionId}${result.sessionIdMatched === false ? " (Herdr's id, not the minted one)" : ""} · readiness ${result.readiness} · ${result.proof ? `delivery ${result.proof.state}${result.proof.state === "unproven" ? `: ${result.proof.detail}` : ` via ${result.proof.via}`}` : "no work prompt sent"}`,
    ...(row.restore?.env.RATKING_NAME ? [`mail: ${row.restore.env.RATKING_NAME}`] : []),
    ...[compactAlarm(row.profile.model, row.profile.compactAt), codemodeNote(row.profile.policy)].filter((note): note is string => note !== null),
    ...notes,
    `full launch receipt: ${log}`,
  ].join("\n");
};

export const runLaunchJob = (dir: string, id: string) => Effect.gen(function* () {
  const env = yield* MusterEnv;
  const row = yield* mutate(dir, project => Effect.gen(function* () {
    const job = yield* readJob(env.home, id);
    const row = project.agents.find(row => row.name === job.name && row.sessionId === job.sessionId);
    if (!row || job.project !== project.slug || job.outcome || job.pid !== process.pid || job.state !== "queued") return yield* input("launch job is stale, finished, or owned by another process");
    yield* writeLaunchJob(env.home, { ...job, state: yield* stepLaunchJob(id, job.state, { type: "RUN" }) });
    return [project, row] as const;
  }));
  const job = yield* readJob(env.home, id);
  const result = yield* agentLaunchForeground(dir, job.request, id).pipe(Effect.exit);
  const failed = result._tag === "Failure";
  let body: string;
  if (failed) {
    body = `Launch ${row.name} failed: ${String(Cause.squash(result.cause))}\nlog: ${job.log}`;
    console.error(body);
    const tail = yield* Effect.try({ try: () => readFileSync(job.log, "utf8").slice(-4000), catch: () => new InputError({ message: "log unavailable" }) }).pipe(Effect.orElseSucceed(() => "log unavailable"));
    body += `\nLog tail (UNTRUSTED):\n${tail}`;
  } else {
    // The full receipt (argv, input map, routine notes) goes to the launch log; the result mail gets the short form.
    yield* Effect.try({ try: () => appendFileSync(job.log, `\n${launchResultText(result.value)}\n`), catch: () => new InputError({ message: "log unavailable" }) }).pipe(Effect.ignore);
    body = launchOwnerText(result.value, job.log);
  }
  // Barnum and KITT, 2026-10-20: an error after the Pi is in the pane left a running worker recorded failed.
  // A row the launch already recorded failed (a model-proof refusal) keeps that verdict and title.
  const current = failed ? (yield* load(dir)).agents.find(agent => agent.name === row.name) : undefined;
  // An error raised before the launch command was typed never started a Pi, whatever Herdr shows in the pane.
  const started = failed && current?.state !== "failed" && !failedBeforeTyping(Cause.squash(result.cause)) ? (yield* rowHostsPi(current)) === true : false;
  const pending = !failed && result.value.row.state === "launching";
  const kind = failed ? "blocked" as const : "action" as const;
  const title = `Launch ${row.name} ${started ? "errored after its Pi started; adopt it" : failed ? "failed" : pending ? "started slowly; not proven yet" : "finished"}`;
  // One plain Rat King mail from muster/launcher. Only a mail that did not go out falls back to the direct JSONL append.
  // Tin-Tin, P5 audit 1 (2026-10-21): 237 of 239 local launch receipts went to owners with no row of their own (desks
  // started outside Muster), so the lookup found nothing and the receipt fell back silently. The worker row records
  // the owner's Rat King name at launch; use it.
  // The launch records ownerName on the row; read it from the catalog, not the reservation read before the launch ran.
  // Keep the reservation fallback: if the launch rebinds the session id, the catalog lookup misses (Tin-Tin, #59).
  const ownerRatking = launchOwnerRatkingName(job.owner, registeredCatalogs(env.home, dir))
    ?? (yield* load(dir)).agents.find(agent => agent.name === row.name && agent.sessionId === row.sessionId)?.ownerName ?? row.ownerName;
  const mail: LaunchMailResult = ownerRatking === undefined ? { sent: false, reason: "owner has no Rat King name: no open row runs its session and the row records no ownerName" }
    : yield* sendLaunchMail({ cli: ratkingCliPath(process.env, env.home), cwd: dir, to: ownerRatking, kind, title, body, lane: row.lane, log: job.log });
  yield* mutate(dir, current => Effect.gen(function* () {
    const latest = yield* findRow(current, row.name);
    const latestJob = yield* readJob(env.home, id);
    if (latestJob.outcome || latestJob.pid !== process.pid) return yield* input("launch job changed before report");
    const state = failed && !started && latest.state !== "failed" && latest.state !== "closed" ? yield* stepAgent(row.name, latest.state, { type: latest.state === "launching" || latest.state === "restoring" ? "LAUNCH_FAILED" : "FAIL" }) : latest.state;
    const next = { ...latest, state, updatedAt: iso(env),
      ...(failed ? { events: [...(latest.events ?? []), { type: "LAUNCH_FAILED", at: iso(env), detail: body }] } : {}) };
    // Slice 5 retired the JSONL owner queue: a result mail that did not go out is recorded on the job, and the owner's
    // next project_status shows it (Tin-Tin, scope 3mz4dyowy5lk4).
    yield* writeLaunchJob(env.home, { ...latestJob, sessionId: next.sessionId, state: yield* stepLaunchJob(id, latestJob.state, { type: failed ? "FAIL" : "SUCCEED" }), outcome: kind,
      ...(mail.sent ? {} : { undelivered: mail.reason ?? "not sent" }) });
    return [withRow(current, next), next] as const;
  }));
  return { kind, title, body };
});

/** Headless restore uses normal placement and launch, but has no caller overrides or role publication. */
export const restoreWakeRow = (project: Project, row: AgentRow, reason: string, minutes: number, onInput: (row: AgentRow) => void, chargeLocalAttempt?: Effect.Effect<void, WakeRestoreStop>) => Effect.gen(function* () {
  const request = { action: "restore" as const, name: row.name };
  const wake = { reason, minutes, onInput };
  if (row.machine !== "local") return yield* remoteLaunch(project.dir, project, request, row.machine, undefined, wake);
  const key = launchReservationKey(project.dir, row.name);
  const admission = withMachineLaunchLock("local", Effect.gen(function* () {
    if ((yield* liveLaunchReservations("local")).has(key)) return yield* new WakeRestoreStop({ result: "failed", message: "a launch already holds this row's reservation" });
    return yield* reserveLaunch("local", key);
  }));
  return yield* withMachineLaunchLock(restartLockName(project.slug, row.name),
    Effect.acquireUseRelease(admission, () => launchForeground(project.dir, request, undefined, { ...wake, localSnapshot: row, ...(chargeLocalAttempt ? { chargeLocalAttempt } : {}) }), release => release));
});

export const noticeWakeRestore = (project: Project, row: AgentRow, messageId: string | null, result: "failed" | "restored") => Effect.gen(function* () {
  const env = yield* MusterEnv;
  const text = wakeNoticeText(`${project.slug}/${row.name}`, messageId, result);
  const success = result === "restored";
  const request = { action: "restore" as const, name: row.name };
  const id = randomUUID();
  const log = join(env.home, ".local/state/muster/launches", `${id}.log`);
  const running = yield* stepLaunchJob(id, "queued", { type: "RUN" });
  const state = yield* stepLaunchJob(id, running, { type: success ? "SUCCEED" : "FAIL" });
  const job: LaunchJob = { id, project: project.slug, name: row.name, sessionId: row.sessionId,
    pid: process.pid, log, startedAt: iso(env), state, priorState: row.state, owner: row.owner, request,
    outcome: success ? "action" : "blocked", undelivered: `${LOCAL_WAKE_NOTE}${text}` };
  // Keep the wake on the existing local status feed; no new owner queue or Rat King write.
  yield* Effect.try({
    try: () => {
      mkdirSync(dirname(log), { recursive: true, mode: 0o700 });
      writeFileSync(log, `${text}\n`, { mode: 0o600, flag: "wx" });
    },
    catch: () => new InputError({ message: "wake launch log unavailable" }),
  }).pipe(Effect.andThen(writeLaunchJob(env.home, job)));
}).pipe(Effect.catchCause(() => Effect.sync(() => console.error("muster-restore: could not write owner wake notice"))));

/** A desk that launched, restarted, forked or was adopted becomes its project's Rat King role target. */
export const agentLaunchForeground = (dir: string, params: AgentLaunchInput, jobId?: string) => launchForeground(dir, params, jobId).pipe(
  Effect.flatMap(result => Effect.gen(function* () {
    const note = yield* publishProjectRole(yield* load(dir), result.row);
    return note ? { ...result, notes: [...result.notes, note] } : result;
  })));

const launchForeground = (dir: string, params: AgentLaunchInput, jobId?: string, wake?: WakeLaunch) =>
  Effect.gen(function* () {
    const env = yield* MusterEnv;
    if (params.at !== undefined && params.action !== "fork") return yield* input("at is only valid with action fork");
    const name = yield* decodeWith(decodeAgentName, params.name);
    let catalog = yield* load(dir);
    yield* refuseMoved(catalog, name);
    if (!jobId && (params.action === "launch" || params.action === "fork") && catalog.agents.some(row => row.name === name && incompleteClone(row))) {
      yield* guardSideDesk(catalog, env.sessionId, "agent_launch");
      catalog = yield* mutate(dir, current => Effect.gen(function* () {
        const latest = yield* findRow(current, name);
        const recovered = yield* recoverRemovedClone(current, latest);
        const next = recovered === latest ? current : withRow(current, recovered);
        return [next, next] as const;
      }));
    }
    const job = jobId ? yield* readJob(env.home, jobId) : undefined;
    const jobRow = job ? catalog.agents.find(row => row.name === name && row.sessionId === job.sessionId) : undefined;
    if (job && (!jobRow || jobRow.state === "closed" || job.outcome || job.project !== catalog.slug)) return yield* input("launch job is stale or already finished");
    const project = jobRow && job ? { ...catalog, agents: catalog.agents.map(row => row === jobRow ? { ...row, state: job.priorState } : row) } : catalog;
    if (params.sleepMinutes !== undefined && params.action !== "restart") return yield* input("sleepMinutes requires action: restart");
    if (params.action !== "restart") yield* guardSideDesk(project, env.sessionId, "agent_launch");
    if (params.takeover && params.action !== "restart") return yield* input("takeover applies to restart only; agent_close and packet_land take their own, and project_status takeover moves a whole project");
    const previous = project.agents.find(row => row.name === (params.action === "fork" ? params.from : params.name));
    if (params.action === "launch" && params.machine !== undefined && previous && params.machine !== previous.machine) return yield* input(`explicit machine ${params.machine} differs from row ${previous.name}'s ${previous.machine}; cross-machine relaunch cannot reuse its cwd, clone or session. Choose a new row name on ${params.machine}; the old row is unchanged`);
    const placed = params.action === "adopt" ? { machine: params.machine ?? previous?.machine ?? "local" }
      : placeAgent(project.slug, project.policy, params.action, params.machine, previous?.machine, params.clone && params.action === "launch" ? yield* defaultCloneMachine : undefined);
    if ("refusal" in placed) return yield* input(placed.refusal);
    const machine = placed.machine;
    if (previous && params.action !== "launch" && machine !== previous.machine) return yield* input("fork and restore reuse the row's machine; cross-machine session transfer is not supported");
    if (params.action === "restart") {
      // Harm: a profile argument restart cannot apply was dropped without a word, and the row ran on unchanged.
      const unsupported = (["skills", "slim", "appendSystemPrompt"] as const).filter(key => params[key] !== undefined);
      if (unsupported.length) return yield* input(`restart does not apply ${unsupported.join(", ")}; restart takes model, thinking, extensions, env, compactAt and noSkills. For prompt files, set policy.roles.<role>.appendSystemPrompt with project_update; restart re-reads it. For skills or slim, close the row and launch again`);
      const reason = params.reason?.trim();
      // Harm: a takeover without a why leaves the previous owner and the row history unable to say who moved it or why.
      if (params.takeover && !reason) return yield* input("restart with takeover needs a reason; it is recorded on the row and sent to the previous owner");
      const row = yield* findRow(project, name);
      if (params.sleepMinutes !== undefined && params.takeover && row.owner !== env.sessionId && process.env.MUSTER_SWITCHBOARD !== "1" && (yield* liveSelfName) !== "switchboard") return yield* input("sleep takeover is reserved for Switchboard");
      if (params.sleepMinutes !== undefined && machine !== "local") return yield* input("sleep must run against the desk's local catalog on its own host");
      const restart = restartByFork(dir, project, row, { model: params.model, thinking: params.thinking, extensions: params.extensions, env: params.env, compactAt: params.compactAt, noSkills: params.noSkills, sleepMinutes: params.sleepMinutes, pane: params.pane, session: params.session, ...(params.takeover ? { takeover: { reason: reason! } } : {}) });
      return machine === "local" ? yield* restart : yield* onRemote(machine, yield* machineConfig(machine), restart);
    }
    if (params.action === "adopt") {
      if (params.side) {
        if (machine !== "local") return yield* input("remote side-desk adoption is not supported");
        return yield* adoptSideDesk(dir, project, params);
      }
      if (!project.agents.some(row => row.name === name) && params.session !== undefined && params.pane) return yield* adoptRowless(dir, project, params);
      const row = yield* findRow(project, name);
      const closedVerdict: OwnerVerdict | undefined = row.state === "closed" && row.owner !== env.sessionId ? yield* closedOwnerVerdict(project, row).pipe(Effect.orElseSucceed(() => ({ dead: false, why: "the Rat King lookup failed" }))) : undefined;
      if (closedVerdict?.dead) {
        const reason = params.reason?.trim();
        if (!reason) return yield* input(`adopt of closed row ${row.name} (owner ${row.owner} is dead) needs a reason; it is recorded on the row`);
        // The owner moved hosts and is alive in a pane: bind that live session, not the stale recorded one. Every check runs before anything moves.
        const rebind = params.session !== undefined && params.pane ? yield* Effect.gen(function* () {
          const other = project.agents.find(agent => agent.name !== row.name && agent.state !== "closed" && agent.sessionId === params.session);
          if (other) return yield* input(`session ${params.session} is already row ${other.name}'s`);
          const pane = (yield* readoptionPanes(project, row)).find(pane => pane.pane_id === params.pane);
          if (!pane) return yield* input("adopt needs a pane in the project's workspace");
          const holder = adoptionHolder(project, row, pane);
          if (holder) return yield* input(`pane ${pane.pane_id} already bound to ${holder.name}`);
          const foreign = yield* adoptionSession(row, pane, params.session);
          if (!foreign) return yield* input(`adopt refused: pane ${pane.pane_id} is not a Pi whose live session is ${params.session}`);
          yield* guardForeignReader(project, row, foreign.sessionId);
          yield* markPrivate(project, row, foreign.sessionId);
          return { pane, foreign };
        }) : undefined;
        const moved = yield* mutate(dir, current => Effect.gen(function* () {
          const latest = yield* findRow(current, name);
          if (latest.state !== "closed" || latest.owner !== row.owner) return yield* input("row changed during adoption; retry");
          const next = movedClosedRow(latest, env.sessionId, iso(env), `adopt: ${reason} (owner dead: ${closedVerdict.why})`, launchOwnerName(env.home, dir, env.sessionId, yield* liveSelfName));
          return [withRow(current, next), next] as const;
        }));
        if (rebind) {
          const adopted = yield* readoptRow(dir, moved, rebind.pane, rebind.foreign, false, reason);
          return { row: adopted, argv: [] as string[], readiness: "not checked (catalog adoption)", proof: null, sessionIdMatched: true, notes: [`reopened closed row ${row.name}: moved from dead owner ${row.owner} to ${env.sessionId} and bound live session ${rebind.foreign.sessionId} in ${rebind.pane.pane_id} (was ${row.sessionId}): ${reason}`,
            `run agent_launch action:"restart" name:"${row.name}" to fork it into a pane with this row's Muster environment`] };
        }
        return { row: moved, argv: [] as string[], readiness: "not checked (catalog adoption)", proof: null, sessionIdMatched: null, notes: [`moved closed row ${row.name} from dead owner ${row.owner} to ${env.sessionId}: ${reason}`, `row stays closed; restore command and saved pane lines kept${params.pane ? `; pane ${params.pane} ignored: a closed row binds no pane` : ""}`] };
      }
      if (closedVerdict) yield* requireOwner(row, env.sessionId, false, project.slug, false).pipe(Effect.mapError(error => new GuardFailed({ guard: "owner", message: `${error.message} Not moved because ${closedVerdict.why}.` })));
      yield* requireOwner(row, env.sessionId, false, project.slug, false);
      if (!params.pane) return yield* input("adopt requires name and pane");
      if (row.state === "closed") return yield* input(`cannot adopt a ${row.state} row`);
      if (params.session !== undefined) yield* guardForeignReader(project, row, params.session);
      const adopt = Effect.gen(function* () {
        if (params.session !== undefined) {
          // Joel can hand a row to an unrelated live Pi ("you are the tokenmaxx desk now", 2026-10-12). Explicit, audited, never over a live row.
          const reason = params.reason?.trim();
          if (!reason) return yield* input("adopt with session needs a reason; it is recorded on the row");
          const other = project.agents.find(agent => agent.name !== row.name && agent.state !== "closed" && agent.sessionId === params.session);
          if (other) return yield* input(`session ${params.session} is already row ${other.name}'s`);
          const pane = (yield* readoptionPanes(project, row)).find(pane => pane.pane_id === params.pane);
          if (!pane) return yield* input("adopt needs a pane in the project's workspace");
          // fleet desk, 2026-11-07: a live row's own terminal can carry a later session (a continuation of the recorded one),
          // and restart and plain adopt both refuse it. The row's own pane, proven by terminal id, is the same process slot,
          // so re-pointing it steals nothing. Any other pane over a live row stays refused.
          const ownTerminal = row.pane !== null && pane.terminal_id === row.pane.terminalId;
          // Only a running row: a launching row's own terminal may still be mid-start, and an adopt there races the launcher's rebind (Tin-Tin).
          if (row.state === "launching" || (row.state === "running" && !ownTerminal)) return yield* input(`row ${row.name} is ${row.state}; adopt a foreign session only over a row that is not live, or in a running row's own terminal`);
          // Rats Nest, 2026-12-04 (3n3v5til6bmlw): Magellan's pane closed with its Pi, so the row could only become crashed,
          // and crashed took no adopt. A crashed row now takes this explicit adopt once its old pane is gone and no Pi
          // carrying the row's identity runs outside the adopted pane; anything uncertain refuses before the catalog moves.
          if (row.state === "crashed") {
            if (row.pane && (yield* locatePane(row.pane))) return yield* input(`row ${row.name} is crashed but its pane ${row.pane.paneId} still exists; close or reconcile it before a foreign adopt`);
            const prior = yield* must("node", ["-e", PI_ROW_SCRIPT, project.dir, row.name, pane.pane_id, `${pane.workspace_id}:${pane.pane_id}`], { cwd: "/", timeoutMs: 5_000 }).pipe(
              Effect.flatMap(text => decodeJsonWith(decodePiProcessVerdict, text)), Effect.orElseSucceed(() => "unverified" as const));
            if (prior !== "absent") return yield* input(`row ${row.name} is crashed but its prior Pi is ${prior === "live" ? "still running outside" : "not proven gone from"} pane ${pane.pane_id}; adopt refused before any catalog change`);
          }
          const holder = adoptionHolder(project, row, pane);
          if (holder) return yield* input(`pane ${pane.pane_id} already bound to ${holder.name}`);
          const foreign = yield* adoptionSession(row, pane, params.session);
          if (!foreign) return yield* input(`adopt refused: pane ${pane.pane_id} is not a Pi whose live session is ${params.session}`);
          const adopted = yield* readoptRow(dir, row, pane, foreign, false, reason);
          return { row: adopted, argv: [] as string[], readiness: "not checked (catalog adoption)", proof: null, sessionIdMatched: true, notes: [`adopted foreign session ${foreign.sessionId} into ${row.name} (was ${row.sessionId}): ${reason}`,
            `that Pi still runs with its own environment and Rat King name; run agent_launch action:"restart" name:"${row.name}" to fork it into a pane with this row's Muster environment and the name ${project.slug}/${row.name}`] };
        }
        const bound = row.pane ? yield* locatePane(row.pane) : null;
        const rebinding = yield* findRebinding(project, row, bound);
        if (rebinding.kind === "refused") return yield* input(rebinding.note);
        if (rebinding.kind === "match") {
          if (rebinding.pane.pane_id !== params.pane) return yield* input(`adopt needs matching pane ${rebinding.pane.pane_id}`);
          const adopted = yield* readoptRow(dir, row, rebinding.pane, rebinding.session, !READOPT_STATES.includes(row.state));
          return { row: adopted, argv: [] as string[], readiness: "not checked (catalog adoption)", proof: null, sessionIdMatched: true, notes: [reboundNote(row, rebinding.pane), "adopted without touching the pane"] };
        }
        if (!["running", "launching", "failed", ...READOPT_STATES].includes(row.state)) return yield* input(`cannot adopt a ${row.state} row without exact session path evidence`);
        const pane = (yield* readoptionPanes(project, row)).find(pane => pane.pane_id === params.pane);
        if (!pane) return yield* input("adopt needs a pane in the project's workspace");
        const holder = adoptionHolder(project, row, pane);
        if (holder) return yield* input(`pane ${pane.pane_id} already bound to ${holder.name}`);
        const session = yield* adoptionSession(row, pane);
        if (!session) return yield* input("adopt refused: live Pi session does not match the row or its fork parent");
        const adopted = yield* readoptRow(dir, row, pane, session);
        return { row: adopted, argv: [] as string[], readiness: "not checked (catalog adoption)", proof: null, sessionIdMatched: true, notes: [`re-adopted ${pane.pane_id}`, "adopted without touching the pane"] };
      });
      return machine === "local" ? yield* adopt : yield* onRemote(machine, yield* machineConfig(machine), adopt);
    }
    if (machine !== "local") {
      if (wake) return yield* new WakeRestoreStop({ result: "failed", message: "row moved during local wake" });
      return yield* remoteLaunch(dir, project, { ...params, action: params.action }, machine, jobId);
    }
    const kind: LaunchKind = params.action;
    let checkpoint: AgentRow | undefined;
    let cloneReady = false;
    const launchLocalRow = Effect.gen(function* () {
    yield* requireLocalProjectDir(project).pipe(Effect.mapError(markBeforeTyping(jobId)));
    if (params.side && params.action !== "fork") return yield* input("side: true requires action: fork or adopt");
    const side = params.side ? yield* sideParent(project, params.from, env.sessionId) : null;
    let existing = project.agents.find((agent) => agent.name === name);
    const wakeSnapshot = wake ? existing : undefined;
    const wakeChanged = () => new WakeRestoreStop({ result: "failed", message: "row or lane changed during local wake; probe again" });
    const wakeShell = wake ? yield* Effect.gen(function* () {
      if (!wakeSnapshot || !wake.localSnapshot || !sameSleepRow(wakeSnapshot, wake.localSnapshot) || wakeSnapshot.owner !== env.sessionId) return yield* wakeChanged();
      return (yield* inspectWakeRestore(project, wakeSnapshot)).shell;
    }) : null;
    if (!wake && params.action === "restore" && existing) {
      const recovered = yield* recoverGoneRestore(existing, project.dir);
      existing = recovered !== existing
        ? yield* patchRow(dir, name, existing.state, [{ type: "PANE_GONE" }], { pane: recovered.pane, events: recovered.events ?? [] })
        : existing;
    }

    const roster = (yield* loadRoster).roster;
    const skillNotes: string[] = params.action === "restore" ? (existing?.events ?? []).filter(event => event.type === "PANE_GONE" && event.detail.startsWith("restore:")).slice(-1).map(event => event.detail) : [];
    let restoreTokens: number | null = null;
    let row: AgentRow;
    if (params.action === "restore") {
      if (!existing) return yield* new NotFound({ kind: "agent", id: name, message: `no row ${name} to restore` });
      const cwd = params.cwd ? yield* requireAbsolute("cwd", params.cwd) : existing.cwd;
      yield* requireLocalCwd(cwd).pipe(Effect.mapError(markBeforeTyping(jobId)));
      const sessionFile = existing.sessionFile ?? findSessionFile(existing.cwd, existing.sessionId, env.home);
      if (!sessionFile) return yield* new GuardFailed({ guard: "session", message: `row ${name} has no session file to restore; use launch` });
      // Harm: two Pis appending to one session file. Bastion, 2026-10-28: close left a Pi Muster did not open running on it.
      const panes = yield* paneList();
      const holder = existing.state === "asleep" ? wakeSessionHolder({ ...existing, sessionFile }, panes) : restoreSessionHolder({ ...existing, sessionFile }, panes);
      if (holder) return yield* new GuardFailed({ guard: "session", message: `row ${name}'s session still runs in pane ${holder.pane_id}; restoring would put two Pis on one session file. Quit that Pi (/quit in the pane), then restore without pane` });
      for (const prompt of params.appendSystemPrompt ?? []) yield* guardDurable(project, "append-system-prompt", prompt);
      // Overrides apply and persist on every local restore, as on the remote path. Slim drops stored skills unless new ones are named.
      const overridden: LaunchProfile = { ...existing.profile,
        ...(params.appendSystemPrompt !== undefined ? { appendSystemPrompt: [...params.appendSystemPrompt] } : {}),
        ...(params.skills !== undefined ? { skills: [...params.skills] } : params.slim ? { skills: [] } : {}),
        ...(params.noSkills !== undefined ? { noSkills: params.noSkills } : {}),
        ...(params.slim !== undefined ? { slim: params.slim } : {}),
        ...(params.extensions !== undefined ? { extensions: mergedExtensions(existing.profile.extensions, params.extensions) } : {}),
        ...(params.env !== undefined ? { env: { ...params.env } } : {}),
        ...(params.compactAt !== undefined ? { compactAt: params.compactAt } : {}) };
      const selected = yield* sessionRestore(yield* roleLaunchProfile(profileFor(existing.role, { ...overridden, slim: overridden.slim }), project, existing.role, existing.lane), sessionFile, project, existing.role, roster, params);
      const restoredProfile = selected.profile;
      const slimRefusal = slimProblem(restoredProfile);
      if (slimRefusal) return yield* input(slimRefusal);
      const restoredWatchNote = slimWatchNote(restoredProfile);
      if (restoredWatchNote) skillNotes.push(restoredWatchNote);
      skillNotes.push(...selected.notes);
      restoreTokens = selected.live.contextTokens;
      const restoredSkills = yield* Effect.tryPromise({
        try: async () => resolveSkills({ skills: restoredProfile.skills, index: restoredProfile.skills.some(skill => !isAbsolute(skill)) ? await skillIndex({ cwd }) : [] }),
        catch: error => input(`restore skills: ${String(error)}`),
      });
      skillNotes.push(...restoredSkills.notes);
      if (existing.state === "closed") {
        const note = yield* retireRatkingName(project, existing, "unretire");
        if (note) skillNotes.push(note);
      }
      const { retirePending: _unretired, ...unmarked } = existing;
      row = { ...restoreSleepMode(unmarked, wake), ...standingMetadata(existing.role, params, existing), ...(wake ? {
        pane: wakeShell ? unmarked.pane : null,
        events: [...(unmarked.events ?? []), { type: "WAKE_RESTORE", at: iso(env), detail: wake.reason }],
      } : {}), profile: { ...restoredProfile, skills: restoredSkills.paths, appendSystemPrompt: withHiddenSkills(restoredProfile.appendSystemPrompt, restoredSkills.hidden) }, cwd, sessionFile, owner: existing.owner, state: yield* stepAgent(name, existing.state, { type: "RESTORE" }) };
    } else {
      const relaunchable = existing?.state === "planned" || existing?.state === "failed" || (existing?.state === "interrupted" && !existing.sessionFile);
      if (existing && !relaunchable) {
        return yield* input(`row ${name} is ${existing.state}; restore it, or pick a new name`);
      }
      const parent = params.action === "fork" ? yield* forkParent(project, params) : null;
      if (params.action === "fork" && !parent?.sessionFile) return yield* input(`fork needs --from a row with a session file`);
      const warmSource = yield* warmForkSource(dir, parent, params.at);
      const role = side ? "desk" : params.role ?? parent?.role ?? existing?.role;
      const laneSlug = side?.lane ?? params.lane ?? parent?.lane ?? existing?.lane;
      if (!role || !laneSlug) return yield* input("a new agent needs role and lane");
      const standing = standingMetadata(role, params, existing);
      // A fork copies its parent's whole history, as restart did (drovr-desk-3, 2.47 GB, 2026-11-11). A standing fork
      // takes the same distill path: a snapshot, the distiller, the receipt checks; any doubt forks the parent as before.
      const forked = params.action === "fork" && parent && warmSource
        ? yield* distillFork(project, parent, warmSource, role, name)
        : { source: warmSource, notes: [] as string[], extensions: undefined as readonly string[] | undefined };
      skillNotes.push(...forked.notes);
      const parentSessionFile = forked.source;
      const lane = yield* findLane(project, laneSlug);
      if (lane.state !== "open") return yield* new GuardFailed({ guard: "lane-open", message: `lane ${laneSlug} is ${lane.state}; new work goes only to an open lane` });
      const label = params.label ?? parent?.profile.label ?? existing?.profile.label;
      if (!label) return yield* input("a new agent needs a label, e.g. \"🔨 session store\"");
      let cwd = params.cwd ? yield* requireAbsolute("cwd", params.cwd) : (parent?.cwd ?? existing?.cwd ?? null);
      let clone: AgentRow["clone"] = existing?.clone ?? null;
      // Ask the tab before allocating anything; paneFor asks again against live Herdr.
      const splits = (params.slot ?? (role === "worker" ? "split" : "root")) === "split" && !params.pane;
      const workers = laneWorkers(project, lane, name, lane.root?.terminalId);
      if (splits && workers.length >= MAX_WORKERS_PER_TAB) return yield* input(tabFullPrompt(lane.slug, workers));
      if (existing && incompleteClone(existing)) return yield* input(cloneCloseNote(existing));
      if (clone && existsSync(existing?.cwd ?? "")) {
        cwd = existing?.cwd ?? cwd;
      } else if (params.clone) {
        const source = lane.repo ?? project.dir;
        const allocated = yield* cloneFor(source, name, lane, project.mode, allocation => Effect.gen(function* () {
          const now = iso(env);
          checkpoint = yield* persistClone(dir, { machine: "local", name, role, ...standing, side: side ? { parent: side.name } : null, lane: lane.slug,
            cwd: allocation.path, clone: recordedClone(source, allocation), profile: profileFor(role, { label }),
            owner: env.sessionId, ...launchOwnerName(env.home, dir, env.sessionId, yield* liveSelfName), sessionId: existing?.sessionId ?? mintSessionId(name, env.now()),
            sessionFile: null, parentSessionFile, pane: null, brief: params.brief ?? existing?.brief ?? null,
            state: yield* stepAgent(name, existing?.state ?? "planned", { type: "LAUNCH" }), delivery: "none", restarts: 0,
            restore: null, createdAt: existing?.createdAt ?? now, updatedAt: now, ...allocationAudit(existing, allocation, now) }, existing, jobId);
        }), { home: env.home, hydrate: params.hydrate === true });
        cloneReady = true;
        skillNotes.push(...allocated.notes);
        cwd = allocated.path;
        clone = { source, branch: allocated.branch, base: allocated.base };
      }
      if (!cwd) return yield* input("a new agent needs cwd or clone: true");
      yield* requireLocalCwd(cwd).pipe(Effect.mapError(markBeforeTyping(jobId)));
      yield* guardDurable(project, "cwd", cwd);
      if (params.brief) {
        yield* requireAbsolute("brief", params.brief);
        yield* guardDurable(project, "brief", params.brief);
      }
      for (const prompt of params.appendSystemPrompt ?? []) yield* guardDurable(project, "append-system-prompt", prompt);
      const inherited: ProfileInput = parent
        ? { ...parent.profile, label }
        : { label };
      const retroChoice = retroJudgeModel(roster, { kind: lane.kind, role, model: params.model });
      skillNotes.push(...(retroChoice?.notes ?? []));
      const model = params.model ?? retroChoice?.model ?? parent?.profile.model;
      const workerChoice = yield* launchDefaults({ home: env.home, now: env.now().getTime(), action: params.action, roster, policy: project.policy, role, model, slug: project.slug, workType: params.workType, critical: params.critical });
      skillNotes.push(...workerChoice.notes);
      const requestedProfile: LaunchProfile = profileFor(role, {
        ...inherited,
        ...(retroChoice?.model ? { thinking: undefined } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(params.thinking !== undefined ? { thinking: params.thinking } : {}),
        ...(params.appendSystemPrompt !== undefined ? { appendSystemPrompt: params.appendSystemPrompt } : {}),
        ...(params.skills !== undefined ? { skills: params.skills } : {}),
        ...(params.noSkills !== undefined ? { noSkills: params.noSkills } : {}), ...(params.slim !== undefined ? { slim: params.slim } : {}),
        ...(params.extensions !== undefined ? { extensions: params.extensions } : {}),
        ...(params.env !== undefined ? { env: params.env } : {}),
        ...(params.compactAt !== undefined ? { compactAt: params.compactAt } : {}),
      }, workerChoice.defaults);
      const slimRefusal = slimProblem(requestedProfile);
      if (slimRefusal) return yield* input(slimRefusal);
      const requestedWatchNote = slimWatchNote(requestedProfile);
      if (requestedWatchNote) skillNotes.push(requestedWatchNote);
      const resolved = requestedProfile.skills.length > 0
        ? yield* Effect.tryPromise({
          try: async () => resolveSkills({ skills: requestedProfile.skills, index: requestedProfile.skills.some(skill => !isAbsolute(skill)) ? await skillIndex({ cwd }) : [] }),
          catch: (cause) => new InputError({ message: `skill discovery: ${String(cause)}` }),
        })
        : { paths: [], notes: [], hidden: [] };
      const profile: LaunchProfile = withDistillExtensions(yield* roleLaunchProfile({ ...requestedProfile, skills: resolved.paths, appendSystemPrompt: withHiddenSkills(requestedProfile.appendSystemPrompt, resolved.hidden) }, project, role, lane.slug), forked.extensions);
      skillNotes.push(...resolved.notes);
      const now = iso(env);
      const liveOwner = yield* liveSelfName;
      let fgScopeLease: ScopeLease | undefined = jobRow?.scopeLease;
      if (!jobId && !fgScopeLease && workHostConfig() !== null && params.action === "launch" && lane.writeScope.length > 0) {
        const repoDir = lane.repo ?? project.dir;
        const proc = yield* Proc;
        const origin = yield* proc.run("git", ["remote", "get-url", "origin"], { cwd: repoDir, timeoutMs: 3_000 }).pipe(
          Effect.orElseSucceed(() => ({ code: -1, stdout: "", stderr: "" })),
        );
        const scopeRepo = (origin.code === 0 ? githubRepo(origin.stdout) : null) ?? project.slug;
        const branch = clone?.branch ?? (params.clone ? `worker/${name.replace(/_/g, "-")}` : (lane.base ?? "main"));
        const leaseResult = yield* acquireWorkScope({
          repo: scopeRepo,
          branch,
          claimId: `muster:${project.slug}:${name}:${randomUUID()}`,
          owner: `${project.slug}/${name}`,
          paths: lane.writeScope,
        });
        if (leaseResult.kind === "conflict") return yield* input(leaseResult.message);
        if (leaseResult.kind === "acquired") fgScopeLease = leaseResult.lease;
        if (leaseResult.kind === "unavailable") skillNotes.push(leaseResult.note);
      }
      row = {
        machine: "local",
        ...(fgScopeLease ? { scopeLease: fgScopeLease } : {}),
        name,
        role,
        ...standing,
        side: side ? { parent: side.name } : null,
        lane: laneSlug,
        cwd,
        clone,
        profile,
        sessionId: checkpoint?.sessionId ?? existing?.sessionId ?? mintSessionId(name, env.now()),
        sessionFile: null,
        parentSessionFile,
        pane: existing?.pane ?? null,
        owner: env.sessionId,
        ...launchOwnerName(env.home, dir, env.sessionId, liveOwner),
        brief: params.brief ?? existing?.brief ?? null,
        state: yield* stepAgent(name, existing?.state ?? "planned", { type: "LAUNCH" }),
        delivery: "none",
        restarts: 0,
        restore: null,
        // A relaunch keeps what happened to the row before, as the remote path does.
        ...(existing?.events ? { events: existing.events } : {}),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
    }
    if (params.brief && params.action === "restore") row = { ...row, brief: params.brief };

    const resolvedModel = yield* Effect.try({
      try: () => resolveModel(params.model ?? row.profile.model, roster, project.slug, row.role),
      catch: (error) => input(String(error instanceof Error ? error.message : error)),
    });
    row = { ...row, profile: { ...row.profile, model: resolvedModel.model, thinking: params.thinking ?? resolvedModel.thinking ?? row.profile.thinking } };
    const deskRefusal = deskModelRefusal(row.role, row.profile.model, modelAliases(roster), { project: project.slug, row: row.name });
    if (deskRefusal) return yield* input(deskRefusal);
    const modelNote = yield* checkRunnableModel(row.profile.model, row.cwd, params.action === "restore"
      ? { tokens: restoreTokens } : undefined, { ...row.profile.policy?.env, ...row.profile.env });
    if (modelNote) skillNotes.push(modelNote);
    // A wake adds nothing: its rollback proves the row by its last event.
    if (!wake && !ownedScratch(row)) {
      // Relaunch and restore keep the folder this row already had.
      const recorded = existing && recordedScratch(existing);
      const { path, note } = recorded ? { path: recorded, note: undefined } : placeScratch(env.home, project.slug, row.name);
      if (note) skillNotes.push(note);
      row = { ...row, events: [...(row.events ?? []), { type: SCRATCH_OWNED, at: iso(env), detail: path }] };
    }
    const scratch = ownedScratch(row);
    if (scratch) skillNotes.push(scratchLaunchNote(scratch));
    const launchProfile = extensionsFor(project, row);
    const piReceiptId = randomUUID();
    const message = wake ? { prompt: WAKE_PROMPT, expected: undefined } : kind === "restore" && params.prompt === undefined && params.brief === undefined ? { expected: undefined } : yield* startPrompt(row, params.prompt, join(env.home, ".pi/agent"), piReceiptId);
    const inheritedEntries = message.expected ? yield* inheritedStartEntries(kind === "fork" ? row.parentSessionFile : kind === "restore" ? row.sessionFile : existing?.cwd === row.cwd ? existing.sessionFile ?? findSessionFile(row.cwd, row.sessionId, env.home) : null) : 1;
    const argv = buildArgv({
      kind,
      sessionId: row.sessionId,
      sessionFile: row.sessionFile,
      parentSessionFile: row.parentSessionFile,
      profile: launchProfile,
      musterExtension: project.musterExtension,
      ...message,
    });
    yield* requireLocalArgvPaths(project, row, launchProfile, argv).pipe(Effect.mapError(markBeforeTyping(jobId)));
    const wrap = yield* localWorkerWrap(row);
    const succeeds = kind === "restore" ? resumeSuccession(row.sessionFile) : null;
    const agentEnvironment: Record<string, string> = { ...agentEnv(project, row), ...(wrap.length ? localScopeEnv(project, row) : {}), ...(succeeds ? { RATKING_SUCCEEDS: succeeds } : {}) };
    if (wake) {
      const refusal = deskWakeConfigRefusal(row, env);
      if (refusal) return yield* new WakeRestoreStop({ result: "refused", message: refusal });
    }
    const musterBin = join(env.musterRoot, "bin");
    // A profile PATH is typed literally. Otherwise only the prepend is typed: a ~1 KB
    // owner PATH overflows the pane's input line and leaves the quote open.
    if (agentEnvironment.PATH !== undefined) {
      agentEnvironment.PATH = [musterBin, ...agentEnvironment.PATH.split(":").filter(path => path && path !== musterBin)].join(":");
    }
    const pathPrepend = agentEnvironment.PATH === undefined ? musterBin : undefined;
    const prepareLocal = mutate(dir, (current) => Effect.gen(function* () {
      const previous = current.agents.find(agent => agent.name === row.name);
      if (wake && (!wakeSnapshot || current.agents.filter(agent => agent.name === row.name).length !== 1 ||
          current.slug !== project.slug || !sameSleepRow(previous, wakeSnapshot) || current.lanes.find(lane => lane.slug === row.lane)?.state !== "open")) return yield* wakeChanged();
      if (checkpoint && !ownsCloneCheckpoint(previous, checkpoint)) return yield* input("clone row changed while preparing the launch");
      if (jobId && previous?.state === "closed") return yield* input("launch row was closed while preparing the job");
      // The job projects its prior state for RESTORE, but its durable reservation is launching.
      if (!wake && existing?.state === "asleep" && (!sameSleepRow(previous, jobRow ?? existing) || (jobRow && jobRow.state !== "launching"))) {
        return yield* Effect.fail(markBeforeTyping(jobId)(input("asleep desk changed while preparing manual restore; retry")));
      }
      return [withRow(current, row), row] as const;
    }));
    let typed = false;
    const shells = restoreShells(dir, row.machine, params.action === "restore");
    const rollbackWake = () => wakeSnapshot && !typed ? mutate(dir, current => Effect.gen(function* () {
      const latest = current.agents.find(agent => agent.name === name);
      const event = row.events?.at(-1);
      if (!latest || latest.state !== "restoring" || latest.sessionId !== row.sessionId || !event || JSON.stringify(event) !== JSON.stringify(latest.events?.at(-1))) return [current, undefined] as const;
      const state = yield* stepAgent(name, latest.state, { type: "DRAINED" });
      return [withRow(current, { ...wakeSnapshot, state }), undefined] as const;
    })).pipe(Effect.catch(() => Effect.void)) : Effect.void;
    // A job records its own LAUNCH_FAILED with the full report; only a direct launch records the reason here.
    const failLaunch = (error?: unknown) => wake ? rollbackWake() : patchRow(dir, row.name, row.state, [{ type: "LAUNCH_FAILED" }],
      jobId ? {} : { events: [...(row.events ?? []), { type: "LAUNCH_FAILED", at: iso(env), detail: failureDetail(error) }] }).pipe(Effect.catch(() => Effect.void));
    const launchLocal = Effect.gen(function* () {
    // The row already records the path, so a folder made here always has an owner.
    if (scratch) yield* Effect.try({ try: () => { mkdirSync(scratch, { recursive: true, mode: 0o700 }); }, catch: String }).pipe(
      Effect.catch(error => Effect.sync(() => { skillNotes.push(`scratch folder not created: ${error}; the agent can create it`); })));
    let lane = yield* findLane(project, row.lane);
    // Closing the agent that held an open lane's root pane closes that pane; launch and restore reopen it.
    if ((params.action === "restore" || params.action === "launch") && !params.pane && !(row.pane && (yield* locatePane(row.pane))) && lane.state === "open" && (!lane.root || !(yield* locatePane(lane.root)))) {
      const reopened = yield* laneOpen(dir, { slug: lane.slug }, shells).pipe(Effect.tapError(failLaunch));
      lane = reopened.lane;
      skillNotes.push(`${params.action}: lane ${lane.slug} reopened; ${reopened.note ?? `opened tab ${lane.tabId} pane ${lane.root?.paneId}`}`);
    }
    const picked = yield* pickPane(project, lane, row, params, shells).pipe(Effect.tapError(failLaunch));
    if (wakeShell && (picked.paneId !== wakeShell.pane_id || picked.terminalId !== wakeShell.terminal_id)) return yield* boundWakeUncertain();
    // Claim and release stale bindings together, before sending anything to the shell.
    const binding = yield* mutate(dir, (current) => Effect.gen(function* () {
      yield* guardPaneBinding(current, row, picked);
      const stale = current.agents.filter((other) => other.machine === row.machine && other.name !== row.name && sharesPane(picked, other.pane));
      const binding = { ...picked, openedByMuster: picked.openedByMuster || current.agents.some((other) => other.machine === row.machine && sharesPane(picked, other.pane) && other.pane?.openedByMuster) };
      const agents = current.agents.map((other) => other.name === row.name
        ? { ...other, pane: binding, updatedAt: iso(env) }
        : stale.includes(other) ? { ...other, pane: null, updatedAt: iso(env) } : other);
      return [{ ...current, agents }, binding] as const;
    })).pipe(Effect.tapError(failLaunch));
    const launched = yield* Effect.gen(function* () {
      if (wrap.length) Object.assign(agentEnvironment, localScopeEnv(project, { ...row, pane: binding }));
      const spawnEnv = wake && row.sleep ? { ...agentEnvironment, [DRAIN_ENV]: String(row.sleep.minutes) } : agentEnvironment;
      const launchDir = join(env.home, ".pi/agent");
      const log = yield* writeLaunchFile(launchDir, "", "stderr.log", piReceiptId);
      const script = yield* writeLaunchFile(launchDir, `#!/bin/sh\nset -e\n${shellPrelude(row.cwd, { ...spawnEnv, MUSTER_START: piReceiptId }, pathPrepend)}${piReceiptSuffix(piReceiptId)}\nexec ${[...wrap, "pi", ...argv].map(shellQuote).join(" ")} 2> ${shellQuote(log.path)}`, "launch.sh", piReceiptId);
      if (wake && wakeSnapshot) {
        const checked = yield* inspectWakeRestore(project, wakeSnapshot);
        if ((checked.shell?.terminal_id ?? null) !== (wakeShell?.terminal_id ?? null)) return yield* boundWakeUncertain();
        const latest = yield* load(dir);
        const prepared = latest.agents.find(agent => agent.name === row.name);
        if (!prepared || prepared.state !== "restoring" || prepared.sessionId !== row.sessionId || prepared.owner !== row.owner ||
            prepared.pane?.terminalId !== binding.terminalId || JSON.stringify(prepared.events?.at(-1)) !== JSON.stringify(row.events?.at(-1)) ||
            latest.lanes.find(lane => lane.slug === row.lane)?.state !== "open") return yield* wakeChanged();
      }
      yield* guardLaunchShell(binding.paneId, kind === "restore" ? binding.terminalId : undefined, wake ? undefined : existing);
      if (wake?.chargeLocalAttempt) yield* wake.chargeLocalAttempt;
      if (wake) {
        wake.onInput({ ...row, pane: binding });
        typed = true; // Herdr may accept input even if the request times out.
      }
      yield* paneRun(binding.paneId, `exec sh ${shellQuote(script.path)}`);
      typed = true;

      const wait = yield* waitForSession(binding.paneId, null, () => findSessionFile(row.cwd, row.sessionId, env.home), undefined, undefined, undefined, log.path);
      const sessionFile = wait.state === "ready" ? wait.sessionFile : null;
      if (wait.state === "ready" && wait.slow) skillNotes.push(slowStartNote(wait));
      if (wait.state === "pending") skillNotes.push(`slow start: Pi still starting after 120 s in ${binding.paneId}; delivery: none (pending). The start argv already carries any work message; inspect the session before any explicit re-prompt.`);
      if (wait.state === "missing") {
        const { source, tail, issue, modelLine } = yield* launchFailureTail(log.path, "/", wait.tail, { ...row.profile.policy?.env, ...row.profile.env }, "local");
        if (issue?.severity === "error") {
          yield* patchRow(dir, row.name, row.state, [{ type: "LAUNCH_FAILED" }], {
            delivery: "unproven", events: [...(row.events ?? []), { type: "MODEL_ERROR", at: iso(env), detail: modelLine.slice(-1500) }],
          });
          if (wake) return yield* new WakeRestoreStop({ result: "failed", message: WAKE_MODEL_ERROR, pane: binding.paneId });
          return yield* new GuardFailed({ guard: "model-proof", message: `pane ${binding.paneId}: delivery: unproven (model error: ${modelLine.slice(-1500)})${source === "stderr" ? `\nstderr tail (UNTRUSTED):\n${tail}` : ""}` });
        }
        return yield* new GuardFailed({
          guard: "launch",
          message: `Herdr started ${row.name} but no Pi session appeared in ${binding.paneId}. ${source} tail (UNTRUSTED):\n${tail}`,
        });
      }
      let agent = null;
      if (wait.state === "ready") {
        const named = yield* renameWhenRegistered(binding.paneId, row.name);
        if (named.note) skillNotes.push(named.note);
        agent = named.agent;
      }
      yield* paneRename(binding.paneId, row.profile.label).pipe(Effect.catch(() => Effect.void));
      return { binding, agent, sessionFile, pending: wait.state === "pending", script, log };
    }).pipe(Effect.tapError(error => failLaunch(error)), Effect.mapError(error => typed ? error : markBeforeTyping(jobId)(error)));

    const actualId = launched.sessionFile ? sessionIdFromFile(launched.sessionFile) : null;
    const liveRestore = yield* sessionRestore(launchProfile, launched.sessionFile, project, row.role, roster, params.action === "restore" ? params : {});
    const restore = {
      cwd: row.cwd,
      argv: [...(wrap.length ? [...wrap, "pi"] : []), ...buildArgv({
        kind: "restore",
        sessionId: actualId ?? row.sessionId,
        sessionFile: launched.sessionFile,
        parentSessionFile: null,
        profile: liveRestore.profile,
        musterExtension: project.musterExtension,
      })],
      env: withoutSuccession({ ...agentEnvironment, ...(wrap.length ? localScopeEnv(project, { ...row, sessionId: actualId ?? row.sessionId, pane: launched.binding }) : {}) }),
    };
    let running = yield* patchRow(dir, row.name, row.state, launched.pending ? [] : [{ type: "STARTED" }], {
      ...(launched.pending ? { delivery: "none" as const } : {}),
      pane: launched.binding,
      sessionFile: wake ? launched.sessionFile ?? row.sessionFile : launched.sessionFile,
      sessionId: actualId ?? row.sessionId,
      ...(params.action === "restore" && existing?.owner === existing?.sessionId ? { owner: actualId ?? row.sessionId } : {}),
      restore,
    });
    const text = message.expected;
    let proof: Proof | null = null;
    if (text && !launched.pending) {
      // #351: a long brief is still on its first reply at 90 s. A wake holds the wake lock, so it keeps the short limit.
      proof = yield* proveStartedPrompt(launched.sessionFile!, text, inheritedEntries, "repairPrompt" in message ? message.repairPrompt : undefined, false, false, wake ? undefined : paneWorking(launched.binding.paneId));
      if (proof.state === "unproven") skillNotes.push(`delivery: unproven: ${proof.detail}. Read the pane before this single repair call; do not resend if already working: ${JSON.stringify({ tool: "herdr_agent", args: { action: "prompt", target: launched.binding.paneId, prompt: proof.repairPrompt ?? text } })}`);
      running = yield* patchRow(dir, row.name, "running", [], { delivery: proof.state === "proven" ? "proven" : "unproven", ...(proof.state === "unproven" ? { events: [...(running.events ?? []), { type: "FIRST_TURN", at: iso(env), detail: proof.detail }] } : {}) });
    }
    const clamp = proof ? yield* thinkingClamp(launched.sessionFile, launchProfile.thinking, false) : null;
    if (clamp) skillNotes.push(clamp);
    // Tin-Tin, #24 review: a guard that didn't run says so.
    const loadout = launched.pending && launchProfile.policy?.tools?.length ? { failure: null, note: "⚠ tool loadout unchecked: launch pending; check the session's tools after its first turn" } : launched.pending ? { failure: null, note: null } : yield* toolLoadoutCheck(launched.sessionFile, launchProfile.policy?.tools, false);
    if (loadout.note) skillNotes.push(loadout.note);
    if (loadout.failure) {
      running = yield* patchRow(dir, row.name, running.state, [{ type: "FAIL" }], { events: [...(running.events ?? []), { type: "TOOLS_MISSING", at: iso(env), detail: loadout.failure }] });
      return yield* new GuardFailed({ guard: "tool-loadout", message: `pane ${launched.binding.paneId}: ${loadout.failure}. Its Pi is still running; ${toolLoadoutNext(project, running)}` });
    }
    const receiptHome = agentEnvironment.HOME ?? env.home;
    if (launched.sessionFile && proof?.state !== "unproven" && (yield* launchReadProven(launched.binding, launched.sessionFile))) {
      yield* settlePriorLaunchFiles(dir, running, { kind: "stderr", file: launched.log, nonce: piReceiptId, pane: launched.binding, machine: running.machine });
      if ("allocation" in message && message.allocation) yield* retireLaunchFile(message.allocation);
      skillNotes.push(yield* settleLauncher(launched.script, receiptHome, piReceiptId));
    } else skillNotes.push(yield* readPiReceipt(receiptHome, piReceiptId));
    const tokens = yield* publishTokens(yield* load(dir));
    return {
      row: running,
      argv,
      readiness: launched.agent?.interactive_ready === true ? "proven" : "unknown",
      proof,
      ...(proof?.state === "unproven" ? { repair: { tool: "herdr_agent", args: { action: "prompt", target: launched.binding.paneId, prompt: proof.repairPrompt ?? text } } } : {}),
      sessionIdMatched: actualId === null ? null : actualId === row.sessionId,
      notes: [...skillNotes, tokens],
    };
    });
    return yield* prepareLocal.pipe(Effect.andThen(launchLocal), Effect.tapError(rollbackWake), Effect.onInterrupt(rollbackWake), Effect.ensuring(shells.settle));
    });
    return yield* launchLocalRow.pipe(
      Effect.tapError(error => checkpoint ? failCloneSetup(dir, checkpoint, error.message, !cloneReady) : Effect.void),
      Effect.mapError(error => checkpoint ? Object.assign(error, { message: `${error.message}; ${cloneCloseNote(checkpoint)}` }) : error),
    );
  });

export interface AgentCloseInput extends PrCloseoutInput {
  readonly name: string;
  readonly force?: boolean | undefined;
  readonly dropWatches?: boolean | undefined;
  readonly takeover?: boolean | undefined;
}

/**
 * After the row closed: act on the PR plan and record one `pr-disposition` event per open PR. Nothing here fails the
 * close; a failed bot close or desk post falls back to a desk item or a ⚠ note, so the PR is never dropped silently.
 */
const settlePrCloseout = (dir: string, rowName: string, plan: CloseoutPlan, cwd: string) => Effect.gen(function* () {
  if (plan.kind === "none" || plan.kind === "refuse") return [] as string[];
  if (plan.kind === "unavailable") return [plan.note];
  const env = yield* MusterEnv;
  const notes: string[] = [];
  const events: { type: string; at: string; detail: string }[] = [];
  for (const pull of plan.pulls) {
    const failed = plan.close ? yield* closeSupersededPull(plan, pull, rowName, cwd) : null;
    const outcome = plan.close ? (failed ? `close failed (${failed}); left open for the desk` : "closed by Muster, branch kept") : "left open";
    const desk = plan.desk || failed !== null;
    if (desk) {
      const title = plan.disposition === "transferred-to-desk" && !failed
        ? `PR #${pull.number} transferred to the desk from ${rowName}`
        : `PR #${pull.number} from closed worker ${rowName} needs a disposition`;
      const body = [`${pull.url} (${plan.branch}) is still open after agent_close ${rowName}.`, plan.note ? `Owner note: ${plan.note}` : "",
        "Merge it, close it as superseded (branch kept), or record it as a retained design artifact."].filter(Boolean).join("\n");
      const posted = yield* deskPost(dir, { kind: "decision", title, body, refs: [pull.url] }).pipe(
        Effect.map(result => `desk ${result.record.id}`), Effect.catch(error => Effect.succeed(`⚠ desk post failed: ${error.message}`)));
      notes.push(`PR #${pull.number} ${plan.disposition}: ${outcome}; ${posted}`);
    } else {
      notes.push(`PR #${pull.number} ${plan.disposition}: ${outcome}`);
    }
    events.push({ type: PR_DISPOSITION_EVENT, at: iso(env), detail: dispositionDetail(plan, pull, outcome) });
    const mirrorNote = yield* mirrorPrDisposition({ plan, pull, actor: rowName, deskName: `${plan.repo}/desk`, outcome });
    if (mirrorNote) notes.push(mirrorNote);
  }
  yield* mutate(dir, current => Effect.sync(() => {
    const latest = current.agents.find(agent => agent.name === rowName);
    return latest ? [withRow(current, { ...latest, events: [...(latest.events ?? []), ...events] }), undefined] as const : [current, undefined] as const;
  })).pipe(Effect.catch(error => Effect.sync(() => { notes.push(`⚠ PR disposition not recorded on ${rowName}: ${error.message}`); })));
  return notes;
});

/** `callTakeover` is false where the calling tool has no takeover flag (adopt): the refusal names the one that does. */
const requireOwner = (row: AgentRow, sessionId: string, takeover: boolean | undefined, project: string, callTakeover = true) =>
  Effect.gen(function* () {
    if (row.owner === sessionId || takeover) return;

    return yield* new GuardFailed({
      guard: "owner",
      message: `${row.name} belongs to owner session ${row.owner}. Only its owner acts on its pane. To adopt it, run project_status takeover: true (moves every open row of ${project} to this session)${callTakeover ? ", or pass takeover: true to this call" : ""}.`,
    });
  });

export type MailboxRole = { readonly name: string; readonly target: string; readonly role: string };

/** Parse `role list --json`; null when the output is not a roles list. */
export const parseMailboxRoles = (stdout: string): readonly MailboxRole[] | null => {
  try {
    const roles = (JSON.parse(stdout) as { roles?: unknown }).roles;
    if (!Array.isArray(roles)) return null;
    return roles.flatMap(entry => {
      const { name, target, role } = (entry ?? {}) as Record<string, unknown>;
      return typeof name === "string" ? [{ name, target: typeof target === "string" ? target : "", role: typeof role === "string" ? role : "" }] : [];
    });
  } catch { return null; }
};

/** The project's one-line role: its outcome's first sentence, at most 120 characters. */
export const projectRoleLine = (outcome: string) => {
  const flat = outcome.replace(/\s+/g, " ").trim();
  // A sentence ends before a capital letter, so "e.g. this" and "v1.4. next" stay whole.
  const sentence = flat.match(/^.*?[.!?](?=\s+[A-Z]|$)/)?.[0] ?? flat;
  // The lexicon caps a role at 120 UTF-8 bytes, not code units: trim to 117 bytes and add "…" (3 bytes).
  const bytes = new TextEncoder();
  if (bytes.encode(sentence).length <= 120) return sentence;
  let cut = "";
  for (const ch of sentence) {
    if (bytes.encode(cut + ch).length > 117) break;
    cut += ch;
  }
  return `${cut.trimEnd()}…`;
};

/** The mailbox's project roles through the operator fleet shim; null before the mailbox has a role table. */
const mailboxRoles = Effect.gen(function* () {
  const env = yield* MusterEnv;
  const shim = join(env.home, ".config/muster/fleet-mailbox.sh");
  if (!existsSync(shim)) return null;
  const proc = yield* Proc;
  const result = yield* proc.run("sh", [shim, "role", "list", "--json"], { cwd: env.home, timeoutMs: 30_000 }).pipe(Effect.result);
  return result._tag === "Success" && result.success.code === 0 ? parseMailboxRoles(result.success.stdout) : null;
});

/**
 * Point the project's Rat King role name at a live desk row, so mail to the project reaches whichever desk runs now
 * (Joel, 2026-10-30, "fix"; rats-nest owns the mailbox half). A no-op before the mailbox has roles, for a row that is
 * not the project's main desk, or for a slug that is an owner's name. Never fails the launch; a refusal is a note.
 */
const publishProjectRole = (project: Project, row: AgentRow) => Effect.gen(function* () {
  if (project.policy?.comms && project.policy.comms !== "ratking") return null;
  if (row.role !== "desk" || row.side || row.state === "closed" || row.state === "failed") return null;
  if (OWNER_ALIASES.includes(project.slug)) return `Rat King role ${project.slug} not set: the slug is an owner's name; mail the desk row by its own name`;
  const roles = yield* mailboxRoles;
  if (!roles) return null;
  const target = row.restore?.env.RATKING_NAME ?? `${project.slug}/${row.name}`;
  const role = projectRoleLine(project.outcome);
  const current = roles.find(entry => entry.name === project.slug);
  if (current?.target === target && current.role === role) return null;
  const env = yield* MusterEnv;
  const proc = yield* Proc;
  const result = yield* proc.run("sh", [join(env.home, ".config/muster/fleet-mailbox.sh"), "role", "set", project.slug, "--target", target, "--role", role], { cwd: env.home, timeoutMs: 60_000 }).pipe(Effect.result);
  const retry = "; check with fleet-mailbox.sh role list --json, then restart the desk to set it again";
  if (result._tag === "Failure") return `Rat King role ${project.slug} not set: ${result.failure.message.split("\n")[0]?.slice(0, 160)}${retry}`;
  if (result.success.code === 0) return `Rat King role ${project.slug} now reaches ${target}`;
  return `Rat King role ${project.slug} not set (exit ${result.success.code}: ${cliErrorLine(`${result.success.stderr}\n${result.success.stdout}`) ?? "no output"})${retry}`;
});

/** Finished workers and final lane/project closes retire names. Parked standing roles keep queued mail.
 * Restore takes the same name back. A missing shim or refusal is a note, never a failed close.
 */
const retireRatkingName = (project: Project, row: AgentRow, verb: "retire" | "unretire" = "retire") =>
  retireNameOutcome(project, row, verb).pipe(Effect.map(outcome => outcome.note));

/** When a LeaseLive refusal says the lease ends, as an ISO time; the mailbox prints `until HH:MM:SSZ`. Pure. */
export const leaseLiveUntil = (output: string, nowMs: number): string | null => {
  const match = /until (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z|\d\d:\d\d:\d\d(?:\.\d+)?Z)/.exec(output)?.[1];
  if (!match) return null;
  if (match.includes("T")) return Number.isFinite(Date.parse(match)) ? new Date(Date.parse(match)).toISOString() : null;
  let at = Date.parse(`${new Date(nowMs).toISOString().slice(0, 10)}T${match}`);
  if (!Number.isFinite(at)) return null;
  // A lease ends after now: a time well before now is tomorrow's (a refusal just before midnight UTC).
  if (at < nowMs - 60 * 60_000) at += 24 * 60 * 60_000;
  return new Date(at).toISOString();
};

/** A lease the mailbox did not date is assumed to last a reader's usual five minutes, plus a margin. */
const LEASE_FALLBACK_MS = 6 * 60_000;
/** Retries after the reported expiry; a lease still renewing after this many is a live reader, not a dead Pi. */
const RETIRE_TRIES = 6;
/** A retire that failed for another reason (transport, a mailbox error) tries again this soon. */
const RETRY_SOON_MS = 2 * 60_000;

const retireNameOutcome = (project: Project, row: AgentRow, verb: "retire" | "unretire" = "retire") => Effect.gen(function* () {
  const env = yield* MusterEnv;
  const plainNote = (note: string | null) => ({ note, retryAt: null as string | null, leaseLive: false });
  // Tin-Tin, #91 review: only a definite answer ends a retire; a mailbox blip retries soon instead of leaving the name live.
  const retrySoon = (note: string) => ({ note, retryAt: verb === "retire" ? new Date(env.now().getTime() + RETRY_SOON_MS).toISOString() : null, leaseLive: false });
  if (project.policy?.comms && project.policy.comms !== "ratking") return plainNote(null);
  const name = row.restore?.env.RATKING_NAME ?? `${project.slug}/${row.name}`;
  if (verb === "retire" && row.movedTo !== undefined) return plainNote(`Rat King name ${name} kept: its agent runs on ${row.movedTo} now`);
  // Joel, 2026-10-30 ("fix", projects not rows): once the project is a role name, mail to a closed row forwards to it.
  // Tin-Tin, #60 review: a role still aimed at the closing row would forward its mail back to itself, so use the owner.
  const current = verb === "retire" && name !== project.slug ? (yield* mailboxRoles)?.find(entry => entry.name === project.slug) : undefined;
  const role = current && current.target !== name ? project.slug : undefined;
  // Nicodemus, 2026-10-19: a plain Retired left senders guessing; name the owner desk so they are redirected to it.
  const owner = verb === "retire" ? ownerName(row.owner, {
    catalogs: [project, ...registeredCatalogs(env.home)], recorded: row.ownerName,
    self: { session: env.sessionId, name: ownerSelfName(process.env) },
    // Tin-Tin, #36 review: owner mail reads subscribed Switchboards; without them a rowless Switchboard owner with no
    // recorded name got no successor.
    switchboards: subscribedSwitchboards(env.home),
  }) : undefined;
  const successor = role ?? (owner && owner !== name ? owner : null);
  const done = verb === "retire" ? `retired: sends to it now fail Retired${successor ? `, naming ${successor}` : ""}` : "unretired: it takes mail again";
  const shim = join(env.home, ".config/muster/fleet-mailbox.sh");
  const proc = yield* Proc;
  // rats-nest, 2026-11-21 (rat-king efcfe7d): a name can retire itself with its own key on the machine that ran it, so
  // closes on any host no longer need the operator wrapper. The operator shim stays the fallback for unretire, for a
  // machine without that key or without `ratking`, and for an unreachable host.
  const self = verb === "retire" ? yield* selfRetire(row, name) : null;
  const run = (args: readonly string[]) => self ? self(args) : existsSync(shim)
    ? proc.run("sh", [shim, verb, "--name", name, ...args], { cwd: env.home, timeoutMs: 60_000 }).pipe(Effect.result)
    : Effect.succeed(null);
  let result = yield* run(successor ? ["--successor", successor] : []);
  if (result === null && verb === "unretire") return plainNote(yield* stillRetiredNote(name));
  if (result === null) return plainNote(`Rat King name ${name} not ${verb}d: no ${shim}`);
  // A live reader still holds the name: no retry retires it, so report the refusal below.
  const leaseLive = result._tag === "Success" && /LeaseLive/.test(`${result.success.stderr}\n${result.success.stdout}`);
  // A refused successor must not cost the retire: retry without one and say so, rather than point mail at a bad name.
  if (successor && !leaseLive && (result._tag === "Failure" || result.success.code !== 0)) {
    const plain = yield* run([]);
    if (plain === null) return plainNote(`Rat King name ${name} not ${verb}d: no ${shim}`);
    if (plain._tag === "Success" && plain.success.code === 0) return plainNote(`Rat King name ${name} retired without a successor (--successor ${successor} refused): sends to it now fail Retired`);
    result = plain;
  }
  if (result._tag === "Failure") return retrySoon(`Rat King name ${name} not ${verb}d: ${result.failure.message.split("\n")[0]?.slice(0, 160)}`);
  if (result.success.code === 0) return plainNote(`Rat King name ${name} ${done}`);
  // Tin-Tin, 2026-10-13: the mailbox CLI logs its CliError to stdout, so stderr alone read "exit 1: no stderr".
  const said = cliErrorLine(`${result.success.stderr}\n${result.success.stdout}`);
  if (/\(NameNotFound\)/.test(said ?? "")) return plainNote(`Rat King name ${name} was never issued (a launch that failed before its Pi started); nothing to ${verb}`);
  const note = `Rat King name ${name} not ${verb}d (exit ${result.success.code}: ${said ?? "no output"})`;
  if (verb !== "retire") return plainNote(note);
  if (!leaseLive) return retrySoon(note);
  const nowMs = env.now().getTime();
  const leaseUntil = leaseLiveUntil(`${result.success.stderr}\n${result.success.stdout}`, nowMs) ?? new Date(nowMs + LEASE_FALLBACK_MS).toISOString();
  return { note, retryAt: retryAfter(leaseUntil), leaseLive: true };
});
/**
 * Only the operator wrapper can unretire, and Sloat has none, so every restore there warned about names that were never
 * retired. `ratking standing` needs no operator rights: warn only for a name that is retired, or that it can't vouch for.
 */
const stillRetiredNote = (name: string) => Effect.gen(function* () {
  const env = yield* MusterEnv;
  const proc = yield* Proc;
  const bin = join(env.home, ".local/bin/ratking");
  const asked = existsSync(bin) ? yield* proc.run(bin, ["standing", "--json", name], { cwd: env.home, timeoutMs: 30_000 }).pipe(Effect.result) : null;
  const status = asked?._tag === "Success" && asked.success.code === 0 ? standingStatus(asked.success.stdout, name) : null;
  if (status === "live" || status === "idle" || status === "notFound") return null;
  const fix = `on a host with the operator wrapper (Flagg): sh ~/.config/muster/fleet-mailbox.sh unretire --name ${name}`;
  return status === "retired" ? `Rat King name ${name} is still retired, so mail to it fails. To clear it, ${fix}`
    : `Rat King name ${name} may still be retired: this host has no operator wrapper, and its standing couldn't be read. If mail to it fails Retired, ${fix}`;
});

/** The status in `ratking standing --json` output, if the record is for this name. */
export const standingStatus = (stdout: string, name: string) => {
  const line = stdout.trim().split(/\r?\n/).reverse().find(text => text.trim().startsWith("{"));
  if (!line) return null;
  try {
    const value: unknown = JSON.parse(line);
    if (typeof value !== "object" || value === null) return null;
    const record = value as Record<string, unknown>;
    return record.name === name && typeof record.status === "string" ? record.status : null;
  } catch { return null; }
};

/** Whether `ratking whoami --json` says this host holds the key for exactly this name; null when it doesn't say. */
export const keyHeld = (stdout: string, name: string): boolean | null => {
  const line = stdout.trim().split(/\r?\n/).reverse().find(text => text.trim().startsWith("{"));
  if (!line) return null;
  try {
    const value = JSON.parse(line) as { readonly name?: unknown; readonly key?: { readonly held?: unknown } | null } | null;
    return value?.name === name && typeof value.key?.held === "boolean" ? value.key.held : null;
  } catch { return null; }
};

/** A self-signed retirement (`by` equals `did`) for exactly this name; anything else is not proof it retired. */
export const selfRetired = (stdout: string, name: string) => {
  const line = stdout.trim().split(/\r?\n/).reverse().find(text => text.trim().startsWith("{"));
  if (!line) return false;
  try {
    const value: unknown = JSON.parse(line);
    if (typeof value !== "object" || value === null) return false;
    const record = value as Record<string, unknown>;
    return record.name === name && typeof record.did === "string" && record.by === record.did && typeof record.retiredAt === "string";
  } catch { return false; }
};

/**
 * `ratking retire --as <name>` on the row's own machine, where its key lives. Returns a runner for the retire's argv
 * tail, or null when the shim should handle it. A result counts as retired only with a self-signed record for this
 * name; a LeaseLive refusal goes back as is, for the caller's lease retry.
 */
const selfRetire = (row: AgentRow, name: string) => Effect.gen(function* () {
  const env = yield* MusterEnv;
  const runner = yield* Proc;
  const local = row.machine === "local";
  const bin = join(env.home, ".local/bin/ratking");
  if (local && !existsSync(bin)) return null;
  const proc = local ? runner : sshProc(row.machine, yield* machineConfig(row.machine), runner, env.home);
  const shim = join(env.home, ".config/muster/fleet-mailbox.sh");
  const operator = (args: readonly string[]) => existsSync(shim)
    ? runner.run("sh", [shim, "retire", "--name", name, ...args], { cwd: env.home, timeoutMs: 60_000 }).pipe(Effect.result)
    : Effect.succeed(null);
  return (args: readonly string[]) => Effect.gen(function* () {
    const argv = ["retire", "--as", name, ...args];
    const attempt = yield* (local
      ? proc.run(bin, argv, { cwd: env.home, timeoutMs: 60_000 })
      : proc.run("sh", ["-c", 'exec "$HOME/.local/bin/ratking" "$@"', "ratking", ...argv], { cwd: "/", timeoutMs: 60_000 })).pipe(Effect.result);
    if (attempt._tag === "Failure") return yield* operator(args);
    const output = `${attempt.success.stderr}\n${attempt.success.stdout}`;
    if (attempt.success.code === 0) return selfRetired(attempt.success.stdout, name) ? attempt : yield* operator(args);
    if (/LeaseLive/.test(output)) return attempt;
    // Tin-Tin, #109 review: a stale or rejected own key (Unauthorized, a mailbox 5xx) still gets the operator's authority
    // where the shim exists; without one, the self refusal is the answer.
    const fallback = yield* operator(args);
    return fallback ?? attempt;
  });
}).pipe(Effect.catch(() => Effect.succeed(null)));

/** The first line that names an error in CLI output, stack frames dropped; null when none does. */
export const cliErrorLine = (output: string) => {
  // `ratking retire --as` names its refusal by tag alone (`LeaseLive: …`), with no CliError prefix.
  const line = output.split(/\r?\n/).map(text => text.trim()).find(text => /error|refused|denied|not found|fail|\bLeaseLive\b|\bNoIdentity\b|\bUnauthorized\b/i.test(text) && !/^at /.test(text));
  return line ? line.replace(/^\[[\d:.]+\]\s*/, "").slice(0, 200) : null;
};

// Nicodemus, 2026-10-13: closing a pane kills the reader before it writes a clean stop, so its heartbeat lingered
// with an expired lease and the nest's crash sweep read every close as a crash. Drop it once the row is closed.
const READER_HEARTBEAT_SCRIPT = "const fs=require('node:fs');const p=require('node:path').join(require('node:os').homedir(),'.local/state/rat-king/pi/readers',process.argv[1]);try{fs.rmSync(p);console.log('removed')}catch(e){console.log(e.code==='ENOENT'?'absent':'kept '+e.code)}";
const dropReaderHeartbeat = (project: Project, row: AgentRow) => Effect.gen(function* () {
  const env = yield* MusterEnv;
  if (project.policy?.comms && project.policy.comms !== "ratking") return null;
  const name = row.restore?.env.RATKING_NAME ?? `${project.slug}/${row.name}`;
  const file = `${name.replace("/", ".")}.json`;
  const runner = yield* Proc;
  const proc = row.machine === "local" ? runner : sshProc(row.machine, yield* machineConfig(row.machine), runner, env.home);
  const result = yield* proc.run("node", ["-e", READER_HEARTBEAT_SCRIPT, file], { cwd: row.machine === "local" ? env.home : "/", timeoutMs: 15_000 }).pipe(Effect.result);
  const said = result._tag === "Success" && result.success.code === 0 ? result.success.stdout.trim() : "unchecked";
  return said === "removed" ? `reader heartbeat ${file} removed, so the crash sweep does not read this close as a crash`
    : said === "absent" ? null : `reader heartbeat ${file} not removed (${said}); the crash sweep may report this close as a crash`;
}).pipe(Effect.catch(() => Effect.succeed("reader heartbeat not removed (host unreachable); the crash sweep may report this close as a crash")));

const standingRole = (row: AgentRow) => row.role === "desk" || row.role === "hawk" || row.role === "boss";

const isRiskRole = (role: Role | undefined) => role === "hawk" || role === "boss" || role === "judge";
type StandingMetadata = Pick<AgentRow, "risk" | "until">;
const hasStandingMetadata = ({ risk, until }: StandingMetadata) => risk !== undefined || until !== undefined;
function standingMetadata(role: Role | undefined, params: StandingMetadata, existing?: AgentRow): StandingMetadata {
  const prior = existing?.role === role ? existing : undefined;
  return isRiskRole(role) ? { risk: params.risk ?? prior?.risk, until: params.until ?? prior?.until } : { risk: undefined, until: undefined };
}

function standingLine(row: AgentRow, nowMs: number): string[] {
  if (!isRiskRole(row.role) || row.state === "closed") return [];
  const elapsed = Math.max(0, nowMs - Date.parse(row.createdAt));
  const dayMs = 86_400_000;
  // Date.parse also accepts some ordinary words and numbers. Only timezone-qualified ISO timestamps are deadlines.
  const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/u;
  const deadline = row.until === undefined ? undefined : timestamp.test(row.until) ? Date.parse(row.until) : NaN;
  const pastEnd = deadline === undefined ? elapsed >= 3 * dayMs : nowMs >= deadline;
  return [`standing: ${row.name} ${row.role}, risk ${JSON.stringify(row.risk ?? "not recorded")}, open ${Math.floor(elapsed / dayMs)}d, until ${row.until ?? "not recorded"}${pastEnd ? " · past its end" : ""}`];
}

const keepStandingName = (project: Project, row: AgentRow) => {
  if (project.policy?.comms && project.policy.comms !== "ratking") return null;
  const name = row.restore?.env.RATKING_NAME ?? `${project.slug}/${row.name}`;
  return `Rat King name ${name} kept: mail queues until restore. Closing its lane retires the name. To do it now, run on ${row.machine === "local" ? "this host" : row.machine}: ~/.local/bin/ratking retire --as ${name}`;
};

const retireClosedStandingNames = (dir: string, project: Project, lane?: string) => Effect.gen(function* () {
  const notes: string[] = [];
  for (const row of project.agents) {
    if (row.state !== "closed" || !standingRole(row) || (lane !== undefined && row.lane !== lane)) continue;
    const note = yield* retireOrMark(dir, project, row);
    if (note) notes.push(note);
  }
  return notes;
});

/**
 * rats-nest, 2026-11-14: a killed Pi's lease outlives its pane by about five minutes, so a retire straight after close
 * met LeaseLive and the name stayed live for good (3,769 closed rows in a 4,329-name directory). Keep the refusal on the
 * closed row; project_status retries it once the lease ends. The marker moves only for the same closed session.
 */
const setRetirePending = (dir: string, row: AgentRow, pending: AgentRow["retirePending"]) => mutate(dir, current => Effect.sync(() => {
  const latest = current.agents.find(agent => agent.name === row.name);
  if (!latest || latest.state !== "closed" || latest.sessionId !== row.sessionId) return [current, false] as const;
  const { retirePending: _previous, ...rest } = latest;
  return [withRow(current, pending ? { ...rest, retirePending: pending } : rest), true] as const;
}));

const retryAfter = (leaseUntil: string) => new Date(Date.parse(leaseUntil) + 15_000).toISOString();

/** Retire a closed row's name; a live lease leaves a pending retire that project_status picks up. */
const retireOrMark = (dir: string, project: Project, row: AgentRow) => Effect.gen(function* () {
  const outcome = yield* retireNameOutcome(project, row);
  const tries = (row.retirePending?.tries ?? 0) + 1;
  const after = outcome.retryAt;
  if (!after) {
    if (row.retirePending) yield* setRetirePending(dir, row, undefined);
    return outcome.note;
  }
  if (tries >= RETIRE_TRIES) {
    yield* setRetirePending(dir, row, undefined);
    return outcome.leaseLive
      ? `${outcome.note}; still held after ${tries} tries, so a reader is renewing it: find it, or retire by hand once it stops`
      : `${outcome.note}; still failing after ${tries} tries: retire by hand`;
  }
  const marked = yield* setRetirePending(dir, row, { after, tries });
  return marked ? `${outcome.note}; project_status retries after ${after.slice(11, 19)}Z${outcome.leaseLive ? ", when the lease has ended" : ""}` : outcome.note;
});

/** project_status: retry each closed row's pending retire whose lease has ended. */
const retryPendingRetires = (dir: string) => Effect.gen(function* () {
  const env = yield* MusterEnv;
  const project = yield* load(dir);
  const notes: string[] = [];
  const due = (row: AgentRow | undefined): row is AgentRow =>
    row?.state === "closed" && !!row.retirePending && Date.parse(row.retirePending.after) <= env.now().getTime();
  for (const listed of project.agents) {
    if (!due(listed)) continue;
    // Tin-Tin, #91 review: a restore between the first load and this retire would lose its name; read the row again.
    const fresh = yield* load(dir);
    const row = fresh.agents.find(agent => agent.name === listed.name);
    if (!due(row) || row.sessionId !== listed.sessionId) continue;
    const note = yield* retireOrMark(dir, fresh, row);
    if (note) notes.push(`retry: ${note}`);
  }
  return notes;
});

export const agentClose = (dir: string, params: AgentCloseInput) => Effect.gen(function* () {
  yield* recall(dir, { rows: [params.name] });
  const project = yield* load(dir);
  const row = project.agents.find(agent => agent.name === params.name);
  // A close can remove the same bound shell a headless wake is about to use.
  const close = closeRow(dir, params).pipe(
  Effect.flatMap(result => result.row.state !== "closed" ? Effect.succeed(result) : Effect.gen(function* () {
    const project = yield* load(dir);
    const nameNote = standingRole(result.row) ? keepStandingName(project, result.row) : yield* retireOrMark(dir, project, result.row);
    const released = row?.machine === "local" && row.sleep ? yield* deskWake("release", wakeName(project, row), row.cwd) : null;
    const releaseNote = released && !released.ok ? `⚠ desk wake release failed: ${released.error ?? "unknown"}; the alarm drops it at expiry` : null;
    const scopeReleaseNote = result.row.scopeLease ? yield* releaseWorkScope(result.row.scopeLease) : null;
    if (result.row.scopeLease) {
      yield* mutate(dir, current => Effect.sync(() => {
        const latest = current.agents.find(agent => agent.name === result.row.name);
        if (!latest?.scopeLease) return [current, undefined] as const;
        const { scopeLease: _cleared, ...rest } = latest;
        return [withRow(current, rest), undefined] as const;
      })).pipe(Effect.ignore);
    }
    const notes = [uncertifiedClone(result.row), nameNote, yield* dropReaderHeartbeat(project, result.row), releaseNote, scopeReleaseNote].filter((note): note is string => !!note);
    return notes.length ? { ...result, notes: [...result.notes, ...notes] } : result;
  })));
  return yield* row?.machine === "local" && row.sleep ? withMachineLaunchLock(restartLockName(project.slug, row.name), close) : close;
});

/** States whose Pi may still be running its pi-until watches: a row that reported or landed keeps its Pi until closed. */
const WATCH_LIVE_STATES: readonly string[] = ["running", "silent", "nudged", "restarted", "reported", "verified", "landed"];
/** Open pi-until watches in a live row's journal, read on the row's own host; null when the check could not run. */
const liveRowWatches = (row: AgentRow) => Effect.gen(function* () {
  const env = yield* MusterEnv;
  if (!WATCH_LIVE_STATES.includes(row.state)) return [] as string[];
  if (row.machine === "local") {
    const journal = row.sessionFile ?? findSessionFile(row.cwd, row.sessionId, env.home);
    if (!journal) return null;
    return openUntilWatches([untilJournalText(journal), untilFinishedLines(readOrEmpty(untilTelemetryPath(env.home)))].join("\n"));
  }
  if (!row.sessionFile) return null;
  const machine = yield* machineConfig(row.machine);
  const runner = yield* Proc;
  const result = yield* sshProc(row.machine, machine, runner, env.home).run("node", ["-e", UNTIL_LINES_SCRIPT, row.sessionFile], { cwd: "/", timeoutMs: 10_000 });
  return result.code === 0 ? openUntilWatches(result.stdout) : null;
}).pipe(Effect.catch(() => Effect.succeed(null)));

const closeRow = (dir: string, params: AgentCloseInput) =>
  Effect.gen(function* () {
    const env = yield* MusterEnv;
    const project = yield* load(dir);
    yield* guardSideDesk(project, env.sessionId, "agent_close");
    const row = yield* findRow(project, params.name);
    yield* requireOwner(row, env.sessionId, params.takeover, project.slug);
    // Overthruster, 2026-10-20: a launcher stopped before allocation left its row launching, and close said only
    // "CLOSE is not allowed from launching". The owner pass marks a dead launch failed; say so.
    // A launch job with an outcome is over (an orphaned launch closes as `action`), and a row with no job record has none
    // in flight: only a launch still in flight is harmed by a close.
    if (row.state === "launching") {
      const jobs = yield* Effect.try({ try: () => readLaunchJobs(env.home), catch: error => new InputError({ message: `launch sidecar: ${String(error)}` }) });
      const inFlight = findLaunchJob(jobs, project.slug, row);
      if (inFlight) return yield* new InputError({ message: `agent_close refused: ${row.name} is launching and launch job ${inFlight.id} has no outcome yet; closing would kill a launch in flight. Wait for its result. If the job died, run project_status as the row's owner: it marks the launch failed, and agent_close then works; if the pane hosts a Pi, it names the adopt call instead. Nothing was closed` });
    }
    // drovr, 2026-10-12: closing Quartermaster killed its armed release watch with the pane. A live watch is duty.
    if (row.state !== "closed" && !params.dropWatches) {
      const watches = yield* liveRowWatches(row);
      if (watches?.length) return yield* new InputError({ message: `agent_close refused: ${row.name} has ${watches.length} pi-until watch(es) armed: ${watches.join("; ")}. A watch dies with its pane. Let them finish, have the row cancel them, or close with dropWatches: true; nothing was closed` });
    }
    const prPlan = yield* prCloseoutPlan(project, row, params);
    if (prPlan.kind === "refuse") return yield* new InputError({ message: prPlan.message });
    const prCwd = row.clone && existsSync(row.clone.source) ? row.clone.source : project.dir;
    const localWrap = row.machine === "local" ? yield* localWorkerWrap(row).pipe(Effect.orElseSucceed(() => [])) : [];
    if (row.state === "closed") {
      const scope = yield* stopWorkerScope(project, row, localWrap);
      if (row.machine === "local") yield* settlePriorLaunchFiles(dir, row);
      const scratch = yield* retireScratch(dir, row.name, params.takeover);
      const retirement = yield* retireClone(dir, row, params.force === true, params.takeover);
      const latest = (yield* load(dir)).agents.find(agent => agent.name === row.name)!;
      return { row: latest, restore: latest.restore ?? { cwd: row.cwd, argv: [], env: {} }, cloneError: retirement.cloneError, notes: [...scope, ...retirement.notes, ...(retirement.cloneError ? [retirement.cloneError] : []), ...scratch] };
    }
    if (row.machine !== "local") {
      // Packet and note sidecars live in the clone's git dir, which a harvested clone's removal deletes: ingest first.
      const ingest = yield* ingestRemotePackets(dir, row.owner);
      const failed = ingest.failedMachines.has(row.machine) ? [`machine ${row.machine} unreachable`] : ingest.notes.filter(note => note.includes(`ingest skipped for ${row.name}:`));
      if (failed.length) return yield* new InputError({ message: `agent_close refused: ${row.name}'s remote sidecars were not ingested (${failed.join("; ")}); nothing was closed. Fix the cause and close again` });
      const current = yield* load(dir);
      const result = yield* remoteClose(dir, current, yield* findRow(current, params.name), params);
      return result.row.state === "closed" ? { ...result, notes: [...result.notes, ...yield* settlePrCloseout(dir, row.name, prPlan, prCwd)] } : result;
    }
    const notes: string[] = [];
    const sessionFile = row.sessionFile ?? findSessionFile(row.cwd, row.sessionId, env.home);
    const selected = yield* sessionRestore(extensionsFor(project, row), sessionFile, project, row.role, (yield* loadRoster).roster);
    notes.push(...selected.notes);
    const profile = selected.profile;
    const restore: RestoreCommand = {
      cwd: row.cwd,
      argv: [...(localWrap.length ? [...localWrap, "pi"] : []), ...buildArgv({ kind: "restore", sessionId: row.sessionId, sessionFile, parentSessionFile: null, profile, musterExtension: project.musterExtension })],
      env: { ...agentEnv(project, row), ...(localWrap.length ? localScopeEnv(project, row) : {}) },
    };
    {
      yield* stepAgent(row.name, row.state, { type: "CLOSE" });
      if (row.pane) {
        const binding = row.pane;
        const holder = project.agents.find((other) => other.machine === row.machine && other.name !== row.name && other.state !== "closed" && sharesPane(binding, other.pane));
        const located = holder ? null : yield* locatePaneToClose(row.name, row.pane);
        if (holder) {
          notes.push(`pane ${row.pane.paneId} kept: ${holder.name} is bound to it`);
        } else if (located) {
          yield* refuseWorkingJudge(row, located, params.force);
          const tail = yield* paneRead(located.pane_id, CLOSE_READ_LINES).pipe(Effect.catch(() => Effect.succeed("")));
          const saved = join(closedDir(dir), `${row.name}-${env.now().getTime()}.txt`);
          mkdirSync(dirname(saved), { recursive: true });
          writeFileSync(saved, tail);
          notes.push(`last ${CLOSE_READ_LINES} lines saved to ${saved}`);
          notes.push(yield* closeOwnedPane(row.pane, dir, `agent_close ${row.name}`));
          // Bastion, 2026-10-28: the row closed and its name retired, but the Pi in a pane Muster did not open kept running.
          if (!row.pane.openedByMuster && paneProvesSession(located, row)) notes.push(`⚠ Pi still runs session ${row.sessionId} in pane ${located.pane_id}, which Muster did not open, so it stays. Its Rat King name is retired, so it gets no mail. Quit it (/quit in that pane) before any restore; restore then without pane`);
        } else {
          notes.push(`pane ${row.pane.paneId} already gone`);
        }
      }
    }
    // Pane I/O can overlap landing or another close. Transition the locked,
    // current row, not the snapshot read before closing the pane.
    const closed = yield* mutate(dir, (current) => Effect.gen(function* () {
      const latest = yield* findRow(current, row.name);
      yield* requireOwner(latest, env.sessionId, params.takeover, project.slug);
      if (latest.state === "closed") return [current, latest] as const;
      if (latest.sessionId !== row.sessionId || latest.cwd !== row.cwd || latest.pane?.terminalId !== row.pane?.terminalId) {
        return yield* new GuardFailed({ guard: "close-binding", message: `${row.name} changed session or pane during close; re-read its row before closing the replacement` });
      }
      const next: AgentRow = { ...withoutSleep(latest), state: yield* stepAgent(latest.name, latest.state, { type: "CLOSE" }), pane: null, sessionFile, restore, updatedAt: iso(env) };
      return [withRow(current, next), next] as const;
    }));

    notes.push(...yield* stopWorkerScope(project, row, localWrap));
    yield* settlePriorLaunchFiles(dir, closed);
    // Before the clone: scratch checkouts often borrow its git objects, and cannot be read once it is gone.
    const scratch = yield* retireScratch(dir, row.name, params.takeover);
    const retirement = yield* retireClone(dir, closed, params.force === true, params.takeover);
    notes.push(...retirement.notes);
    if (retirement.cloneError) notes.push(retirement.cloneError);
    notes.push(...scratch);
    notes.push(...yield* settlePrCloseout(dir, row.name, prPlan, prCwd));
    const final = yield* load(dir);
    notes.push(yield* publishTokens(final));
    return { row: final.agents.find(agent => agent.name === row.name)!, restore, cloneError: retirement.cloneError, notes };
  });

// ---------- packets ----------

export interface PacketReportInput {
  readonly dir: string;
  readonly agent: string;
  readonly owner: string;
  readonly cwd: string;
  readonly commit?: string | undefined;
  readonly artifact?: string | undefined;
  readonly summary: string;
  readonly checks: readonly CheckOutcome[];
  readonly deploy?: string | undefined;
  readonly proof?: string | undefined;
  readonly signals?: { working: string; failing: string; where: string } | undefined;
  readonly body?: string | undefined;
}

// A longer delimiter prevents worker-written backticks from closing our code.
const reportFence = (text: string): string => "`".repeat(Math.max(2, ...[...text.matchAll(/`+/g)].map(([run]) => run.length)) + 1);
const reportText = (text: string): string => `${reportFence(text)}\n${text}\n${reportFence(text)}`;
// GFM code spans leave entities literal and normalize newlines. Inline HTML code
// decodes entities instead: encode pipes before table splitting, braces before
// Svelte compilation, and Markdown punctuation before inline parsing. <br />
// keeps a multiline check in one source row while rendering its line breaks.
const reportCell = (text: string): string => {
  const cell = text.replace(/[&<>{}|`\\*_[\]~\r]/g, (char) => `&#${char.charCodeAt(0)};`).replace(/\n/g, "<br />");
  return `<code>${cell}</code>`;
};
const PEON_CUSTODY_LINE = "- Transcript custody: ";
const peonCustodyLine = (source: PeonPacketSource) => {
  const receipt = peonCurrentReceipt(source);
  return `${PEON_CUSTODY_LINE}${receipt ? `permanent raw-session export receipt ${reportCell(receipt.id)} (manifest SHA-256 ${reportCell(receipt.sha256)})` : peonCustodyAlarm(source)}`;
};

/**
 * Where a reported commit really is. A clone can move to a second branch after launch, and the row keeps the first
 * until packet_verify updates it, so naming the row's branch sent readers to the wrong one (#476).
 */
const reportedCommitPlace = (row: Pick<AgentRow, "clone">, cwd: string, commit: string) => Effect.gen(function* () {
  if (!row.clone) return undefined;
  const rowBranch = row.clone.branch;
  const found = yield* verifyCommitBranch(yield* Proc, cwd, commit, rowBranch).pipe(Effect.orElseSucceed(() => null));
  if (!found) return undefined;
  if (found.check.outcome === "fail") return "on no branch";
  return found.branch === "HEAD" ? "on a detached HEAD" : `on ${reportCell(found.branch ?? rowBranch)}`;
});

export function reportMarkdown(row: Pick<AgentRow, "name" | "lane" | "clone" | "cwd">, packet: Pick<Packet, "id" | "kind" | "artifact" | "checks" | "peon">, summary: string, body: string | undefined, delivery: Pick<PacketReportInput, "deploy" | "proof" | "signals"> = {}, commitPlace?: string): string {
  const title = `Packet ${packet.id.slice(0, 12)} from ${row.name}`;
  return [
    "---",
    `title: ${JSON.stringify(title)}`,
    `packet: ${JSON.stringify(packet.id)}`,
    `lane: ${JSON.stringify(row.lane)}`,
    "---",
    "",
    `# Packet ${packet.id.slice(0, 12)} from ${reportCell(row.name)}`,
    "",
    `- Lane: ${reportCell(row.lane)}`,
    `- Kind: ${packet.kind}`,
    `- Id: ${reportCell(packet.id)}${packet.kind === "artifact" ? ` (sha256 of ${reportCell(packet.artifact ?? "")})` : packet.peon ? ` (bundle commit ${reportCell(packet.peon.head)})` : ` (commit ${commitPlace ?? `on ${reportCell(row.clone?.branch ?? "the clone's branch")}`} in ${reportCell(row.cwd)})`}`,
    ...(packet.peon ? [
      `- Box: ${reportCell(packet.peon.box)}`,
      `- Peon: ${reportCell(packet.peon.peon)}`,
      `- Base: ${reportCell(packet.peon.base)}`,
      `- Bundle SHA-256: ${reportCell(packet.peon.bundle.sha256)}`,
      peonCustodyLine(packet.peon),
    ] : []),
    "",
    "## Summary",
    "",
    packet.peon ? reportCell(summary) : reportText(summary),
    "",
    "## Checks",
    "",
    "| Check | Outcome | Detail |",
    "| --- | --- | --- |",
    ...packet.checks.map((check) => `| ${reportCell(check.name)} | ${reportCell(check.outcome)} | ${reportCell(check.detail ?? "")} |`),
    "",
    ...(delivery.deploy ? ["## Deploy", "", reportText(delivery.deploy), ""] : []),
    ...(delivery.proof ? ["## Live proof", "", reportText(delivery.proof), ""] : []),
    ...(delivery.signals ? ["## Signals", "", `- Working: ${reportCell(delivery.signals.working)}`, `- Failing: ${reportCell(delivery.signals.failing)}`, `- Where: ${reportCell(delivery.signals.where)}`, ""] : []),
    ...(body?.trim() ? ["## Notes", "", reportText(body), ""] : []),
  ].join("\n");
}

export const packetReport = (params: PacketReportInput) =>
  Effect.gen(function* () {
    const env = yield* MusterEnv;
    const intercom = yield* Comms;
    const proc = yield* Proc;
    if (!params.commit === !params.artifact) return yield* input("packet_report needs exactly one of commit or artifact");
    if (process.env.MUSTER_MACHINE && process.env.MUSTER_MACHINE !== "local") return yield* remoteReport(params);
    yield* recall(params.dir, { rows: [params.agent] });
    yield* findRow(yield* load(params.dir), params.agent);
    let id: string;
    let artifact: string | null = null;
    if (params.commit) {
      id = yield* reportCommit(params.cwd, params.commit);
    } else {
      artifact = yield* requireAbsolute("artifact", params.artifact as string);
      if (!existsSync(artifact)) return yield* input(`artifact ${artifact} does not exist`);
      id = sha256File(artifact);
    }
    yield* recall(params.dir, { packet: id });
    const project = yield* load(params.dir);
    const row = yield* findRow(project, params.agent);
    const known = project.packets.some((packet) => packet.id === id);
    const open = known ? [] : openPacketsOf(project, row.name);
    const earlier = yield* packetBuiltOn(open, { id, kind: params.commit ? "commit" : "artifact" }, earlierId =>
      proc.run("git", ["merge-base", "--is-ancestor", earlierId, id], { cwd: params.cwd }).pipe(Effect.map(result => result.code === 0)));
    // A chain below the packet this one builds on lands with it, so only a report that builds on none names separate ones.
    const separate = separateNote(earlier ? [] : open);
    const report = join(reportsDir(params.dir), row.lane, `${row.name}-${id.slice(0, 12)}.svx`);
    const commitPlace = params.commit ? yield* reportedCommitPlace(row, params.cwd, id) : undefined;
    const now = iso(env);
    const draft = { id, kind: params.commit ? ("commit" as const) : ("artifact" as const), artifact, checks: [...params.checks] };
    const saved = yield* mutate(params.dir, (current) =>
      Effect.gen(function* () {
        const latest = yield* findRow(current, params.agent);
        const prior = current.packets.find((packet) => packet.id === id);
        // A packet's id is its commit, so a second row naming the same commit would overwrite the first
        // row's packet (drovr: a read-only judge reviewing a worker's head). A reviewer reports its verdict file.
        if (prior && prior.agent !== latest.name) {
          return yield* new GuardFailed({ guard: "packet-owner", message: `commit ${id.slice(0, 12)} is already ${prior.agent}'s packet; a reviewer reports its verdict as an artifact (packet_report artifact: <absolute path>), not the commit it reviewed` });
        }
        if (prior && TERMINAL_PACKET_STATES.includes(prior.state)) {
          return yield* input(`packet ${id.slice(0, 12)} is already ${prior.state}; commit a new change for rework`);
        }
        let supersedes = prior?.supersedes ?? null;
        if (!prior) {
          const pending = openPacketsOf(current, latest.name).map(packet => packet.id).join(" ");
          if (pending !== open.map(packet => packet.id).join(" ")) return yield* input("earlier packet changed during reporting; retry packet_report");
          supersedes = earlier?.id ?? null;
        }
        const packet: Packet = {
          ...draft,
          supersedes,
          lane: latest.lane,
          agent: latest.name,
          report,
          state: "reported",
          verification: null,
          landedAs: null,
          gate: null,
          reportedAt: prior?.reportedAt ?? now,
          updatedAt: now,
        };
        const reportingAgain = latest.state === "reported" || latest.state === "verified" || latest.state === "landed";
        const livePane = reportingAgain && latest.pane ? yield* locatePane(latest.pane) : null;
        if (reportingAgain && !livePane?.agent) {
          return yield* new GuardFailed({
            guard: "pane-live",
            message: `${latest.name} is ${latest.state}; reporting again needs its bound pane ${latest.pane?.paneId ?? "(none)"} to host a live agent, and Herdr reports none. Run project_status to rebind a moved pane, or restore the agent.`,
          });
        }
        const state = yield* stepAgent(latest.name, latest.state, { type: "REPORT", paneLive: !!livePane?.agent });
        const next: AgentRow = { ...latest, state, updatedAt: now };
        mkdirSync(dirname(report), { recursive: true });
        writeFileSync(report, reportMarkdown(latest, draft, params.summary, params.body, params, commitPlace));
        return [withPacket(withRow(current, next), packet), { packet, owner: latest.owner }] as const;
      }),
    );
    const message = `🐑 packet ${id.slice(0, 12)} from ${row.name} (${row.lane}): ${(params.summary.trim().split("\n")[0] ?? "").slice(0, 200).replace(/[.\s]+$/, "")}. Report: ${report}${separate ? `\n${separate}` : ""}`;

    const notice = yield* deliverOwnerItem({ owner: saved.owner, home: env.home, session: env.sessionId, project: project.slug,
      item: { author: env.sessionId, lane: row.lane, kind: "action", title: `Packet ${id.slice(0, 12)} from ${row.name}: ${params.summary.trim().split("\n")[0] ?? ""}`, refs: [report], body: message },
      comms: intercom, send: intercom.send, message });
    return { packet: saved.packet, delivery: notice.delivery, notice };
  });

/** Only the custody line changes; the summary and original check claims stay byte-identical. */
const attachPeonReceipt = (packet: Packet, source: PeonPacketSource, receipt: PeonExportReceipt, now: string) => Effect.gen(function* () {
  const peon: PeonPacketSource = { ...source, exportReceipts: [...source.exportReceipts, { ...receipt, attachedAt: now }] };
  const report = yield* readPeonReport(packet);
  const lines = report.split("\n");
  const index = lines.findIndex(line => line.startsWith(PEON_CUSTODY_LINE));
  if (index === -1) return yield* new StoreError({ path: packet.report, message: "cannot attach receipt: restore the original packet report custody line and retry" });
  const custody = peonCustodyLine(peon);
  if (lines[index] !== custody) {
    lines[index] = custody;
    yield* Effect.try({
      try: () => {
        const temp = `${packet.report}.${randomUUID()}.tmp`;
        try { writeFileSync(temp, lines.join("\n"), { mode: 0o600, flag: "wx" }); renameSync(temp, packet.report); }
        finally { rmSync(temp, { force: true }); }
      },
      catch: error => new StoreError({ path: packet.report, message: `cannot update report custody; fix report directory access and retry: ${String(error)}` }),
    });
  }
  return { ...packet, peon, updatedAt: now };
});

/** Owner-side intake; a box has no catalog row, Pi session, or clone to report from. */
export const packetIntake = (dir: string, raw: unknown) => Effect.gen(function* () {
  const env = yield* MusterEnv;
  const { lane: slug, result } = yield* decodePeonIntake(raw).pipe(Effect.mapError(error => input(`invalid peon result; fix the intake fields and retry: ${error.message}`)));
  const project = yield* load(dir);
  yield* guardSideDesk(project, env.sessionId, "packet_intake");
  const { summary, checks, exportReceipt, ...source } = result;
  if (source.head === source.base) return yield* input("peon result head equals base: nothing to land; submit a bundle with a new commit");
  const key = peonKey(source.box, source.head);
  const id = `peon-${key}`;
  const response = (packet: Packet, repeated: boolean, note: string | null) => ({ packet, repeated, note });
  return yield* mutate(dir, current => Effect.gen(function* () {
    const prior = current.packets.find(packet => packet.peon?.box === source.box && packet.peon.head === source.head);
    const now = iso(env);
    if (prior?.peon) {
      const conflict = prior.lane !== slug ? "lane" : prior.peon.repo !== source.repo ? "repo" : prior.peon.bundle.sha256 !== source.bundle.sha256 ? "bundle sha256" : null;
      if (conflict) return yield* new GuardFailed({ guard: "peon-intake-conflict", message: `intake ${conflict} conflicts with packet ${prior.id}; replay with the recorded ${conflict}, or report a different (box, head)` });
      if (!exportReceipt || prior.peon.exportReceipts.some(receipt => samePeonReceipt(receipt, exportReceipt))) {
        return [current, response(prior, true, peonCustodyAlarm(prior.peon))] as const;
      }
      const updated = yield* attachPeonReceipt(prior, prior.peon, exportReceipt, now);
      return [withPacket(current, updated), response(updated, true, `attached permanent raw-session export receipt ${exportReceipt.id}`)] as const;
    }
    const lane = yield* findLane(current, slug);
    if (current.mode !== "rift-merge") return yield* input("peon packet intake requires a rift-merge project; choose a rift-merge lane for the source checkout");
    yield* peonSourceRepo(current, lane, source.repo);
    const agent = `peon-${key.slice(0, 24)}`;
    const report = join(reportsDir(dir), lane.slug, `${id}.svx`);
    const peon: PeonPacketSource = { ...source, owner: env.sessionId, exportReceipts: exportReceipt ? [{ ...exportReceipt, attachedAt: now }] : [] };
    const packet: Packet = { id, kind: "commit", lane: lane.slug, agent, peon, artifact: null, report, checks,
      state: "reported", verification: null, gate: null, supersedes: null, landedAs: null, reportedAt: now, updatedAt: now };
    yield* Effect.try({
      try: () => {
        mkdirSync(dirname(report), { recursive: true });
        writeFileSync(report, reportMarkdown({ lane: lane.slug, name: agent, clone: null, cwd: source.repo }, packet, summary, undefined), { mode: 0o600 });
      },
      catch: error => new StoreError({ path: report, message: `cannot write peon packet report; fix report directory access and retry: ${String(error)}` }),
    });
    return [withPacket(current, packet), response(packet, false, peonCustodyAlarm(peon))] as const;
  }));
});

/** Resolve evidence where the repository lives, including remote workers and retired clones. */
const packetEvidenceSource = (project: Project, lane: Lane | undefined, row: AgentRow, packet: Packet) => Effect.gen(function* () {
  const proc = yield* Proc;
  const env = yield* MusterEnv;
  const localSource = sourceOf(project, lane, row);
  const ownBranch = lane?.base?.startsWith("refs/heads/") && existsSync(localSource);
  const machine = row.machine === "local" || ownBranch ? undefined : yield* machineConfig(row.machine);
  const source = machine ? mapPath(localSource, machine) : localSource;
  const run = machine ? sshProc(row.machine, machine, proc, env.home) : proc;
  // The lane's base names a branch of the lane's repo; a worker in another repo is compared with that repo's own default.
  if (row.machine === "local" && !row.clone && (yield* workedElsewhere(row.cwd, source, packet.id))) return { source: row.cwd, run: proc, laneBase: undefined };
  return { source, run, laneBase: lane?.base };
});

const packetEvidenceRepo = (project: Project, lane: Lane | undefined, row: AgentRow, packet: Packet) => Effect.gen(function* () {
  const { source, run, laneBase } = yield* packetEvidenceSource(project, lane, row, packet);
  const git = (...args: string[]) => must("git", args, { cwd: source }).pipe(Effect.provideService(Proc, run));
  const laneBranch = branchBase(laneBase);
  let baseRef: string;
  let localSha: string | undefined; // Where landings go before anybody pushes them.
  if (laneBranch === null && laneBase) {
    baseRef = laneBase; // A pinned SHA has no changing remote tip.
  } else {
    const landing = yield* landingBase(source, laneBranch).pipe(Effect.provideService(Proc, run));
    baseRef = landing.hasRemote ? `refs/remotes/${landing.remote}/${landing.branch}` : `refs/heads/${landing.branch}`;
    const local = landing.hasRemote ? yield* run.run("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${landing.branch}^{commit}`], { cwd: source }) : null;
    if (local?.code === 0) localSha = local.stdout.trim();
    if (landing.hasRemote) yield* git("fetch", "--no-tags", "--", landing.remote, `+refs/heads/${landing.branch}:${baseRef}`);
  }
  const baseSha = (yield* git("rev-parse", "--verify", `${baseRef}^{commit}`)).trim();
  return { source, run, baseRef, baseSha, localSha };
});

const packetEvidenceDiff = (project: Project, lane: Lane | undefined, row: AgentRow, packet: Packet) => Effect.gen(function* () {
  const repo = yield* packetEvidenceRepo(project, lane, row, packet);
  // The source may not contain the packet yet. Read its patch from the worker checkout instead.
  const inSource = (yield* repo.run.run("git", ["cat-file", "-e", `${packet.id}^{commit}`], { cwd: repo.source })).code === 0;
  const proc = yield* Proc;
  const env = yield* MusterEnv;
  const machine = row.machine === "local" ? undefined : yield* machineConfig(row.machine);
  const run = inSource ? repo.run : machine ? sshProc(row.machine, machine, proc, env.home) : proc;
  const cwd = inSource ? repo.source : row.cwd;
  const git = (...args: string[]) => must("git", args, { cwd }).pipe(Effect.provideService(Proc, run));
  const comparisonBase = repo.baseSha;
  const sourcePath = machine ? mapPath(sourceOf(project, lane, row), machine) : repo.source;
  const has = (sha: string) => run.run("git", ["cat-file", "-e", `${sha}^{commit}`], { cwd }).pipe(Effect.map(result => result.code === 0));
  if (!(yield* has(comparisonBase))) yield* git("fetch", "-q", "--", sourcePath, comparisonBase);
  // The local tip only improves the choice below; a failed fetch leaves the base from origin.
  if (repo.localSha && !(yield* has(repo.localSha))) yield* run.run("git", ["fetch", "-q", "--", sourcePath, repo.localSha], { cwd }).pipe(Effect.ignore);
  const cloneBase = row.clone?.base?.sha;
  const { sha: diffBaseSha, reason } = yield* git("merge-base", comparisonBase, packet.id).pipe(
    Effect.map(output => ({ sha: output.trim(), reason: "merge-base with" })),
    Effect.catch(error => error.code === 1 && cloneBase
      ? Effect.succeed({ sha: cloneBase, reason: "clone base; no merge-base with" })
      : Effect.fail(error)),
  );
  const baseName = repo.baseRef.replace(/^refs\/remotes\//, "");
  // A project that lands on its local base and seldom pushes leaves origin far behind: one brief carried two months of landed
  // work (calendar desk, 2027-01-01). What is on the local base has landed too, so the nearer of the two merge-bases counts.
  let start = { sha: diffBaseSha, label: `${reason} ${baseName}`, on: baseName };
  if (repo.localSha) {
    const local = yield* run.run("git", ["merge-base", repo.localSha, packet.id], { cwd });
    const sha = local.stdout.trim();
    if (local.code === 0 && sha !== diffBaseSha && (yield* run.run("git", ["merge-base", "--is-ancestor", diffBaseSha, sha], { cwd })).code === 0) {
      const on = `local ${baseName.replace(/^[^/]+\//, "")}`;
      start = { sha, label: `merge-base with ${on}; ${baseName} is older`, on };
    }
  }
  // Fleet issue #126: a packet already on the base (an earlier landing carried it) has itself as merge-base, and the
  // judge got an empty diff. Diff from the nearest earlier packet of the same row instead, then the clone base.
  const packetSha = (yield* git("rev-parse", `${packet.id}^{commit}`)).trim();
  let picked = { sha: start.sha, label: start.label };
  if (start.sha === packetSha) {
    const isAncestor = (a: string) => run.run("git", ["merge-base", "--is-ancestor", a, packetSha], { cwd }).pipe(Effect.map(result => result.code === 0));
    let nearest: { sha: string; distance: number } | null = null;
    for (const earlier of project.packets.filter(other => other.agent === packet.agent && other.id !== packet.id && other.kind === "commit")) {
      const known = (yield* run.run("git", ["cat-file", "-e", `${earlier.id}^{commit}`], { cwd })).code === 0;
      if (!known || !(yield* isAncestor(earlier.id))) continue;
      const distance = Number((yield* git("rev-list", "--count", `${earlier.id}..${packetSha}`)).trim());
      if (distance > 0 && (!nearest || distance < nearest.distance)) nearest = { sha: earlier.id, distance };
    }
    if (nearest) picked = { sha: nearest.sha, label: `previous packet ${nearest.sha.slice(0, 12)}; the packet is already on ${start.on}` };
    else if (cloneBase && cloneBase !== packetSha && (yield* isAncestor(cloneBase))) picked = { sha: cloneBase, label: `clone base; the packet is already on ${start.on}` };
    // Never start behind origin's merge-base: a rebased worker's undoing of landed work would vanish from the diff. Nor at the
    // packet itself, where a worker without a clone that commits straight on the local base would get an empty one.
    if (diffBaseSha !== packetSha && (picked.sha === packetSha || (yield* run.run("git", ["merge-base", "--is-ancestor", picked.sha, diffBaseSha], { cwd })).code === 0))
      picked = { sha: diffBaseSha, label: `${reason} ${baseName}` };
  }
  const diffBase = `${picked.sha.slice(0, 12)} (${picked.label})`;
  const paths = (yield* git("diff", "--no-renames", "--name-only", "-z", picked.sha, packet.id, "--")).split("\0").filter(Boolean);
  const diff = yield* git("diff", "--no-ext-diff", "--no-textconv", picked.sha, packet.id, "--");
  // Hoover's ask on #126: an empty diff fails the brief rather than shipping a judge nothing to read.
  if (!diff.trim()) return yield* new GuardFailed({ guard: "review-diff", message: `the packet diff from ${diffBase} is empty; build the review brief by hand from the packet's real parent` });
  return { baseSha: repo.baseSha, diffBaseSha: picked.sha, diffBase, paths, diff };
});

/** Legacy snapshots didn't save their diff base and could have used the clone base instead of the older merge-base. */
const nearestBase = (run: ProcShape, cwd: string, mergeBase: string, cloneBase: string | null | undefined, packetId: string) => Effect.gen(function* () {
  if (!cloneBase || cloneBase === mergeBase) return mergeBase;
  const ancestor = (a: string, b: string) => run.run("git", ["merge-base", "--is-ancestor", a, b], { cwd }).pipe(Effect.map(result => result.code === 0));
  return (yield* ancestor(cloneBase, packetId)) && (yield* ancestor(mergeBase, cloneBase)) ? cloneBase : mergeBase;
});

/** Landing alarms never reopen a worker clone, including owner-attested landings. */
const packetEvidenceLines = (project: Project, lane: Lane | undefined, row: AgentRow, packet: Packet) => Effect.gen(function* () {
  const { source, run } = yield* packetEvidenceSource(project, lane, row, packet);
  const git = (...args: string[]) => must("git", args, { cwd: source }).pipe(Effect.provideService(Proc, run));
  // Count the diff the judge saw. A new merge-base after landing may be the packet itself.
  const base = packet.verification?.baseSha ?? row.clone?.base?.sha ?? `${packet.id}^`;
  const diffBase = packet.verification?.diffBaseSha ?? (yield* nearestBase(run, source,
    (yield* git("merge-base", base, packet.id)).trim(), row.clone?.base?.sha, packet.id));
  return changedLines(yield* git("diff", "--no-ext-diff", "--no-textconv", "--numstat", diffBase, packet.id, "--"));
});

const readPeonReport = (packet: Packet) => Effect.try({
  try: () => decodePacketReportText(readFileSync(packet.report, "utf8")),
  catch: () => new PacketCheckFailed({ packet: packet.id, message: "peon packet report is missing or unreadable; restore the recorded report file and retry",
    failures: [`report file: restore ${packet.report}`] }),
});

const blindReviewPrompt = (file: string) =>
  `Blind review brief: ${file}. For a packet over 200 changed lines or with a named risk, run agent_launch role:"judge" with brief:"${file}" and no prompt.`;

const verifyPeonPacket = (project: Project, packet: Packet & { peon: PeonPacketSource }) => Effect.gen(function* () {
  const env = yield* MusterEnv;
  const lane = yield* findLane(project, packet.lane);
  const source = yield* peonSourceRepo(project, lane, packet.peon.repo);
  return yield* withPeonBundle(packet, source, lane, proof => Effect.gen(function* () {
    const report = yield* readPeonReport(packet);
    const checks: readonly CheckOutcome[] = [...proof.checks, { name: "report file", outcome: "pass", detail: packet.report }];
    const paths = (yield* proof.compare("paths")).split("\0").filter(Boolean);
    const diff = yield* proof.compare("diff");
    const reviewDir = join(env.home, ".local", "state", "muster", "reviews", project.slug);
    const reviewFile = join(reviewDir, `${packet.id}.md`);
    yield* Effect.try({
      try: () => {
        mkdirSync(reviewDir, { recursive: true, mode: 0o700 });
        chmodSync(reviewDir, 0o700);
        if (existsSync(reviewFile)) chmodSync(reviewFile, 0o600);
        writeFileSync(reviewFile, reviewBrief({ packet: packet.id, report, diff }), { mode: 0o600 });
      },
      catch: error => new StoreError({ path: reviewFile, message: String(error) }),
    });
    const verified = yield* mutate(project.dir, current => Effect.gen(function* () {
      const latest = yield* findPacket(current, packet.id);
      const state = yield* stepPacket(latest.id, latest.state, { type: "VERIFY" });
      const now = iso(env);
      const next: Packet = { ...latest, state, verification: { at: now, checks, baseSha: proof.baseSha, paths }, updatedAt: now };
      return [withPacket(current, next), next] as const;
    }));
    return { packet: verified, checks, reviewFile, note: [peonCustodyAlarm(packet.peon), blindReviewPrompt(reviewFile)].filter(Boolean).join("\n") };
  }));
});

export const packetVerify = (dir: string, id: string) =>
  Effect.gen(function* () {
    const env = yield* MusterEnv;
    yield* recall(dir, { packet: id });
    let project = yield* load(dir);
    let ingestNotes: string[] = [];
    if (!project.packets.some(packet => packet.id === id || (id.length >= 7 && packet.id.startsWith(id)))) {
      ingestNotes = (yield* ingestRemotePackets(dir)).notes;
      project = yield* load(dir);
    }
    const packet = yield* findPacket(project, id).pipe(Effect.mapError(error => error._tag === "NotFound" && ingestNotes.length
      ? new NotFound({ ...error, message: `${error.message}; ${ingestNotes.join("; ")}` }) : error));
    if (packet.peon) return yield* verifyPeonPacket(project, { ...packet, peon: packet.peon });
    const row = yield* findRow(project, packet.agent);
    const lane = project.lanes.find((candidate) => candidate.slug === packet.lane);
    const { checks, branch } = row.machine === "local" ? yield* verifyPacket(project, lane, row, packet) : yield* verifyRemotePacket(project, lane, row, packet);
    const failed = failures(checks);
    if (failed.length > 0) {
      const artifactChanged = packet.kind === "artifact" && failed.some(check => check.name === "artifact hash" && check.detail?.startsWith("sha256 is "));
      const recovery = artifactChanged ? "; the file changed after packet_report: record this packet `rejected` with evidence, then have the worker packet_report the current file" : "";
      return yield* new PacketCheckFailed({
        packet: packet.id,
        failures: failed.map((check) => `${check.name}: ${check.detail ?? "failed"}`),
        message: `packet ${packet.id.slice(0, 12)} failed ${failed.length} check(s)${recovery}`,
      });
    }
    const snapshotResult = packet.kind === "commit" ? yield* packetEvidenceDiff(project, lane, row, packet).pipe(
      Effect.map(snapshot => ({ snapshot, note: null as string | null })),
      Effect.catch(error => Effect.succeed({ snapshot: null, note: `evidence snapshot unavailable: ${error.message}; stale-evidence check off for this packet` })),
    ) : { snapshot: null, note: null };
    const { snapshot } = snapshotResult;
    let reviewFile: string | null = null;
    if (snapshot) {
      const reviewDir = join(env.home, ".local", "state", "muster", "reviews", project.slug);
      reviewFile = join(reviewDir, `${packet.id}.md`);
      const briefPath = row.brief;
      const brief = briefPath ? yield* Effect.gen(function* () {
        if (row.machine === "local") return watchdogHead(briefPath, 60 * 1024);
        const machine = yield* machineConfig(row.machine);
        const proc = yield* Proc;
        return yield* must("head", ["-c", String(60 * 1024), "--", briefPath], { cwd: "/", timeoutMs: 10_000 }).pipe(
          Effect.provideService(Proc, sshProc(row.machine, machine, proc, env.home)),
        );
      }).pipe(Effect.orElseSucceed(() => "[Lane brief unavailable on the row machine; inspect before review.]")) : undefined;
      yield* Effect.try({
        try: () => {
          mkdirSync(reviewDir, { recursive: true, mode: 0o700 });
          chmodSync(reviewDir, 0o700);
          if (existsSync(reviewFile!)) chmodSync(reviewFile!, 0o600);
          writeFileSync(reviewFile!, reviewBrief({ packet: packet.id,
            ...(briefPath ? { briefPath, brief } : {}),
            report: readFileSync(packet.report, "utf8"), diff: snapshot.diff, diffBase: snapshot.diffBase }), { mode: 0o600 });
        },
        catch: error => new StoreError({ path: reviewFile!, message: String(error) }),
      });
    }
    const verified = yield* mutate(dir, (current) =>
      Effect.gen(function* () {
        const latest = yield* findPacket(current, packet.id);
        if (TERMINAL_PACKET_STATES.includes(latest.state)) return yield* input(`packet ${packet.id.slice(0, 12)} is already ${latest.state}`);
        const agent = yield* findRow(current, packet.agent);
        if (branch && agent.clone && (agent.cwd !== row.cwd || agent.clone.branch !== row.clone?.branch)) {
          return yield* input(`agent ${agent.name} clone changed during verification; retry packet_verify`);
        }
        if (branch && agent.clone) checks.push({ name: "clone branch", outcome: "pass", detail: `updated to ${branch} (was ${agent.clone.branch})` });
        const next: Packet = { ...latest, state: "verified", verification: { at: iso(env), checks, ...(snapshot ? { baseSha: snapshot.baseSha, diffBaseSha: snapshot.diffBaseSha, paths: snapshot.paths } : {}) }, updatedAt: iso(env) };
        const state = agent.state === "reported" ? yield* stepAgent(agent.name, agent.state, { type: "VERIFY" }) : agent.state;
        const withAgent = withRow(current, {
          ...agent, state,
          clone: branch && agent.clone ? { ...agent.clone, branch } : agent.clone,
          updatedAt: iso(env),
        });
        return [withPacket(withAgent, next), next] as const;
      }),
    );
    return { packet: verified, checks, reviewFile, note: [
      branch && row.clone ? `updated clone.branch to ${branch} (was ${row.clone.branch})` : null,
      snapshotResult.note,
      reviewFile ? `${blindReviewPrompt(reviewFile)} The brief parameter copies it to a remote judge's machine; a prompt path does not.` : null,
    ].filter(Boolean).join("\n") || null };
  });

export type LandOutcome = "committed" | "rejected" | "no_changes";

export interface PacketLandInput {
  readonly id: string;
  readonly corrects?: string | undefined;
  readonly takeover?: boolean | undefined;
  readonly outcome?: LandOutcome | undefined;
  readonly gate?: string | undefined;
  readonly landedAs?: string | undefined;
  readonly review?: string | undefined;
  readonly attested?: boolean | undefined;
  readonly evidence?: string | undefined;
  readonly message?: string | undefined;
}

const runGate = (source: string, gate: string, context: {
  readonly project: Project;
  readonly tree: string;
  readonly head: string;
  readonly branch: string;
  readonly receiptPath: string;
  readonly savedReceipt: string;
}) =>
  Effect.gen(function* () {
    const { project, tree, head, branch, receiptPath, savedReceipt } = context;
    const env = yield* MusterEnv;
    const proc = yield* Proc;
    const runner = yield* fleetRunner(source);
    // Our child processes get a socket as stdin. Bash with a socket there takes itself for a remote shell and reads
    // ~/.bashrc, even for `bash -c`, so tests that pass by hand failed in a gate (pennywise desk, 2026-12-23).
    const command = ["sh", "-c", `exec </dev/null; ${gate}`];
    if (runner) {
      const result = yield* proc.run(runner.command, [
        ...runner.prefix, "gate", "--project", project.slug,
        "--repo", basename(source), "--source", source, "--tree", tree,
        "--head", head, "--branch", branch, "--wait", "1200", "--receipt", receiptPath,
        "--", ...command,
      ], { cwd: source, timeoutMs: gateTimeoutMs(project) }).pipe(
        Effect.mapError((error) => gateTimedOut(project)(error) ?? new GuardFailed({ guard: "gate-runner", message: error.message })),
      );
      if (!existsSync(receiptPath)) {
        if (result.code === 75) {
          const queue = yield* fleetStatus(source, runner).pipe(
            Effect.map((status) => busyQueue(status, project.slug, basename(source), env.now().getTime())),
            Effect.catch(() => Effect.succeed(null)),
          );
          return yield* new GuardFailed({ guard: "busy", message: `fleet-compute gate admission busy (wait 1200 expired)${queue ? `; ${queue}` : ""}` });
        }
        return yield* new GuardFailed({ guard: "gate-runner", message: `gate runner exited ${result.code} without a receipt:\n${(result.stdout + result.stderr).trim().slice(-1500)}` });
      }
      // Keep failure and lost-run receipts too, not just successful landings.
      yield* Effect.try({
        try: () => copyFileSync(receiptPath, savedReceipt),
        catch: (error) => new GuardFailed({ guard: "gate-runner", message: `cannot save gate receipt: ${String(error)}` }),
      });
      const receipt = yield* Effect.try({
        try: () => Schema.decodeUnknownSync(GateReceipt)(JSON.parse(readFileSync(receiptPath, "utf8"))),
        catch: (error) => new GuardFailed({ guard: "gate-runner", message: `invalid gate receipt: ${String(error)}` }),
      });
      if (receipt.tree !== tree) return yield* new GuardFailed({ guard: "gate-tree", message: `gate receipt tree ${receipt.tree} differs from merged tree ${tree}` });
      if (receipt.exit === null) return yield* new GuardFailed({ guard: "gate-runner", message: `gate run lost: ${receipt.lostReason ?? "unknown reason"}` });
      return { ...result, code: receipt.exit, receipt };
    }
    // The CLI owns registration and sampling. Pi gets no timer or admission loop.
    const result = yield* proc.run(process.execPath, [fileURLToPath(new URL("../bin/muster-heavy.ts", import.meta.url)), "--", ...command], {
      cwd: source, timeoutMs: gateTimeoutMs(project), env: { HOME: env.home },
    }).pipe(Effect.mapError(error => gateTimedOut(project)(error) ?? error));
    return { ...result, receipt: null };
  });

/** Prove packet content in a committed tree, never in the caller's dirty checkout. */
const proveLandingContent = (source: string, workerBase: string | undefined, head: string, target: string) =>
  Effect.gen(function* () {
    const proc = yield* Proc;
    // HEAD's merge-base with an ancestor packet is the packet itself (an empty
    // diff). Use the worker's recorded starting point instead.
    const base = workerBase
      ? (yield* git(source, "merge-base", head, workerBase)).trim()
      : (yield* git(source, "rev-parse", `${head}^`)).trim();
    const paths = (yield* git(source, "diff", "--no-ext-diff", "--no-textconv", "--name-only", "--no-renames", "-z", base, head)).split("\0").filter(Boolean);
    if (!paths.length) return;
    const differing = (yield* git(source, "--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv", "--name-only", "--no-renames", "-z", head, target, "--", ...paths)).split("\0").filter(Boolean);
    if (!differing.length) return;
    const gitDir = (yield* git(source, "rev-parse", "--absolute-git-dir")).trim();
    const scratch = mkdtempSync(join(gitDir, "muster-content-"));
    try {
      const patch = join(scratch, "packet.patch");
      writeFileSync(patch, yield* git(source, "diff", "--no-ext-diff", "--no-textconv", "--binary", "--full-index", "--no-renames", base, head));
      const env = { GIT_INDEX_FILE: join(scratch, "index") };
      yield* must("git", ["read-tree", target], { cwd: source, env });
      const reverse = yield* proc.run("git", ["apply", "--cached", "--check", "-R", patch], { cwd: source, env });
      if (reverse.code !== 0) return yield* new GuardFailed({ guard: "landing-content", message: `ancestor but content missing in ${differing.map(path => JSON.stringify(path)).join(", ")}` });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

type RiftTarget =
  | { readonly kind: "clone"; readonly lane: Lane | undefined; readonly row: AgentRow }
  | { readonly kind: "bundle"; readonly lane: Lane; readonly source: string; readonly head: string; readonly base: string; readonly importHead: Effect.Effect<void, PacketCheckFailed> };

const sourceGitDir = (source: string) => git(source, "rev-parse", "--absolute-git-dir").pipe(Effect.map(output => output.replace(/\r?\n$/, "")));
const sourceLandBusy = (packet: Packet, source: string) => ({
  packet, note: `Source ${source} is busy with another landing; retry packet_land after it finishes. Nothing was changed.`, notes: [],
});

const riftMerge = (project: Project, packet: Packet, params: PacketLandInput, target: RiftTarget) =>
  Effect.gen(function* () {
    const proc = yield* Proc;
    const row = target.kind === "clone" ? target.row : null;
    const branch = target.kind === "bundle" ? target.head : target.row.clone?.branch;
    if (branch === undefined) return yield* input(`${row?.name} has no clone branch; rift-merge lands only clone work`);
    const source = target.kind === "bundle" ? target.source : sourceOf(project, target.lane, target.row);
    const packetHead = target.kind === "bundle" ? target.head : packet.id;
    const gitDir = yield* sourceGitDir(source);
    if (existsSync(join(gitDir, "MERGE_HEAD"))) return yield* new GuardFailed({ guard: "merge", message: `source ${source} already has a merge in progress; leave it to its owner` });
    const laneBase = branchBase(target.lane?.base);
    const tag = yield* tagBase(proc.run, source, laneBase);
    if (tag) return yield* new GuardFailed({ guard: "landing-branch", message: tagRefusal(target.lane, tag, source, packetHead) });
    const landing = yield* landingBase(source, laneBase);
    const landingBranch = landing.branch;
    const checkedOut = yield* proc.run("git", ["symbolic-ref", "--quiet", "HEAD"], { cwd: source });
    if (checkedOut.code !== 0 || checkedOut.stdout.trim() !== `refs/heads/${landingBranch}`) {
      // peons, 2026-12-25: a box packet its PR had already merged was refused because the source works on another branch.
      // Recording it touches no checkout, so the refs the source already holds are enough proof.
      if (target.kind === "bundle") {
        const refs = [...(landing.hasRemote ? [`refs/remotes/${landing.remote}/${landingBranch}`] : []), ...(landing.remoteNamed ? [] : [`refs/heads/${landingBranch}`])];
        for (const ref of refs) {
          if ((yield* proc.run("git", ["merge-base", "--is-ancestor", packetHead, ref], { cwd: source })).code !== 0) continue;
          const tip = (yield* git(source, "rev-parse", ref)).trim();
          yield* proveLandingContent(source, target.base, packetHead, tip);
          return { landedAs: tip, note: `already on ${ref.replace(/^refs\/(?:remotes|heads)\//, "")}; content proven; nothing merged`, gate: null, gateRan: false };
        }
      }
      const actual = checkedOut.code === 1 ? "HEAD is detached" : checkedOut.code === 0 ? `HEAD is on ${checkedOut.stdout.trim()}` : "cannot read the branch at HEAD";
      return yield* new GuardFailed({ guard: "landing-branch", message: `source ${source}: ${actual}; check out the lane's landing branch ${landingBranch} and retry packet_land${target.kind === "bundle" && landing.hasRemote ? `. If a PR already merged it, git fetch ${landing.remote} first and retry` : ""}` });
    }
    const dirtyOutput = yield* git(source, "status", "--porcelain=v1", "-z", "--untracked-files=no");
    // Both ends of a rename are dirty: a merge must not overwrite either.
    const dirtyFields = dirtyOutput.split("\0");
    const dirty = parsePorcelainZ(dirtyOutput);
    for (let i = 0; i < dirtyFields.length; i++) {
      if (/^[RC]|^.[RC]/.test(dirtyFields[i] ?? "")) dirty.push(dirtyFields[++i] ?? "");
    }
    if (target.kind === "bundle") {
      if (dirty.length) return yield* new GuardFailed({ guard: "clean-source", message: `source has dirty tracked paths: ${dirty.join(", ")}; commit or stash them in the owner checkout, then retry packet_land` });
      if ((yield* proc.run("git", ["merge-base", "--is-ancestor", target.base, "HEAD"], { cwd: source })).code !== 0) {
        return yield* new GuardFailed({ guard: "peon-target", message: "source HEAD does not contain the packet base; check out the lane's landing branch and retry packet_land" });
      }
      yield* target.importHead;
    } else if (target.row.machine !== "local") {
      const row = target.row;
      const machine = yield* machineConfig(row.machine);
      yield* must("git", ["fetch", cloneUrl(machine, row.cwd), `+${branch}:${branch}`], { cwd: source, timeoutMs: 120_000, env: { GIT_SSH_COMMAND: "ssh -o BatchMode=yes -o ConnectTimeout=8 -o ServerAliveInterval=5 -o ServerAliveCountMax=2" } }).pipe(Effect.mapError(error => new ProcError({ ...error, message: `machine ${row.machine}: harvest fetch of ${branch} from clone ${row.cwd} failed: ${error.message}` })));
    } else if (existsSync(target.row.cwd)) {
      const row = target.row;
      // Forced: the source's copy of a worker branch is Muster's own, and a rebased clone branch is not a fast-forward of
      // it. Unforced and quiet, git rejected that with exit 1 and an empty stderr (rat-king c1c0627, 2026-10-11).
      yield* must("git", ["fetch", row.cwd, `+${branch}:${branch}`], { cwd: source, timeoutMs: 120_000 }).pipe(Effect.mapError(error => new ProcError({ ...error, message: `harvest fetch of ${branch} from clone ${row.cwd} failed: ${error.message}` })));
    }
    if (target.kind === "clone") {
      const onBranch = (yield* proc.run("git", ["merge-base", "--is-ancestor", packet.id, branch], { cwd: source })).code === 0;
      if (!onBranch) return yield* new GuardFailed({ guard: "harvest", message: `${packet.id.slice(0, 12)} is not on ${branch} in ${source}` });
    }
    const merged = (yield* proc.run("git", ["merge-base", "--is-ancestor", packetHead, "HEAD"], { cwd: source })).code === 0;
    if (merged) {
      const head = (yield* git(source, "rev-parse", "HEAD")).trim();
      yield* proveLandingContent(source, target.kind === "bundle" ? target.base : target.row.clone?.base?.sha, packetHead, head);
      return { landedAs: head, note: "already on HEAD; content proven; nothing merged", gate: null, gateRan: false };
    }
    // Fleet issue #127: merge the packet's own head, never the branch tip. A worker that commits its next packet on
    // the same branch before this one lands would otherwise carry that ungated commit in with it.
    const ahead = Number((yield* git(source, "rev-list", "--count", `${packetHead}..${branch}`)).trim()) || 0;
    const beyond = ahead ? `; ${branch} is ${ahead} commit(s) past the packet and those stay unlanded` : "";
    const base = (yield* git(source, "merge-base", "HEAD", packetHead)).trim();
    const incoming = (yield* git(source, "diff", "--name-only", "--no-renames", "-z", base, packetHead)).split("\0").filter(Boolean);
    const overlaps = dirty.filter((path) => !path.startsWith(".brain/data/muster/") && incoming.some((changed) =>
      path === changed || path.startsWith(`${changed}/`) || changed.startsWith(`${path}/`)));
    if (overlaps.length) return yield* new GuardFailed({ guard: "clean-source", message: `dirty tracked paths overlap the merge: ${overlaps.join(", ")}` });

    // A private index starts at HEAD, so unrelated user staging cannot enter
    // the merge commit. The real index is updated only for paths we brought in.
    const scratch = mkdtempSync(join(gitDir, "muster-land-"));
    const indexEnv = { GIT_INDEX_FILE: join(scratch, "index") };
    const isolatedGit = (...args: string[]) => must("git", args, { cwd: source, env: indexEnv });
    const abort = () => proc.run("git", ["merge", "--abort"], { cwd: source, env: indexEnv });
    // `merge --abort` refuses outright when the gate touched a merged file, leaving
    // MERGE_HEAD and every merged path. The clean-source guard proved each incoming
    // path matched HEAD before the merge, so restoring those paths loses no owner work.
    const incomingSet = new Set(incoming);
    const dirtyBefore = new Set(dirty);
    const leftovers = () => Effect.gen(function* () {
      const left = parsePorcelainZ(yield* git(source, "status", "--porcelain=v1", "-z")).filter(path => incomingSet.has(path) && !dirtyBefore.has(path));
      return { left, mergeHead: existsSync(join(gitDir, "MERGE_HEAD")) };
    });
    const abortVerified = (tree: string) => Effect.gen(function* () {
      yield* isolatedGit("read-tree", tree).pipe(Effect.ignore);
      yield* proc.run("git", ["update-index", "-q", "--refresh"], { cwd: source, env: indexEnv });
      const aborted = yield* abort();
      let state = yield* leftovers();
      if (state.left.length || state.mergeHead) {
        yield* proc.run("git", ["merge", "--quit"], { cwd: source, env: indexEnv });
        const inHead = new Set((yield* git(source, "--literal-pathspecs", "ls-tree", "-r", "-z", "--name-only", "HEAD", "--", ...state.left)).split("\0").filter(Boolean));
        const restore = state.left.filter(path => inHead.has(path));
        if (restore.length) yield* proc.run("git", ["--literal-pathspecs", "checkout", "HEAD", "--", ...restore], { cwd: source, env: indexEnv });
        for (const path of state.left.filter(path => !inHead.has(path))) rmSync(join(source, path), { force: true });
        state = yield* leftovers();
      }
      if (!state.left.length && !state.mergeHead) return "merge aborted; source clean";
      const why = (aborted.stderr || aborted.stdout).trim().slice(-400);
      return `merge NOT fully aborted: ${state.mergeHead ? "MERGE_HEAD is still present; " : ""}${state.left.length} merged path(s) remain in ${source}: ${state.left.slice(0, 20).join(", ")}${state.left.length > 20 ? ", …" : ""}${why ? ` (merge --abort: ${why})` : ""}. Clean it before landing again`;
    });
    const startHead = (yield* git(source, "rev-parse", "HEAD")).trim();
    return yield* Effect.gen(function* () {
      yield* isolatedGit("read-tree", startHead);
      const merge = yield* proc.run("git", ["-c", "user.name=shitratgit[bot]", "-c", "user.email=286405550+shitratgit[bot]@users.noreply.github.com", "merge", "--no-ff", "--no-commit", ...(target.kind === "bundle" ? ["--no-overwrite-ignore"] : []), packetHead], { cwd: source, env: indexEnv });
      if (merge.code !== 0) {
        yield* abort();
        return yield* new GuardFailed({ guard: "merge", message: `merge of ${branch} failed and was aborted: ${(merge.stderr || merge.stdout).trim().slice(-800)}` });
      }
      let receipt: GateReceipt | null = null;
      const receiptPath = join(scratch, "gate-receipt.json");
      const savedReceipt = `${packet.report}.gate-receipt.json`;
      if (params.gate) {
        const tree = (yield* isolatedGit("write-tree")).trim();
        const head = (yield* git(source, "rev-parse", "HEAD")).trim();
        const gate = yield* runGate(source, params.gate, { project, tree, head, branch, receiptPath, savedReceipt }).pipe(Effect.tapError(() => abortVerified(tree)));
        receipt = gate.receipt;
        if (gate.code !== 0) {
          const outcome = yield* abortVerified(tree);
          return yield* new GuardFailed({ guard: "gate", message: `gate failed (exit ${gate.code}); ${outcome}:\n${(gate.stdout + gate.stderr).trim().slice(-1500)}` });
        }
      }
      const message = params.message ?? `muster: land ${row?.lane ?? packet.lane}/${row?.name ?? packet.agent} ${packetHead.slice(0, 12)}`;
      let gateEvidence: PacketGate | null = null;
      if (receipt) {
        gateEvidence = { runId: receipt.runId, host: receipt.host, tree: receipt.tree, slot: receipt.slot, durationMs: receipt.durationMs, receipt: savedReceipt };
        const currentTree = (yield* isolatedGit("write-tree").pipe(Effect.tapError(abort))).trim();
        if (currentTree !== receipt.tree) {
          // Restore the merge index so abort can remove incoming worktree paths
          // even when the gate rewrote the private index to HEAD.
          yield* isolatedGit("read-tree", receipt.tree).pipe(Effect.tapError(abort));
          yield* isolatedGit("update-index", "--refresh").pipe(Effect.tapError(abort));
          yield* abort();
          return yield* new GuardFailed({ guard: "gate-tree", message: `private index tree ${currentTree} differs from gated tree ${receipt.tree}; merge aborted before commit` });
        }
      }
      // Harm (dark-wizard 1827d908, 2026-12-24): a sync pulled in this checkout while the gate ran. It moved HEAD and
      // cleared MERGE_HEAD, so this commit put the older gated tree on the new HEAD and undid the pulled commit.
      const nowHead = (yield* git(source, "rev-parse", "HEAD")).trim();
      const mergeHeadPath = join(gitDir, "MERGE_HEAD");
      const mergeHead = existsSync(mergeHeadPath) ? readFileSync(mergeHeadPath, "utf8").trim() : null;
      const ourHead = (yield* git(source, "rev-parse", `${packetHead}^{commit}`)).trim();
      if (nowHead !== startHead || mergeHead !== ourHead) {
        const what = nowHead !== startHead ? `HEAD moved from ${startHead.slice(0, 12)} to ${nowHead.slice(0, 12)}` : mergeHead ? "another merge started" : "the merge was cleared";
        // Someone else's merge is theirs: aborting it would lose their work.
        const outcome = mergeHead !== null && mergeHead !== ourHead
          ? `another merge (${mergeHead.slice(0, 12)}) is in progress there, so nothing was cleaned up`
          : yield* abortVerified((yield* isolatedGit("write-tree")).trim());
        return yield* new GuardFailed({ guard: "source-moved", message: `${what} in ${source} while this landing ran, so committing would undo what arrived; nothing was landed. ${outcome}. Run packet_land again` });
      }
      // Harm (pennywise, 2026-12-06): a source repo's pre-commit hook re-ran its whole suite, outlived the 120 s
      // proc default, and aborted three gated landings. The hooked commit gets the gate's budget.
      yield* must("git", ["commit", "--no-edit", "-m", message], {
        cwd: source, timeoutMs: gateTimeoutMs(project),
        env: { ...indexEnv, GIT_COMMITTER_NAME: BOT_NAME, GIT_COMMITTER_EMAIL: BOT_EMAIL, GIT_AUTHOR_NAME: BOT_NAME, GIT_AUTHOR_EMAIL: BOT_EMAIL },
      }).pipe(
        Effect.tapError(abort),
        Effect.mapError(error => error._tag === "ProcError" && error.code === null && /^timed out after/.test(error.message)
          ? new GuardFailed({ guard: "commit-timeout", message: `merge commit ran past ${gateTimeoutMs(project) / 60_000} minutes, most likely a pre-commit hook in the source repo still running; the merge was aborted and nothing was landed. Raise it with project_update policy: { gateTimeoutMin: N } and packet_land again.` })
          : error),
      );
      if (receipt) {
        const committedTree = (yield* git(source, "rev-parse", "HEAD^{tree}")).trim();
        if (committedTree !== receipt.tree) return yield* new GuardFailed({ guard: "gate-tree", message: `committed HEAD tree ${committedTree} differs from gated tree ${receipt.tree}; commit left intact for owner (receipt: ${gateEvidence?.receipt})` });
      }
      if (incoming.length) yield* git(source, "--literal-pathspecs", "restore", "--source=HEAD", "--staged", "--", ...incoming);
      return { landedAs: (yield* git(source, "rev-parse", "HEAD")).trim(), gate: gateEvidence, gateRan: !!params.gate, note: `merged ${branch} at ${packetHead.slice(0, 12)} --no-ff as shitratgit[bot]${beyond}; not pushed${receipt ? `; gate ran on ${receipt.host} at tree ${receipt.tree.slice(0, 12)} (run ${receipt.runId})` : ""}` };
    }).pipe(Effect.ensuring(Effect.sync(() => rmSync(scratch, { recursive: true }))));
  });

/** One terminal outcome per packet, including packets landed with a follow-up. */
const recordPacketOutcome = (project: Project, packet: Packet, outcome: LandOutcome, landedAs: string | null, evidence: string | undefined, now: string) =>
  Effect.gen(function* () {
    if (TERMINAL_PACKET_STATES.includes(packet.state)) return yield* input(`packet ${packet.id.slice(0, 12)} is already ${packet.state}`);
    const state = packet.peon ? yield* stepPacket(packet.id, packet.state, { type: outcome === "committed" ? "COMMIT" : outcome === "rejected" ? "REJECT" : "NO_CHANGES" }) : outcome;
    const next: Packet = { ...packet, state, landedAs, ...(evidence ? { evidence } : {}), updatedAt: now };
    let delivered = project;
    if (outcome === "committed") {
      const lane = yield* findLane(project, packet.lane);
      // A new committed packet starts a new delivery cycle, even on a previously proven lane.
      const stage = yield* stepDelivery(lane.slug, "none", "landed");
      const detail = evidence ?? `committed packet ${packet.id}`;
      delivered = withLane(project, { ...lane, delivery: stage, deliveryAt: now, deliveryEvidence: detail,
        deliveryHistory: [...(lane.deliveryHistory ?? []), { stage, at: now, evidence: detail }], updatedAt: now });
    }
    return { project: withPacket(delivered, next), packet: next };
  });

/** The remote and branch a landing is proven against. A lane base may name its remote (`walgit/main`) when the
 * repo lands somewhere other than origin (walgit-only code, KITT 2026-10-12); otherwise origin and the base branch.
 * A lane base of `refs/heads/<branch>` names the source checkout's own branch, for a repo that never pushes (imp). */
interface LandingBase { readonly remote: string; readonly branch: string; readonly hasRemote: boolean; readonly remoteNamed: boolean }
/**
 * egghead, 2026-12-25: a worker launched with a cwd in another repo landed there, and the lane's repo could never resolve
 * the commit. True only when the packet's commit is missing from the lane's repo and present in the worker's checkout.
 */
const workedElsewhere = (cwd: string, laneSource: string, commit: string) => Effect.gen(function* () {
  const proc = yield* Proc;
  const holds = (dir: string) => existsSync(dir)
    ? proc.run("git", ["cat-file", "-e", "--end-of-options", `${commit}^{commit}`], { cwd: dir }).pipe(Effect.map(result => result.code === 0))
    : Effect.succeed(false);
  return !(yield* holds(laneSource)) && (yield* holds(cwd));
});

const landingBase = (source: string, laneBase: string | null | undefined) => Effect.gen(function* () {
  const proc = yield* Proc;
  if (laneBase?.startsWith("refs/heads/")) return { remote: "origin", branch: laneBase.slice("refs/heads/".length), hasRemote: false, remoteNamed: false };
  const stripped = laneBase?.replace(/^refs\/remotes\//, "");
  const named = stripped?.match(/^([^/]+)\/(.+)$/);
  if (named && named[1] !== "origin" && (yield* proc.run("git", ["remote", "get-url", "--", named[1]!], { cwd: source })).code === 0)
    return { remote: named[1]!, branch: named[2]!, hasRemote: true, remoteNamed: true };
  const hasOrigin = (yield* proc.run("git", ["remote", "get-url", "origin"], { cwd: source })).code === 0;
  let branch = laneBase?.replace(/^(?:(?:refs\/remotes\/)?origin\/|refs\/heads\/)/, "");
  if (branch === undefined) {
    const symbolic = yield* proc.run("git", ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], { cwd: source });
    if (symbolic.code === 0) branch = symbolic.stdout.trim().replace(/^refs\/remotes\/origin\//, "");
    else {
      const has = (ref: string) => proc.run("git", ["show-ref", "--verify", "--quiet", ref], { cwd: source }).pipe(Effect.map(result => result.code === 0));
      const hasMain = (yield* has("refs/heads/main")) || (yield* has("refs/remotes/origin/main"));
      const hasMaster = !hasMain && ((yield* has("refs/heads/master")) || (yield* has("refs/remotes/origin/master")));
      branch = hasMaster ? "master" : "main";
    }
  }
  if (hasOrigin) return { remote: "origin", branch, hasRemote: true, remoteNamed: named?.[1] === "origin" };
  // memory-steward, 2026-10-26: a walgit-only repo has no origin, so its landings were checked against a local branch
  // that never had them. Use the base branch's upstream remote, or the repo's only remote.
  const upstream = yield* proc.run("git", ["config", "--get", `branch.${branch}.remote`], { cwd: source });
  const remotes = (yield* proc.run("git", ["remote"], { cwd: source })).stdout.split("\n").map(name => name.trim()).filter(Boolean);
  const named2 = upstream.code === 0 && upstream.stdout.trim() !== "." ? upstream.stdout.trim() : remotes.length === 1 ? remotes[0] : undefined;
  return named2 ? { remote: named2, branch, hasRemote: true, remoteNamed: false } : { remote: "origin", branch, hasRemote: false, remoteNamed: false };
});

/**
 * imp, 2026-10-26: a local-only repo keeps an origin it never pushes, so a landing on its own main was "not on base
 * origin/main" and five lanes stuck draining. A landing is proven on the freshly fetched remote base or, where a local
 * landing is real, on the source checkout's own base branch; the note says when only the local branch has it.
 * A pr-merge landing is the merged PR, and a lane that names its remote lands there, so neither falls back
 * (Tin-Tin, #32: peons reset local main onto a republished origin, and a local-only proof would have outlived it).
 */
const proveOnBase = (run: ProcShape["run"], source: string, landedAs: string, base: LandingBase, fetched: boolean, mode: Project["mode"]) => Effect.gen(function* () {
  const on = (ref: string) => run("git", ["merge-base", "--is-ancestor", landedAs, ref], { cwd: source }).pipe(Effect.map(result => result.code === 0));
  const remoteRef = `${base.remote}/${base.branch}`;
  if (base.hasRemote && fetched && (yield* on(`refs/remotes/${remoteRef}`))) return { ok: true, note: null, refusal: null };
  const local = yield* on(`refs/heads/${base.branch}`);
  if (local && base.hasRemote && (mode === "pr-merge" || base.remoteNamed))
    return { ok: false, note: null, refusal: `${landedAs} is on local ${base.branch} but not on ${remoteRef}; a ${mode === "pr-merge" ? "pr-merge landing is the merged PR" : "lane that names its remote lands there"}. ` +
      `Fix: merge it on ${remoteRef} (or set the lane base to refs/heads/${base.branch} for a repo that never pushes), then call packet_land again. Debug: git -C ${source} branch -r --contains ${landedAs}` };
  if (local) return { ok: true, note: base.hasRemote ? `${landedAs.slice(0, 12)} is on local ${base.branch}, not on ${remoteRef}${fetched ? "" : ` (fetch ${remoteRef} failed)`}` : null, refusal: null };
  return { ok: false, note: null, refusal: null };
});

/**
 * A lane stacked on an unmerged PR head has a sha base; the landing is still proven against the default branch.
 * rubicon-fitness and memory-steward, 2026-10-26: lane_open takes short shas ("33f86832"), which read as a branch
 * and failed as "fetch origin/33f86832 failed".
 */
const branchBase = (laneBase: string | null | undefined) => laneBase && /^[a-f0-9]{7,64}$/.test(laneBase) ? null : laneBase;

/**
 * rats-nest, 2026-11-13: lane celld-063 starts from upstream's tag v0.6.3. A tag is a clone base, never a branch a packet
 * lands on: fetching refs/heads/v0.6.3 failed, so every landing refused "against stale base refs". The tag, or null.
 */
export const tagBase = (run: ProcShape["run"], source: string, laneBase: string | null | undefined) => Effect.gen(function* () {
  if (!laneBase || /^[a-f0-9]{7,64}$/.test(laneBase)) return null;
  if (laneBase.startsWith("refs/tags/")) return laneBase.slice("refs/tags/".length);
  if (laneBase.startsWith("refs/") || laneBase.includes("/")) return null;
  const has = (ref: string) => run("git", ["show-ref", "--verify", "--quiet", ref], { cwd: source }).pipe(Effect.map(result => result.code === 0), Effect.orElseSucceed(() => false));
  if (!(yield* has(`refs/tags/${laneBase}`))) return null;
  return (yield* has(`refs/heads/${laneBase}`)) || (yield* has(`refs/remotes/origin/${laneBase}`)) ? null : laneBase;
});

const tagRefusal = (lane: Lane | undefined, tag: string, source: string, landedAs: string) =>
  `lane ${lane?.slug ?? "?"} starts from the tag ${tag}: a clone base, not a branch a packet lands on. ` +
  `Name the branch it lands on: lane_open({ slug: "${lane?.slug ?? "<lane>"}", base: "<remote>/<branch>" }), or base "refs/heads/<branch>" for a branch that never pushes, then call packet_land again. ` +
  `Debug: git -C ${source} for-each-ref --contains ${landedAs}`;

const notOnBase = (landedAs: string, base: LandingBase, source: string) =>
  !base.hasRemote ? `${landedAs} is not on base ${base.branch} in ${source}`
    : `${landedAs} is not on base ${base.remote}/${base.branch}, nor on local ${base.branch} in ${source}; ` +
      `merge it into ${base.branch} in the source checkout, or name the remote it lands on in the lane base (lane_open base: "<remote>/${base.branch}", or "refs/heads/${base.branch}" for a repo that never pushes)`;

/** Asking again for the outcome a packet already has changes nothing and succeeds. In one week 117 of 118 "already landed"
 * refusals asked for exactly that (2026-12-30), mostly because project_status had recorded the merge first. */
const repeatedLanding = (packet: Packet, params: PacketLandInput, notes: string[] = []) => {
  if (packet.state !== params.outcome) return Effect.fail(input(`packet ${packet.id.slice(0, 12)} is already ${packet.state}; use corrects with a reason to reopen it`));
  const named = params.landedAs, recorded = packet.landedAs;
  const differs = named && recorded && !named.startsWith(recorded) && !recorded.startsWith(named);
  return Effect.succeed({ packet, note: `already recorded; nothing changed${differs ? `. You named ${named}, the record says ${recorded}; if the record is wrong, use corrects with a reason` : ""}`, notes });
};

const peonLand = (project: Project, packet: Packet & { peon: PeonPacketSource }, params: PacketLandInput) => Effect.gen(function* () {
  const outcome = params.outcome;
  if (!outcome) return yield* input("outcome is required unless correcting a landing");
  const custodyNotes = (current: Packet) => {
    const alarm = current.peon ? peonCustodyAlarm(current.peon) : null;
    return alarm ? [alarm] : [];
  };
  const repeated = (current: Packet) => repeatedLanding(current, params, custodyNotes(current));
  if (TERMINAL_PACKET_STATES.includes(packet.state)) return yield* repeated(packet);
  const suppliedEvidence = params.evidence?.trim();
  if (outcome !== "committed" && !suppliedEvidence) return yield* input(`${outcome} requires non-empty evidence (what you checked and where)`);
  const env = yield* MusterEnv;
  const proc = yield* Proc;
  if (params.review && !isAbsolute(params.review)) return yield* input("review must be an absolute path to the blind review findings");
  if (params.landedAs || params.attested) return yield* input("peon packets land from their verified bundle; omit landedAs and attested");
  const lane = yield* findLane(project, packet.lane);
  const source = yield* peonSourceRepo(project, lane, packet.peon.repo);
  const gitDir = yield* sourceGitDir(source);
  const result = yield* withSourceLandLock(gitDir, Effect.gen(function* () {
      const current = yield* load(project.dir);
      const latest = yield* findPacket(current, packet.id);
      if (TERMINAL_PACKET_STATES.includes(latest.state)) return yield* repeated(latest);
      const currentLane = yield* findLane(current, latest.lane);
      if (source !== (yield* peonSourceRepo(current, currentLane, packet.peon.repo))) return yield* input("the source checkout changed; re-run packet_verify before landing");
      let landing: { landedAs: string | null; gate: PacketGate | null; note: string } = { landedAs: null, gate: null, note: "recorded without a merge" };
      if (outcome === "committed") {
        if (current.mode !== "rift-merge") return yield* input("peon packets require rift-merge; restore that project mode to land the bundle");
        if (latest.state !== "verified") return yield* new GuardFailed({ guard: "verified", message: `run packet_verify on ${packet.id.slice(0, 12)} before landing it` });
        landing = yield* withPeonBundle(packet, source, currentLane, proof => Effect.gen(function* () {
          yield* readPeonReport(latest);
          const merged = yield* riftMerge(current, latest, params, { kind: "bundle", lane: currentLane, source, head: packet.peon.head, base: packet.peon.base, importHead: proof.importHead });
          const reviewAlarm = !(params.review ?? latest.review) ? yield* git(source, "diff", "--no-ext-diff", "--no-textconv", "--numstat", packet.peon.base, packet.peon.head, "--").pipe(
            Effect.map(output => blindReviewNote(changedLines(output), undefined)),
            Effect.catch(error => Effect.succeed(`blind review alarm unavailable: ${error.message}`)),
          ) : null;
          const staleAlarm = !merged.gateRan && latest.verification?.baseSha && latest.verification.paths ? yield* git(source, "log", "--no-merges", "--no-renames", "--name-only", "-z", "--format=%H%x00", `${latest.verification.baseSha}..${proof.baseSha}`, `^${packet.peon.head}`, "--").pipe(
            Effect.map(log => evidenceNote(proof.baseRef, staleEvidence(latest.verification!.paths!, basePathsExceptLanding(log, merged.landedAs)), false)),
            Effect.catch(error => Effect.succeed(`packet evidence alarm unavailable: ${error.message}`)),
          ) : null;
          return { ...merged, note: [merged.note, staleAlarm, reviewAlarm].filter(Boolean).join("; ") };
        })).pipe(Effect.provideService(Proc, peonLocalProc(proc)));
      }
      const saved = yield* mutate(project.dir, catalog => Effect.gen(function* () {
        const entry = yield* findPacket(catalog, packet.id);
        const evidence = [suppliedEvidence, landing.gate ? landing.note : null].filter(Boolean).join("\n") || undefined;
        const recorded = yield* recordPacketOutcome(catalog, { ...entry, gate: landing.gate, ...(params.review ? { review: params.review } : {}) }, outcome, landing.landedAs, evidence, iso(env));
        return [recorded.project, recorded.packet] as const;
      }));
      const tokens = yield* publishTokens(yield* load(project.dir));
      return { packet: saved, note: landing.note, notes: [...custodyNotes(saved), tokens] };
    }));
  return result ?? { ...sourceLandBusy(packet, source), notes: custodyNotes(packet) };
});

export const packetLand = (dir: string, params: PacketLandInput) =>
  Effect.gen(function* () {
    const env = yield* MusterEnv;
    const proc = yield* Proc;
    yield* recall(dir, { packet: params.id });
    let project = yield* load(dir);
    yield* guardSideDesk(project, env.sessionId, "packet_land");
    // drovr, 2026-10-23: a remote packet reaches the catalog only through an ingest, and project_status act:false never
    // ingests, so packet_land answered a bare "no packet". Ingest on a miss, as packet_verify does, and name any skip.
    let ingestNotes: string[] = [];
    if (!project.packets.some(packet => packet.id === params.id || (params.id.length >= 7 && packet.id.startsWith(params.id)))) {
      ingestNotes = (yield* ingestRemotePackets(dir)).notes;
      project = yield* load(dir);
    }
    const packet = yield* findPacket(project, params.id).pipe(Effect.mapError(error => error._tag === "NotFound" && ingestNotes.length
      ? new NotFound({ ...error, message: `${error.message}; ${ingestNotes.join("; ")}` }) : error));
    if (params.corrects !== undefined) {
      const reason = params.corrects.trim();
      if (!reason || /^(placeholder|tbd|todo|-|n\/a)$/i.test(reason)) return yield* input("correction requires a real reason");
      const corrected = yield* mutate(dir, current => Effect.gen(function* () {
        const latest = yield* findPacket(current, packet.id);
        if (latest.peon) {
          if (latest.peon.owner !== env.sessionId && !params.takeover) return yield* new GuardFailed({ guard: "packet-owner", message: "only the intake owner may correct this peon packet; use takeover to audit a correction from this session" });
        } else {
          const owner = yield* findRow(current, latest.agent);
          yield* requireOwner(owner, env.sessionId, params.takeover, project.slug);
        }
        const state = yield* stepPacket(latest.id, latest.state, { type: "CORRECT" });
        const path = join(dataDir(dir), "corrections.jsonl");
        yield* Effect.try({
          try: () => {
            const audit = decodePacketCorrection({ packetId: latest.id, at: iso(env), by: env.sessionId,
              from: { state: latest.state, outcome: latest.state, landedAs: latest.landedAs, evidence: latest.evidence ?? null }, reason });
            // mutate holds the catalog lock. Persist the old values before changing it.
            const fd = openSync(path, "a", 0o600);
            try { appendFileSync(fd, `${JSON.stringify(audit)}\n`); fsyncSync(fd); } finally { closeSync(fd); }
          },
          catch: error => new StoreError({ path, message: `correction audit failed; packet unchanged: ${String(error)}` }),
        });
        const { evidence: _evidence, attested: _attested, ...rest } = latest;
        const next: Packet = { ...rest, state, landedAs: null, gate: null, updatedAt: iso(env) };
        return [withPacket(current, next), next] as const;
      }));
      return { packet: corrected, note: "correction audited; reopened to verified; call packet_land again with the right outcome", notes: [yield* publishTokens(yield* load(dir))] };
    }
    if (packet.peon) return yield* peonLand(project, { ...packet, peon: packet.peon }, params);
    if (TERMINAL_PACKET_STATES.includes(packet.state)) return yield* repeatedLanding(packet, params);
    const row = yield* findRow(project, packet.agent);
    const lane = project.lanes.find((candidate) => candidate.slug === packet.lane);

    if (params.review && !isAbsolute(params.review)) return yield* input("review must be an absolute path to the blind review findings");
    const outcome = params.outcome;
    if (!outcome) return yield* input("outcome is required unless correcting a landing");
    let landedAs: string | null = null;
    let note = "";
    // front-desk, 2026-11-10: a worker's next report supersedes its open packet even when the two are separate changes,
    // so an attested landing stamped a sibling with a landedAs that never held its commit. Under attestation an earlier
    // packet takes the landing only when the source proves its commit is an ancestor of the landed packet's commit.
    let attestedChain: ReadonlySet<string> | null = null;
    let gate: PacketGate | null = null;
    let gateRan = false;
    const recording = packet.kind === "artifact" || (!row.clone && !params.landedAs);
    let evidence = params.evidence?.trim();
    if (params.attested && outcome !== "committed") return yield* input("attested is only supported for committed packets");
    if (project.mode !== "rift-merge" && outcome === "committed" && ((!params.attested && !evidence) || (evidence !== undefined && /^(placeholder|tbd|todo|-|n\/a)$/i.test(evidence)))) return yield* input("committed landing requires non-empty, non-placeholder evidence");
    if (recording && !evidence && !params.attested) return yield* input(`packet ${packet.id.slice(0, 12)} has no clone branch to merge; pass evidence (what you checked and where) to record its outcome`);
    if (outcome === "committed" && params.attested) {
      const targetRef = params.landedAs;
      if (!targetRef || !evidence) return yield* input("attested landing requires landedAs and non-empty evidence");
      // codetv-workshop, 2026-10-14: a remote1 lane's source path exists only on remote1, so local git spawned in
      // a missing cwd (spawn git ENOENT). A remote row's landing is proven on its own machine, in the source mapped there:
      // clone.source is recorded in owner paths (/Users/alice/... for a Flagg owner, muster desk 2026-10-14).
      // imp, 2026-10-26: a refs/heads/ base names the owner's own branch, so it is proven in the owner's checkout
      // when that exists here; the remote machine's copy of the repo can sit far behind it.
      const ownBranch = lane?.base?.startsWith("refs/heads/") === true && (yield* proc.run("git", ["rev-parse", "--git-dir"], { cwd: sourceOf(project, lane, row) }).pipe(Effect.map(result => result.code === 0), Effect.orElseSucceed(() => false)));
      const machine = row.machine === "local" || ownBranch ? undefined : yield* machineConfig(row.machine);
      const laneSource = machine ? mapPath(sourceOf(project, lane, row), machine) : sourceOf(project, lane, row);
      const git = machine ? sshProc(row.machine, machine, proc, env.home) : proc;
      const ownRepo = packet.kind === "commit" && row.machine === "local" && !row.clone && (yield* workedElsewhere(row.cwd, laneSource, packet.id));
      const source = ownRepo ? row.cwd : laneSource;
      // The lane's base names a branch of the lane's repo; another repo lands on its own default branch.
      const laneBase = ownRepo ? undefined : branchBase(lane?.base);
      const tag = yield* tagBase(git.run, source, laneBase);
      if (tag) return yield* new GuardFailed({ guard: "landed-as", message: tagRefusal(lane, tag, source, params.landedAs ?? "<landedAs>") });
      const landing = yield* landingBase(source, laneBase).pipe(Effect.provideService(Proc, git));
      const { remote, branch: base, hasRemote } = landing;
      if (/^[a-f0-9]{40,64}$/.test(base) || (yield* git.run("git", ["check-ref-format", `refs/heads/${base}`], { cwd: source })).code !== 0) return yield* input(`attested landing requires a base branch, not ${base}`);
      const fetched = hasRemote && (yield* git.run("git", ["fetch", "--no-tags", "--", remote, `+refs/heads/${base}:refs/remotes/${remote}/${base}`], { cwd: source })).code === 0;
      const resolve = () => git.run("git", ["rev-parse", "--verify", "--end-of-options", `${targetRef}^{commit}`], { cwd: source });
      let target = yield* resolve();
      if (target.code !== 0 && hasRemote) {
        yield* git.run("git", ["fetch", "-q", "--", remote, targetRef], { cwd: source });
        target = yield* resolve();
      }
      if (target.code !== 0) return yield* new GuardFailed({ guard: "landed-as", message: `unknown landedAs commit ${params.landedAs} in ${source} (fetch from ${remote} did not resolve it)` });
      landedAs = target.stdout.trim();
      const proof = yield* proveOnBase(git.run, source, landedAs, landing, fetched, project.mode);
      if (proof.refusal) return yield* new GuardFailed({ guard: "landed-as", message: proof.refusal });
      if (!proof.ok && hasRemote && !fetched) return yield* new GuardFailed({ guard: "landed-as", message: `fetch ${remote}/${base} failed; cannot attest against stale base refs` });
      if (!proof.ok) return yield* new GuardFailed({ guard: "landed-as", message: notOnBase(landedAs, landing, source) });
      evidence = `owner-attested: landed inside ${landedAs}; ${evidence}`;
      note = ["recorded an owner-attested landing", proof.note].filter(Boolean).join("; ");
      const contained = new Set<string>();
      const walked = new Set([packet.id]);
      for (let link = packet.supersedes; link && !walked.has(link);) {
        walked.add(link);
        const earlier = project.packets.find(candidate => candidate.id === link);
        if (!earlier) break;
        if (packet.kind === "commit" && earlier.kind === "commit"
          && (yield* git.run("git", ["merge-base", "--is-ancestor", "--end-of-options", earlier.id, packet.id], { cwd: source })).code === 0) contained.add(earlier.id);
        link = earlier.supersedes;
      }
      attestedChain = contained;
    } else if (outcome === "committed") {
      if (packet.kind === "commit" && !params.landedAs) {
        const cloneExists = row.machine === "local" ? existsSync(row.cwd) && statSync(row.cwd).isDirectory() : yield* Effect.gen(function* () {
          const machine = yield* machineConfig(row.machine);
          return (yield* sshProc(row.machine, machine, proc, env.home).run("test", ["-d", row.cwd], { cwd: "/", timeoutMs: 30_000 })).code === 0;
        });
        if (!cloneExists) return yield* input(`clone gone; pass landedAs with the landing commit for ${packet.id.slice(0, 12)} (clone ${row.cwd})`);
      }
      if (packet.state !== "verified") return yield* new GuardFailed({ guard: "verified", message: `run packet_verify on ${packet.id.slice(0, 12)} before landing it` });
      if (recording) {
        note = "recorded without a merge";
      } else if (project.mode === "rift-merge" && !params.landedAs) {
        const source = sourceOf(project, lane, row);
        const merged = yield* withSourceLandLock(yield* sourceGitDir(source), riftMerge(project, packet, params, { kind: "clone", lane, row }));
        if (!merged) return sourceLandBusy(packet, source);
        ({ landedAs, note, gate, gateRan } = merged);
      } else {
        if (!params.landedAs) return yield* input(`mode ${project.mode} lands outside Muster; pass landedAs with the merge commit`);
        const source = sourceOf(project, lane, row);
        let contains = (yield* proc.run("git", ["merge-base", "--is-ancestor", packet.id, params.landedAs], { cwd: source })).code === 0;
        if (!contains) {
          const resolve = () => proc.run("git", ["rev-parse", "--verify", "--end-of-options", `${params.landedAs}^{commit}`], { cwd: source });
          let target = yield* resolve();
          const { remote, branch, hasRemote } = yield* landingBase(source, branchBase(lane?.base));
          if (target.code !== 0 && hasRemote) {
            yield* proc.run("git", ["fetch", "-q", "--", remote, params.landedAs], { cwd: source });
            target = yield* resolve();
          }
          if (target.code !== 0 && hasRemote) {
            // A host may refuse fetch-by-sha; the base branch brings the landing with it.
            yield* proc.run("git", ["fetch", "-q", "--no-tags", "--", remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`], { cwd: source });
            target = yield* resolve();
          }
          if (target.code !== 0) return yield* new GuardFailed({ guard: "landed-as", message: `unknown landedAs commit ${params.landedAs} in ${source} (fetch from ${remote} did not resolve it)` });
          landedAs = target.stdout.trim();
          if ((yield* proc.run("git", ["cat-file", "-e", `${packet.id}^{commit}`], { cwd: source })).code !== 0 && row.clone && existsSync(row.cwd)) {
            yield* git(source, "fetch", "-q", "--", row.cwd, packet.id);
          }
          contains = (yield* proc.run("git", ["merge-base", "--is-ancestor", packet.id, landedAs], { cwd: source })).code === 0;
          if (!contains) {
            const parent = yield* proc.run("git", ["rev-parse", "--verify", `${landedAs}^`], { cwd: source });
            if (parent.code !== 0) return yield* new GuardFailed({ guard: "landed-as", message: `${landedAs} has no parent for squash comparison` });
            const base = yield* proc.run("git", ["merge-base", packet.id, parent.stdout.trim()], { cwd: source });
            if (base.code !== 0) return yield* new GuardFailed({ guard: "landed-as", message: `${landedAs} shares no merge base with packet ${packet.id.slice(0, 12)} in ${source}` });
            const patchId = (from: string, to: string) => must("bash", ["-c", 'set -o pipefail; git diff --no-ext-diff --no-textconv --binary "$1" "$2" -- | git patch-id --stable', "muster-squash", from, to], { cwd: source });
            const packetPatch = (yield* patchId(base.stdout.trim(), packet.id)).trim().split(/\s+/)[0];
            const landingPatch = (yield* patchId(parent.stdout.trim(), landedAs)).trim().split(/\s+/)[0];
            if (packetPatch && packetPatch === landingPatch) {
              note = "recorded a squash landing (patch-id match)";
            } else {
              const paths = (yield* git(source, "diff", "--name-only", "--no-renames", "-z", base.stdout.trim(), packet.id, "--")).split("\0").filter(Boolean);
              // Literal pathspecs include both ends of renames and missing blobs (deletions).
              const differing = paths.length ? (yield* git(source, "--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv", "--name-only", "--no-renames", "-z", packet.id, landedAs, "--", ...paths)).split("\0").filter(Boolean) : [];
              if (differing.length) return yield* new GuardFailed({ guard: "landed-as", message: `${landedAs} does not match packet ${packet.id.slice(0, 12)}; differing paths: ${differing.slice(0, 20).map((path) => JSON.stringify(path)).join(", ")}${differing.length > 20 ? ` (and ${differing.length - 20} more)` : ""}` });
              note = "recorded a squash landing (paths identical at landedAs)";
            }
          }
        }
        landedAs ??= params.landedAs;
        if (contains) note = "recorded an external landing";
        else evidence = [evidence, note].filter(Boolean).join("\n");
      }
    }
    // Whistler, 2026-10-20: an artifact packet in a pr-merge project has no commit to find on the base branch.
    if (outcome === "committed" && !params.attested && !recording && project.mode !== "rift-merge") {
      if (!landedAs) return yield* input(`mode ${project.mode} requires landedAs on the lane base branch`);
      const source = sourceOf(project, lane, row);
      const tag = yield* tagBase(proc.run, source, branchBase(lane?.base));
      if (tag) return yield* new GuardFailed({ guard: "landed-as", message: tagRefusal(lane, tag, source, landedAs) });
      const landing = yield* landingBase(source, branchBase(lane?.base));
      const { remote, branch: base, hasRemote } = landing;
      if (/^[a-f0-9]{40,64}$/.test(base) || (yield* proc.run("git", ["check-ref-format", `refs/heads/${base}`], { cwd: source })).code !== 0) return yield* input(`landing requires a base branch, not ${base}`);
      const fetched = hasRemote && (yield* proc.run("git", ["fetch", "--no-tags", "--", remote, `+refs/heads/${base}:refs/remotes/${remote}/${base}`], { cwd: source })).code === 0;
      const proof = yield* proveOnBase(proc.run, source, landedAs, landing, fetched, project.mode);
      if (proof.refusal) return yield* new GuardFailed({ guard: "landed-as", message: proof.refusal });
      if (!proof.ok && hasRemote && !fetched) return yield* new GuardFailed({ guard: "landed-as", message: `fetch ${remote}/${base} failed; cannot prove ${landedAs} on base ${remote}/${base}` });
      if (!proof.ok) return yield* new GuardFailed({ guard: "landed-as", message: notOnBase(landedAs, landing, source) });
      if (proof.note) note = [note, proof.note].filter(Boolean).join("; ");
      landedAs = (yield* git(source, "rev-parse", "--verify", "--end-of-options", `${landedAs}^{commit}`)).trim();
    }
    if (outcome === "committed" && packet.kind === "commit") {
      // Alarms must not undo a successful landing if old refs or a retired clone are unavailable.
      const staleAtLand = !gateRan && packet.verification?.baseSha && packet.verification.paths
        ? yield* Effect.gen(function* () {
          const repo = yield* packetEvidenceRepo(project, lane, row, packet);
          const git = (...args: string[]) => must("git", args, { cwd: repo.source }).pipe(Effect.provideService(Proc, repo.run));
          const landing = landedAs ? (yield* git("rev-parse", "--verify", "--end-of-options", `${landedAs}^{commit}`)).trim() : null;
          const log = yield* git("log", "--no-merges", "--no-renames", "--name-only", "-z", "--format=%H%x00", `${packet.verification!.baseSha!}..${repo.baseSha}`, `^${packet.id}`, "--");
          return evidenceNote(repo.baseRef, staleEvidence(packet.verification!.paths!, basePathsExceptLanding(log, landing)), false);
        }).pipe(Effect.catch(error => Effect.succeed(`packet evidence alarm unavailable: ${error.message}`))) : null;
      const reviewAlarm = !(params.review ?? packet.review) ? yield* packetEvidenceLines(project, lane, row, packet).pipe(
        Effect.map(lines => blindReviewNote(lines, undefined)),
        Effect.catch(error => Effect.succeed(`blind review alarm unavailable: ${error.message}`)),
      ) : null;
      note = [note, !gateRan ? staleAtLand : null, reviewAlarm].filter(Boolean).join("; ");
    }
    const event: AgentEvent | null = outcome === "rejected" ? { type: "REWORK" } : { type: "LAND" };
    const saved = yield* mutate(dir, (current) =>
      Effect.gen(function* () {
        const latest = yield* findPacket(current, packet.id);
        const recorded = yield* recordPacketOutcome(current, { ...latest, gate: gate ?? latest.gate, ...(params.review ? { review: params.review } : {}), ...(params.attested ? { attested: true } : {}) }, outcome, landedAs, gate ? [evidence, note].filter(Boolean).join("\n") : evidence, iso(env));
        const agent = yield* findRow(current, packet.agent);
        const moves = agent.state === "reported" || agent.state === "verified" || (agent.state === "landed" && event.type === "REWORK");
        let updated = moves ? withRow(recorded.project, { ...agent, state: yield* stepAgent(agent.name, agent.state, event), updatedAt: iso(env) }) : recorded.project;
        if (params.attested && !moves) note += `; agent ${agent.name} left in ${agent.state} (no LAND transition)`;
        if (outcome === "committed") {
          let supersedes = latest.supersedes;
          const seen = new Set([latest.id]);
          while (supersedes) {
            if (seen.has(supersedes)) return yield* input("packet supersedes chain contains a cycle");
            seen.add(supersedes);
            const earlier = yield* findPacket(updated, supersedes);
            if (!TERMINAL_PACKET_STATES.includes(earlier.state) && attestedChain && !attestedChain.has(earlier.id)) {
              note += `; left ${earlier.id.slice(0, 12)} ${earlier.state}: its commit is not proven inside ${latest.id.slice(0, 12)}, so land it with its own landedAs`;
            } else if (!TERMINAL_PACKET_STATES.includes(earlier.state)) {
              updated = (yield* recordPacketOutcome(updated, { ...earlier, ...(params.attested ? { attested: true } : {}) }, "committed", landedAs, params.attested ? `${evidence}; landed with ${latest.id}` : `landed with ${latest.id}`, iso(env))).project;
            }
            supersedes = earlier.supersedes;
          }
        }
        return [updated, recorded.packet] as const;
      }),
    );
    const landedProject = yield* load(dir);
    const tokens = yield* publishTokens(landedProject);
    const worker = landedProject.agents.find(agent => agent.name === packet.agent);
    const done = outcome !== "rejected" && worker?.role === "worker" && worker.state !== "closed" &&
      !landedProject.packets.some(other => !other.peon && other.agent === packet.agent && !TERMINAL_PACKET_STATES.includes(other.state));
    const next = done ? [`Next: agent_close ${packet.agent} when it has no more work; the owner pass closes it after ${FINISHED_WORKER_IDLE_MS / 60_000}m idle.`] : [];
    return { packet: saved, note, notes: [tokens, ...next] };
  });

// ---------- desk ----------

export interface DeskPostInput {
  readonly kind: DeskKind;
  readonly title: string;
  readonly body?: string | undefined;
  readonly refs?: readonly string[] | undefined;
  readonly resolves?: string | undefined;
  readonly from?: string | undefined;
  /** Mirrored to desk-inbox only; the queue line keeps its dark-wizard shape. */
  readonly why?: string | undefined;
  readonly choices?: readonly DeskPostChoice[] | undefined;
  readonly dueBy?: DeskDecisionFields["dueBy"];
  readonly urgency?: DeskDecisionFields["urgency"];
  readonly guard?: DeskDecisionFields["guard"];
  readonly audience?: DeskDecisionFields["audience"];
  readonly stakes?: DeskDecisionFields["stakes"];
  readonly reversible?: DeskDecisionFields["reversible"];
  readonly assumes?: DeskDecisionFields["assumes"];
}

export const deskPost = (dir: string, params: DeskPostInput) =>
  Effect.gen(function* () {
    const env = yield* MusterEnv;
    const comms = yield* Comms;
    const project = yield* load(dir);
    const path = queuePath(project.slug, env.home);
    const { why, choices, dueBy, urgency, guard, audience, stakes, reversible, assumes, ...post } = params;
    const record = yield* Effect.try({
      try: () => deskRecord({ ...post, from: post.from ?? `🐑 ${project.slug} owner` }, env.createId().slice(0, 8), env.now()),
      catch: (error) => input(String(error instanceof Error ? error.message : error)),
    });
    if (record.resolves && !readDesk(path).some((item) => item.id === record.resolves)) {
      return yield* input(`no desk item ${record.resolves} to resolve`);
    }
    // Build the mirror record before the queue write, so bad decision fields refuse the post instead of skipping the mirror.
    const mirrorRecord = deskMirrored(record.kind) ? yield* Effect.gen(function* () {
      const fields = { ...(dueBy !== undefined ? { dueBy } : {}), ...(urgency !== undefined ? { urgency } : {}), ...(guard !== undefined ? { guard } : {}),
        ...(audience !== undefined ? { audience } : {}), ...(stakes !== undefined ? { stakes } : {}), ...(reversible !== undefined ? { reversible } : {}),
        ...(assumes !== undefined ? { assumes } : {}) };
      return yield* Effect.try({
        try: () => deskMirrorItem({ project: project.slug, queueItem: record, mirror: { why, choices, fields } }),
        catch: (error) => input(`desk item refused, nothing queued: invalid decision fields or choices: ${(error instanceof Error ? error.message : String(error)).slice(0, 400)}`),
      });
    }) : null;
    appendDesk(path, record);
    const mirrorNote = mirrorRecord ? yield* Effect.gen(function* () {
      // Look up our Rat King name only for an item that names an ask, and only after the queue write.
      const status = deskMirrorAskId(mirrorRecord.refs) && comms.status
        ? yield* Effect.suspend(() => comms.status!()).pipe(Effect.timeoutOption(DESK_MIRROR_TIMEOUT_MS), Effect.map(found => found._tag === "Some" ? found.value : undefined), Effect.catchCause(() => Effect.succeed(undefined)))
        : undefined;
      const sendable = yield* Effect.try(() => withDeskAsker(mirrorRecord, status?.name)).pipe(Effect.orElseSucceed(() => mirrorRecord));
      return yield* sendDeskMirrorItem({ comms, queuePath: path, record: sendable, now: env.now() });
    }) : null;
    const nudge = yield* nudgeSwitchboards(project.slug, record);
    const wakeNote = yield* nudgeSleepingDesk(project, record.id);
    const open = openDeskItems(readDesk(path));
    const tokens = yield* publishTokens(wakeNote ? yield* load(dir) : project);
    return { record, open: open.length, path, notes: [tokens, ...nudge, ...(wakeNote ? [wakeNote] : []), ...(mirrorNote ? [mirrorNote] : [])] };
  });

const nudgeSleepingDesk = (project: Project, id: string) => Effect.gen(function* () {
  // Only the project's main desk receives a queue nudge, never a side desk.
  const desks = project.agents.filter(row => row.role === "desk" && !row.side && row.state !== "closed");
  if (desks.length !== 1) return null;
  const desk = yield* reconcileLocalDeskSleep(project.dir, desks[0]!, true);
  if (desk.state !== "asleep") return null;
  const env = yield* MusterEnv;
  const refusal = deskWakeRefusal(project, desk, env) ?? (readRegistry(env.home).get(project.slug)?.dir !== project.dir ? "project is not registered for wake on this host" : null);
  if (refusal) return `sleeping desk not nudged: ${desk.name}: ${refusal}; queue item is saved`;
  const admission = yield* inspectWakeRestore(project, desk).pipe(Effect.result);
  if (admission._tag === "Failure") return `sleeping desk not nudged: ${desk.name}: ${admission.failure.message}; queue item is saved`;
  const comms = yield* Comms;
  const result = yield* comms.send(`${project.slug}/${desk.name}`, `A desk queue item was posted: ${project.slug}#${id}. Read the desk queue.`, { wake: true });
  return result.status === "delivered" || result.status === "accepted" ? `sleeping desk nudged: ${desk.name}` : `sleeping desk nudge ${result.status}: ${result.detail ?? "see Rat King"}`;
}).pipe(Effect.catchCause(() => Effect.succeed("sleeping desk nudge unavailable; queue item is saved")));

// ---------- project_status ----------

/**
 * A space label is the project's name. Status written into it churns the
 * sidebar and hides the tokens, so in a space Muster owns the pass puts the
 * name back; the status belongs in `project_update` headline.
 */
const keepSpaceLabel = (project: Project, act: boolean) =>
  Effect.gen(function* () {
    if (project.sidebar !== "owned" || !project.spaceId || project.state === "archived") return null;
    const spaces = yield* workspaceList().pipe(Effect.catch(() => Effect.succeed([])));
    const space = spaces.find((candidate) => candidate.workspace_id === project.spaceId);
    if (!space || space.label === project.label) return null;
    if (!act) return `space label drifted to "${space.label}"; the name is "${project.label}" (act: false)`;
    return yield* workspaceRename(project.spaceId, project.label).pipe(
      Effect.as(`space label "${space.label}" put back to "${project.label}"; say status with project_update headline`),
      Effect.catch((error) => Effect.succeed(`space label drifted; rename failed: ${error.message}`)),
    );
  });

export interface AgentLine {
  readonly name: string;
  readonly role: Role;
  readonly lane: string;
  readonly state: AgentRow["state"];
  readonly pane: string | null;
  readonly silentMin: number | null;
  readonly cache: "warm" | "cold" | null;
  readonly cost: SessionCost | null;
  readonly intercom: "reachable" | "unreachable" | "unknown";
  /** The live session id; address intercom by this, never by the catalog name. */
  readonly sessionId?: string;
  readonly action: string | null;
  readonly identity?: string;
  readonly capability?: string;
  readonly recovery?: string;
}

export interface StatusInput {
  readonly act?: boolean | undefined;
  /** Explicit handover: adopt all non-closed rows without restarting their panes. */
  readonly takeover?: boolean | undefined;
}

/**
 * Sloat memory sweep, 2026-12-13: 54 finished worker rows held about 54 GiB in a slice that does not swap, and only a
 * hand sweep across 11 desks freed it. A worker is finished when its row is `landed` (committed or no_changes; a rejected
 * packet sends the row back to running for rework), every packet it reported is terminal, no launch is in flight, its
 * pane is idle or done, and its journal has been quiet this long. Several packets can come from one session, so the quiet
 * journal is what tells a finished worker from one working toward its next packet.
 */
export const FINISHED_WORKER_IDLE_MS = 30 * 60_000;
const AUTOCLOSE_REFUSED = "AUTOCLOSE_REFUSED";
/** A refusal's cause without the commit ids and counts that change between passes, so a new HEAD alone does not re-alarm. */
export const refusalCause = (why: string) => why.replace(/\b[0-9a-f]{7,64}\b/g, "<sha>").replace(/\d+/g, "#");
/**
 * An alarm's kind: its text before the first detail (`;` or `(`), with paths, commit ids and counts masked. Alarms
 * compare kinds, so a changed path, HEAD, age or error text alone does not say the same thing again.
 */
export const alarmKind = (text: string) => refusalCause(text.split(/[;(]/, 1)[0]!.replace(/\/[^\s:;,]*/g, "<path>")).trim();
/** The last pass-wide skip per project, kept for this process only, so one broken read is not repeated every pass. */
const lastSweepSkip = new Map<string, string>();
/** The pass-wide skip alarm, or null when the last pass in this process already said the same; null message clears. */
export function sweepSkipAlarm(dir: string, message: string | null): string | null {
  if (message === null) { lastSweepSkip.delete(dir); return null; }
  const alarm = `auto-close of finished workers skipped: ${message}`;
  const repeat = lastSweepSkip.get(dir) === refusalCause(alarm);
  lastSweepSkip.set(dir, refusalCause(alarm));
  return repeat ? null : alarm;
}

/** The guards that need no pane or journal: role, owner, state, packets and launch. Null when the row may be finished. Pure. */
export function finishedWorkerCandidateHold(project: Project, row: AgentRow, owner: string, launchInFlight: boolean): string | null {
  if (row.role !== "worker" || row.side) return "not a worker";
  if (row.owner !== owner) return "owned by another session";
  if (row.state !== "landed") return `state ${row.state}`;
  const packets = project.packets.filter(packet => !packet.peon && packet.agent === row.name);
  if (!packets.length) return "no packet";
  if (packets.some(packet => !TERMINAL_PACKET_STATES.includes(packet.state))) return "open packet";
  if (launchInFlight) return "launch in flight";
  return null;
}

/**
 * Why a row is not a finished worker the pass may close; null when it is one. A remote row passes the pane and journal
 * time read on its own host. Pure.
 */
export function finishedWorkerHold(project: Project, row: AgentRow, owner: string, pane: { readonly agent_status?: string | undefined } | undefined, journalMtimeMs: number | null, nowMs: number, launchInFlight: boolean): string | null {
  const candidate = finishedWorkerCandidateHold(project, row, owner, launchInFlight);
  if (candidate) return candidate;
  if (!pane || (pane.agent_status !== "idle" && pane.agent_status !== "done")) return `pane ${pane?.agent_status ?? "missing"}`;
  if (journalMtimeMs === null) return "no journal";
  if (nowMs - journalMtimeMs < FINISHED_WORKER_IDLE_MS) return "journal active";
  return null;
}

/**
 * Owner pass only: close this session's finished workers through agent_close, which keeps the transcript and leaves the
 * restore command on the row. A clone without harvest proof, an armed pi-until watch or any other refusal leaves the row
 * open with one alarm, recorded as a row event so a refusal of the same kind is not repeated every pass.
 *
 * Clone-lifecycle brief, 2026-12-14 (Joel: "i don't know why we need that any sitting around"): pennywise held 31
 * rubicon-fitness clones because only local rows closed. A remote row closes on the same guards, read on its own host:
 * Herdr's pane state there, and its journal's age and open tool calls. No evidence from that host holds the row with
 * one alarm. A preview pass (act: false) says what it would close and refuse, and changes nothing.
 */
export const REMOTE_CLOSE_CAP = 4; // each remote close ingests and assesses over SSH; the rest wait for the next pass
const FINISH_EVIDENCE_SCRIPT = `import * as fs from 'node:fs';
const settled=file=>{const pending=new Set();let unidentified=false;const fd=fs.openSync(file,'r');
try{const n=1048576,c=Buffer.alloc(n);let parts=[];
const visit=line=>{if(!line.includes('"toolCall"')&&!line.includes('"toolResult"'))return;const m=JSON.parse(line).message;if(!m||typeof m!=='object')return;
if(m.role==='assistant'&&Array.isArray(m.content))for(const b of m.content)if(b&&b.type==='toolCall'){if(typeof b.id==='string'&&b.id)pending.add(b.id);else unidentified=true}
if(m.role==='toolResult'&&typeof m.toolCallId==='string')pending.delete(m.toolCallId)};
const emit=tail=>{const l=(parts.length?Buffer.concat([...parts,tail]):tail).toString('utf8');parts=[];if(l.trim())visit(l)};
for(let r=fs.readSync(fd,c,0,n,null);r>0;r=fs.readSync(fd,c,0,n,null)){let s=0;for(let e=c.indexOf(10,s);e!==-1&&e<r;e=c.indexOf(10,s)){emit(c.subarray(s,e));s=e+1}if(s<r)parts.push(Buffer.from(c.subarray(s,r)))}
emit(Buffer.alloc(0))}finally{fs.closeSync(fd)}return !unidentified&&pending.size===0};
console.log(JSON.stringify(JSON.parse(process.argv.at(-1)).map(({name,file})=>{let mtime=null,ok=null;try{mtime=fs.statSync(file).mtimeMs}catch{}try{ok=settled(file)}catch{}return {name,mtime,settled:ok}})));`;
const decodeFinishEvidence = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ name: Schema.String, mtime: Schema.NullOr(Schema.Number), settled: Schema.NullOr(Schema.Boolean) })));

/** What the status pass already learned about remote hosts: hosts that failed, and journal times from the watchdog probe. */
interface RemotePassEvidence { readonly failedMachines: ReadonlySet<string>; readonly times: ReadonlyMap<string, number | null> }

/** Pane, journal time and settled journal for remote candidates, one Herdr list and one Node probe per host. */
const remoteFinishEvidence = (rows: readonly AgentRow[], remote: RemotePassEvidence, now: number) => Effect.gen(function* () {
  const evidence = new Map<string, { pane: PaneInfo | undefined; mtime: number | null; settled: boolean }>();
  const missing = new Map<string, string>();
  const quiet = new Map<string, string>();
  for (const machineName of new Set(rows.map(row => row.machine))) {
    const probe: AgentRow[] = [];
    for (const row of rows.filter(row => row.machine === machineName)) {
      // The watchdog probe already read this journal's time this pass: a recent one needs no second SSH call.
      const seen = row.sessionFile ? remote.times.get(`${machineName}:${row.sessionFile}`) : undefined;
      if (!row.sessionFile) quiet.set(row.name, "no journal");
      else if (typeof seen === "number" && now - seen < FINISHED_WORKER_IDLE_MS) quiet.set(row.name, "journal active");
      else probe.push(row);
    }
    if (!probe.length) continue;
    if (remote.failedMachines.has(machineName)) {
      for (const row of probe) missing.set(row.name, `no remote evidence from ${machineName} (the host did not answer this pass), so the pass cannot see its pane or journal`);
      continue;
    }
    const read = yield* Effect.gen(function* () {
      const machine = yield* machineConfig(machineName);
      const panes = yield* onRemote(machineName, machine, paneList());
      const raw = yield* remoteNode(machineName, machine, FINISH_EVIDENCE_SCRIPT, [JSON.stringify(probe.map(row => ({ name: row.name, file: row.sessionFile })))], 60_000);
      return { panes, journals: yield* decodeJsonWith(decodeFinishEvidence, raw) };
    }).pipe(Effect.catch(error => Effect.succeed(error.message)));
    for (const row of probe) {
      if (typeof read === "string") { missing.set(row.name, `no remote evidence from ${machineName} (${read.split("\n")[0]!.slice(0, 200)}), so the pass cannot see its pane or journal`); continue; }
      const journal = read.journals.find(entry => entry.name === row.name);
      if (!journal) { missing.set(row.name, `no remote evidence from ${machineName} (its probe skipped this row)`); continue; }
      evidence.set(row.name, { pane: read.panes.find(pane => pane.terminal_id === row.pane?.terminalId), mtime: journal.mtime, settled: journal.settled === true });
    }
  }
  return { evidence, missing, quiet };
});

const closeFinishedWorkers = (dir: string, panes: readonly PaneInfo[], sources: ReapSources, remote: RemotePassEvidence, act: boolean) => Effect.gen(function* () {
  const env = yield* MusterEnv;
  const project = yield* load(dir);
  const jobs = yield* Effect.try({ try: () => readLaunchJobs(env.home), catch: error => new InputError({ message: `launch sidecar: ${String(error)}` }) });
  const closed: { name: string; note: string }[] = [];
  const alarms: string[] = [];
  /** Every row's hold or refusal this pass, for the outlived-clone alarm. */
  const holds = new Map<string, string>();
  const now = env.now().getTime();
  const inFlight = (row: AgentRow) => findLaunchJob(jobs, project.slug, row) !== undefined;
  const remoteRows = project.agents.filter(row => row.machine !== "local" && !finishedWorkerCandidateHold(project, row, env.sessionId, inFlight(row)));
  const remoteRead = yield* remoteFinishEvidence(remoteRows, remote, now);
  let remoteCloses = 0;
  const refuse = (row: AgentRow, refusal: string) => Effect.gen(function* () {
    const why = refusal.split("\n")[0]!.slice(0, 400);
    holds.set(row.name, why);
    const repeat = (latest: AgentRow) => {
      const prior = [...(latest.events ?? [])].reverse().find(event => event.type === AUTOCLOSE_REFUSED);
      return prior !== undefined && alarmKind(prior.detail) === alarmKind(why);
    };
    const fresh = act ? yield* mutate(dir, current => Effect.sync(() => {
      const latest = current.agents.find(agent => agent.name === row.name);
      if (!latest || latest.owner !== env.sessionId || latest.sessionId !== row.sessionId || latest.state === "closed" || repeat(latest)) return [current, false] as const;
      return [withRow(current, { ...latest, events: [...(latest.events ?? []), { type: AUTOCLOSE_REFUSED, at: iso(env), detail: why }] }), true] as const;
    })) : !repeat(row);
    if (fresh) alarms.push(`auto-close ${act ? "refused" : "would refuse"}: ${row.name} is a finished worker but stays open: ${why}; close by hand: agent_close name:${row.name}${act ? "" : " (preview; act: false)"}`);
  });
  for (const row of project.agents) {
    let pane: PaneInfo | undefined;
    let mtime: number | null;
    let settled = false;
    if (row.machine === "local") {
      pane = row.pane ? panes.find(candidate => candidate.terminal_id === row.pane!.terminalId) : undefined;
      mtime = row.sessionFile ? sessionMtimeMs(row.sessionFile) : null;
    } else {
      const candidate = finishedWorkerCandidateHold(project, row, env.sessionId, inFlight(row));
      if (candidate) { holds.set(row.name, candidate); continue; }
      const quiet = remoteRead.quiet.get(row.name);
      if (quiet) { holds.set(row.name, quiet); continue; }
      const missing = remoteRead.missing.get(row.name);
      if (missing) { yield* refuse(row, missing); continue; }
      const seen = remoteRead.evidence.get(row.name)!;
      ({ pane, mtime, settled } = seen);
    }
    const hold = finishedWorkerHold(project, row, env.sessionId, pane, mtime, now, inFlight(row));
    if (hold) { holds.set(row.name, hold); continue; }
    // Herdr's Pi integration reports working from agent_start until agent_settled, so a long tool call keeps the pane
    // working. The journal is the second witness: a tool call with no result means the turn is not over.
    if (row.machine === "local") {
      try { settled = restartToolsSettled(row.sessionFile!); } catch { settled = false; }
    }
    // agent_close leaves the Pi in a pane Muster did not open running: the row would read closed and free nothing.
    if (!row.pane?.openedByMuster) { yield* refuse(row, "its pane was not opened by Muster, so agent_close would leave its Pi running; /quit that Pi first"); continue; }
    if (!settled) { yield* refuse(row, "its journal has a tool call with no result (or does not read), so its turn may not be over"); continue; }
    const idle = `idle ${Math.floor((now - mtime!) / 60_000)}m`;
    const where = row.machine === "local" ? "" : ` on ${row.machine}`;
    if (!act) {
      // A preview never fetches: harvest proof is checked when the act pass closes.
      holds.set(row.name, "finished; closes on the next act pass");
      closed.push({ name: row.name, note: `would close finished worker ${row.name}${where} (landed, ${idle}; harvest proof is checked at close; preview, act: false)` });
      continue;
    }
    if (row.machine !== "local" && remoteCloses >= REMOTE_CLOSE_CAP) { holds.set(row.name, `remote close cap (${REMOTE_CLOSE_CAP} a pass) reached; next pass`); continue; }
    if (row.clone) {
      // agent_close would close the pane and then keep the clone; prove the harvest first so the row stays whole.
      const assessment = yield* cloneOnMachine(row, source => Effect.gen(function* () {
        const proc = yield* Proc;
        if ((yield* proc.run("test", ["-d", row.cwd], { cwd: "/", timeoutMs: 10_000 })).code !== 0) return null;
        // Transcripts in the clone are rescued before removal, so they never block a close.
        const transcripts = parsePorcelainZ(yield* git(row.cwd, "status", "--porcelain=v1", "-z", "--untracked-files=all")).filter(isTranscriptPath);
        return yield* cloneReapAssessment(project, row, source, false, sources, transcripts);
      }), reapBase(project, row)).pipe(Effect.catch(error => Effect.succeed({ safe: false, force: false, detail: `clone check failed: ${error.message}` })));
      if (assessment && !assessment.safe) { yield* refuse(row, `clone has no harvest proof: ${assessment.detail}`); continue; }
    }
    if (row.machine !== "local") remoteCloses++;
    const result = yield* agentClose(dir, { name: row.name }).pipe(Effect.result);
    if (result._tag === "Success") {
      holds.delete(row.name);
      closed.push({ name: row.name, note: `closed finished worker ${row.name}${where} (landed, ${idle}); restore keeps its session${result.success.cloneError ? `; ${result.success.cloneError}` : ""}` });
      continue;
    }
    yield* refuse(row, result.failure.message);
  }
  return { closed, alarms, holds };
});

/**
 * Clone-lifecycle brief, 2026-12-14: 104 work lanes sat open or draining fleet-wide, and clones outlived their landings
 * by days. Rubicon's worktree hygiene (rules 6 and 7) is the standard: harvest, land and remove the same day; limits
 * alarm and never block. A finished work lane this session owns closes 2 h after it finished; any other finished lane,
 * a lane parked without packets, a clone that outlives its landing and a repo crowding a host each alarm once.
 */
export const LANE_FINISHED_CLOSE_MS = 2 * 60 * 60_000;
export const LANE_PARKED_ALARM_MS = 24 * 60 * 60_000;
/** An open lane with no packets and no live rows closes after this long. lane_open brings it back with its goal. */
export const LANE_EMPTY_CLOSE_MS = 72 * 60 * 60_000;
export const CLONE_OUTLIVED_MS = 24 * 60 * 60_000;
export const CLONE_LIMIT_WARN = 10;
export const CLONE_LIMIT_ALARM = 20;
/** A reported or verified packet older than this many landWaitMin alarms with the call that moves it. */
export const STALE_PACKET_WAITS = 4;

export interface LifecycleAlarm {
  /** What the alarm is about: one lane, row, or repo on a host. */
  readonly key: string;
  /** Compared with the last pass's kind for the key; a changed kind alarms again. */
  readonly kind: string;
  /** Set on ranked alarms (clone limits): only a rise alarms again. */
  readonly rank?: number;
  readonly text: string;
}
/** What the pass knows beyond the catalog: local Herdr terminals alive now, and packets parked on an open desk ask. */
export interface LifecycleContext {
  readonly liveTerminals: ReadonlySet<string>;
  readonly parked: ReadonlySet<string>;
}
export interface LifecyclePlan {
  /** `retry` marks a draining lane: its owner already asked lane_close, which waited only on rows and packets. `empty`
   * marks a lane that never had a packet. */
  readonly closeLanes: readonly { readonly slug: string; readonly finishedAt: number; readonly retry: boolean; readonly empty?: true }[];
  readonly alarms: readonly LifecycleAlarm[];
  /** Keys this pass could not judge (a clone it could not inspect): the last pass's memory stands. */
  readonly keep: readonly string[];
}

const hoursAgo = (nowMs: number, at: number) => `${Math.floor((nowMs - at) / 3_600_000)}h`;
const ownerLabel = (row: AgentRow) => row.ownerName ?? row.owner;
const latestMs = (times: readonly string[]) => Math.max(...times.map(at => Date.parse(at)).filter(Number.isFinite));

/**
 * One owner pass's lane and clone decisions. Pure. `presence` holds the pass's clone checks for closed rows (true,
 * false, or null when it could not inspect); a live row's clone counts as present. `holds` names why each open row
 * stayed open this pass.
 */
export function lifecyclePlan(project: Project, owner: string, nowMs: number, presence: ReadonlyMap<string, boolean | null>, holds: ReadonlyMap<string, string>, context: LifecycleContext = { liveTerminals: new Set(), parked: new Set() }): LifecyclePlan {
  const closeLanes: { slug: string; finishedAt: number; retry: boolean; empty?: true }[] = [];
  const alarms: LifecycleAlarm[] = [];
  const keep: string[] = [];
  // lane_deliver records proven or waived on a closed lane too, so a lane owed a proof closes like any other and its
  // owed call is said once instead of holding the lane open (fleet-desk census, 2026-12-14: 92 lanes held only for it).
  const owed = new Set(awaitingProof(project).map(lane => lane.slug));
  for (const lane of project.lanes) {
    if (lane.kind !== "work" || (lane.state !== "open" && lane.state !== "draining")) continue;
    const rows = project.agents.filter(row => row.lane === lane.slug);
    const packets = project.packets.filter(packet => packet.lane === lane.slug);
    const live = rows.some(row => row.state !== "closed");
    const call = `lane_close ${JSON.stringify({ slug: lane.slug })}`;
    const others = [...new Set(rows.filter(row => row.owner !== owner).map(ownerLabel))];
    // With its root terminal gone, a close changes the catalog alone, so any pass may end a finished lane, whoever launched
    // its rows: 81 lanes with nobody and nothing open stood open fleet-wide, most waiting on a session that had moved on
    // (2026-12-30). While the root pane lives, only its own session closes it, because somebody may be typing there.
    const rootGone = !lane.root || !context.liveTerminals.has(lane.root.terminalId);
    if (!live && packets.length && packets.every(packet => TERMINAL_PACKET_STATES.includes(packet.state))) {
      // Finished when both last happened: the last packet outcome and the last row close.
      const finishedAt = latestMs([...packets.map(packet => packet.updatedAt), ...rows.map(row => row.updatedAt)]);
      // A draining lane is one its owner already asked to close; lane_close waited only on rows and packets, and nothing
      // asked again (fleet-desk census, 2026-12-14: 70 lanes, 62 in drovr). It needs no 2 h wait.
      const retry = lane.state === "draining";
      if (!retry && nowMs - finishedAt < LANE_FINISHED_CLOSE_MS) continue;
      const closes = rootGone || (rows.length > 0 && !others.length);
      if (closes) closeLanes.push({ slug: lane.slug, finishedAt, retry });
      else alarms.push({ key: `lane:${lane.slug}`, kind: retry ? "draining" : "finished", text: `lane finished but ${lane.state}: ${lane.slug}: every row closed and all ${packets.length} packets terminal ${hoursAgo(nowMs, finishedAt)} ago; ${others.length ? `rows belong to ${others.join(", ")} and its root pane is still open` : "it has no rows and its root pane is still open"}, so this pass leaves it; close it: ${call}` });
      if (owed.has(lane.slug)) alarms.push({
        key: `deliver:${lane.slug}`, kind: `owed: ${lane.delivery}`,
        text: `lane ${closes ? "closes" : "finished"} owing a live proof: ${lane.slug} is ${lane.delivery} since ${hoursAgo(nowMs, Date.parse(lane.deliveryAt ?? lane.updatedAt))} ago${closes ? "; closing drops it from the flow line, so this is the reminder" : ""}; record it: lane_deliver ${JSON.stringify({ slug: lane.slug, stage: "proven", evidence: "<what you saw live>" })} (or stage "waived" with why)`,
      });
      continue;
    }
    if (!packets.length && !live) {
      const since = latestMs([lane.openedAt ?? lane.createdAt, lane.updatedAt, ...rows.map(row => row.updatedAt)]);
      if (nowMs - since >= LANE_EMPTY_CLOSE_MS && (rootGone || (rows.length > 0 && !others.length))) closeLanes.push({ slug: lane.slug, finishedAt: since, retry: lane.state === "draining", empty: true });
      else if (nowMs - since >= LANE_PARKED_ALARM_MS) alarms.push({ key: `lane:${lane.slug}`, kind: "parked", text: `lane idle: ${lane.slug} has no packets and no live rows for ${hoursAgo(nowMs, since)}; ${rootGone ? `it closes by itself after ${LANE_EMPTY_CLOSE_MS / 3_600_000}h, and lane_open brings it back` : "its root pane is still open, so it stays"}. If it is done: ${call}` });
    }
  }
  const hosts = new Map<string, { machine: string; source: string; rows: AgentRow[] }>();
  for (const row of project.agents) {
    if (!row.clone || latestCloneEvent(row)?.type === "CLONE_REMOVED") continue;
    const present = row.state === "closed" ? presence.get(row.name) ?? null : true;
    if (present === false) continue;
    const group = hosts.get(`${row.machine}\0${row.clone.source}`) ?? { machine: row.machine, source: row.clone.source, rows: [] };
    group.rows.push(row);
    hosts.set(`${row.machine}\0${row.clone.source}`, group);
    const packets = project.packets.filter(packet => !packet.peon && packet.agent === row.name);
    if (!packets.length || packets.some(packet => !TERMINAL_PACKET_STATES.includes(packet.state))) continue;
    const key = `clone:${row.name}`;
    if (present === null) { keep.push(key); continue; }
    const landings = packets.filter(packet => packet.state === "committed" || packet.state === "no_changes");
    const landedAt = latestMs((landings.length ? landings : packets).map(packet => packet.updatedAt));
    if (nowMs - landedAt < CLONE_OUTLIVED_MS) continue;
    const reason = row.state === "closed"
      ? `row closed, clone kept: ${latestCloneEvent(row)?.detail ?? "cause unknown"}`
      : `row ${row.state}: ${holds.get(row.name) ?? [...(row.events ?? [])].reverse().find(event => event.type === AUTOCLOSE_REFUSED)?.detail ?? "not checked this pass"}`;
    const by = row.owner === owner ? "" : ` (owner ${ownerLabel(row)} runs the close)`;
    alarms.push({
      key, kind: row.state === "closed" ? `kept: ${alarmKind(latestCloneEvent(row)?.detail ?? "unknown")}` : `open: ${row.state}`,
      text: `clone outlived its landing: ${row.name} keeps ${row.cwd} on ${row.machine} ${hoursAgo(nowMs, landedAt)} after its last landing; held: ${reason.slice(0, 300)}; next: agent_close name:${row.name}${by}`,
    });
  }
  const wait = (project.policy?.landWaitMin ?? 30) * 60_000 * STALE_PACKET_WAITS;
  for (const packet of project.packets) {
    // Packets named in an open decision or approval wait on Joel by design, as in the flow line.
    if ((packet.state !== "reported" && packet.state !== "verified") || context.parked.has(packet.id)) continue;
    const age = nowMs - Date.parse(packet.reportedAt);
    if (!(age > wait)) continue;
    const next = packet.state === "reported" ? `packet_verify ${JSON.stringify({ id: packet.id })}` : `packet_land ${JSON.stringify({ id: packet.id, outcome: "committed" })} (or rejected or no_changes with evidence)`;
    alarms.push({ key: `packet:${packet.id}`, kind: packet.state, text: `packet waiting: ${packet.id.slice(0, 12)} in lane ${packet.lane} from ${packet.agent} has sat ${packet.state} ${hoursAgo(nowMs, Date.parse(packet.reportedAt))} since it was reported (over ${STALE_PACKET_WAITS}x landWaitMin); next: ${next}` });
  }
  for (const { machine, source, rows } of hosts.values()) {
    const rank = rows.length >= CLONE_LIMIT_ALARM ? 2 : rows.length >= CLONE_LIMIT_WARN ? 1 : 0;
    if (!rank) continue;
    const kept = rows.filter(row => row.state === "closed").map(row => row.name);
    const landed = rows.filter(row => row.state === "landed").map(row => row.name);
    const list = (names: string[]) => `${names.slice(0, 5).join(", ")}${names.length > 5 ? ` and ${names.length - 5} more` : ""}`;
    alarms.push({
      key: `limit:${machine}:${source}`, kind: rank === 2 ? "alarm" : "warn", rank,
      text: `clone limit ${rank === 2 ? "alarm" : "warning"}: ${rows.length} clones of ${source} on ${machine} (warn at ${CLONE_LIMIT_WARN}, alarm at ${CLONE_LIMIT_ALARM}; launches are not blocked)${kept.length ? `; kept after close: ${list(kept)}` : ""}${landed.length ? `; landed and open: ${list(landed)}` : ""}; retire finished ones with agent_close`,
    });
  }
  return { closeLanes, alarms, keep };
}

/** Alarm memory: the kind each lifecycle alarm last said, beside the catalog, so a restart does not repeat them. */
const lifecycleMemoryPath = (dir: string) => join(dataDir(dir), "lifecycle-alarms.json");
const decodeLifecycleMemory = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.String));
function readLifecycleMemory(dir: string): Record<string, string> {
  try { return { ...decodeLifecycleMemory(JSON.parse(readFileSync(lifecycleMemoryPath(dir), "utf8"))) }; } catch { return {}; }
}
const LIMIT_RANK: Record<string, number> = { warn: 1, alarm: 2 };

/** Which alarms are new since the last pass, and the memory to keep. Pure. */
export function freshLifecycleAlarms(prior: Readonly<Record<string, string>>, alarms: readonly LifecycleAlarm[], keep: readonly string[], cap = Infinity): { fresh: LifecycleAlarm[]; next: Record<string, string>; deferred: Record<string, number> } {
  const next: Record<string, string> = {};
  for (const key of keep) if (prior[key] !== undefined) next[key] = prior[key];
  const fresh: LifecycleAlarm[] = [];
  const deferred: Record<string, number> = {};
  const shown: Record<string, number> = {};
  for (const alarm of alarms) {
    const before = prior[alarm.key];
    // A ranked alarm keeps the highest level it reached until it clears, so 20, 19, 20 clones is one crossing, not three.
    const was = LIMIT_RANK[before ?? ""] ?? 0;
    const isNew = alarm.rank === undefined ? before !== alarm.kind : was < alarm.rank;
    const kind = alarm.rank !== undefined && was > alarm.rank ? before! : alarm.kind;
    const kindClass = alarm.key.split(":", 1)[0]!;
    if (isNew && (shown[kindClass] ?? 0) >= cap) {
      // Over the pass's share: unsaid, so the memory keeps what it had and a later pass says it.
      deferred[kindClass] = (deferred[kindClass] ?? 0) + 1;
      if (before !== undefined) next[alarm.key] = before;
      continue;
    }
    next[alarm.key] = kind;
    if (isNew) { fresh.push(alarm); shown[kindClass] = (shown[kindClass] ?? 0) + 1; }
  }
  return { fresh, next, deferred };
}
/**
 * New lifecycle alarms said per class (lane, deliver, packet, clone, limit) in one pass. The first pass over drovr's
 * catalog found 247 stale packets and 95 outlived clones; the rest wait for later passes instead of flooding the board.
 */
export const LIFECYCLE_ALARMS_PER_CLASS = 10;
const LIFECYCLE_CLASS_LABEL: Record<string, string> = { lane: "lane", deliver: "owed-proof", packet: "stale-packet", clone: "outlived-clone", limit: "clone-limit" };

type EndingLane = LifecyclePlan["closeLanes"][number];
const endedLane = ({ slug, finishedAt, retry, empty }: EndingLane, now: number) =>
  `${empty ? `empty lane ${slug}` : retry ? `draining lane ${slug} (close retried)` : `finished lane ${slug}`}: ${empty
    ? `no packets and no live rows for ${hoursAgo(now, finishedAt)}; lane_open ${JSON.stringify({ slug })} brings it back`
    : `every row closed and every packet terminal ${hoursAgo(now, finishedAt)} ago`}`;
/** Close one lane the plan ends. Null when it closed; otherwise why it did not. */
const endLane = (dir: string, lane: EndingLane, now: number, notes: string[]) => Effect.gen(function* () {
  const result = yield* laneClose(dir, lane.slug).pipe(Effect.result);
  if (result._tag === "Success" && result.success.closed) { notes.push(`closed ${endedLane(lane, now)}; ${result.success.paneNote ?? ""}`.trim()); return null; }
  return result._tag === "Success" ? `still pending: ${result.success.pending.join(", ")}` : result.failure.message.split("\n")[0]!.slice(0, 300);
});

/** End the lanes that are over, without a whole owner pass. packet_land and agent_close call it, so lanes need no upkeep
 * even where nobody runs project_status. It never fails its caller; the next pass says what it could not close. */
export const endFinishedLanes = (dir: string) => Effect.gen(function* () {
  const env = yield* MusterEnv;
  const now = env.now().getTime(), notes: string[] = [];
  const plan = lifecyclePlan(yield* load(dir), env.sessionId, now, new Map(), new Map(), { liveTerminals: new Set((yield* paneList()).map(pane => pane.terminal_id)), parked: new Set() });
  for (const lane of plan.closeLanes) yield* endLane(dir, lane, now, notes);
  return notes;
}).pipe(Effect.catchCause(() => Effect.succeed([] as string[])));

const lifecycleSweep = (dir: string, act: boolean, panes: readonly PaneInfo[], presence: ReadonlyMap<string, boolean | null>, holds: ReadonlyMap<string, string>) => Effect.gen(function* () {
  const env = yield* MusterEnv;
  const project = yield* load(dir);
  const now = env.now().getTime();
  const desk = yield* Effect.sync(() => { try { return readDesk(queuePath(project.slug, env.home)); } catch { return []; } });
  const plan = lifecyclePlan(project, env.sessionId, now, presence, holds, { liveTerminals: new Set(panes.map(pane => pane.terminal_id)), parked: parkedOnJoel(project, desk) });
  const notes: string[] = [];
  const alarms = [...plan.alarms];
  for (const lane of plan.closeLanes) {
    const { slug } = lane;
    if (!act) { notes.push(`would close ${endedLane(lane, now)} (preview; act: false)`); continue; }
    const why = yield* endLane(dir, lane, now, notes);
    if (why === null) continue;
    alarms.push({ key: `lane:${slug}`, kind: `close failed: ${alarmKind(why)}`, text: `lane finished but open: ${slug}: the owner pass could not close it: ${why}; close by hand: lane_close ${JSON.stringify({ slug })}` });
  }
  const prior = readLifecycleMemory(dir);
  const { fresh, next, deferred } = freshLifecycleAlarms(prior, alarms, plan.keep, LIFECYCLE_ALARMS_PER_CLASS);
  for (const [kindClass, count] of Object.entries(deferred)) notes.push(`${count} more ${LIFECYCLE_CLASS_LABEL[kindClass] ?? kindClass} alarms wait for later passes (${LIFECYCLE_ALARMS_PER_CLASS} a pass, so the board is not flooded)`);
  if (act && JSON.stringify(Object.entries(prior).sort()) !== JSON.stringify(Object.entries(next).sort())) {
    const path = lifecycleMemoryPath(dir);
    yield* Effect.try({ try: () => {
      mkdirSync(dirname(path), { recursive: true });
      const tmp = `${path}.${process.pid}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
      renameSync(tmp, path);
    }, catch: error => new StoreError({ path, message: String(error) }) }).pipe(Effect.catch(error => Effect.sync(() => { notes.push(`lifecycle alarm memory not saved (${error.message}); these alarms may repeat next pass`); })));
  }
  return { notes, alarms: fresh.map(alarm => act ? alarm.text : `${alarm.text} (preview; act: false)`) };
});

export const projectStatus = (dir: string, params: StatusInput = {}, judge?: WatchdogJudge) =>
  Effect.gen(function* () {
    const env = yield* MusterEnv;
    const intercom = yield* Comms;
    const act = params.act !== false;
    const ingestion = act ? yield* ingestRemotePackets(dir) : { notes: [] as string[], failedMachines: new Set<string>() };
    if (act || params.takeover) yield* guardSideDesk(yield* load(dir), env.sessionId, "project_status act/takeover");
    const handoverNotes: string[] = [];
    const liveOwner = params.takeover ? yield* liveSelfName : undefined;
    // A closed row stays with its owner while that owner lives; with a dead owner nobody else could ever tidy it.
    const deadClosed = new Map<string, string>();
    const closedNotes: string[] = [];
    const verdicts = new Map<string, OwnerVerdict>(); // one Rat King read per distinct owner, however many closed rows it left
    const current0 = yield* load(dir);
    if (params.takeover) for (const row of current0.agents) {
      if (row.state !== "closed" || row.owner === env.sessionId) continue;
      const verdict: OwnerVerdict = yield* closedOwnerVerdict(current0, row, verdicts).pipe(Effect.orElseSucceed(() => ({ dead: false, why: "the Rat King lookup failed" })));
      if (verdict.dead) deadClosed.set(row.name, verdict.why);
      else closedNotes.push(`takeover: closed row ${row.name} stays with ${row.owner}${row.ownerName ? ` (${row.ownerName})` : ""}: ${verdict.why}`);
    }
    let project = params.takeover
      ? yield* mutate(dir, (current) => Effect.sync(() => {
          const next = { ...current, agents: current.agents.map((row) =>
            row.state === "closed" ? (deadClosed.has(row.name) ? movedClosedRow(row, env.sessionId, iso(env), `project_status takeover: previous owner ${row.owner} is dead (${deadClosed.get(row.name)})`, launchOwnerName(env.home, dir, env.sessionId, liveOwner)) : row) : ownerSynced({ ...withoutOwnerName(row), ...launchOwnerName(env.home, dir, env.sessionId, liveOwner), owner: env.sessionId, updatedAt: iso(env) })) };
          return [next, next] as const;
        }))
      : yield* load(dir);
    for (const [name, why] of deadClosed) handoverNotes.push(`takeover: moved closed row ${name} to this session: previous owner is dead (${why})`);
    handoverNotes.push(...closedNotes);
    if (act && (yield* backfillOwnerNames(dir))) project = yield* load(dir);
    if (act) {
      const owned = (yield* load(dir)).agents.filter(row => row.machine !== "local" && row.state !== "closed" && row.owner === env.sessionId && !ingestion.failedMachines.has(row.machine));
      if (owned.length) {
        const synced = yield* syncRemoteBindings(project, owned);
        handoverNotes.push(...synced.notes, ...(synced.written ? [`re-sent ${synced.written} stale remote binding(s)`] : []));
      }
    }
    const spaces = yield* workspaceList();
    const missingSpace = project.spaceId && !spaces.some(space => space.workspace_id === project.spaceId)
      ? `project ${project.slug}: workspace ${project.spaceId} is missing; space not rebuilt` : null;
    const recoveryNotes: string[] = [...handoverNotes, ...(missingSpace ? [missingSpace] : [])];

    const panes = yield* paneList();
    const byId = new Map(panes.map((pane) => [pane.pane_id, pane]));
    const byTerminal = new Map(panes.map((pane) => [pane.terminal_id, pane]));
    if (!missingSpace) for (const lane of project.lanes) {
      const root = lane.root;
      if (!root || lane.state === "closed" || !project.agents.some(row => row.lane === lane.slug && row.owner === env.sessionId && row.state !== "closed")) continue;
      const pane = byId.get(root.paneId);
      if (!pane || pane.workspace_id !== project.spaceId || pane.tab_id !== lane.tabId || pane.terminal_id === root.terminalId) continue;
      // A reused pane id with an unrelated shell is not evidence of a restored root.
      if (pane.agent !== "pi" || pane.agent_session?.kind !== "path" || !project.agents.some(row =>
        row.lane === lane.slug && row.owner === env.sessionId && row.state !== "closed" && row.sessionFile === pane.agent_session?.value)) continue;
      const note = `rebound lane ${lane.slug} root → ${pane.pane_id} (same pane and tab; close authority released)`;
      recoveryNotes.push(`${note}${act ? "" : " (preview; act: false)"}`);
      if (act) yield* mutate(dir, current => Effect.gen(function* () {
        const latest = yield* findLane(current, lane.slug);
        if (!current.agents.some(row => row.lane === lane.slug && row.owner === env.sessionId && row.state !== "closed")) return yield* input("lane ownership changed during reconciliation; retry");
        if (latest.root?.terminalId !== root.terminalId || latest.root.paneId !== root.paneId || latest.tabId !== lane.tabId) return yield* input("lane root changed during reconciliation; retry");
        const next = { ...latest, root: { ...root, terminalId: pane.terminal_id, openedByMuster: false }, updatedAt: iso(env) };
        return [withLane(current, next), undefined] as const;
      }));
    }
    const live = yield* intercom.sessions();
    const now = env.now().getTime();
    const limits = silenceLimits(project.policy);
    const lines: AgentLine[] = [];
    let endSession: Parameters<typeof finishRestart>[1] | undefined;
    let stuck = 0;

    const remoteProbes = new Map<string, ReturnType<typeof decodeWatchdogProbes>[number]>();
    const remoteTimes = yield* remoteSessionTimes(project, ingestion.failedMachines, ingestion.notes, remoteProbes);
    const launchJobs = yield* Effect.try({ try: () => readLaunchJobs(env.home), catch: error => new InputError({ message: `launch sidecar: ${String(error)}` }) });
    recoveryNotes.push(...undeliveredLaunchNotes(launchJobs, project.slug, env.sessionId, env.now().getTime()));
    const reapSources: ReapSources = new Map();
    /** Closed rows' clone checks this pass: true, false, or null when the clone could not be inspected. */
    const clonePresence = new Map<string, boolean | null>();
    for (const snapshot of project.agents) {
      const sleep = yield* checkDeskSleepStatus(project, snapshot, panes, act).pipe(Effect.catch(error =>
        Effect.succeed({ row: snapshot, action: error.message, hold: true })));
      const { row } = sleep;
      if (act && row.sleep && row.machine === "local" && row.role === "desk" && row.state !== "closed") {
        const renewed = yield* renewDeskWake(project, row);
        if (renewed) ingestion.notes.push(renewed);
      }
      if (sleep.hold || row.state === "asleep") {
        const { action } = sleep;
        const pane = row.state !== "asleep" && row.pane ? byTerminal.get(row.pane.terminalId)?.pane_id ?? null : null;
        lines.push({ name: row.name, role: row.role, lane: row.lane, state: row.state, pane, silentMin: null, cache: null, cost: null, intercom: "unknown", action });
        continue;
      }
      if (row.state === "closed") {
        if (!row.clone || latestCloneEvent(row)?.type === "CLONE_REMOVED") continue;
        const present = yield* clonePresent(row).pipe(Effect.catch(error => Effect.sync(() => {
          recoveryNotes.push(`clone kept: ${row.name} ${row.cwd}; cannot inspect: ${error.message}; retry: agent_close name:${row.name}`);
          return null;
        })));
        clonePresence.set(row.name, present);
        if (!present) continue;
        const prior = latestCloneEvent(row);
        const owned = act && (yield* requireOwner(row, env.sessionId, false, project.slug).pipe(Effect.result))._tag === "Success";
        if (owned && prior?.type === "CLONE_KEPT" && /^(unreachable|dirty|harvested):/.test(prior.detail)) {
          const assessment = yield* cloneOnMachine(row, source => cloneReapAssessment(project, row, source, false, reapSources), reapBase(project, row)).pipe(Effect.orElseSucceed(() => null));
          if (assessment?.safe && retryKeptClone(prior, assessment.detail, env.now().getTime())) {
            yield* retireClone(dir, row, false, false, reapSources);
            if (!(yield* clonePresent(row))) { clonePresence.set(row.name, false); continue; }
          }
        }
        const latest = (yield* load(dir)).agents.find(agent => agent.name === row.name)!;
        recoveryNotes.push(`clone kept: ${row.name} ${row.cwd}; ${latestCloneEvent(latest)?.detail ?? "cause unknown; retry to classify"}; retry: agent_close name:${row.name}`);
        continue;
      }
      const job = findLaunchJob(launchJobs, project.slug, row);
      // Tin-Tin (#30): a completed or lost sidecar cannot deliver LAUNCH_FAILED after its restore dies.
      if (row.state === "restoring") {
        const recorded = launchJobs.filter(job => job.project === project.slug && job.name === row.name && job.sessionId === row.sessionId)
          .sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
        const finished = recorded && (recorded.outcome || recorded.state === "succeeded" || recorded.state === "failed");
        if (!recorded || finished) {
          const expired = now - Date.parse(row.updatedAt) >= 120_000; // waitForSession's launch timeout
          // Tin-Tin (#41): a slow start records SUCCEED before its Pi proves, so a finished job alone is not a stuck row.
          // Both cases wait out the launch timeout; the live-Pi probe stays the final veto.
          const reason = !expired ? null : finished ? `launch job ${recorded.id} finished (${recorded.state}) without settling the restore after 120s; log: ${recorded.log}`
            : "launch timeout (120s): no launch job record or live pane";
          const live = reason ? yield* rowHostsPi(row) : null;
          let state: AgentRow["state"] = row.state;
          const action = `restore ${row.name}: ${reason && live === false ? reason : live === true ? "pane hosts a live agent; restore left alone" : "waiting for launch evidence"}`;
          if (reason && live === false && act && row.owner === env.sessionId) state = yield* mutate(dir, current => Effect.gen(function* () {
            const latest = yield* findRow(current, row.name);
            if (latest.state !== "restoring" || latest.sessionId !== row.sessionId || latest.updatedAt !== row.updatedAt) return [current, latest.state] as const;
            // A concurrent launch may have advanced its sidecar while Herdr was being probed.
            const jobs = yield* Effect.try({ try: () => readLaunchJobs(env.home), catch: error => new InputError({ message: `launch sidecar: ${String(error)}` }) });
            const latestJob = jobs.filter(job => job.project === current.slug && job.name === latest.name && job.sessionId === latest.sessionId)
              .sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
            if (latestJob?.id !== recorded?.id || latestJob?.state !== recorded?.state || latestJob?.outcome !== recorded?.outcome) return [current, latest.state] as const;
            const state = yield* stepAgent(row.name, latest.state, { type: "LAUNCH_FAILED" });
            return [withRow(current, { ...latest, state, events: [...(latest.events ?? []), { type: "LAUNCH_FAILED", at: iso(env), detail: action }], updatedAt: iso(env) }), state] as const;
          }));
          lines.push({ name: row.name, role: row.role, lane: row.lane, state, pane: row.pane?.paneId ?? null, silentMin: null, cache: null, cost: null, intercom: "unknown", action });
          continue;
        }
      }
      if (job) {
        let alive = job.pid === null && env.now().getTime() - Date.parse(job.startedAt) < 30_000;
        if (job.pid !== null) {
          try { process.kill(job.pid, 0); alive = true; }
          catch (error) { alive = (error as NodeJS.ErrnoException).code !== "ESRCH"; }
        }
        let state: AgentRow["state"] = row.state;
        // Barnum and KITT, 2026-10-20: a job can die after its Pi started. A pane that hosts a Pi is a live launch to adopt.
        const live = alive ? false : yield* rowHostsPi(row);
        const action = alive ? `launch job ${job.id} running; log: ${job.log}`
          : live ? `launch job ${job.id} died, but pane ${row.pane!.paneId} hosts a Pi; adopt it: agent_launch ${JSON.stringify({ action: "adopt", name: row.name, pane: row.pane!.paneId })}`
          : live === null ? `launch job ${job.id} died; Herdr on ${row.machine} could not say whether pane ${row.pane!.paneId} hosts a Pi; the next project_status checks again`
          : `launch job ${job.id} died without an outcome; log: ${job.log}; no automatic re-spawn`;
        // A live Pi closes the job as an action, so later passes reach the status row, which adopts a matching session.
        if (!alive && live === true && act && row.owner === env.sessionId) yield* mutate(dir, current => Effect.gen(function* () {
          const latestJob = yield* readJob(env.home, job.id);
          if (latestJob.outcome || latestJob.pid !== job.pid) return [current, undefined] as const;
          yield* writeLaunchJob(env.home, { ...latestJob, state: yield* stepLaunchJob(job.id, latestJob.state, { type: "FAIL" }), outcome: "action" });
          const latest = yield* findRow(current, row.name);
          return [withRow(current, { ...latest, events: [...(latest.events ?? []), { type: "LAUNCH_ORPHANED", at: iso(env), detail: action }], updatedAt: iso(env) }), undefined] as const;
        }));
        if (!alive && live === false && act && row.owner === env.sessionId) state = yield* mutate(dir, current => Effect.gen(function* () {
          const latest = yield* findRow(current, row.name);
          const latestJob = yield* readJob(env.home, job.id);
          if (latest.sessionId !== job.sessionId || latestJob.outcome || latestJob.pid !== job.pid) return [current, latest.state] as const;
          const state = latest.state === "failed" ? latest.state : yield* stepAgent(row.name, latest.state, { type: latest.state === "launching" || latest.state === "restoring" ? "LAUNCH_FAILED" : "FAIL" });
          yield* writeLaunchJob(env.home, { ...latestJob, state: yield* stepLaunchJob(job.id, latestJob.state, { type: "FAIL" }), outcome: "blocked" });
          return [withRow(current, { ...latest, state, events: [...(latest.events ?? []), { type: "LAUNCH_FAILED", at: iso(env), detail: action }], updatedAt: iso(env) }), state] as const;
        }));
        lines.push({ name: row.name, role: row.role, lane: row.lane, state, pane: row.pane?.paneId ?? null, silentMin: null, cache: null, cost: null, intercom: "unknown", action });
        continue;
      }
      if (row.machine !== "local") {
        const unavailable: AgentLine = { name: row.name, role: row.role, lane: row.lane, state: row.state, pane: row.pane?.paneId ?? null, silentMin: null, cache: null, cost: null, intercom: "unknown", action: `machine ${row.machine}: remote status unverified; row unchanged` };
        lines.push(ingestion.failedMachines.has(row.machine) ? unavailable : yield* remoteStatusRow(dir, project, row, act, remoteTimes).pipe(Effect.catch(error => Effect.sync(() => {
          ingestion.failedMachines.add(row.machine);
          ingestion.notes.push(`machine ${row.machine}: status skipped for ${row.name}: ${error.message}`);
          return unavailable;
        }))));
        continue;
      }
      let pane: PaneInfo | undefined;
      if (row.pane) {
        const direct = byId.get(row.pane.paneId);
        pane = direct && direct.terminal_id === row.pane.terminalId ? direct : byTerminal.get(row.pane.terminalId);
      }
      let action = crashAction(dir, row);
      let current = row;
      let refused: string | undefined;
      const idleLive = pane?.agent === "pi" && pane.agent_status !== "working" && ["running", "silent", "nudged", "restarted"].includes(row.state);
      const issue = idleLive && pane ? modelOutputIssue(yield* paneRead(pane.pane_id, 20).pipe(Effect.orElseSucceed(() => ""))) : null;
      const modelError = issue?.severity === "error" ? issue.line : undefined;
      // A failed model launch requires an explicit restore, not automatic adoption.
      const failedModel = failedOnModel(row);
      const rebinding = yield* findRebinding(project, row, pane);
      const reAdoption = rebinding.kind === "none" && act && row.owner === env.sessionId && READOPT_STATES.includes(row.state) ? yield* findReadoption(project, row) : undefined;
      const adoptionCandidate = rebinding.kind !== "none" || reAdoption !== undefined || row.state === "interrupted" || (!failedModel && (row.state === "failed" || row.state === "launching"));
      if (rebinding.kind === "match") {
        if (act) ({ current, refused } = yield* readoptInPass(row, readoptRow(dir, row, rebinding.pane, rebinding.session, !READOPT_STATES.includes(row.state))));
        pane = rebinding.pane;
        action = refused ?? `${reboundNote(row, pane)}${act ? "" : " (preview; act: false)"}`;
      } else if (rebinding.kind === "refused") {
        action = rebinding.note;
      } else if (reAdoption) {
        ({ current, refused } = yield* readoptInPass(row, readoptRow(dir, row, reAdoption.pane, reAdoption.session)));
        pane = reAdoption.pane;
        action = refused ?? `re-adopted ${pane.pane_id}`;
      } else if (row.pane && workingRow(row) && pane?.agent !== "pi" && !panes.some(candidate => paneProvesSession(candidate, row))) {
        ({ row: current, action } = yield* observeCrash(dir, row, pane, act));
      } else if (act && row.pane && !pane && !panes.some(candidate => paneProvesSession(candidate, row))) {
        current = yield* patchRow(dir, row.name, row.state, PROCESS_STATES.includes(row.state) ? [{ type: "PANE_GONE" }] : [], { pane: null });
        if (PROCESS_STATES.includes(row.state)) action = "pane gone: interrupted";
      } else if (modelError) {
        action = `FAILED (model error: ${modelError})`;
        if (act && row.owner === env.sessionId) {
          current = yield* patchRow(dir, row.name, row.state, [{ type: "FAIL" }], {
            delivery: "unproven", events: [...(row.events ?? []), { type: "MODEL_ERROR", at: iso(env), detail: modelError }],
          });
        }
      } else if (adoptionCandidate && !READOPT_STATES.includes(row.state)) {
        // Never learn identity from an unrelated session: that would make it
        // match on the next pass. Read the bound terminal before adopting it.
        const mine = row.owner === env.sessionId;
        if (row.pane && mine) {
          pane = (yield* locatePane(row.pane)) ?? undefined;
          const sessionFile = pane?.agent_session?.kind === "path" ? pane.agent_session.value : null;
          const matches = sessionFile !== null && (row.sessionFile !== null
            ? sessionFile === row.sessionFile
            : sessionFile.endsWith(`_${row.sessionId}.jsonl`));
          if (pane?.agent === "pi" && matches && sessionFile) {
            if (act) {
              const sessionId = sessionIdFromFile(sessionFile) ?? row.sessionId;
              const selected = yield* sessionRestore(extensionsFor(project, row), sessionFile, project, row.role, (yield* loadRoster).roster);
              const restore = {
                cwd: row.cwd,
                argv: buildArgv({ kind: "restore", sessionId, sessionFile, parentSessionFile: null, profile: selected.profile, musterExtension: project.musterExtension }),
                env: agentEnv(project, row),
              };
              current = yield* patchRow(dir, row.name, row.state, [{ type: "ADOPT" }], {
                pane: { ...row.pane, paneId: pane.pane_id, tabId: pane.tab_id },
                sessionFile,
                sessionId,
                restore,
              });
              action = "adopted (live pi session matches)";
            } else {
              action = "adoptable (live pi session matches; act: false)";
            }
          }
        }
      } else if (act && row.owner === env.sessionId && row.pane && pane && pane.pane_id !== row.pane.paneId) {
        current = yield* patchRow(dir, row.name, row.state, [], { pane: { ...row.pane, paneId: pane.pane_id, tabId: pane.tab_id } }).pipe(
          Effect.catch(() => Effect.succeed(row)),
        );
        action = `rebound moved pane to ${pane.pane_id}`;
      }
      if (pane?.agent === "pi" && rebinding.kind === "none" && !reAdoption && !modelError && issue?.severity === "warning") action = `model warning: ${issue.line}`;
      const herdrFile = pane?.agent_session?.kind === "path" ? pane.agent_session.value : null;
      if (act && row.owner === env.sessionId && current.state !== "crashed" && pane?.agent === "pi" && !adoptionCandidate && herdrFile && herdrFile !== current.sessionFile) {
        current = yield* patchRow(dir, row.name, current.state, [], {
          sessionFile: herdrFile,
          sessionId: sessionIdFromFile(herdrFile) ?? current.sessionId,
        }, `a status pass found this session in the row's pane ${pane.pane_id}`).pipe(Effect.catch(() => Effect.succeed(current)));
      }
      const file = current.sessionFile;
      const mtime = file ? sessionMtimeMs(file) : null;
      const silentFor = mtime === null ? null : now - mtime;
      let cost = file && existsSync(file) ? yield* Effect.promise(() => readSessionCost(file, CAPTURE_REFRESH_MARK)) : null;
      // Adoption only records evidence; do not nudge, restart, or refresh the
      // live agent in the same pass, even if its session file looks stale.
      const working = !modelError && !adoptionCandidate && pane?.agent === "pi" && workingRow(current);

      // A bridge lane whose wake failed prompt capture stays dead until someone
      // types to it: timer and intercom wakes skip the hook that records a prompt.
      const capture = pane && working ? (cost?.captureStuck ?? null) : null;
      if (pane && capture) {
        const mine = current.owner === env.sessionId;
        if (capture.afterRefresh) {
          stuck += 1;
          action = "stuck: prompt capture failed again after a refresh; agent_close, then agent_launch action=restore";
        } else if (act && mine && current.pane?.openedByMuster) {
          const proof = yield* promptWithProof(pane.pane_id, captureRefreshNote()).pipe(
            Effect.catch((error) => Effect.succeed<Proof>({ state: "unproven", submission: "uncertain", detail: error.message })),
          );
          action = `refreshed bridge prompt capture (${proof.state})`;
        } else {
          stuck += 1;
          action = `stuck on bridge prompt capture; refresh due (${mine ? "act: false" : `owner ${current.owner}`})`;
        }
      }

      if (silentFor !== null && pane && working && !capture) {
        const decision = silenceDecision(current.state, silentFor, limits, pane.agent_status);
        const mine = current.owner === env.sessionId;
        if (decision.action === "alarm") action = silenceAlarm(silentFor);
        else if (decision.action !== "none" && !(act && mine && (decision.action !== "nudge" || current.pane?.openedByMuster))) {
          action = `${decision.action} due (${mine ? "act: false" : `owner ${current.owner}`})`;
        } else if (decision.events.length > 0) {
          const paneId = pane.pane_id;
          if (decision.action === "nudge") {
            const keys = nudgeKeys(pane.agent_status);
            if (keys.length) yield* paneSendKeys(paneId, keys);
            yield* paneRun(paneId, nudgeNote(silentFor));
            action = `nudged after ${Math.floor(silentFor / 60_000)}m`;
          } else if (decision.action === "restart") {
            const result = yield* restartByFork(dir, project, current).pipe(Effect.result);
            if (result._tag === "Failure") action = `restart failed: ${result.failure.message}`;
            else { current = result.success.row; endSession = result.success.endSession; action = `restarted by fork after ${Math.floor(silentFor / 60_000)}m; first turn proven`; }
          }
          if (decision.action !== "restart") {
            current = yield* patchRow(dir, current.name, current.state, decision.events).pipe(Effect.catch(() => Effect.succeed(current)));
          }
        }
      }

      const latest = current.sessionFile;
      if (latest !== file) cost = latest && existsSync(latest) ? yield* Effect.promise(() => readSessionCost(latest, CAPTURE_REFRESH_MARK)) : null;
      lines.push({
        ...statusEvidence(current, pane),
        name: current.name,
        role: current.role,
        lane: current.lane,
        state: current.state,
        pane: current.pane?.paneId ?? null,
        silentMin: silentFor === null ? null : Math.floor(silentFor / 60_000),
        cache: silentFor === null ? null : silentFor < CACHE_TTL_MS ? "warm" : "cold",
        cost,
        intercom: live === undefined ? "unknown" : live.includes(current.sessionId) ? "reachable" : "unreachable",
        sessionId: current.sessionId,
        action,
      });
      if (endSession) break; // The replacement now owns the remaining rows.
    }

    // Independent alarm pass: never sends keys, prompts, restarts or lifecycle events.
    const progressLimits = watchdogLimits(project.policy);
    const watchdogRows = (yield* load(dir)).agents.filter(row => workingRow(row) && ["worker", "boss"].includes(row.role) && row.sessionId !== env.sessionId);
    const remoteTails = new Map<string, ReturnType<typeof decodeWatchdogTails>[number]>();
    const probeRows = (rows: readonly AgentRow[]) => watchdogProbeRows(project, rows, env.sessionId);
    for (const name of new Set(watchdogRows.filter(row => ingestion.failedMachines.has(row.machine)).map(row => row.machine))) recoveryNotes.push(`watchdog: ${name} probes unavailable: machine status failed`);
    const observations: { row: AgentRow; artifactAt: number; flags: string[]; fingerprint: string; cached: string | null; tail: string }[] = [];
    for (const row of watchdogRows) {
      const packets = project.packets.filter(packet => !packet.peon && packet.agent === row.name);
      let artifactAt = Math.max(Date.parse(row.createdAt), ...packets.map(packet => Date.parse(packet.reportedAt)));
      let artifact = packets.map(packet => packet.id).join(",");
      let tail = "";
      if (row.machine === "local") {
        const head = row.clone ? yield* must("git", ["log", "-1", "--format=%H %ct"], { cwd: row.cwd, timeoutMs: 5000 }).pipe(Effect.orElseSucceed(() => "")) : "";
        const [sha, seconds] = head.trim().split(" ");
        if (sha && sha !== row.clone?.base?.sha && Number.isFinite(Number(seconds))) {
          artifact += sha;
          artifactAt = Math.max(artifactAt, Number(seconds) * 1000);
        }
        artifactAt = Math.max(artifactAt, ...packets.flatMap(packet => [artifactMtime(packet.report), artifactMtime(packet.artifact)]));
        tail = watchdogTail(row.sessionFile);
      }
      const progress = sessionProgress(tail, artifactAt, progressLimits);
      const remote = row.machine !== "local" ? remoteProbes.get(`${row.machine}:${row.name}`) : undefined;
      if (row.machine !== "local" && (!remote || remote.unavailable)) {
        if (!ingestion.failedMachines.has(row.machine)) recoveryNotes.push(`watchdog: ${row.name} probes unavailable: ${remote?.unavailable ?? "100-row probe cap"}`);
        continue;
      }
      const signals = remote ? { ...remote, now } : { now, artifactAt: progress.artifactAt, artifact: `${artifact}:${progress.mailAt}`, turns: progress.turns, errors: progress.errors };
      const flags = progressFlags(row, signals, progressLimits);
      if (!flags.length) continue;
      const fingerprint = watchdogFingerprint(signals, flags, progressLimits.model);
      observations.push({ row, artifactAt: signals.artifactAt, flags, fingerprint, cached: previousJudgment(row, fingerprint, now, progressLimits), tail: progress.tail });
    }
    observations.sort((a, b) => a.artifactAt - b.artifactAt || a.row.name.localeCompare(b.row.name));
    const selected = new Set(observations.filter(item => act && item.row.owner === env.sessionId && !item.cached).slice(0, 3).map(item => item.row.name));
    for (const name of new Set(observations.filter(item => selected.has(item.row.name) && item.row.machine !== "local").map(item => item.row.machine))) {
      yield* Effect.gen(function* () {
        const machine = yield* machineConfig(name);
        const rows = observations.filter(item => item.row.machine === name && selected.has(item.row.name)).map(item => item.row);
        const text = yield* remoteNode(name, machine, remoteWatchdogScript(true), [JSON.stringify({ rows: probeRows(rows), limits: progressLimits, nextAction: project.nextAction })]);
        for (const tail of yield* decodeJsonWith(decodeWatchdogTails, text)) remoteTails.set(`${name}:${tail.name}`, tail);
      }).pipe(Effect.catch(() => Effect.sync(() => { recoveryNotes.push(`watchdog: ${name} probes unavailable: remote read failed; retry project_status`); })));
    }
    for (const { row, flags, fingerprint, cached, tail } of observations) {
      const prefix = `watchdog: ${row.name} `;
      let line = `${flags.join(", ")} (fast path${act ? "" : "; act: false"})`;
      if (act && row.owner === env.sessionId && !cached && !selected.has(row.name)) line = `${flags.join(", ")} (fast path; judge deferred)`;
      else if (act && row.owner === env.sessionId) {
        const remoteText = remoteTails.get(`${row.machine}:${row.name}`);
        line = cached ?? (row.machine !== "local" && (!remoteText || remoteText.unavailable) ? `judge unavailable: ${remoteText?.unavailable ?? "remote session evidence unavailable"}; owner: inspect the row` :
          yield* judgeProgress(judge, progressLimits.model, remoteText?.brief ?? (row.brief ? watchdogHead(row.brief, 16_384) : project.nextAction), remoteText?.tail ?? tail, 15_000, { ...process.env, ...row.profile.policy?.env, ...row.restore?.env }));
        // Without a verdict the reasons still stand: for four days a retired judge model left only "judge unavailable" (2027-01-01).
        if (!reusableJudgment(line)) line = `${flags.join(", ")}; ${line}`;
        else if (!cached) yield* mutate(dir, current => Effect.gen(function* () {
          const latest = yield* findRow(current, row.name);
          if (latest.owner !== env.sessionId || latest.sessionId !== row.sessionId || !workingRow(latest)) return [current, undefined] as const;
          return [withRow(current, { ...latest, events: [...(latest.events ?? []).filter(event => event.type !== "WATCHDOG"), { type: "WATCHDOG", at: iso(env), detail: JSON.stringify({ fingerprint, line }) }] }), undefined] as const;
        }));
      }
      recoveryNotes.push(`${prefix}${line}`);
    }

    const autolandNotes: string[] = [];
    if (act) autolandNotes.push(...yield* retryPendingRetires(dir));
    if (act && !endSession) {
      const snapshot = yield* load(dir);
      const candidates = snapshot.packets.filter(packet => autolandEligible(packet) &&
        snapshot.agents.some(row => row.name === packet.agent && row.owner === env.sessionId) &&
        autolandDue(snapshot, packet, now))
        // Longest unchecked first. By report age alone, ten old packets that could never match took every pass, and 101
        // packets already on one project's base were never looked at (2026-12-30).
        .sort((a, b) => (a.autolandCheckedAt ?? "").localeCompare(b.autolandCheckedAt ?? "") || a.reportedAt.localeCompare(b.reportedAt)).slice(0, AUTOLAND_CAP);
      for (const packet of candidates) {
        let landing = yield* findLanding(snapshot, packet, { notes: autolandNotes });
        if (landing?.how === "ancestor") {
          const row = yield* findRow(snapshot, packet.agent);
          const source = sourceOf(snapshot, snapshot.lanes.find(lane => lane.slug === packet.lane), row);
          // Prove the current base tree, not the historical packet/merge tree.
          const content = yield* proveLandingContent(source, row.clone?.base?.sha, packet.id, `refs/remotes/origin/${landing.base}`).pipe(Effect.result);
          if (content._tag === "Failure") {
            autolandNotes.push(`autoland: ${packet.id.slice(0, 8)} refused: ${content.failure.message}`);
            landing = null;
          }
        }
        const recorded = yield* mutate(dir, current => Effect.gen(function* () {
          const latest = yield* findPacket(current, packet.id);
          if (!autolandEligible(latest) || !autolandDue(current, latest, now)) return [current, false] as const;
          const row = yield* findRow(current, latest.agent);
          if (row.owner !== env.sessionId) return [current, false] as const;
          const checked = { ...latest, autolandCheckedAt: iso(env) };
          if (!landing) return [withPacket(current, checked), false] as const;
          const result = yield* recordPacketOutcome(current, checked, "no_changes", landing.sha, landingEvidence(landing, landing.base), iso(env));
          // Do not retire a live worker or a newer report from the same agent.
          const newer = current.packets.some(other => other.agent === row.name && other.id !== packet.id &&
            autolandEligible(other) && other.reportedAt >= latest.reportedAt);
          const updated = !newer && (row.state === "reported" || row.state === "verified")
            ? withRow(result.project, { ...row, state: yield* stepAgent(row.name, row.state, { type: "LAND" }), updatedAt: iso(env) })
            : result.project;
          return [updated, true] as const;
        }));
        if (recorded && landing) autolandNotes.push(`autoland: ${packet.id.slice(0, 8)} → ${landing.sha.slice(0, 8)}${landing.how === "squash" ? ` (PR #${landing.pr})` : ""}`);
      }
    }
    if (!endSession) {
      // A preview pass (act: false) runs the same decisions and says what it would close or alarm on; it changes nothing.
      const sweep = yield* closeFinishedWorkers(dir, panes, reapSources, { failedMachines: ingestion.failedMachines, times: remoteTimes }, act).pipe(
        Effect.tap(() => Effect.sync(() => { if (act) sweepSkipAlarm(dir, null); })),
        Effect.catch(error => Effect.sync(() => {
          const alarm = act ? sweepSkipAlarm(dir, error.message) : `auto-close preview skipped: ${error.message}`;
          return { closed: [], alarms: alarm ? [alarm] : [], holds: new Map<string, string>() };
        })));
      for (const { name, note } of sweep.closed) {
        autolandNotes.push(note);
        const index = lines.findIndex(line => line.name === name);
        if (act && index >= 0) lines[index] = { ...lines[index]!, state: "closed", pane: null, action: "closed: finished worker" };
      }
      recoveryNotes.push(...sweep.alarms);
      const lifecycle = yield* lifecycleSweep(dir, act, panes, clonePresence, sweep.holds).pipe(
        Effect.catch(error => Effect.succeed({ notes: [`lane and clone lifecycle check skipped: ${error.message}`], alarms: [] as string[] })));
      autolandNotes.push(...lifecycle.notes);
      recoveryNotes.push(...lifecycle.alarms);
      const archived = yield* archiveFinished(dir, act).pipe(Effect.catch(error => Effect.sync(() => { autolandNotes.push(`archive skipped: ${error.message}`); return [] as string[]; })));
      if (archived.length) autolandNotes.push(`${act ? "moved" : "would move"} ${archived.length} row(s) closed over ${ARCHIVE_AFTER_MS / 86_400_000} days ago, and their packets, to the archive; naming one brings it back`);
    }
    const final = yield* load(dir);
    const label = yield* keepSpaceLabel(final, act);
    const tokens = act && !missingSpace ? yield* publishTokens(final, { stuck }) : "sidebar: preview (unchanged)";
    const brain = act ? yield* writeBrain(final) : "preview (unchanged)";
    const desk = openDeskItems(readDesk(queuePath(final.slug, env.home)));
    const fleet = yield* Effect.gen(function* () {
      const runner = yield* fleetRunner(dir);
      if (!runner) return { line: null, note: "fleet-compute: runner missing" };
      const status = yield* fleetStatus(dir, runner);
      return { line: gatesLine(status, env.now().getTime()), note: null };
    }).pipe(Effect.catch((error) => Effect.succeed({ line: null, note: `fleet-compute: ${error.message}` })));
    const orphans = final.agents.filter(row => row.side && row.state !== "closed" && !final.agents.some(parent => parent.name === row.side?.parent && parent.role === "desk" && parent.state !== "closed"));
    const tracer = yield* traceProjectTasks(final, panes, ingestion.failedMachines);
    return { ...(endSession ? { endSession } : {}), project: final, agents: lines, openDesk: desk, board: [board(final, lines, desk.length, env.now().getTime(), fleet.line, tracer.traces, desk), ...(tracer.warning ? [tracer.warning] : []), ...ingestion.notes, ...recoveryNotes].join("\n"), notes: [...ingestion.notes, ...recoveryNotes.filter(note => !note.startsWith("clone kept:") && !note.startsWith("watchdog:")), tokens, `brain: ${brain}`, ...orphans.map(row => `orphan side desk ${row.name}: parent ${row.side?.parent} is closed or missing; the side desk stays open`), ...autolandNotes, ...(label ? [label] : []), ...(fleet.note ? [fleet.note] : []), ...unknownCommsNote(final.policy)] };
  });

const k = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(Math.round(n)));

const REVIEW_DUE_MS = 7 * 24 * 60 * 60 * 1000;

/** The weekly review is overdue when the last one, or the project's start, is over a week old. Pure. */
export function reviewDue(project: Project, nowMs: number): string | null {
  const last = project.reviews.at(-1)?.at ?? null;
  const since = Date.parse(last ?? project.createdAt);
  if (!Number.isFinite(since) || nowMs - since <= REVIEW_DUE_MS) return null;
  const days = Math.floor((nowMs - since) / (24 * 60 * 60 * 1000));
  return last ? `⚠ review overdue: last project_review ${days}d ago` : `⚠ review overdue: no project_review in ${days}d`;
}

/** Wrap a list under a heading at about 100 columns, two-space indented. */
function wrapped(items: readonly string[], width = 100): string[] {
  const lines: string[] = [];
  for (const item of items) {
    const last = lines.at(-1);
    if (last !== undefined && last.length + 2 + item.length <= width) lines[lines.length - 1] = `${last}, ${item}`;
    else lines.push(`  ${item}`);
  }
  return lines;
}

/** The flow line counts landed lanes past three; the board names them, oldest first (Joel, 2026-10-16). */
function landedBlock(project: Project, nowMs: number): string[] {
  const { landed, onBranch } = landedNotLive(project, nowMs);
  return [
    ...(landed.length > 3 ? [`landed, not live (${landed.length}, oldest first):`, ...wrapped(landed)] : []),
    ...[...onBranch].filter(([, waiting]) => waiting.length > 3).flatMap(([branch, waiting]) => [`waiting on ${branch} to merge (${waiting.length}, oldest first):`, ...wrapped(waiting)]),
  ];
}

/** Lanes grouped by state; closed lanes are a count, and a lane's deploy level shows only where it differs from the project's. */
function laneBlock(lanes: readonly Lane[], level: DeployLevel): string[] {
  if (!lanes.length) return ["lanes: none"];
  const name = (lane: Lane) => { const own = laneDeployLevel(lane, level); return own === level ? lane.slug : `${lane.slug} [deploy ${own}]`; };
  const states = (["open", "draining", "proposed"] as const).map(state => [state, lanes.filter(lane => lane.state === state)] as const).filter(([, group]) => group.length);
  const closed = lanes.filter(lane => lane.state === "closed").length;
  return [
    `lanes: ${[...states.map(([state, group]) => `${group.length} ${state}`), ...(closed ? [`${closed} closed`] : [])].join(", ")}`,
    ...states.flatMap(([state, group]) => {
      const line = `  ${state}: ${group.map(name).join(", ")}`;
      return line.length <= 100 ? [line] : [`  ${state}:`, ...wrapped(group.map(name), 98).map(item => `  ${item}`)];
    }),
  ];
}

export function board(project: Project, agents: readonly AgentLine[], openDesk: number, nowMs: number = Date.now(), gates: string | null = null, traces: ReadonlyMap<string, TaskTrace> = new Map(), desk: readonly DeskItem[] = []): string {
  const lanes = project.lanes.filter((lane) => !lane.archived);
  const posture = deployPosture(project);
  const due = reviewDue(project, nowMs);
  const pending = project.packets.filter((packet) => !TERMINAL_PACKET_STATES.includes(packet.state));
  const rows = new Map(project.agents.map(row => [row.name, row]));
  // A restart handoff can end the operational pass early; the tracer still
  // prints every non-closed row without performing the remaining actions.
  const boardAgents: readonly AgentLine[] = [...agents, ...project.agents
    .filter(row => row.state !== "closed" && (row.state === "asleep" || traces.has(row.name)) && !agents.some(agent => agent.name === row.name))
    .map(row => ({ name: row.name, role: row.role, lane: row.lane, state: row.state, pane: row.pane?.paneId ?? null,
      silentMin: null, cache: null, cost: null, intercom: "unknown" as const, action: null }))];
  const parents = boardAgents.filter(agent => !rows.get(agent.name)?.side);
  const grouped = parents.flatMap(parent => [parent, ...boardAgents.filter(agent => rows.get(agent.name)?.side?.parent === parent.name)]);
  const orphans = boardAgents.filter(agent => {
    const side = rows.get(agent.name)?.side;
    return side && !parents.some(parent => parent.name === side.parent);
  });
  const out = [
    `🐑 ${project.label} [${project.state}, ${project.mode}] next: ${project.nextAction}`,
    deployPostureLine(project),
    ...[flowLine(project, nowMs, desk)].filter(Boolean),
    ...landedBlock(project, nowMs),
    ...laneBlock(lanes, posture.level),
    `packets waiting: ${pending.map((packet) => `${packet.id.slice(0, 10)} ${packet.peon ? `peon:${packet.peon.peon}` : packet.agent} ${packet.state}`).join("; ") || "none"}`,
    `desk: ${openDesk} open for Joel`,
    ...(gates ? [gates] : []),
    ...(due ? [`${due}. Reconfirm the outcome; work drifting to another project's outcome goes to that project's desk.`] : []),
    ...project.agents.flatMap(row => standingLine(row, nowMs)),
    "agents (cost = cacheRead×0.1 + cacheWrite×1.25 + input, input-token equivalents):",
    ...[...grouped, ...orphans].map(
      (agent) => {
        const row = rows.get(agent.name);
        const name = row?.side ? `  ${row.profile.label.split(" ")[0]} ${agent.name} ↳ ${row.side.parent}` : agent.name;
        if (agent.state === "asleep") return `- ${name} ${agent.role}/${agent.lane} asleep`;
        return `- ${name} ${agent.role}/${agent.lane} ${agent.state}${traces.has(agent.name) ? ` task=${traces.get(agent.name)!.derived} liveness=${traces.get(agent.name)!.liveness}` : ""} pane=${agent.pane ?? "-"} quiet=${agent.silentMin ?? "?"}m cache=${agent.cache ?? "?"} cost=${agent.cost ? `${k(agent.cost.cost)} (last ${k(agent.cost.lastTurnCost ?? 0)}, ctx ${k(agent.cost.contextTokens ?? 0)}, ${agent.cost.turns} turns)` : "?"} mail=${agent.intercom}${agent.sessionId ? `@${agent.sessionId.slice(0, 8)}` : ""}${agent.action ? ` · ${agent.action}` : ""}${agent.identity ? ` · identity: ${agent.identity}` : ""}${agent.capability ? ` · capability: ${agent.capability}` : ""}${agent.recovery ? ` · recovery: ${agent.recovery}` : ""}${row && turnUnsupported(row) ? ` · ${turnUnsupported(row)}` : ""}`;
      },
    ),
  ];
  return out.join("\n");
}

// ---------- project_review ----------

export interface ReviewInput {
  /** Mark the reported retro complete only after its artifact is recorded. */
  readonly retro?: boolean | undefined;
  readonly note: string;
  readonly outcome?: string | undefined;
  readonly reviewTrigger?: string | undefined;
  readonly criticalPath?: readonly string[] | undefined;
  readonly nextAction?: string | undefined;
  readonly decision?: "continue" | "split" | "archive" | undefined;
}

/** JITPM weekly review proposal. Pure; the owner decides. */
export function proposeReview(project: Project): "continue" | "split" | "archive" {
  const work = project.lanes.filter((lane) => lane.kind === "work" && !lane.archived);
  const openWork = work.filter((lane) => lane.state === "open" || lane.state === "draining");
  const liveAgents = project.agents.filter((agent) => agent.state !== "closed" && agent.role === "worker");
  const openPackets = project.packets.filter((packet) => !TERMINAL_PACKET_STATES.includes(packet.state));
  if (work.length > 0 && openWork.length === 0 && liveAgents.length === 0 && openPackets.length === 0) return "archive";
  if (openWork.length >= 4 || project.criticalPath.length > 6) return "split";
  return "continue";
}

export const projectReview = (dir: string, params: ReviewInput) =>
  Effect.gen(function* () {
    const env = yield* MusterEnv;
    const before = yield* load(dir);
    const tailDir = closedDir(dir);
    const tailFiles = yield* Effect.try({
      try: () => existsSync(tailDir) ? readdirSync(tailDir).sort() : [],
      catch: error => new StoreError({ path: tailDir, message: String(error) }),
    });
    const archive = openArchive(dir);
    const retroLanes = before.lanes.filter(lane => lane.kind === "work" && lane.state === "closed" && !lane.discarded &&
      (!before.lastRetroAt || Date.parse(lane.closedAt ?? lane.updatedAt) > Date.parse(before.lastRetroAt)))
      .map(lane => {
        // A row somebody named since is back in the catalog; its archived copy stays behind.
        const archived = archive.lane(lane.slug);
        const agents = [...before.agents, ...archived.map(work => work.row).filter(row => !before.agents.some(agent => agent.sessionId === row.sessionId))].filter(agent => agent.lane === lane.slug);
        return {
          slug: lane.slug,
          sessionFiles: agents.filter(agent => agent.role === "worker").flatMap(agent => agent.sessionFile ? [agent.sessionFile] : []),
          closedTails: tailFiles.filter(file => agents.some(agent => file.startsWith(`${agent.name}-`) &&
            /^(?:restart-)?\d+\.txt$/.test(file.slice(agent.name.length + 1)))).map(file => join(tailDir, file)),
          reports: [...before.packets, ...archived.flatMap(work => work.packets).filter(packet => !before.packets.some(known => known.id === packet.id))].filter(packet => packet.lane === lane.slug).map(packet => packet.report),
        };
      });
    const proposal = proposeReview(before);
    const decision = params.decision ?? "continue";
    const reviewed = yield* mutate(dir, (current) =>
      Effect.gen(function* () {
        let state = yield* stepProject(current.slug, current.state, { type: "REVIEW" });
        const lanes = current.lanes.map((lane) => (lane.state === "closed" && !lane.archived ? { ...lane, archived: true, closedAt: lane.closedAt ?? lane.updatedAt, updatedAt: iso(env) } : lane));
        const openLanes = lanes.filter((lane) => lane.state !== "closed").length;
        state =
          decision === "archive"
            ? yield* stepProject(current.slug, state, { type: "ARCHIVE", openLanes })
            : yield* stepProject(current.slug, state, { type: "REVIEWED" });
        const next: Project = {
          ...current,
          outcome: params.outcome?.trim() || current.outcome,
          reviewTrigger: params.reviewTrigger?.trim() || current.reviewTrigger,
          criticalPath: params.criticalPath ? [...params.criticalPath] : current.criticalPath,
          nextAction: params.nextAction?.trim() || current.nextAction,
          lanes,
          state,
          ...(params.retro ? { lastRetroAt: iso(env) } : {}),
          reviews: [...current.reviews, { at: iso(env), note: params.note, proposal, decision }],
        };
        return [next, next] as const;
      }),
    );
    const mailboxNotes = decision === "archive" && reviewed.state === "archived" ? yield* retireClosedStandingNames(dir, reviewed) : [];
    const archivedLanes = reviewed.lanes.filter((lane) => lane.archived && !before.lanes.find((prior) => prior.slug === lane.slug)?.archived).map((lane) => lane.slug);
    const tokens = yield* publishTokens(reviewed);
    const brain = yield* writeBrain(reviewed);
    return { project: reviewed, proposal, decision, archivedLanes, retroLanes, notes: [tokens, `brain: ${brain}`, "retro: run references/retro.md; record its artifact before project_review retro: true", ...mailboxNotes] };
  });

// ---------- project_update ----------

export interface UpdateInput {
  /** Board frontmatter type chosen to match the repo's Brain rules. */
  readonly boardType?: string | undefined;
  /** One line: what the space is doing now. null clears it back to the next action. */
  readonly headline?: string | null | undefined;
  readonly nextAction?: string | undefined;
  /** The project's name, and its space label when Muster owns the space. */
  readonly label?: string | undefined;
  /** Merged over the current policy; each role merges key by key. */
  readonly policy?: unknown;
}

type ClearedRoleSetting = { role: string; field: "model" | "thinking" };

/** Role settings explicitly set to null, and the policy without those keys. */
export function splitClearedRoleSettings(policy: unknown): { policy: unknown; cleared: ClearedRoleSetting[] } {
  if (typeof policy !== "object" || policy === null || Array.isArray(policy)) return { policy, cleared: [] };
  const roles = (policy as { roles?: unknown }).roles;
  if (typeof roles !== "object" || roles === null || Array.isArray(roles)) return { policy, cleared: [] };
  const cleared: ClearedRoleSetting[] = [];
  const kept: Record<string, unknown> = {};
  for (const [role, value] of Object.entries(roles)) {
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      const rest = { ...value } as Record<string, unknown>;
      for (const field of ["model", "thinking"] as const) {
        if (rest[field] === null) {
          cleared.push({ role, field });
          delete rest[field];
        }
      }
      kept[role] = rest;
    } else kept[role] = value;
  }
  const next = { ...(policy as Record<string, unknown>), roles: kept };
  const empty = Object.keys(next).every(key => key === "roles") && Object.values(kept).every(value => typeof value === "object" && value !== null && Object.keys(value).length === 0);
  return { policy: empty && cleared.length ? undefined : next, cleared };
}

const clearRoleSettings = <P extends { roles?: Record<string, import("./domain.ts").RolePolicy> | undefined }>(policy: P, cleared: readonly ClearedRoleSetting[]): P => {
  if (!cleared.length || !policy.roles) return policy;
  const roles = Object.fromEntries(Object.entries(policy.roles).map(([role, value]) => {
    const fields = cleared.filter(setting => setting.role === role);
    if (!fields.length) return [role, value];
    const rest = { ...value };
    for (const { field } of fields) delete rest[field];
    return [role, rest];
  }));
  return { ...policy, roles };
};

export const projectUpdate = (dir: string, params: UpdateInput) =>
  Effect.gen(function* () {
    // Null model/thinking settings clear project overrides; split them off before decoding policy values.
    const { policy: requested, cleared } = splitClearedRoleSettings(params.policy);
    const decoded = requested === undefined ? null : yield* decodeWith(decodePolicy, requested);
    const patch = decoded === null && cleared.length ? {} : decoded;
    const { roster, path } = yield* loadRoster;
    const before = yield* load(dir);
    yield* Effect.try({
      try: () => effectivePolicy(roster, patch ? clearRoleSettings(mergePolicy(before.policy, patch), cleared) : before.policy, before.slug),
      catch: (error) => input(String(error instanceof Error ? error.message : error)),
    });
    for (const role of ["desk", "hawk", "boss"] as const) {
      const pinned = patch?.roles?.[role]?.model;
      const refusal = pinned ? deskModelRefusal(role, pinned, modelAliases(roster)) : null;
      if (refusal) return yield* input(`policy.roles.${role}.model: ${refusal.replace("the same call", "project_update")}`);
    }
    // Tin-Tin, #44 review: a typo in a deny list guards nothing, so only saved machine names are accepted.
    const deny = patch?.machines?.deny ?? [];
    const saved = deny.length ? yield* savedMachines : null;
    if (saved) {
      const unknown = deny.filter(name => !saved.names.includes(name));
      if (unknown.length) return yield* input([`machines.deny: ${unknown.join(", ")} ${unknown.length === 1 ? "is not a saved machine" : "are not saved machines"}; saved: ${saved.names.join(", ") || "none"} (${saved.path})`, ...saved.notes].join("; "));
    }
    const label = params.label?.trim();
    const project = yield* mutate(dir, (current) =>
      Effect.sync(() => {
        const headline = params.headline === undefined ? current.headline : params.headline?.trim() || null;
        const next: Project = {
          ...current,
          ...(label ? { label } : {}),
          ...(params.boardType !== undefined ? { boardType: params.boardType } : {}),
          ...(params.nextAction?.trim() ? { nextAction: params.nextAction.trim() } : {}),
          ...(headline !== undefined ? { headline } : {}),
          ...(patch ? { policy: clearRoleSettings(mergePolicy(current.policy, patch), cleared) } : {}),
        };
        return [next, next] as const;
      }),
    );
    const notes: string[] = [];
    if (label) notes.push((yield* keepSpaceLabel(project, true)) ?? `space label is "${project.label}"`);
    notes.push(yield* publishTokens(project));
    notes.push(`brain: ${yield* writeBrain(project)}`);
    notes.push(`roster: ${path ?? "built-in defaults"}`);

    notes.push(...unknownCommsNote(project.policy), ...(saved?.notes ?? []));
    if (deny.length) {
      // The deny list stops new placements only; work already on the machine stays until its owner moves it.
      const stranded = project.agents.filter(row => row.state !== "closed" && deny.includes(row.machine));
      notes.push(`machines.deny ${deny.join(", ")}: ${stranded.length ? `rows still there: ${stranded.map(row => `${row.name} (${row.machine}, ${row.state})`).join(", ")}` : "no open rows there"}; existing rows, clones and checkouts on a denied machine are not touched, so harvest and retire them`);
    }
    return { project, policy: effectivePolicy(roster, project.policy, project.slug), notes };
  });
