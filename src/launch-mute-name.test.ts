import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { beforeEach, describe, expect, it, vi } from "vitest";

const spawned = vi.hoisted(() => ({ count: 0 }));
vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  spawn: () => {
    spawned.count += 1;
    const child = Object.assign(new EventEmitter(), { pid: process.pid, exitCode: null, signalCode: null, unref: vi.fn() });
    queueMicrotask(() => child.emit("spawn"));
    return child;
  },
}));
import { agentLaunch, keyHeld, laneOpen, projectOpen } from "./ops.ts";
import { load, mutate } from "./store.ts";
import { failWith, harness, makeRepo, runWith } from "./test-support.ts";

const NAME = "probe/worker";
/** A `ratking` that answers `standing` and `whoami` for one name, and logs what it was asked. */
async function setup(standing: string, whoami = "exit 1") {
  const h = harness();
  const dir = makeRepo(join(h.root, "probe"));
  const log = join(h.root, "asked");
  await runWith(h, projectOpen({ dir, slug: "probe", outcome: "o", reviewTrigger: "r", nextAction: "n", space: "w1", ephemeral: true, musterExtension: dir, deskExtension: null }));
  await runWith(h, laneOpen(dir, { slug: "work", label: "work", goal: "g" }));
  const bin = join(h.home, ".local/bin/ratking");
  mkdirSync(join(bin, ".."), { recursive: true });
  writeFileSync(bin, `#!/bin/sh\necho "$1" >> "${log}"\ncase "$1" in standing) ${standing};; whoami) ${whoami};; esac\n`, { mode: 0o755 });
  const request = { action: "launch" as const, name: "worker", role: "worker" as const, lane: "work", label: "worker", cwd: dir };
  const rows = async () => (await runWith(h, load(dir))).agents.map(row => [row.name, row.state]);
  return { h, dir, request, rows, asked: () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [] };
}
const status = (value: string, name = NAME) => `echo '${JSON.stringify({ name, status: value })}'`;
const key = (held: boolean, name = NAME) => `echo '${JSON.stringify({ name, key: { held } })}'`;
beforeEach(() => { spawned.count = 0; });

describe("a new agent never takes a name whose mail can't work", () => {
  it.each([
    ["retired", status("retired"), undefined, "was retired with an earlier agent"],
    ["known, with its key on another host", status("unknown"), key(false), "its key isn't on this host"],
    ["idle, with its key on another host", status("idle"), key(false), "its key isn't on this host"],
    ["unvouched for, with its key here and no row", status("unknown"), key(true), "may be retired"],
  ])("refuses a name that is %s, and reserves nothing", async (_case, standing, whoami, want) => {
    const s = await setup(standing, whoami);
    const error = await failWith(s.h, agentLaunch(s.dir, s.request, { startupWindowMs: 10 })) as { message: string };
    expect(error.message).toContain(want);
    expect(error.message).toContain("Pick a name probe hasn't used");
    expect(await s.rows()).toEqual([]);
    expect(spawned.count).toBe(0);
  });

  it.each([
    ["nobody has used", status("notFound"), undefined],
    ["this host holds the key for, and Rat King vouches for", status("idle"), key(true)],
    ["Rat King can't look up", "exit 1", undefined],
    ["Rat King answers about someone else for", status("retired", "probe/other"), undefined],
    ["whoami can't answer for", status("unknown"), "exit 1"],
    ["whoami answers about someone else for", status("unknown"), key(false, "probe/other")],
  ])("launches under a name %s", async (_case, standing, whoami) => {
    const s = await setup(standing, whoami);
    await runWith(s.h, agentLaunch(s.dir, s.request, { startupWindowMs: 10 }));
    expect(await s.rows()).toEqual([["worker", "launching"]]);
    expect(s.asked()[0]).toBe("standing");
  });

  it("refuses the same name for a fork", async () => {
    const s = await setup(status("notFound"), key(true));
    await runWith(s.h, agentLaunch(s.dir, { ...s.request, name: "parent" }, { startupWindowMs: 10 }));
    writeFileSync(join(s.h.home, ".local/bin/ratking"), `#!/bin/sh\ncase "$1" in standing) ${status("unknown")};; whoami) ${key(true)};; esac\n`, { mode: 0o755 });
    const error = await failWith(s.h, agentLaunch(s.dir, { ...s.request, action: "fork", from: "parent" }, { startupWindowMs: 10 })) as { message: string };
    expect(error.message).toContain("may be retired");
    expect((await s.rows()).map(([name]) => name)).toEqual(["parent"]);
  });

  it("lets our own failed launch try again under the name it minted", async () => {
    const s = await setup(status("unknown"), key(true));
    writeFileSync(join(s.h.home, ".local/bin/ratking"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    await runWith(s.h, agentLaunch(s.dir, s.request, { startupWindowMs: 10 }));
    await runWith(s.h, mutate(s.dir, p => Effect.succeed([{ ...p, agents: p.agents.map(row => ({ ...row, state: "failed" as const })) }, undefined] as const)));
    writeFileSync(join(s.h.home, ".local/bin/ratking"), `#!/bin/sh\ncase "$1" in standing) ${status("unknown")};; whoami) ${key(true)};; esac\n`, { mode: 0o755 });
    await runWith(s.h, agentLaunch(s.dir, s.request, { startupWindowMs: 10 }));
    expect(await s.rows()).toEqual([["worker", "launching"]]);
  });

  it("asks nothing about a row that is already in use, and says what that row is", async () => {
    const s = await setup(status("retired"));
    await runWith(s.h, laneOpen(s.dir, { slug: "other", label: "other", goal: "g" }));
    await runWith(s.h, agentLaunch(s.dir, { ...s.request, name: "first" }, { startupWindowMs: 10 }));
    await runWith(s.h, mutate(s.dir, p => Effect.succeed([{ ...p, agents: p.agents.map(row => ({ ...row, state: "closed" as const })) }, undefined] as const)));
    const before = s.asked().length;
    const error = await failWith(s.h, agentLaunch(s.dir, { ...s.request, name: "first" }, { startupWindowMs: 10 })) as { message: string };
    expect(error.message).toContain("first is closed; restore it");
    expect(s.asked()).toHaveLength(before);
  });

  it("reads a key answer only for exactly that name", () => {
    expect(keyHeld('{"name":"p/w","key":{"held":true}}', "p/w")).toBe(true);
    expect(keyHeld('{"name":"p/w","key":{"held":false}}', "p/w")).toBe(false);
    for (const odd of ["", "nope", "{", "null", '{"name":"p/x","key":{"held":false}}', '{"name":"p/w"}', '{"name":"p/w","key":null}']) expect(keyHeld(odd, "p/w")).toBeNull();
  });
});
