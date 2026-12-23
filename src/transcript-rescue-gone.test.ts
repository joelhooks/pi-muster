import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { transcriptRescueScript } from "./packet.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

/** Lists `victim`, then removes it before the scan can look at it (lstat) or into it (readdir). */
const rescueWhileVanishing = (victim: string, when: "lstat" | "readdir") => {
  const top = mkdtempSync(join(tmpdir(), "rescue-gone-"));
  roots.push(top);
  const clone = join(top, "clone"), home = join(top, "home"), preload = join(top, "vanish.cjs");
  mkdirSync(home);
  mkdirSync(clone);
  execFileSync("git", ["init", "-q", clone]);
  mkdirSync(join(clone, victim), { recursive: true });
  mkdirSync(join(clone, "sessions"), { recursive: true });
  writeFileSync(join(clone, "sessions/a.jsonl"), "{}\n");
  writeFileSync(preload, `const fs=require('node:fs'), real=fs.${when}Sync;
fs.${when}Sync=(path,...rest)=>{ if(path===${JSON.stringify(join(clone, victim))})fs.rmSync(path,{recursive:true,force:true}); return real(path,...rest); };`);
  const args = [clone, home, "p", "row", "2026-12-23T00-00-00-000Z"];
  return spawnSync(process.execPath, ["-r", preload, "-e", transcriptRescueScript(), "rescue", ...args], { encoding: "utf8" });
};

// capture-perf, 2026-12-23: git packed its loose objects while a close was scanning, and the close kept a finished clone.
it.each(["lstat", "readdir"] as const)("saves transcripts when a git object folder vanishes before %s", when => {
  const result = rescueWhileVanishing(".git/objects/18", when);
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout).files.map((file: { path: string }) => file.path)).toEqual(["sessions/a.jsonl"]);
});

it.each(["work", ".git/sessions/b.jsonl"])("still refuses when %s vanishes", victim => {
  const result = rescueWhileVanishing(victim, "lstat");
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("ENOENT");
});
