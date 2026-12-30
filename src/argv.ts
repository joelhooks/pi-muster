import { fileURLToPath } from "node:url";
import type { AgentRow, LaunchProfile, Project, Role, RoleDefaults } from "./domain.ts";
import { CLAUDE_COMPACT_AT_MAX, ROLE_DEFAULTS, policyComms } from "./domain.ts";
import { SCRATCH_NOTE_FILE, ownedScratch } from "./scratch.ts";

/** Loaders that keep function names (tsx, esbuild keepNames) wrap a serialized function's inner
 * functions in `__name(...)`. A bare remote `node -e` has no such helper, so every script that
 * embeds `fn.toString()` starts with this shim. */
export const NAME_SHIM = "globalThis.__name ??= (fn) => fn;";

export type LaunchKind = "launch" | "fork" | "restore";

/** Flags that shrink the tool registry. They silently drop unknown names, so Muster emits none of them on its own.
 * The one exception is opt-in: a project role policy's `tools` (Joel, desk page sb-desk-20261022c, Lean Loadout). */
export const FORBIDDEN_FLAGS = ["--tools", "-t", "--exclude-tools", "-xt", "--no-tools", "-nt", "--no-builtin-tools", "-nbt"];

export interface ArgvInput {
  readonly kind: LaunchKind;
  readonly sessionId: string;
  readonly sessionFile: string | null;
  readonly parentSessionFile: string | null;
  readonly profile: LaunchProfile;
  readonly musterExtension: string | null;
  readonly prompt?: string;
  readonly promptFile?: string;
}

function value(flag: string, text: string): readonly [string, string] {
  if (text.length === 0 || text.startsWith("-")) {
    throw new Error(`${flag} value ${JSON.stringify(text)} would parse as a flag`);
  }
  return [flag, text];
}

/**
 * The exact Pi argv for one agent. Everything that shapes the fixed prompt
 * prefix is set here, once: bridge lanes fail closed when the prompt changes
 * mid-session, and the prefix is the part every turn re-reads from cache.
 */
/**
 * A Claude row above CLAUDE_COMPACT_AT_MAX is an alarm, not a clamp (rule hunt, 2026-10-17): Opus near 975k fails one
 * request, and Pi's own reserve compacts first. The launch receipt names the risk; the requested threshold stands.
 */
export const compactAlarm = (model: string, compactAt: number | null): string | null =>
  model.startsWith("claude-bridge/") && compactAt !== null && compactAt > CLAUDE_COMPACT_AT_MAX
    ? `⚠ compact-at ${compactAt} is above ${CLAUDE_COMPACT_AT_MAX} on ${model}: an Opus turn near 975k context fails one request ("Prompt is too long"). Pi's own reserve may compact earlier; lower compactAt if this row runs long.`
    : null;

export function buildArgv(input: ArgvInput): string[] {
  const { profile } = input;
  const argv: string[] = [];
  if (input.kind === "fork") {
    if (!input.parentSessionFile) throw new Error("fork needs the parent's session file");
    argv.push(...value("--fork", input.parentSessionFile), "--session-id", input.sessionId);
  } else if (input.kind === "restore" && input.sessionFile) {
    argv.push(...value("--session", input.sessionFile));
  } else {
    argv.push("--session-id", input.sessionId);
  }
  argv.push(...value("--name", profile.label));
  argv.push(...value("--model", profile.thinking ? `${profile.model}:${profile.thinking}` : profile.model));
  for (const prompt of new Set([...profile.appendSystemPrompt, ...(profile.policy?.appendSystemPrompt ?? [])])) argv.push(...value("--append-system-prompt", prompt));
  // Slim: no extension discovery and no context files. Explicit -e paths still load; never a tool-registry flag.
  if (profile.slim) argv.push("-ne", "-nc");
  if (profile.noSkills) argv.push("-ns");
  for (const skill of profile.skills) argv.push(...value("--skill", skill));
  // A slim role carries no Muster tools: it reaches its owner only through the extensions it names.
  const extensions = input.musterExtension && !profile.slim ? [input.musterExtension, ...profile.extensions] : profile.extensions;
  for (const extension of new Set(extensions)) argv.push(...value("-e", extension));
  // Always explicit: without the flag the role default comes back, so "off" must say off.
  // Muster's extension registers --compact-at; a slim Pi does not load it and would reject the flag.
  if (!profile.slim) argv.push("--compact-at", profile.compactAt === null ? "off" : String(profile.compactAt));
  argv.push("--approve");
  const forbidden = argv.filter((arg) => FORBIDDEN_FLAGS.includes(arg));
  if (forbidden.length > 0) throw new Error(`argv contains tool-registry flags: ${forbidden.join(", ")}`);
  if (profile.policy?.tools?.length) argv.push(...value("--tools", profile.policy.tools.join(",")));
  if (input.prompt || input.promptFile) {
    argv.push("--");
    if (input.promptFile) argv.push(`@${input.promptFile}`);
    if (input.prompt) argv.push(input.prompt);
  }
  return argv;
}

export interface ProfileInput {
  readonly label: string;
  readonly model?: string | undefined;
  readonly thinking?: LaunchProfile["thinking"] | undefined;
  readonly appendSystemPrompt?: readonly string[] | undefined;
  readonly noSkills?: boolean | undefined;
  readonly slim?: boolean | undefined;
  readonly skills?: readonly string[] | undefined;
  readonly extensions?: readonly string[] | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly compactAt?: number | null | undefined;
}

/** Herdr's own Pi integration reports the session Muster proves launches and adoption by; -ne skips its discovery. */
export const HERDR_INTEGRATION = "herdr-agent-state.ts";
export function slimProblem(profile: Pick<LaunchProfile, "slim" | "extensions">): string | null {
  return profile.slim && !profile.extensions.some(path => path.endsWith(`/${HERDR_INTEGRATION}`))
    ? `slim needs herdr's integration in extensions (e.g. ~/.pi/agent/extensions/${HERDR_INTEGRATION}, absolute) so Herdr can report the session; without it launch proof and adopt fail`
    : null;
}

/**
 * Zug, 2026-12-06: a slim row loads only its listed extensions, so one with pi-until but not the peons extension has
 * session watches and no durable watch_arm, and every standing watch died with it. A note, not a refusal.
 */
export function slimWatchNote(profile: Pick<LaunchProfile, "slim" | "extensions">): string | null {
  return profile.slim && profile.extensions.some(path => /pi-until/.test(path)) && !profile.extensions.some(path => /\/peons\/extensions\/pi(\/|$)/.test(path))
    ? "slim row loads pi-until but not the peons extension (peons/extensions/pi/index.ts), so it has no watch_arm, watch_list or watch_status and every watch it arms dies with its session; add that path to extensions"
    : null;
}

export function profileFor(role: Role, input: ProfileInput, d: RoleDefaults = ROLE_DEFAULTS[role]): LaunchProfile {
  const noSkills = input.noSkills ?? d.noSkills;
  const requested = [...(d.skills ?? []), ...(input.skills ?? [])];
  const musterSkill = fileURLToPath(new URL("../skills/muster", import.meta.url));
  const roleSkills = !noSkills && !input.slim && role !== "worker"
    ? [musterSkill, ...requested.filter(skill => skill !== "muster" && skill !== musterSkill && skill !== `${musterSkill}/SKILL.md`)]
    : requested;
  return {
    label: input.label,
    model: input.model ?? d.model,
    thinking: input.thinking === undefined ? d.thinking : input.thinking,
    appendSystemPrompt: [...(input.appendSystemPrompt ?? [])],
    noSkills,
    ...(input.slim ? { slim: true } : {}),
    skills: [...new Set(roleSkills)],
    extensions: [...(input.extensions ?? [])],
    env: { ...(input.env ?? {}) },
    compactAt: input.compactAt === undefined ? d.compactAt : input.compactAt,
  };
}

/**
 * KITT, 2026-12-23: a role's MUSTER_CAPTURE=off did nothing, because the capture hooks never read it, so a desk that
 * set it was still being indexed. The hooks do stop, before sending or queueing, when their auth file is missing.
 * Off wins over an auth path set beside it: a privacy setting must never lose in silence.
 */
export const CAPTURE_OFF_AUTH_PATH = "/nonexistent/capture-off";
const captureOff = (env: Readonly<Record<string, string>>) => /^(off|0|false|no)$/i.test((env.MUSTER_CAPTURE ?? "").trim());

/** True when a session of this row must stay out of the searchable session store: by the row's own settings, or by the
 * role policy in force now, which a row made before the policy doesn't carry. */
export const keepsSessionsPrivate = (project: Pick<Project, "policy">, row: Pick<AgentRow, "role" | "profile">): boolean =>
  [project.policy?.roles?.[row.role]?.env, row.profile.policy?.env].some(role => {
    const env = { ...role, ...row.profile.env };
    return captureOff(env) || (env.JOELCLAW_AUTH_PATH ?? "").startsWith("/nonexistent/"); // the hooks' own rule
  });

/** Environment a launched agent receives. Muster's worker tools read these; nothing else does. */
export function agentEnv(project: Project, row: AgentRow): Record<string, string> {
  const self = `${project.slug}/${row.name}`;
  const scratch = ownedScratch(row);
  const configured = { ...row.profile.policy?.env, ...row.profile.env };
  return {
    // A verdict comes from the model that was picked. Without this, Claude Code answers a declined request with an older
    // model; with it the turn fails and pi-ratking wakes the owner with the reason. Undocumented in Claude Code.
    ...(row.role === "judge" ? { CLAUDE_CODE_NO_MODEL_FALLBACK: "1" } : {}),
    ...configured,
    ...(captureOff(configured) ? { JOELCLAW_AUTH_PATH: CAPTURE_OFF_AUTH_PATH } : {}),
    ...(row.role === "desk" ? { HERDR_DESK_PROJECT: project.slug } : {}),
    MUSTER_PROJECT: project.dir,
    MUSTER_AGENT: row.name,
    MUSTER_OWNER: row.owner,
    // A desk that restarts itself owns its own row. Its own name as owner would send every turn record to itself,
    // which Rat King refuses as Self (183 refusals on the muster desk, 2026-10-14).
    ...(row.ownerName && row.ownerName !== self ? { MUSTER_OWNER_NAME: row.ownerName } : {}),
    MUSTER_LANE: row.lane,
    MUSTER_ROLE: row.role,
    ...(scratch ? { MUSTER_SCRATCH: scratch } : {}),
    // Unset policy is ratking, so rows ride pi-ratking by default.
    ...(policyComms(project.policy) === "ratking" ? { MUSTER_COMMS: "ratking" } : {}),
    // pi-ratking claims this name; Muster mints nothing.
    RATKING_NAME: self,
    RATKING_TURN_RECORDS: "1",
  };
}

/** The local wrapper stamps the scope from this identity; no remote process mode or row profile is needed. */
export function localScopeEnv(project: Project, row: Pick<AgentRow, "name" | "sessionId" | "cwd" | "machine" | "pane">) {
  const { name, sessionId, cwd, machine, pane } = row;
  return { MUSTER_PROJECT_SLUG: project.slug, MUSTER_REMOTE_ROW: JSON.stringify({ name, sessionId, cwd, machine, pane }) };
}

/** Legacy local receipts contain Pi flags only; wrapped receipts carry the whole invocation. */
export function displayedRestoreArgv(machine: string, argv: readonly string[]): readonly string[] {
  return machine === "local" && (argv.length === 0 || argv[0] === "--session" || argv[0] === "--session-id") ? ["pi", ...argv] : argv;
}

/** What Pi loads: the row's profile plus what Muster adds at each launch. Never stored on the row, so a fork cannot inherit it. */
export function extensionsFor(project: Project, row: AgentRow): LaunchProfile {
  const profile = ownedScratch(row) ? { ...row.profile, appendSystemPrompt: [...row.profile.appendSystemPrompt, SCRATCH_NOTE_FILE] } : row.profile;
  if (row.role !== "desk" || !project.deskExtension || profile.extensions.includes(project.deskExtension)) return profile;
  return { ...profile, extensions: [...profile.extensions, project.deskExtension] };
}

export const shellQuote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;

/**
 * One line that sets the cwd and the environment in a fresh shell. `pathPrepend`
 * extends the shell's own PATH, so a long owner PATH is never typed into a pane.
 */
export function shellPrelude(cwd: string, env: Readonly<Record<string, string>>, pathPrepend?: string): string {
  const exports = Object.entries(env).map(([key, val]) => {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(key)) throw new Error(`invalid env name ${key}`);
    return `export ${key}=${shellQuote(val)}`;
  });
  const path = pathPrepend ? [`export PATH=${shellQuote(pathPrepend)}:"$PATH"`] : [];
  return [`cd ${shellQuote(cwd)}`, ...exports, ...path].join(" && ");
}

/** Pi names a session file `<timestamp>_<session id>.jsonl`. */
export function sessionIdFromFile(path: string): string | null {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const at = base.indexOf("_");
  if (at < 0 || !base.endsWith(".jsonl")) return null;
  return base.slice(at + 1, -".jsonl".length) || null;
}

export function mintSessionId(name: string, date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${name}-${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
}

export function sessionDirFor(cwd: string, home: string): string {
  return `${home}/.pi/agent/sessions/--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}
