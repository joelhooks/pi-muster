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

// Shared by start and crash probes. Pi rewrites argv to "pi". Match its process
// identity and environment instead; inherited markers on non-Pi children don't count.
// Scope wrappers exec Pi as the worker uid. Never return its environment to the caller.
export const PI_PROCESS_SCAN = String.raw`
function scanPiEnv(match) {
 try {
  if(process.platform === 'linux') {
   let uncertain = false;
   for(const pid of fs.readdirSync('/proc')) {
    if(!/^\d+$/.test(pid) || Number(pid) === process.pid) continue;
    const dir = '/proc/' + pid;
    try {
     if(fs.readFileSync(dir + '/comm','utf8').trim() !== 'pi' || fs.statSync(dir).uid !== process.getuid()) continue;
     const env = fs.readFileSync(dir + '/environ','utf8');
     if(!env) {
      if(fs.readFileSync(dir + '/cmdline','utf8')) uncertain = true;
      continue; // a zombie doesn't have argv or environ
     }
     const entries = env.split('\0');
     if(match(token => entries.includes(token), () => entries.find(entry => entry.startsWith('MUSTER_REMOTE_ROW='))?.slice('MUSTER_REMOTE_ROW='.length))) return 'live';
    } catch(e) { if(e?.code !== 'ENOENT' && e?.code !== 'ESRCH') uncertain = true; }
   }
   return uncertain ? 'unverified' : 'absent';
  }
  if(process.platform === 'darwin') {
   let uncertain = false;
   const rows = execFileSync('ps',['-A','-E','-ww','-o','pid=,uid=,comm=,command='],{encoding:'utf8',maxBuffer:64*1024*1024}).split('\n');
   for(const row of rows) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(row);
    if(!m || Number(m[1]) === process.pid || Number(m[2]) !== process.getuid()) continue;
    const comm = path.basename(m[3]);
    if(comm !== 'pi' && !(comm === 'node' && /^pi(?:\s|$)/.test(m[4]))) continue;
    const text = m[4] + ' ';
    // A visible Pi without readable environment is not a proven absence.
    if(!/ \w+=/.test(text)) { uncertain = true; continue; }
    if(match(token => text.includes(' ' + token + ' '), () => / MUSTER_REMOTE_ROW=(\{.*?\})(?= \w+=| $)/.exec(text)?.[1])) return 'live';
   }
   return uncertain ? 'unverified' : 'absent';
  }
 } catch {}
 return 'unverified';
}`;

export const PI_PROCESS_SCRIPT = `// muster Pi process probe
const fs = require('node:fs'), path = require('node:path'), { execFileSync } = require('node:child_process');
${PI_PROCESS_SCAN}
const [sessionId, ...paneIds] = process.argv.slice(1);
console.log(JSON.stringify(scanPiEnv((has, remoteRow) => {
 if(paneIds.some(id => id && has('HERDR_PANE_ID=' + id))) return true;
 const binding = remoteRow();
 return !!binding && !!sessionId && JSON.parse(binding)?.sessionId === sessionId;
})));`;

/**
 * A crashed row's Pi, wherever its pane went: a Pi process carrying the row's Muster identity (project dir and agent name),
 * other than one in the panes named after the dir and name (the Pi being adopted). Rats Nest, 2026-12-04 (3n3v5til6bmlw):
 * a foreign adopt over a crashed row needs its prior Pi proven gone, and a pane-less row has no pane id to probe by.
 */
export const PI_ROW_SCRIPT = `// muster row Pi probe
const fs = require('node:fs'), path = require('node:path'), { execFileSync } = require('node:child_process');
${PI_PROCESS_SCAN}
const [dir, name, ...exceptPanes] = process.argv.slice(1);
console.log(JSON.stringify(scanPiEnv(has => !!dir && !!name && has('MUSTER_PROJECT=' + dir) && has('MUSTER_AGENT=' + name) &&
 !exceptPanes.some(id => id && has('HERDR_PANE_ID=' + id)))));`;

export const PI_ATTEMPT_SCRIPT = `// muster Pi attempt process probe
const fs = require('node:fs'), path = require('node:path'), { execFileSync } = require('node:child_process');
${PI_PROCESS_SCAN}
console.log(JSON.stringify(scanPiEnv(has => has('MUSTER_START=' + process.argv[1]))));`;

export function crashLogMatch(log: string, row: Pick<AgentRow, "sessionFile" | "sessionId" | "updatedAt">) {
  try {
    return decodePiCrashes(JSON.parse(log)).filter(record => record.sessionFile &&
      (record.sessionFile === row.sessionFile || record.sessionFile.endsWith(`_${row.sessionId}.jsonl`)) &&
      Date.parse(record.timestamp) > Date.parse(row.updatedAt)).sort((a, b) => b.timestamp.localeCompare(a.timestamp))[0];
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
