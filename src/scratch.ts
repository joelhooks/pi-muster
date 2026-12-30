import { randomBytes } from "node:crypto";
import { accessSync, appendFileSync, constants, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

import type { AgentRow, ScratchVerdict } from "./domain.ts";

type Eventful = Pick<AgentRow, "events">;

/** The path lives in row events, not a row field: a session on older code drops fields it does not know when it writes
 * the row back, and a lost path is a folder nobody removes. Old rows have none and close as they always did. */
export const SCRATCH_OWNED = "SCRATCH_OWNED";
export const SCRATCH_KEPT = "SCRATCH_KEPT";
export const SCRATCH_REMOVED = "SCRATCH_REMOVED";

/** Tells the agent about `$MUSTER_SCRATCH`. Static, so a per-row path never breaks a warm fork's prompt cache. */
export const SCRATCH_NOTE_FILE = fileURLToPath(new URL("./muster-scratch-note.md", import.meta.url));
export const SCRATCH_REMOVE_FILE = fileURLToPath(new URL("./scratch-remove.ts", import.meta.url));

export const scratchRoot = (home: string) => join(home, ".cache/muster-scratch");

/** The random tail means a new row never claims a folder an earlier row of the same name left behind. */
export const newScratchPath = (home: string, slug: string, name: string, root = scratchRoot(home)) => join(root, slug, `${name}-${randomBytes(4).toString("hex")}`);

/** This host's own place for new folders: `{ "root": "/abs/path" }` in ~/.config/muster/scratch.json. Installs share files only with a
 * pnpm store on the same disk, and scratch on another one held 790 GB of full copies (2026-12-27). A file of its own: older code
 * refuses a local.json with a key it does not know. Null without the file. */
export const configuredScratchRoot = (home: string): string | null => {
  const file = join(home, ".config/muster/scratch.json");
  if (!existsSync(file)) return null;
  const root = (JSON.parse(readFileSync(file, "utf8")) as { root?: unknown } | null)?.root;
  if (typeof root !== "string" || !isAbsolute(root) || normalize(root) !== root || root.endsWith("/")) throw new Error(`${file} needs "root", an absolute path`);
  return root;
};

export interface ScratchBrake { readonly everyMs: number; readonly slowMs: number; readonly pauseMs: number }
const STANDARD_BRAKE: ScratchBrake = { everyMs: 2_000, slowMs: 2_000, pauseMs: 20_000 };
/** `"brake": { "everyMs", "slowMs", "pauseMs" }` in the same file: while a folder is deleted, create a small file on its disk every
 * `everyMs`, and wait `pauseMs` when that took longer than `slowMs`. One sweep deleted 928,306 files while the disk stalled for
 * everyone else on it (fleet desk, 2026-12-29). Null without the key: then nothing waits. A setting that can't be read must not
 * stop the clean-up, so it gets the standard brake. */
export const scratchBrake = (home: string): ScratchBrake | null => {
  const file = join(home, ".config/muster/scratch.json");
  if (!existsSync(file)) return null;
  try {
    const brake = (JSON.parse(readFileSync(file, "utf8")) as { brake?: ScratchBrake }).brake;
    if (brake === undefined) return null;
    return [brake.everyMs, brake.slowMs, brake.pauseMs].every(Number.isFinite) ? brake : STANDARD_BRAKE;
  } catch { return STANDARD_BRAKE; }
};

/** Every place outside home that ever held a row's folder here, one a line. The setting may be changed, broken or removed while
 * folders are still there, and they must still be removed, and searched for checkouts that borrow git objects (fleet desk, 2026-12-27). */
const usedRootsFile = (home: string) => join(home, ".local/state/muster/scratch-roots");
const usedRoots = (home: string) => {
  const file = usedRootsFile(home);
  const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
  if (lines.some((line) => !isAbsolute(line))) throw new Error(`${file} has a line that is not an absolute path`);
  return lines;
};

/** All places with rows' folders on this host. Throws when the list cannot be read: then nothing may be removed. */
export const scratchRoots = (home: string): string[] => [...new Set([scratchRoot(home), ...usedRoots(home)])];

/** A new row's folder: in this host's own place, or in the home folder with a note when that cannot be used. */
export const placeScratch = (home: string, slug: string, name: string): { path: string; note?: string } => {
  try {
    const root = configuredScratchRoot(home);
    if (root === null) return { path: newScratchPath(home, slug, name) };
    mkdirSync(join(root, slug), { recursive: true, mode: 0o700 });
    accessSync(join(root, slug), constants.W_OK | constants.X_OK);
    // Before the first folder: a place nobody knows about is never cleaned up.
    if (!scratchRoots(home).includes(root)) {
      mkdirSync(dirname(usedRootsFile(home)), { recursive: true });
      // The leading newline ends a line that a killed write left open.
      appendFileSync(usedRootsFile(home), `\n${root}\n`);
    }
    return { path: newScratchPath(home, slug, name, root) };
  } catch (error) {
    return { path: newScratchPath(home, slug, name), note: `scratch goes in ${scratchRoot(home)}: ${error instanceof Error ? error.message : String(error)}` };
  }
};

/** Where a proven folder waits for deletion. Whatever is there was proved before the rename, so a retry just deletes it. */
export const removingPath = (path: string) => `${path}.removing`;

/** The last folder this row was given, whether or not it has been removed since. */
export const recordedScratch = (row: Eventful): string | null => row.events?.filter((event) => event.type === SCRATCH_OWNED).at(-1)?.detail ?? null;

/** The folder this row owns now; null once it was removed, and for rows that never had one. */
export const ownedScratch = (row: Eventful): string | null => {
  const last = row.events?.filter((event) => event.type === SCRATCH_OWNED || event.type === SCRATCH_REMOVED).at(-1);
  return last?.type === SCRATCH_OWNED ? last.detail : null;
};

/** What the owner sees at launch. The agent reads the same rule from SCRATCH_NOTE_FILE. */
export const scratchLaunchNote = (path: string) => `scratch: ${path} ($MUSTER_SCRATCH). This row owns it; agent_close deletes it once nothing in it would be lost`;

export const SCRATCH_ROW_CHANGED = "the row changed during this close; run agent_close again";

export const scratchOutcome = (path: string, verdict: Exclude<ScratchVerdict, { result: "proved" }>) => {
  if (verdict.result === "removed") return { type: SCRATCH_REMOVED, note: `owned scratch removed: ${path} (${verdict.files} files, ${Math.round(verdict.bytes / 1048576)} MiB)` };
  if (verdict.result === "absent") return { type: SCRATCH_REMOVED, note: `no scratch left: ${path}` };
  return { type: SCRATCH_KEPT, note: `scratch kept: ${path}: ${verdict.why}${verdict.why === SCRATCH_ROW_CHANGED ? "" : "; clear that, then agent_close again"}` };
};
