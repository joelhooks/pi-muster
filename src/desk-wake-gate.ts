import { Effect } from "effect";
import { ratkingCliPath } from "./launch-mail.ts";
import { MusterEnv, Proc } from "./runtime.ts";

/**
 * Rat King's alarm wakes a sleeping desk only if the desk is registered with it (rats-nest, "Desk wake follows sleep").
 * 2026-12-18: eight Sloat desks slept unregistered and never woke on mail. Sleep is admitted only on a passing probe.
 */
export const DESK_WAKE_INBOX = "/var/lib/rat-king-maintenance/requests";
export const DESK_WAKE_STATUS = "/var/lib/rat-king-alarm-status/desk/desk-wake.json";
/** The alarm's chain canary. A release clears its flag, so every register passes --canary (rats-nest, 2026-12-18). */
export const deskWakeCanary = () => process.env.RATKING_DESK_WAKE_CANARY || "desk-wake-canary/canary";
const PROBE_WAIT_MS = 180_000;
const PROBE_EVERY_MS = 20_000;
const RENEW_WITHIN_MS = 24 * 60 * 60_000;

export interface DeskWakeProbe {
  readonly ok: boolean;
  readonly listed?: boolean;
  readonly healthReadable?: boolean;
  readonly chainOk?: boolean;
  readonly expiresAt?: string | null;
  readonly error?: string;
}

/** The one-line JSON the CLI prints; anything else reads as a failed call. */
export const parseDeskWake = (stdout: string): DeskWakeProbe => {
  const line = stdout.trim().split("\n").filter(Boolean).at(-1) ?? "";
  try {
    const value = JSON.parse(line) as unknown;
    if (value && typeof value === "object" && typeof (value as { ok?: unknown }).ok === "boolean") return value as DeskWakeProbe;
  } catch { /* fall through */ }
  return { ok: false, error: line ? `unreadable desk-wake output: ${line.slice(0, 200)}` : "desk-wake printed nothing" };
};

/**
 * Null admits sleep; otherwise the reason the alarm cannot be trusted to wake this desk.
 * A firing canary makes chainOk false for every desk, the canary included; the canary alone may still sleep, because
 * sleeping it again is how the chain is retried.
 */
export const probeRefusal = (probe: DeskWakeProbe, canary = false): string | null => {
  if (!probe.ok) return probe.error ?? "desk-wake probe failed";
  const missing = (canary ? ["listed", "healthReadable"] as const : ["listed", "healthReadable", "chainOk"] as const).filter(key => probe[key] !== true);
  return missing.length ? `alarm wake not proven (${missing.map(key => `${key}=false`).join(", ")})` : null;
};

/** A sleep-mode row needs a fresh registration when the alarm dropped it or it ends within a day. */
export const needsRenewal = (probe: DeskWakeProbe, now: number): boolean => {
  if (!probe.ok || probe.listed !== true) return true;
  const ends = probe.expiresAt ? Date.parse(probe.expiresAt) : Number.NaN;
  return Number.isNaN(ends) || ends - now < RENEW_WITHIN_MS;
};

const target = (sub: "sleep" | "release" | "probe") => sub === "probe"
  ? ["--status", process.env.RATKING_DESK_WAKE_STATUS || DESK_WAKE_STATUS]
  : ["--inbox", process.env.RATKING_DESK_WAKE_INBOX || DESK_WAKE_INBOX];

export const deskWake = (sub: "sleep" | "release" | "probe", name: string, cwd: string) => Effect.gen(function* () {
  const env = yield* MusterEnv;
  const proc = yield* Proc;
  const canary = sub === "sleep" && name === deskWakeCanary() ? ["--canary"] : [];
  const result = yield* proc.run("env", ["-u", "RATKING_NAME", process.execPath, ratkingCliPath(process.env, env.home), "desk-wake", sub, name, ...target(sub), ...canary],
    { cwd, timeoutMs: 30_000 }).pipe(Effect.catchCause(cause => Effect.succeed({ code: 1, stdout: "", stderr: String(cause) })));
  const parsed = parseDeskWake(result.stdout);
  return result.code === 0 || !parsed.ok ? parsed : { ok: false, error: `desk-wake ${sub} exited ${result.code}` };
});

/** Register, then wait for the alarm to list the desk with readable health and a working chain. Releases on refusal. */
export const armDeskWake = (name: string, cwd: string, waitMs = PROBE_WAIT_MS, everyMs = PROBE_EVERY_MS) => Effect.gen(function* () {
  const env = yield* MusterEnv;
  const registered = yield* deskWake("sleep", name, cwd);
  if (!registered.ok) return `desk-wake register failed: ${registered.error ?? "unknown"}`;
  // Attempts, not a clock read: the alarm cycles once a minute, so waitMs covers about three cycles.
  const attempts = Math.max(1, Math.floor(waitMs / everyMs) + 1);
  let refusal: string | null = "desk-wake probe never ran";
  for (let attempt = 1; attempt <= attempts; attempt++) {
    refusal = probeRefusal(yield* deskWake("probe", name, cwd), name === deskWakeCanary());
    if (!refusal || attempt === attempts) break;
    yield* env.sleep(everyMs);
  }
  if (refusal) yield* deskWake("release", name, cwd);
  return refusal;
});
