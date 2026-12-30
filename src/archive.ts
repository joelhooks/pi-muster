import { appendFileSync, closeSync, existsSync, fsyncSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { Effect, Schema } from "effect";

import { AgentRow, Packet, TERMINAL_PACKET_STATES, type Project } from "./domain.ts";
import { StoreError } from "./errors.ts";
import { MusterEnv } from "./runtime.ts";
import { ownedScratch, removingPath } from "./scratch.ts";
import { dataDir, load, mutate } from "./store.ts";

/**
 * Finished rows and their packets, one JSON line per row, beside the catalog. Every catalog write rewrites the whole
 * file, and by 2026-12-30 the catalogs held 194 MB, nearly all of it closed rows. The archive is append-only: the row
 * is on disk here before it leaves the catalog, a row in the catalog always wins over its archived copy, and the last
 * line for a name is the current one.
 */
export const archivePath = (dir: string) => join(dataDir(dir), "archive.jsonl");
export const ARCHIVE_AFTER_MS = 14 * 24 * 60 * 60_000;

/** `dir` is the project's folder at the time, so a row comes back right after project_move. */
const ArchivedWork = Schema.Struct({ dir: Schema.String, row: AgentRow, packets: Schema.Array(Packet) });
export type ArchivedWork = typeof ArchivedWork.Type;
const decode = Schema.decodeUnknownSync(ArchivedWork);
const encode = Schema.encodeSync(ArchivedWork);

const clonePresent = (row: AgentRow, exists: (path: string) => boolean) => {
  if (!row.clone) return false;
  if (row.machine === "local") return exists(row.cwd);
  return (row.events ?? []).filter(event => event.type === "CLONE_KEPT" || event.type === "CLONE_REMOVED").at(-1)?.type !== "CLONE_REMOVED";
};

/** Names of the rows nothing will act on again. Pure apart from `exists`. A peon packet has no row and stays. */
export function finishedRows(project: Project, nowMs: number, exists: (path: string) => boolean): string[] {
  const open = new Set(project.packets.filter(packet => !packet.peon && !TERMINAL_PACKET_STATES.includes(packet.state)).map(packet => packet.agent));
  const lanes = new Set(project.lanes.filter(lane => lane.state !== "closed").map(lane => lane.slug));
  const inOpenLane = new Set(project.packets.filter(packet => !packet.peon && lanes.has(packet.lane)).map(packet => packet.agent));
  const old = project.agents.filter(row => row.state === "closed" && !row.retirePending && !row.scopeLease && !row.sleep &&
    nowMs - Date.parse(row.updatedAt) > ARCHIVE_AFTER_MS && !open.has(row.name) && !lanes.has(row.lane) && !inOpenLane.has(row.name));
  const going = new Set(old.filter(row => {
    if (clonePresent(row, exists)) return false;
    const scratch = row.machine === "local" ? ownedScratch(row) : null;
    return !scratch || (!exists(scratch) && !exists(removingPath(scratch)));
  }).map(row => row.name));
  // A side desk's row is read through its parent's.
  for (const row of project.agents) if (row.side && !going.has(row.name)) going.delete(row.side.parent);
  return [...going];
}

const append = (path: string, lines: readonly string[]) => Effect.try({
  try: () => {
    // A crash can leave half a line; start on a fresh one, and readers skip the broken one.
    const text = existsSync(path) ? readFileSync(path, "utf8") : "";
    const file = openSync(path, "a", 0o644);
    try {
      appendFileSync(file, `${text && !text.endsWith("\n") ? "\n" : ""}${lines.join("\n")}\n`);
      fsyncSync(file);
    } finally { closeSync(file); }
  },
  catch: error => new StoreError({ path, message: `archive not written: ${String(error)}` }),
});

/** Moves finished rows and their packets out of the catalog. Returns their names; `act: false` only names them. */
export const archiveFinished = (dir: string, act: boolean) => Effect.gen(function* () {
  const env = yield* MusterEnv;
  const nowMs = env.now().getTime();
  const before = yield* load(dir);
  const names = new Set(finishedRows(before, nowMs, existsSync));
  if (!names.size || !act) return [...names];
  const seen = new Map(before.agents.map(row => [row.name, row.updatedAt]));
  return yield* mutate(dir, current => Effect.gen(function* () {
    // Decided again on the locked file and today's disk: a row somebody touched since, or whose folder came back, stays.
    const moving = new Set(finishedRows(current, nowMs, existsSync).filter(name => names.has(name) &&
      current.agents.find(row => row.name === name)?.updatedAt === seen.get(name)));
    if (!moving.size) return [current, [] as string[]] as const;
    const packets = new Map([...moving].map(name => [name, [] as Packet[]]));
    for (const packet of current.packets) if (!packet.peon) packets.get(packet.agent)?.push(packet);
    yield* append(archivePath(dir), current.agents.filter(row => moving.has(row.name))
      .map(row => JSON.stringify(encode({ dir: current.dir, row, packets: packets.get(row.name) ?? [] }))));
    return [{
      ...current,
      agents: current.agents.filter(row => !moving.has(row.name)),
      packets: current.packets.filter(packet => packet.peon || !moving.has(packet.agent)),
    }, [...moving]] as const;
  }));
});

/** The archive's lines, newest first. Reads the file once, and only when asked. */
export function openArchive(dir: string) {
  let lines: string[] | undefined;
  const all = () => lines ??= existsSync(archivePath(dir)) ? readFileSync(archivePath(dir), "utf8").split("\n").filter(Boolean).reverse() : [];
  const inText = (path: string) => JSON.stringify(path).slice(0, -1);
  const parse = (line: string): ArchivedWork | null => {
    try {
      const from = (JSON.parse(line) as { dir: string }).dir;
      return decode(JSON.parse(from === dir ? line : line.replaceAll(`${inText(dataDir(from))}/`, () => `${inText(dataDir(dir))}/`)
        .replaceAll(`"MUSTER_PROJECT":${JSON.stringify(from)}`, () => `"MUSTER_PROJECT":${JSON.stringify(dir)}`)));
    } catch { return null; }
  };
  const matching = (needle: string, match: (work: ArchivedWork) => boolean) =>
    all().filter(line => line.includes(needle)).map(parse).filter(work => work !== null).filter(match);
  return {
    /** Newest line for a name; an older line's row is out of date. */
    row: (name: string): ArchivedWork | null => matching(`"name":${JSON.stringify(name)}`, work => work.row.name === name)[0] ?? null,
    /** Everything holding a packet with this full id, or this prefix of 7 characters or more, as packet tools take it. */
    packets: (id: string) => id.length < 7 ? [] : matching(`"id":${inText(id)}`, work => work.packets.some(packet => packet.id.startsWith(id))),
    lane: (slug: string) => {
      const found = matching(`"lane":${JSON.stringify(slug)}`, work => work.row.lane === slug || work.packets.some(packet => packet.lane === slug));
      return [...new Map(found.reverse().map(work => [work.row.name, work])).values()];
    },
  };
}

/**
 * Brings back archived rows a tool call names, so every tool finds them as if they had never left. A name nobody knows
 * changes nothing. A named row counts as touched now, also one still in the catalog, so an owner pass cannot archive it
 * while the call runs; it stays another two weeks.
 */
export const recall = (dir: string, wanted: { readonly rows?: readonly (string | undefined)[]; readonly packet?: string | undefined }) => Effect.gen(function* () {
  // An owner pass may archive the row between the look and the lock; then look once more.
  if (yield* recallOnce(dir, wanted)) yield* recallOnce(dir, wanted);
});

/** True when something it saw in the catalog had left by the time it held the lock. */
const recallOnce = (dir: string, wanted: { readonly rows?: readonly (string | undefined)[]; readonly packet?: string | undefined }) => Effect.gen(function* () {
  const env = yield* MusterEnv;
  const nowMs = env.now().getTime(), at = env.now().toISOString();
  const project = yield* load(dir);
  const id = wanted.packet;
  const names = (wanted.rows ?? []).filter(name => name !== undefined);
  const has = (name: string) => project.agents.some(row => row.name === name);
  const found = yield* Effect.try({
    try: () => {
      const archive = openArchive(dir);
      const newest = (name: string) => has(name) ? [] : [archive.row(name)].filter(work => work !== null);
      const work = names.flatMap(newest);
      // A prefix may fit packets on both sides; findPacket must see them all to call it ambiguous.
      const holders = id && !project.packets.some(packet => packet.id === id) ? archive.packets(id).reverse() : [];
      // The row comes from its newest line, which may be another than the one with the packet.
      for (const holder of holders) work.push(holder, ...newest(holder.row.name));
      work.push(...work.flatMap(item => item.row.side ? newest(item.row.side.parent) : []));
      // A packet reported again under another name since: only that later copy holds its ruling.
      return work.map(item => ({ ...item, packets: item.packets.filter(packet => archive.packets(packet.id)[0]?.row.name === item.row.name) }));
    },
    catch: error => new StoreError({ path: archivePath(dir), message: `archive not readable: ${String(error)}` }),
  });
  const due = (row: AgentRow) => row.state === "closed" && nowMs - Date.parse(row.updatedAt) > ARCHIVE_AFTER_MS / 2;
  const touched = (current: Project) => {
    const named = new Set([...names, ...found.map(work => work.row.name), ...current.packets.filter(packet => id && packet.id.startsWith(id)).map(packet => packet.agent)]);
    return new Set(current.agents.filter(row => named.has(row.name) && due(row)).map(row => row.name));
  };
  if (!found.length && !touched(project).size) return false;
  return yield* mutate(dir, current => Effect.sync(() => {
    const held = new Set(current.agents.map(row => row.name)), ids = new Set(current.packets.map(packet => packet.id));
    // Oldest line first, so the newest wins, for the row and for each packet.
    const rows = new Map(found.filter(work => !held.has(work.row.name)).map(work => [work.row.name, { ...work.row, updatedAt: at }]));
    // A session on older code may have reused the name; its row stays, and the packet somebody asked for comes back.
    const packets = new Map(found.flatMap(work => work.packets).filter(packet => !ids.has(packet.id)).map(packet => [packet.id, packet]));
    const touch = touched(current);
    const gone = names.some(name => has(name) && !held.has(name)) || (id !== undefined && project.packets.some(packet => packet.id.startsWith(id) && !ids.has(packet.id)));
    if (!rows.size && !packets.size && !touch.size) return [current, gone] as const;
    return [{
      ...current,
      agents: [...current.agents.map(row => touch.has(row.name) ? { ...row, updatedAt: at } : row), ...rows.values()],
      packets: [...current.packets, ...packets.values()],
    }, gone] as const;
  }));
});
