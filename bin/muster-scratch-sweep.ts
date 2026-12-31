#!/usr/bin/env node
// Removes the scratch folders of closed rows, in every project on this machine's list. A dry run unless --apply.
//
//   muster-scratch-sweep [--apply] [--until=<ISO time>] [<projectDir>...]
//
// --until starts no folder after that time. One it is already deleting still gets finished.
// One JSON line per folder, then one total. Exit 1 when a project or row could not be read; the others are still swept.
// Never run it in a unit with ProtectProc or a private PID namespace: it could not see which folders are in use.
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHerdrClient } from "@joelhooks/pi-bellwether/herdr-client";
import { Effect, Layer } from "effect";
import { sweepScratch } from "../src/ops.ts";
import { readRegistry } from "../src/registry.ts";
import { Herdr, MusterEnv, Proc, liveProc, noEmitPaneClose } from "../src/runtime.ts";
import { projectPath } from "../src/store.ts";

const args = process.argv.slice(2);
const untilArg = args.find((arg) => arg.startsWith("--until="));
const until = untilArg === undefined ? Infinity : Date.parse(untilArg.slice("--until=".length));
const unknown = args.find((arg) => arg.startsWith("-") && arg !== "--apply" && (arg !== untilArg || Number.isNaN(until)));
if (unknown) {
  console.error(`unknown option ${unknown}\nusage: muster-scratch-sweep [--apply] [--until=<ISO time>] [<projectDir>...]`);
  process.exit(2);
}
const dryRun = !args.includes("--apply");
const named = args.filter((arg) => !arg.startsWith("-")).map((dir) => resolve(dir));
const home = homedir();
// The list also names projects that live on other machines.
const dirs = named.length > 0 ? named : [...new Set([...readRegistry(home).values()].map((entry) => entry.dir))].filter((dir) => existsSync(projectPath(dir)));
const layer = Layer.mergeAll(
  Layer.succeed(Herdr)(createHerdrClient()),
  Layer.succeed(Proc)(liveProc),
  Layer.succeed(MusterEnv)({ home, sessionId: `scratch-sweep-${process.pid}`, paneId: undefined, musterRoot: resolve(dirname(fileURLToPath(import.meta.url)), ".."),
    workerWorktree: "", now: () => new Date(), createId: randomUUID, sleep: (ms) => Effect.sleep(ms), emitPaneClose: noEmitPaneClose }),
);

const total = { dryRun, stopped: false, projects: dirs.length, clear: 0, clearBytes: 0, kept: 0, absent: 0, failed: 0 };
for (const dir of dirs) {
  try {
    const { slug, settled, failed, stopped } = await Effect.runPromise(sweepScratch(dir, dryRun, until).pipe(Effect.provide(layer)));
    for (const { row, path, verdict, notes } of settled) {
      if (verdict.result === "kept") total.kept++;
      else if (verdict.result === "absent") total.absent++;
      else { total.clear++; total.clearBytes += verdict.bytes; }
      console.log(JSON.stringify({ project: slug, row, path, ...verdict, ...(notes.length > 0 ? { notes } : {}) }));
    }
    total.stopped ||= stopped;
    for (const one of failed) { total.failed++; console.log(JSON.stringify({ project: slug, row: one.row, failed: one.why })); }
  } catch (error) {
    total.failed++;
    console.log(JSON.stringify({ dir, failed: error instanceof Error ? error.message : String(error) }));
  }
}
console.log(JSON.stringify({ total }));
process.exit(total.failed > 0 ? 1 : 0);
