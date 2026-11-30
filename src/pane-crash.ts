import { join } from "node:path";
import { decodePiCrashes, decodeSleepJournalEntry, type AgentRow } from "./domain.ts";
import { watchdogTail } from "./watchdog.ts";

const LIMIT = 128 * 1024;
const raw = (text: unknown) => typeof text === "string" ? text : "";

export const localCrashFiles = (home: string, file: string | null, agentDir?: string) => ({
  log: watchdogTail(join(agentDir || join(home, ".pi", "agent"), "crashes.json"), LIMIT, undefined, raw),
  journal: watchdogTail(file, LIMIT, undefined, raw),
});

// Read only on confirmed remote death, on the worker host, not the catalog host.
export const CRASH_FILES_SCRIPT = `import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
const limit=${LIMIT};
function tail(file){let fd;try{
 if(!file)return '';fd=fs.openSync(file,'r');const s=fs.fstatSync(fd);if(!s.isFile())return '';
 const b=Buffer.alloc(Math.min(s.size,limit)),start=s.size-b.length;
 const t=b.subarray(0,fs.readSync(fd,b,0,b.length,start)).toString('utf8');
 return start?t.slice(t.indexOf('\\n')+1):t;
}catch{return ''}finally{if(fd!==undefined)fs.closeSync(fd)}}
console.log(JSON.stringify({log:tail(path.join(process.argv[2]||path.join(os.homedir(),'.pi','agent'),'crashes.json')),journal:tail(process.argv[1])}));`;

export function crashLogMatch(log: string, row: Pick<AgentRow, "sessionFile" | "sessionId" | "updatedAt">) {
  try {
    return decodePiCrashes(JSON.parse(log)).filter(record => record.sessionFile &&
      (record.sessionFile === row.sessionFile || record.sessionFile.endsWith(`_${row.sessionId}.jsonl`)) &&
      Date.parse(record.timestamp) >= Date.parse(row.updatedAt)).sort((a, b) => b.timestamp.localeCompare(a.timestamp))[0];
  } catch { return undefined; }
}

/** Mail a bounded entry pointer, not prompts, tool arguments, or crash text. */
export function lastSessionEntry(journal: string): string {
  const identifier = (value: string | undefined, limit: number) => value && /^[\w.-]+$/.test(value) ? value.slice(0, limit) : undefined;
  for (const line of journal.split("\n").reverse()) {
    if (!line.trim()) continue;
    try {
      const entry = decodeSleepJournalEntry(JSON.parse(line));
      const type = identifier(entry.type, 48);
      if (!type) continue;
      const id = identifier(entry.id, 64);
      const time = Date.parse(entry.timestamp ?? "");
      return [type, id && `id=${id}`, Number.isFinite(time) && new Date(time).toISOString()].filter(Boolean).join(" ");
    } catch { /* partial or unrecognized entry */ }
  }
  return "unavailable in bounded journal tail";
}
