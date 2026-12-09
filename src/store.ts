import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { Effect, Schema } from "effect";

import { Project } from "./domain.ts";
import { NotFound, StoreError } from "./errors.ts";
import { registerProject } from "./registry.ts";
import { MusterEnv } from "./runtime.ts";

/**
 * One file per project: `<project>/.brain/data/muster/project.json`. Owners
 * and workers are separate processes, so every write is a short locked
 * read-modify-write with an atomic rename. Long operations (launches, gates)
 * never hold the lock; they read, act, then patch.
 */
export const dataDir = (dir: string) => join(dir, ".brain", "data", "muster");
export const projectPath = (dir: string) => join(dataDir(dir), "project.json");
export const reportsDir = (dir: string) => join(dataDir(dir), "reports");
export const closedDir = (dir: string) => join(dataDir(dir), "closed");

const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 20_000;

/** Bump whenever persisted fields are added, including nested structs, and teach requiredWriterSchema what needs it. Never a git SHA. */
export const CATALOG_WRITER_SCHEMA_VERSION = 9; // 9: standing-role risk and until; 8: peon packets and receipt history; 7: lane workerTools; 6: policy machines.deny; 5: Lean Loadout

/**
 * The oldest writer that can rewrite this content without losing or misreading it.
 * Files are stamped with this, not the writer's own version, so older sessions are
 * fenced out only where a newer field or value is actually present.
 */
export function requiredWriterSchema(project: Project): number {
  // Older writers drop the reason and end condition, even on a closed row the owner may restore.
  if (project.agents.some(row => row.risk !== undefined || row.until !== undefined)) return 9;
  // Older writers drop the bundle identity and permanent transcript custody receipt.
  if (project.packets.some(packet => packet.peon)) return 8;
  // An older writer drops workerTools on decode, and the lane's workers would launch with the wider role list.
  if (project.lanes.some(lane => (lane.workerTools?.length ?? 0) > 0)) return 7;
  // An older writer drops machines on decode and would lift a data guard without a word. An empty list guards
  // nothing, so clearing it lets older writers back in.
  if ((project.policy?.machines?.deny?.length ?? 0) > 0) return 6;
  // An older writer drops these keys on decode and would erase a role's tool policy without a word.
  if (Object.values(project.policy?.roles ?? {}).some(role => role && (role.tools !== undefined || role.env !== undefined || role.appendSystemPrompt !== undefined))
    // A closed row's policy is never read again (restore recomputes it), so only live rows fence older writers.
    || project.agents.some(row => row.state !== "closed" && row.profile.policy !== undefined)) return 5;
  if (project.lanes.some(lane => lane.kind === "retro")) return 4;
  if (project.policy?.deployLevel !== undefined || project.lanes.some(lane => lane.deployLevel !== undefined || lane.deployRule !== undefined)) return 3;
  if (project.lanes.some(lane => lane.discarded === true)) return 2;
  return 1;
}

const decode = Schema.decodeUnknownEffect(Project);
const encode = Schema.encodeSync(Project);

export const exists = (dir: string) => existsSync(projectPath(dir));

const readProject = (path: string, dir: string): Effect.Effect<Project, StoreError | NotFound> =>
  Effect.gen(function* () {
    if (!existsSync(path)) {
      return yield* new NotFound({ kind: "project", id: dir, message: process.env.MUSTER_MACHINE && process.env.MUSTER_MACHINE !== "local"
        ? `no Muster project at ${path}: this Pi is a remote row, and its catalog lives on its owner's machine. Run owner tools (project_status, agent_launch, packet_land) from the owner; packet_report and owner notes work here`
        : `no Muster project at ${path}; run project_open first` });
    }
    const raw = yield* Effect.try({
      try: () => JSON.parse(readFileSync(path, "utf8")) as unknown,
      catch: (error) => new StoreError({ path, message: `unreadable project file: ${String(error)}` }),
    });
    return yield* decode(raw).pipe(Effect.mapError((error) => new StoreError({ path, message: `invalid project file: ${String(error)}` })));
  });

export const load = (dir: string): Effect.Effect<Project, StoreError | NotFound> => readProject(projectPath(dir), dir);

export const guardCatalogWriter = (path: string, version: number, writerVersion: number) => version > writerVersion
  ? Effect.fail(new StoreError({ path, message: `catalog written by a newer Muster (schema ${version} > ${writerVersion}); restart this session on current code` }))
  : Effect.void;

const writeAtomic = (path: string, project: Project) =>
  Effect.gen(function* () {
    // Inspect the disk under mutate's lock: a patch cannot remove/downgrade the fence.
    const disk = existsSync(path) ? yield* readProject(path, project.dir) : undefined;
    const version = Math.max(disk?.writerSchemaVersion ?? 0, project.writerSchemaVersion ?? 0);
    yield* guardCatalogWriter(path, version, CATALOG_WRITER_SCHEMA_VERSION);
    yield* Effect.try({
      try: () => {
        mkdirSync(dirname(path), { recursive: true });
        const tmp = `${path}.${process.pid}.tmp`;
        writeFileSync(tmp, `${JSON.stringify(encode({ ...project, writerSchemaVersion: requiredWriterSchema(project) }), null, 2)}\n`);
        renameSync(tmp, path);
      },
      catch: (error) => new StoreError({ path, message: `write failed: ${String(error)}` }),
    });
  });

const acquire = (path: string) =>
  Effect.gen(function* () {
    const env = yield* MusterEnv;
    const lock = `${path}.lock`;
    mkdirSync(dirname(path), { recursive: true });
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        mkdirSync(lock);
        return lock;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
          return yield* new StoreError({ path, message: `lock failed: ${String(error)}` });
        }
      }
      const age = (() => {
        try {
          return Date.now() - statSync(lock).mtimeMs;
        } catch {
          return 0;
        }
      })();
      if (age > LOCK_STALE_MS) {
        rmSync(lock, { recursive: true, force: true });
        continue;
      }
      if (Date.now() > deadline) return yield* new StoreError({ path, message: "project file is locked by another process" });
      yield* env.sleep(50);
    }
  });

/** Create the project file. Fails if one exists. */
export const create = (project: Project) =>
  Effect.gen(function* () {
    const path = projectPath(project.dir);
    if (existsSync(path)) return yield* new StoreError({ path, message: "project already exists" });
    yield* writeAtomic(path, project);
    return project;
  });

/**
 * Locked read-modify-write. `patch` gets the current file and returns the new
 * project plus a result. It must be quick and must not touch Herdr or git.
 */
export const mutate = <A, E, R>(dir: string, patch: (project: Project) => Effect.Effect<readonly [Project, A], E, R>) =>
  Effect.gen(function* () {
    const env = yield* MusterEnv;
    const path = projectPath(dir);
    return yield* Effect.acquireUseRelease(
      acquire(path),
      () =>
        Effect.gen(function* () {
          const current = yield* load(dir);
          const [next, result] = yield* patch(current);
          if (next !== current) {
            yield* writeAtomic(path, { ...next, updatedAt: env.now().toISOString() });
            // Any write registers the project, so the Switchboard finds projects opened before the registry existed.
            yield* registerProject(next);
          }
          return result;
        }),
      (lock) => Effect.sync(() => rmSync(lock, { recursive: true, force: true })),
    );
  });
