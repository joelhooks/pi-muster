import { execFile } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ENV_REPORT_ACK } from "./owner-note-access.ts";

type Version = { kind: "git"; id: string } | { kind: "package"; id: string };

/** Read HEAD directly, including worktree gitdir/commondir and packed refs. No process at load. */
function gitVersion(root: string): Version | undefined {
  let git = join(root, ".git");
  if (!statSync(git).isDirectory()) {
    const pointer = readFileSync(git, "utf8").trim();
    if (!pointer.startsWith("gitdir: ")) return;
    git = resolve(root, pointer.slice(8));
  }
  const head = readFileSync(join(git, "HEAD"), "utf8").trim();
  const sha = /^[0-9a-f]{40,64}$/;
  if (sha.test(head)) return { kind: "git", id: head };
  if (!head.startsWith("ref: refs/")) return;
  const ref = head.slice(5);
  if (ref.split("/").includes("..")) return;
  let common = git;
  try { common = resolve(git, readFileSync(join(git, "commondir"), "utf8").trim()); } catch { /* ordinary checkout */ }
  for (const dir of new Set([git, common])) {
    try {
      const id = readFileSync(join(dir, ref), "utf8").trim();
      if (sha.test(id)) return { kind: "git", id };
    } catch { /* packed ref */ }
    try {
      for (const line of readFileSync(join(dir, "packed-refs"), "utf8").split("\n")) {
        const [id, name] = line.split(" ");
        if (name === ref && id && sha.test(id)) return { kind: "git", id };
      }
    } catch { /* unavailable */ }
  }
}

/** Local static and dynamic imports identify the package files loaded by the extension. */
function loadedFiles(root: string): string[] {
  const files = new Set<string>();
  const visit = (file: string) => {
    if (files.has(file)) return;
    files.add(file);
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(/(?:from\s*|import\s*(?:\(\s*)?)["'](\.[^"']+\.ts)["']/g)) {
      if (match[1]) visit(resolve(dirname(file), match[1]));
    }
  };
  visit(join(root, "extensions", "pi-muster.ts"));
  return [...files];
}

function packageVersion(root: string, files: readonly string[]): Version | undefined {
  const data: unknown = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  if (typeof data !== "object" || data === null || !("version" in data) || typeof data.version !== "string" || !data.version || !files.length) return;
  const newest = Math.max(...files.map((file) => statSync(file).mtimeMs));
  return Number.isFinite(newest) ? { kind: "package", id: `${data.version}@${newest}` } : undefined;
}

interface Between { readonly count: number; readonly marked: ReadonlyArray<{ sha: string; why: string }> }

/** Commits from loaded to disk, and the reasons any of them gave in a `Restart-Needed:` trailer. One bounded git call. */
const marks = (root: string, base: string, id: string) => new Promise<Between | undefined>((done) => {
  execFile("git", ["log", "--format=%h%x09%(trailers:key=Restart-Needed,valueonly,separator=%x20)", `${base}..${id}`], { cwd: root, timeout: 2_000 }, (error, stdout) => {
    if (error) return done(undefined);
    const lines = stdout.split("\n").filter(Boolean);
    const marked = lines.map(line => { const [sha = "", why = ""] = line.split("\t"); return { sha, why: why.trim() }; }).filter(mark => mark.why);
    done({ count: lines.length, marked });
  });
});

export interface VersionSkew {
  check(): Promise<string | undefined>;
}

function readVersion(root: string, files: readonly string[]): Version | undefined {
  try { const git = gitVersion(root); if (git) return git; } catch { /* package install */ }
  try { return packageVersion(root, files); } catch { return; }
}

export interface LoadedVersion { readonly version: Version | undefined; readonly files: readonly string[] }

/** Call at module evaluation: the version of the code this module graph was read from. A factory that runs
 * later (a session switch reuses the cached graph) must not take whatever is on disk by then as "loaded". */
export function loadedVersion(root: string): LoadedVersion {
  const version = readVersion(root, []);
  if (version) return { version, files: [] };
  try { const files = loadedFiles(root); return { version: readVersion(root, files), files }; } catch { return { version: undefined, files: [] }; }
}

/** Best effort only. One snapshot per minute; concurrent tools share the same check. */
export function createVersionSkew({ root, now = Date.now, loaded: evaluated = loadedVersion(root) }: { root: string; now?: () => number; loaded?: LoadedVersion }): VersionSkew {
  const files = evaluated.files;
  const read = (): Version | undefined => readVersion(root, files);
  const loaded = evaluated.version;
  let checkedAt = -Infinity;
  let warning: string | undefined;
  let pending: Promise<string | undefined> | undefined;
  const between = new Map<string, Between | undefined>();
  const check = async () => {
    const disk = read();
    if (!loaded || !disk || loaded.kind !== disk.kind || loaded.id === disk.id) return;
    // Improvement loop #1 (Switchboard, 2026-10-17): the warning fired in 52 conversations in two weeks for commits no
    // live session needed. Only a commit marked `Restart-Needed: <why>` warns; a package install cannot be read, so it is quiet.
    if (loaded.kind !== "git" || disk.kind !== "git") return;
    if (!between.has(disk.id)) between.set(disk.id, await marks(root, loaded.id, disk.id));
    const found = between.get(disk.id);
    const span = `loaded ${loaded.id.slice(0, 7)}, on disk ${disk.id.slice(0, 7)}`;
    const restart = 'Restart it onto current code with agent_launch action: "restart" (an owner, or a desk for itself); never /reload.';
    if (!found) return `⚠ Muster tools may be stale: ${span}, and its restart marks could not be read. ${restart}`;
    if (!found.marked.length) return;
    return `⚠ Muster tools need a restart: ${span} (${found.count} commits). ${found.marked.map(mark => `${mark.sha}: ${mark.why}`).join("; ")}. ${restart}`;
  };
  return {
    check() {
      if (!loaded) return Promise.resolve(undefined);
      if (pending) return pending;
      const time = now();
      if (time - checkedAt < 60_000) return Promise.resolve(warning);
      checkedAt = time;
      pending = check().catch(() => undefined).then((line) => { warning = line; return line; }).finally(() => { pending = undefined; });
      return pending;
    },
  };
}

/** Keep the host API intact; every nested registrar receives this same facade. */
export function withVersionSkew(pi: ExtensionAPI, skew: VersionSkew): ExtensionAPI {
  // rats-nest, 2026-10-13: the same full warning on every tool result was noise. Servo, 2026-10-26: once per distinct
  // text still repeated the whole changelog on every Restart-Needed commit (twice in one evening). The loaded code never
  // changes in a session, so show the full warning once per session; project_status still marks its header every time.
  // Tin-Tin, #48 review: a soft "may be stale" (marks unreadable) must not use up the one print a firm "need a
  // restart" gets, so each grade prints once: at most two per session.
  const shown = new Set<"soft" | "firm">();
  const registerTool: ExtensionAPI["registerTool"] = (tool) => {
    pi.registerTool({
      ...tool,
      async execute(...args) {
        const result = await tool.execute(...args);
        if (tool.name === "owner_note" && result.content.some(item => item.type === "text" && item.text === ENV_REPORT_ACK)) return result;
        let warning: string | undefined;
        try { warning = await skew.check(); } catch { /* never fail a tool for telemetry */ }
        if (!warning) return result;
        const grade = warning.includes("may be stale") ? "soft" : "firm";
        const repeat = shown.has(grade);
        shown.add(grade);
        const marked = tool.name === "project_status" && !("isError" in result && result.isError);
        if (repeat && !marked) return result;
        let first = true;
        return {
          ...result,
          content: [...result.content.map((item) => {
            if (item.type !== "text" || !first) return item;
            first = false;
            const body = marked ? item.text.replace(/^(.*)$/m, "$1 · ⚠ Muster tools stale") : item.text;
            return { ...item, text: repeat ? body : `${body}\n${warning}` };
          }), ...(first && !repeat ? [{ type: "text" as const, text: warning }] : [])],
        };
      },
    });
  };
  return new Proxy(pi, { get: (target, key, receiver) => key === "registerTool" ? registerTool : Reflect.get(target, key, receiver) });
}
