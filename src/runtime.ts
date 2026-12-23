import { execFile, type ChildProcess } from "node:child_process";

import { Context, Effect } from "effect";
import type { HerdrClient } from "@joelhooks/pi-bellwether/herdr-client";

import { ProcError } from "./errors.ts";


/** Bellwether's Herdr socket client. Tests provide a stub with the same shape. */
export class Herdr extends Context.Service<Herdr, HerdrClient>()("muster/Herdr") {}

export interface ProcResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface ProcOptions {
  readonly cwd: string;
  readonly timeoutMs?: number;
  readonly env?: Readonly<Record<string, string>>;
  /** Private bytes for stdin; never argv. */
  readonly input?: string;
}

export interface ProcShape {
  /** Runs one process to completion. A nonzero exit is a result; only a spawn failure or timeout fails. */
  readonly run: (command: string, args: readonly string[], options: ProcOptions) => Effect.Effect<ProcResult, ProcError>;
}

export class Proc extends Context.Service<Proc, ProcShape>()("muster/Proc") {}

export interface PaneCloseNotice {
  readonly paneId: string;
  readonly terminalId?: string;
  readonly reason: string;
}

/** Undefined means no synchronous acknowledgement; [] means supported, with no matches. */
export type EmitPaneClose = (notice: PaneCloseNotice) => readonly string[] | undefined;
export const noEmitPaneClose: EmitPaneClose = () => undefined;

/** Bellwether owns retirement; Muster only emits the supported bus contract. */
export function createEmitPaneClose(events: { emit(event: string, payload: unknown): void }): EmitPaneClose {
  return (notice) => {
    let retired: readonly string[] | undefined;
    events.emit("bellwether/pane-close/v1", {
      ...notice,
      reply: (value: unknown) => {
        if (typeof value === "object" && value !== null && "retired" in value &&
          Array.isArray(value.retired) && value.retired.every((id: unknown) => typeof id === "string")) {
          retired = [...value.retired];
        }
      },
    });
    return retired;
  };
}

export interface EnvShape {
  readonly home: string;
  readonly now: () => Date;
  /** The calling Pi session: owner of what it launches. */
  readonly sessionId: string;
  readonly paneId: string | undefined;
  /** Package root, loaded into agents with `-e` when Muster is not installed in settings. */
  readonly musterRoot: string;
  readonly workerWorktree: string;
  readonly createId: () => string;
  readonly sleep: (ms: number) => Effect.Effect<void>;
  /** Optional test seam; absent uses the live OS sample at wait time. */
  readonly startupLoad?: () => { readonly load: number; readonly cpus: number };
  readonly emitPaneClose: EmitPaneClose;
  /** OS account home used by the headless command to fence host-local authorization. */
  readonly wakeConfigHome?: string;
  /** Injection seams; live config and forwards are resolved only by tools. */
  readonly machines?: unknown;
  readonly remoteHerdr?: (name: string, machine: import("./domain.ts").MachineConfig) => Effect.Effect<HerdrClient, ProcError>;
}

export class MusterEnv extends Context.Service<MusterEnv, EnvShape>()("muster/Env") {}

export type OutboxStatus = "sent" | "queued" | "rejected" | "blocked" | "failed" | "unavailable";


export type CommsAddress =
  | { readonly kind: "alias"; readonly project: string; readonly row: string }
  | { readonly kind: "did"; readonly did: `did:${string}` }
  | { readonly kind: "session"; readonly id: string };
export type CommsTarget = CommsAddress | string;
export interface CommsLease {
  readonly address: CommsAddress;
  readonly session: string;
  readonly expiresAt?: string;
}
export type DeliveryStatus = "accepted" | "queued" | "delivered" | "acked" | "expired" | "failed";
export interface CommsDelivery {
  readonly status: DeliveryStatus; readonly detail?: string;
  readonly id?: string; readonly senderDid?: string; readonly recipientDid?: string; readonly seq?: number;
}
export class CommsError extends Error {
  readonly _tag: string = "CommsError";
}
export class Unsupported extends CommsError {
  override readonly _tag = "Unsupported";
  override readonly name = "Unsupported";
}
export interface CommsShape {
  readonly sendRecord?: (to: string, record: { readonly $type: string }, options?: { readonly encrypt?: boolean }) => Effect.Effect<CommsDelivery>;
  readonly status?: () => Effect.Effect<ReturnType<typeof import("./domain.ts").decodeRatkingStatus> | undefined>;
  readonly mode?: () => Effect.Effect<"intercom" | "network" | "ratking", CommsError>;
  readonly postOwner?: (to: string, item: import("./domain.ts").OwnerItem) => Effect.Effect<CommsDelivery>;
  readonly send: (to: CommsTarget, message: string, options?: { readonly wake: true; readonly summary?: string }) => Effect.Effect<CommsDelivery>;
  readonly ask: (to: CommsTarget, message: string, options: { readonly timeoutMs: number }) => Effect.Effect<CommsDelivery, CommsError>;
  readonly reply: (id: string, message: string) => Effect.Effect<CommsDelivery, CommsError>;
  readonly wake: (to: CommsTarget) => Effect.Effect<{ readonly woke: boolean; readonly reason?: string }, CommsError>;
  readonly resolve: (identity: CommsTarget) => Effect.Effect<CommsLease, CommsError>;
  readonly sessions: () => Effect.Effect<readonly string[] | undefined, CommsError>;
}
export class Comms extends Context.Service<Comms, CommsShape>()("muster/Comms") {}

const MAX_BUFFER = 16 * 1024 * 1024;

// Give SSH a chance to tear down cleanly, then reap even a child that ignores TERM.
export const stopChild = async (child: ChildProcess, closed: Promise<void>) => {
  if (child.exitCode !== null || child.signalCode !== null) return closed;
  child.kill("SIGTERM");
  const escalate = setTimeout(() => child.kill("SIGKILL"), 500);
  try { await closed; } finally { clearTimeout(escalate); }
};

/** Spawn errnos that mean the argv or environment is too big for one exec. */
const SIZE_ERRNOS: readonly string[] = ["E2BIG", "ENAMETOOLONG"];
const byteSize = (text: string) => Buffer.byteLength(text);

/** The typed failure for a spawn that Node threw before a child existed. */
export const spawnFailure = (command: string, args: readonly string[], env: Readonly<Record<string, string | undefined>>, error: unknown) => {
  const cause = error as NodeJS.ErrnoException;
  const sizes = args.map(byteSize);
  const envBytes = Object.entries(env).reduce((total, [key, value]) => total + byteSize(key) + byteSize(value ?? "") + 2, 0);
  const sized = `${args.length} args, ${sizes.reduce((a, b) => a + b, 0)} bytes of argv, largest ${Math.max(0, ...sizes)} bytes; ${envBytes} bytes of env`;
  const code = typeof cause.code === "string" ? cause.code : "spawn failed";
  return new ProcError({
    command: [command, ...args].join(" ").slice(0, 300),
    code: null,
    stderr: "",
    message: SIZE_ERRNOS.includes(code)
      ? `${code}: cannot start ${command} (${sized}); send bulk data on stdin, not argv or env`
      : `${code}: cannot start ${command}: ${cause.message ?? String(error)} (${sized})`,
  });
};

export const makeLiveProc = (spawnFile: typeof execFile = execFile): ProcShape => ({
  run: (command, args, options) => {
    const timeout = options.timeoutMs ?? 120_000;
    return Effect.acquireUseRelease(Effect.sync(() => {
      let complete!: (result: Effect.Effect<ProcResult, ProcError>) => void;
      const result = new Promise<Effect.Effect<ProcResult, ProcError>>(resolve => { complete = resolve; });
      // Node's spawn reports ENOENT-style errors on the 'error' event but throws others synchronously (E2BIG, EMFILE, an
      // invalid argument value); a throw inside this Effect.sync would escape as a Defect.
      let child: ChildProcess;
      let stdinFailure: Error | undefined;
      let undelivered = Boolean(options.input);
      const env = { ...process.env, ...options.env };
      try { child = spawnFile(
        command,
        [...args],
        {
          cwd: options.cwd,
          maxBuffer: MAX_BUFFER,
          env,
          encoding: "utf8",
        },
        (error, stdout, stderr) => {
          const err = error as (NodeJS.ErrnoException & { killed?: boolean; code?: number | string }) | null;
          if (err && (typeof err.code === "string" || err.killed)) {
            complete(
              Effect.fail(
                new ProcError({
                  command: [command, ...args].join(" "),
                  code: null,
                  stderr: String(stderr ?? ""),
                  message: err.message,
                }),
              ),
            );
            return;
          }
          // A child that exits 0 without reading all its input did not do the work it was given.
          if (!err && (stdinFailure || undelivered)) {
            complete(Effect.fail(new ProcError({ command: [command, ...args].join(" ").slice(0, 300), code: null, stderr: String(stderr ?? ""), message: `${command} exited before reading its stdin: ${stdinFailure?.message ?? "part of the input was never sent"}` })));
            return;
          }
          complete(Effect.succeed({ code: err ? Number(err.code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr) }));
        },
      ); } catch (error) {
        complete(Effect.fail(spawnFailure(command, args, env, error)));
        return { child: undefined, result, reaped: Promise.resolve() };
      }
      // An early exit with unread input raises EPIPE on stdin; unhandled, it would crash the process.
      child.stdin?.on("error", error => { stdinFailure = error; });
      // Node can see the exit before the EPIPE; it then destroys stdin with no 'error' (6% of 16 parallel runs, 2026-12-23).
      // The write callback succeeds only once the kernel has taken every byte, so it tells the two apart.
      if (options.input) child.stdin?.write(options.input, error => { if (!error) undelivered = false; });
      child.stdin?.end();
      const reaped = new Promise<void>(resolve => {
        child.once("exit", () => resolve());
        child.once("error", () => { if (child.pid === undefined) resolve(); });
      });
      return { child, result, reaped };
    }), started => Effect.promise(() => started.result).pipe(Effect.flatten,
      Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.fail(new ProcError({
        command: [command, ...args].join(" "), code: null, stderr: "", message: `timed out after ${timeout}ms`,
      })) })), started => Effect.promise(async () => {
        if (!started.child) return;
        await stopChild(started.child, started.reaped);
        // A grandchild may inherit a pipe. It must not delay cleanup of the reaped child.
        started.child.stdout?.destroy();
        started.child.stderr?.destroy();
      }));
  },
});
export const liveProc = makeLiveProc();

/** Runs a command and fails on a nonzero exit. */
export const must = (command: string, args: readonly string[], options: ProcOptions) =>
  Effect.gen(function* () {
    const proc = yield* Proc;
    const result = yield* proc.run(command, args, options);
    if (result.code !== 0) {
      return yield* new ProcError({
        command: [command, ...args].join(" "),
        code: result.code,
        stderr: result.stderr.slice(-2000),
        message: `${command} ${args[0] ?? ""} exited ${result.code}: ${(result.stderr || result.stdout).trim().slice(-500)}`,
      });
    }
    return result.stdout;
  });

export const git = (cwd: string, ...args: string[]) => must("git", args, { cwd });

export const BOT_NAME = "shitratgit[bot]";
export const BOT_EMAIL = "286405550+shitratgit[bot]@users.noreply.github.com";
/** Every commit Muster makes is the bot's. Muster never pushes. */
export const botGit = (cwd: string, ...args: string[]) =>
  must("git", ["-c", `user.name=${BOT_NAME}`, "-c", `user.email=${BOT_EMAIL}`, ...args], {
    cwd,
    env: { GIT_COMMITTER_NAME: BOT_NAME, GIT_COMMITTER_EMAIL: BOT_EMAIL, GIT_AUTHOR_NAME: BOT_NAME, GIT_AUTHOR_EMAIL: BOT_EMAIL },
  });
