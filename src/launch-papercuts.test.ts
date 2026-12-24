import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { isScratchNote, readableBrief, scratchCleanupNote, SCRATCH_REMOVE_SCRIPT } from "./ops.ts";

describe("launch papercuts (drovr, 2026-10-11)", () => {
  it("recognises only Muster's own per-attempt scratch note, so a retry replaces it instead of stacking", () => {
    const dir = "/clone/.git/muster-launch";
    expect(isScratchNote(`${dir}/m-0b5c7a62-9f1e-4c1a-8d2e-3f4a5b6c7d8e.prompt.txt`, dir)).toBe(true);
    expect(isScratchNote(`/elsewhere/m-0b5c7a62-9f1e-4c1a-8d2e-3f4a5b6c7d8e.prompt.txt`, dir)).toBe(false);
    expect(isScratchNote(`${dir}/ea.md`, dir)).toBe(false);
  });
  it("waits for a brief written in the same tool batch, and still refuses one that never appears", async () => {
    const dir = mkdtempSync(join(tmpdir(), "muster-brief-"));
    const brief = join(dir, "brief.md");
    setTimeout(() => writeFileSync(brief, "# brief\n"), 400);
    await Effect.runPromise(readableBrief(brief));
    await expect(Effect.runPromise(readableBrief(join(dir, "never.md")))).rejects.toThrow("brief is not readable");
  }, 10_000);
  // Ernestine for Joel, 2026-10-15: workers reached for a recursive force delete, dcg denied it, and scratch piled up on remote1.
  // pennywise and front-desk, 2026-12-14: rows told to `gio trash` scratch filled a Trash nothing empties (150 GiB).
  it("tells the row that close deletes its scratch, and forbids deleting or trashing it by hand", () => {
    const note = scratchCleanupNote("/home/alice/.cache/drovr/merge-train");
    expect(note).toContain("Testing planted faults? Reuse one copy");
    expect(note).toContain("Your scratch path is /home/alice/.cache/drovr/merge-train.");
    expect(note).toContain("agent_close deletes the whole directory");
    expect(note).toContain("no `gio trash`");
    expect(note).not.toMatch(/with `gio trash/);
  });

  describe("remote scratch removal on close", () => {
    const run = (dir: string) => JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", SCRATCH_REMOVE_SCRIPT, dir], { encoding: "utf8" }).trim());
    it("deletes a plain scratch tree and counts what it removed", () => {
      const dir = join(mkdtempSync(join(tmpdir(), "scratch-")), "row");
      mkdirSync(join(dir, "mysql/data"), { recursive: true });
      writeFileSync(join(dir, "gate.log"), "x".repeat(10));
      writeFileSync(join(dir, "mysql/data/ibdata1"), "y".repeat(20));
      expect(run(dir)).toEqual({ result: "removed", files: 2, bytes: 30 });
      expect(existsSync(dir)).toBe(false);
    });
    it.runIf(process.platform === "linux")("deletes file names that are not valid UTF-8 (fleet #504)", () => {
      const dir = join(mkdtempSync(join(tmpdir(), "scratch-")), "row");
      mkdirSync(dir);
      writeFileSync(Buffer.concat([Buffer.from(join(dir, "f")), Buffer.from([0xff])]), "x");
      expect(run(dir)).toEqual({ result: "removed", files: 1, bytes: 1 });
    });
    it("keeps the whole tree when any git metadata is inside", () => {
      const dir = join(mkdtempSync(join(tmpdir(), "scratch-")), "row");
      mkdirSync(join(dir, "copy/.git"), { recursive: true });
      writeFileSync(join(dir, "note.txt"), "keep");
      expect(run(dir)).toEqual({ result: "kept", why: "git metadata at copy/.git" });
      expect(existsSync(join(dir, "note.txt"))).toBe(true);
    });
    it("removes a link without touching what it points at, and reports an absent directory", () => {
      const base = mkdtempSync(join(tmpdir(), "scratch-"));
      const outside = join(base, "outside");
      mkdirSync(outside); writeFileSync(join(outside, "precious"), "p");
      const dir = join(base, "row");
      mkdirSync(dir); symlinkSync(outside, join(dir, "link"));
      expect(run(dir).result).toBe("removed");
      expect(existsSync(join(outside, "precious"))).toBe(true);
      expect(run(dir)).toEqual({ result: "absent" });
    });
  });
});
