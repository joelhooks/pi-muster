import { randomBytes } from "node:crypto";
import { join } from "node:path";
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
export const newScratchPath = (home: string, slug: string, name: string) => join(scratchRoot(home), slug, `${name}-${randomBytes(4).toString("hex")}`);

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
