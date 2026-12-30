// Runs in its own process: `node scratch-remove.ts`, one JSON request on stdin, one JSON verdict on stdout.
// `prove` checks that nothing in one closed row's scratch folder would be lost; anything it cannot prove keeps the whole
// folder. The caller then renames a proven folder to `<path>.removing`, and `remove` deletes only that. So a removal that
// died halfway is finished later without a proof its leftovers could never pass. Keep this free of Effect and Pi imports
// so it starts fast.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, closeSync, constants, copyFileSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, realpathSync, rmSync, rmdirSync, unlinkSync, utimesSync, writeFileSync, type Stats } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { removingPath, scratchBrake, scratchRoot, scratchRoots, type ScratchBrake } from "./scratch.ts";
import { isScratchTranscript } from "./transcript-path.ts";

interface Request {
  readonly action: "prove" | "remove";
  readonly path: string; readonly root: string; readonly slug: string; readonly name: string; readonly source: string;
  /** Folders that get cleaned out, the row's own clone included: its close removes that next. A local repo in one of them
   * is no safe second home. */
  readonly temporary: readonly string[];
  /** Other rows' clones, which may borrow git objects from a checkout in here. Missing when the caller is a Pi that
   * loaded older code: it runs this file from disk, so new fields must be optional. */
  readonly clones?: readonly string[];
  /** Missing from an older Pi, whose rows all have their folder under the home folder. */
  readonly home?: string;
  /** Agent sessions git doesn't track: `copy` sets them aside once everything else is proved, `count` only says how many.
   * Missing from a Pi that loaded older code, and then they keep the folder. */
  readonly sessions?: "copy" | "count";
}
type Verdict = { result: "absent" } | { result: "kept"; why: string } | { result: "proved"; files: number; bytes: number; sessions?: { count: number; dir: string } } | { result: "removed"; files: number; bytes: number; deleted: { from: string; to: string; pausedMs: number } };

/** A reason to keep the folder. Messages reach a receipt, so they carry paths and ref names, never remote addresses. */
class Keep extends Error {}

const PROOF_MS = 120_000;
/** Checkouts sit near the top of a scratch folder; looking deeper would mean walking every install. */
const BORROWER_DEPTH = 3;
const HOLDER_TRIES = 10;
const HOLDER_WAIT_MS = 300;
const REASONS_SHOWN = 3;
const HEADER_BYTES = 65_536;
/** Far longer than the caller lets this script run, so an older proof folder belongs to a killed one. */
const STALE_PROOF_MS = 3_600_000;
/** The caller stops this script after 10 minutes, so a disk that stays slow must not use them all up. */
const MAX_PAUSED_MS = 240_000;
const deadline = Date.now() + PROOF_MS;

const request = JSON.parse(readFileSync(0).toString("utf8")) as Request;
const inside = (path: string, dir: string) => path === dir || path.startsWith(dir + sep);
const lstat = (path: string): Stats | undefined => lstatSync(path, { throwIfNoEntry: false });
const real = (path: string) => { try { return realpathSync(path); } catch { return undefined; } };
const short = (paths: readonly string[]) => paths.slice(0, REASONS_SHOWN).join(", ") + (paths.length > REASONS_SHOWN ? ` and ${paths.length - REASONS_SHOWN} more` : "");

// ---- what nobody may look at ----

const homeOf = () => request.home ?? dirname(dirname(request.root));

/** The other places on this host with rows' folders, which may borrow git objects from this one. Read here, not taken from the request:
 * a desk's Pi can run code from days ago, and it does not know them (fleet desk, 2026-12-27). */
let others: readonly string[] | undefined;
function otherRoots() {
  if (others) return others;
  let known: string[];
  try { known = scratchRoots(homeOf()); }
  catch (error) { throw new Keep(`the places with scratch folders are unknown: ${error instanceof Error ? error.message : String(error)}`); }
  return others = known.filter((at) => at !== request.root);
}

/** Held evidence and private lists, by name or absolute path. They are not opened, listed or deleted, and nothing above them
 * goes whole. The janitor's config owns the list, so there is only one (fleet desk, 2026-12-27). An entry is that text, or
 * an object: `path`, `borrowsFrom` (folders a held git copy needs objects from, so they stay too) and `said`. */
let holds: { names: ReadonlySet<string>; paths: readonly string[]; lenders: readonly string[] } | undefined;
function heldList() {
  if (holds) return holds;
  const home = homeOf();
  const file = join(home, ".config/fleet-janitor/config.json");
  let entries: unknown = [];
  try { entries = (JSON.parse(readFileSync(file, "utf8")) as { neverLook?: unknown } | null)?.neverLook ?? []; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Keep(`cannot read the list of held folders in ${file}`); }
  const paths: string[] = [];
  const lenders: string[] = [];
  const names = new Set<string>();
  const unreadable = () => new Keep(`${file} has a held folder this check cannot read`);
  const textOf = (value: unknown) => typeof value === "string" ? value.replace(/^~(?=\/)/, home).replace(/\/+$/, "") : "";
  for (const entry of Array.isArray(entries) ? entries as unknown[] : [undefined]) {
    const record = typeof entry === "object" && entry !== null ? entry as Record<string, unknown> : { path: entry };
    // A key added later may widen what is held, so an unknown one keeps everything.
    if (Object.keys(record).some((key) => !["path", "borrowsFrom", "said"].includes(key))) throw unreadable();
    const text = textOf(record.path);
    if (text !== "" && !text.includes(sep)) names.add(text);
    else if (isAbsolute(text)) paths.push(normalize(text));
    else throw unreadable();
    const from = record.borrowsFrom ?? [];
    if (!Array.isArray(from)) throw unreadable();
    for (const lender of (from as unknown[]).map(textOf)) {
      if (!isAbsolute(lender)) throw unreadable();
      lenders.push(normalize(lender));
    }
  }
  return holds = { names, paths, lenders };
}
/** A root may be reached through a link, and the list may name either way in. */
const bothWays = (paths: readonly string[]) => paths.flatMap((path) => {
  const root = [request.root, ...otherRoots()].find((at) => inside(path, at));
  return root === undefined ? [path] : [path, join(real(root) ?? root, relative(root, path))];
});
const heldPaths = () => bothWays(heldList().paths);
const isHeld = (path: string) => heldList().names.has(basename(path)) || heldPaths().some((held) => inside(path, held));

// ---- git ----

// An inherited GIT_DIR or index would answer for a different repo. GIT_CONFIG_* stays: credentials and URL rewrites live there.
const gitEnv: NodeJS.ProcessEnv = { ...process.env };
for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE", "GIT_PREFIX", "GIT_SHALLOW_FILE", "GIT_REPLACE_REF_BASE", "GIT_LITERAL_PATHSPECS", "GIT_ICASE_PATHSPECS"]) delete gitEnv[key];
Object.assign(gitEnv, {
  LC_ALL: "C", GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_OPTIONAL_LOCKS: "0", GIT_ALLOW_PROTOCOL: "file:git:http:https:ssh",
  // Never ask a person: this may run under a live terminal.
  GIT_TERMINAL_PROMPT: "0", SSH_ASKPASS: "false", SSH_ASKPASS_REQUIRE: "force",
});
const QUIET = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.untrackedCache=false", "-c", "gc.auto=0", "-c", "maintenance.auto=false"];

/** `git clone --shared` from the row's clone leaves a checkout nobody can read once that clone is gone (rubicon-fitness,
 * 2026-12-23: 25 judges). The source repo usually holds the same objects, so lend them to repos inside the folder. This only
 * makes them readable: whether a commit is safe is still asked of the other repo, which never gets a loan. */
let loan: string | null | undefined;
function lent(args: readonly string[]): NodeJS.ProcessEnv {
  const gitDir = args[0]?.startsWith("--git-dir=") ? args[0].slice("--git-dir=".length) : undefined;
  if (gitDir === undefined || !(inside(gitDir, request.path) || inside(gitDir, real(request.path) ?? request.path))) return gitEnv;
  if (loan === undefined) {
    const found = spawnSync("git", ["-C", request.source, "rev-parse", "--path-format=absolute", "--git-path", "objects"], { cwd: "/", env: gitEnv, encoding: "utf8", timeout: 10_000 });
    loan = found.status === 0 ? found.stdout.trim() : null;
  }
  return loan ? { ...gitEnv, GIT_ALTERNATE_OBJECT_DIRECTORIES: loan } : gitEnv;
}

/** Null on any failure, including a timeout. Callers decide what a failure means; none may read it as proof. */
function git(args: readonly string[], input = ""): string | null {
  const left = deadline - Date.now();
  if (left <= 0) throw new Keep("the proof ran out of time");
  const run = spawnSync("git", [...QUIET, ...args], { cwd: "/", env: lent(args), encoding: "utf8", input, timeout: left, maxBuffer: 128 * 1048576 });
  return run.status === 0 && !run.error ? run.stdout : null;
}
const must = (args: readonly string[]): string => {
  const out = git(args);
  if (out === null) throw new Keep("git could not read it");
  return out;
};
/** `objects`, `refs` or HEAD may be links (git-new-workdir). Such a repo still needs its own proof. */
const looksLikeGitDir = (dir: string) => ["HEAD", "objects", "refs"].every((name) => lstat(join(dir, name)));

/** The row's own source repo and a fresh fetch from a remote: everything they reference counts. */
const ANY_REF = ["--glob=refs/*"];
/** Any other local repo: its refs/remotes are only its memory of someone else, and clone cleanup does not protect them. */
const OWN_REFS = ["--branches", "--tags"];

/** The commit at HEAD, or null when the branch has no commit yet. */
function headOf(gitDir: string): string | null {
  const sha = git([`--git-dir=${gitDir}`, "rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  if (sha !== null) return sha.trim();
  const branch = git([`--git-dir=${gitDir}`, "symbolic-ref", "--quiet", "HEAD"])?.trim();
  if (!branch || git([`--git-dir=${gitDir}`, "show-ref", "--verify", "--quiet", branch]) !== null) throw new Keep("git could not read HEAD");
  return null;
}

/** Which commits a repo's own refs reach. `--all` would add other worktrees' detached HEADs, which vanish with them. */
function reachable(gitDir: string, shas: readonly string[], refs: readonly string[]): Set<string> {
  if (shas.length === 0) return new Set();
  const types = git([`--git-dir=${gitDir}`, "cat-file", "--batch-check=%(objectname) %(objecttype)"], `${shas.join("\n")}\n`);
  if (types === null) return new Set();
  const present = types.split("\n").filter((line) => line.endsWith(" commit")).map((line) => line.slice(0, line.indexOf(" ")));
  if (present.length === 0) return new Set();
  const lost = git([`--git-dir=${gitDir}`, "rev-list", "--stdin", "--not", ...refs], `${present.join("\n")}\n`);
  if (lost === null) return new Set();
  const missing = new Set(lost.split("\n"));
  return new Set(present.filter((sha) => !missing.has(sha)));
}

// ---- the folder ----

interface Found {
  readonly gitDirs: string[];
  readonly checkouts: string[];
  readonly sessions: string[];
  readonly lockedDirs: Buffer[];
  readonly mounted: string[];
  readonly held: string[];
  readonly reasons: string[];
  files: number;
  bytes: number;
}

/** Pi, Codex and Claude sessions, whatever they were renamed to. */
function hasSessionHeader(path: Buffer, name: string): boolean {
  if (!name.includes(".jsonl")) return false;
  const buffer = Buffer.alloc(HEADER_BYTES);
  const fd = openSync(path, "r");
  try {
    const head = buffer.subarray(0, readSync(fd, buffer, 0, HEADER_BYTES, 0)).toString("utf8");
    return /"type"\s*:\s*"session(?:_meta)?"/.test(head) || /"sessionId"\s*:\s*"/.test(head);
  } finally { closeSync(fd); }
}

/** A file name is bytes, and one that is not valid UTF-8 does not survive as text: the text names no file (fleet #504). */
const survivesAsText = (path: Buffer) => Buffer.from(path.toString()).equals(path);

function walk(top: string): Found {
  const found: Found = { gitDirs: [], checkouts: [], sessions: [], lockedDirs: [], mounted: [], held: [], reasons: [], files: 0, bytes: 0 };
  const { dev, uid } = lstatSync(top);
  const links = new Map<number, number>();
  const stack = [Buffer.from(top)];
  for (let dir = stack.pop(); dir !== undefined; dir = stack.pop()) {
    if (Date.now() > deadline) throw new Keep("the proof ran out of time");
    const names = readdirSync(dir, { encoding: "buffer" });
    const has = new Set(names.map(String));
    // Git runs on text paths, so a repo under a name that is not text cannot be proved.
    const repo = (holds: boolean, list: string[]) => {
      if (!holds) return;
      if (survivesAsText(dir)) list.push(dir.toString());
      else found.reasons.push(`${relative(top, dir.toString())} is a git repo under a name this check cannot read`);
    };
    repo(["HEAD", "objects", "refs"].every((name) => has.has(name)), found.gitDirs);
    repo(has.has(".git"), found.checkouts);
    for (const bytes of names) {
      const name = bytes.toString();
      const path = Buffer.concat([dir, Buffer.from(sep), bytes]);
      const label = relative(top, path.toString());
      if (heldList().names.has(name)) { found.held.push(`${label} is held: nobody may look in it or delete it`); continue; }
      const stat = lstatSync(path);
      if (stat.uid !== uid) found.reasons.push(`${label} belongs to another user`);
      if (stat.isSymbolicLink()) {
        // Removing a link never touches its target, but a linked .git hides a repo this walk will not visit.
        if (name === ".git") found.reasons.push(`${label} is a link`);
        found.files++;
        continue;
      }
      if (name === ".jj" || name === ".hg" || name === ".svn") found.reasons.push(`${label} is version control metadata this check cannot read`);
      if (stat.isDirectory()) {
        if (stat.dev !== dev) { found.mounted.push(`${label} is another filesystem`); continue; }
        if ((stat.mode & 0o700) !== 0o700) found.lockedDirs.push(path);
        stack.push(path);
        continue;
      }
      if (isScratchTranscript(label) || (stat.isFile() && hasSessionHeader(path, name))) {
        if (survivesAsText(path)) found.sessions.push(path.toString());
        else found.reasons.push(`agent transcript at ${label}`);
      }
      found.files++;
      // A hard link frees its bytes only when the last name goes.
      const seen = (links.get(stat.ino) ?? 0) + 1;
      if (stat.nlink > 1) links.set(stat.ino, seen);
      if (stat.nlink === 1 || seen === stat.nlink) found.bytes += stat.size;
    }
  }
  return found;
}

const remotes = new Map<string, { advertised: Set<string>; history: () => string | null } | null>();
let proofDir: string | undefined;
/** A killed proof never reaches its own cleanup. */
function clearStaleProofs(root: string) {
  for (const name of readdirSync(root).filter((entry) => entry.startsWith(".proof-"))) {
    const stat = lstat(join(root, name));
    // Leftover space is no reason to stop this row's proof.
    if (stat?.isDirectory() && Date.now() - stat.mtimeMs > STALE_PROOF_MS) try { rmSync(join(root, name), { recursive: true, force: true }); } catch { /* next time */ }
  }
}
const proofPath = () => mkdtempSync(join(proofDir ??= mkdtempSync(join(request.root, ".proof-")), "r-"));

/** What a remote holds now. The clone's own refs/remotes are only its memory of it, so they never count. */
function askRemote(url: string) {
  const known = remotes.get(url);
  if (known !== undefined) return known;
  const listed = git(["ls-remote", "--quiet", "--end-of-options", url]);
  const lines = listed?.split("\n").map((line) => line.split("\t")).filter(([, ref]) => ref?.startsWith("refs/"));
  let history: string | null | undefined;
  const remote = lines ? {
    advertised: new Set(lines.map(([sha]) => sha as string)),
    history: () => {
      if (history !== undefined) return history;
      const repo = proofPath();
      // Commits only: older history proves an ancestor, and file contents prove nothing more.
      return history = git(["init", "--quiet", "--bare", repo]) !== null &&
        git([`--git-dir=${repo}`, "fetch", "--quiet", "--no-tags", "--filter=tree:0", "--end-of-options", url, "+refs/*:refs/r/*"]) !== null ? repo : null;
    },
  } : null;
  remotes.set(url, remote);
  return remote;
}

/** A repo here can be deleted next, so nothing it holds is safe yet. */
const cleanedOut = (at: string, root: string) => [root, ...request.temporary.flatMap((dir) => [resolve(dir), real(dir) ?? dir])].some((dir) => inside(at, dir));

/** The remotes a repo's own config names, and where they point. */
const remotesOf = (gitDir: string) => (git([`--git-dir=${gitDir}`, "config", "-z", "--get-regexp", "^remote\\..*\\.url$"]) ?? "").split("\0").filter(Boolean).map((entry) => {
  const cut = entry.indexOf("\n");
  return { name: entry.slice("remote.".length, cut - ".url".length), url: entry.slice(cut + 1) };
});
const localPath = (url: string) => url.startsWith("file://") ? fileURLToPath(url) : isAbsolute(url) ? url : undefined;
const overNetwork = (url: string) => localPath(url) === undefined && /^[a-z+]+:\/\/|^[^/]+:/i.test(url);

/** Every commit named here must be in the source repo or on a remote. */
function requireElsewhere(gitDir: string, tips: ReadonlyMap<string, string>, root: string) {
  const left = new Map(tips);
  const prove = (held: { has(sha: string): boolean }) => { for (const [name, sha] of left) if (held.has(sha)) left.delete(name); };
  const localRepo = (path: string) => {
    const common = git([`-C`, path, "rev-parse", "--path-format=absolute", "--git-common-dir"])?.trim();
    return common ? real(common) : undefined;
  };
  const shas = () => [...new Set(left.values())];
  let source: string | undefined;
  if (left.size > 0) {
    source = localRepo(request.source);
    // Another scratch folder can be removed next, so nothing under the root is a safe second home.
    if (source && !inside(source, root)) prove(reachable(source, shas(), ANY_REF));
  }
  const unread: string[] = [];
  if (left.size > 0) {
    const askLive = (name: string, url: string) => {
      // A relative path depends on where git ran; it is not worth guessing.
      const remote = overNetwork(url) ? askRemote(url) : null;
      if (!remote) { unread.push(`${name} could not be read`); return; }
      prove(remote.advertised);
      if (left.size === 0) return;
      const history = remote.history();
      if (history) prove(reachable(history, shas(), ANY_REF));
      else unread.push(`${name} could not be read`);
    };
    for (const { name, url } of remotesOf(gitDir)) {
      if (left.size === 0) break;
      const path = localPath(url);
      if (path !== undefined) {
        const repo = localRepo(path);
        if (repo !== undefined && repo === source) continue;
        const at = repo ?? real(path) ?? normalize(path);
        if (cleanedOut(at, root)) unread.push(`${name} is in a temporary folder`);
        else if (repo) {
          prove(reachable(repo, shas(), OWN_REFS));
          // That repo only remembers what its own remotes held, so ask them now (fleet #767).
          for (const via of remotesOf(repo)) if (left.size > 0 && overNetwork(via.url)) askLive(`${name}/${via.name}`, via.url);
        } else unread.push(`${name} could not be read`);
        continue;
      }
      askLive(name, url);
    }
  }
  if (left.size === 0) return;
  const missing = [...left].map(([name, sha]) => `${name} (${sha.slice(0, 9)})`);
  throw new Keep(`${short(missing)} ${missing.length === 1 ? "is" : "are"} not in the source repo or on a remote${unread.map((problem) => `; remote ${problem}`).join("")}`);
}

const UNFINISHED = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer"];

/** Work that exists only in the files or the index of one checkout, the sessions in `loose` aside: they are copied out.
 * Returns the repo its commits live in. */
function requireCleanCheckout(dir: string, found: Found, loose: ReadonlySet<string>): string {
  // An explicit git dir: with a broken .git, discovery would walk up and answer for an outer repo.
  const at = [`--git-dir=${join(dir, ".git")}`, `--work-tree=${dir}`];
  const [gitDir, common] = must([...at, "rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"]).split("\n") as [string, string];
  const unfinished = UNFINISHED.find((name) => existsSync(join(gitDir, name)));
  if (unfinished) throw new Keep(`an unfinished merge, rebase, cherry-pick or revert (${unfinished})`);
  const hidden = must([...at, "ls-files", "-v", "-z"]).split("\0").filter((entry) => /^[a-z] /.test(entry) || (entry.startsWith("S ") && (entry.includes("\uFFFD") || lstat(join(dir, entry.slice(2))))))
    .map((entry) => entry.slice(2));
  if (hidden.length > 0) throw new Keep(`the index hides changes to ${short(hidden)}`);
  const entries = must([...at, "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--ignore-submodules=none"]).split("\0").filter(Boolean);
  const changed = entries.filter((entry) => !entry.startsWith("??")).map((entry) => entry.slice(3));
  if (changed.length > 0) throw new Keep(`uncommitted changes to ${short(changed)}`);
  // Git names a nested checkout as one directory. It gets its own proof.
  const notNested = (path: string) => !(path.endsWith("/") && found.checkouts.includes(join(dir, path.slice(0, -1))));
  const only = (path: string) => notNested(path) && !loose.has(join(dir, path));
  const untracked = entries.map((entry) => entry.slice(3)).filter(only);
  if (untracked.length > 0) throw new Keep(`untracked ${short(untracked)}`);
  // Ignored files are normally rebuildable. A .brain is not: aihero-support ignores real records there.
  const records = must([...at, "ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--", ":(top,glob)**/.brain/**"]).split("\0").filter(Boolean).filter(only);
  if (records.length > 0) throw new Keep(`ignored records in .brain: ${short(records)}`);
  return real(common) ?? common;
}

function requireRepoElsewhere(gitDir: string, hasCheckout: boolean, top: string, root: string) {
  const at = `--git-dir=${gitDir}`;
  const tips = new Map<string, string>();
  const cleanIndex = (dir: string) => {
    if (existsSync(join(dir, "index")) && git([`--git-dir=${dir}`, "diff-index", "--cached", "--quiet", "HEAD"]) === null) throw new Keep("an index with no checkout holds staged work, or git could not read it");
  };
  if (!hasCheckout) cleanIndex(gitDir);
  for (const line of must([at, "for-each-ref", "--format=%(refname)%09%(objecttype)%09%(objectname)%09%(*objecttype)%09%(*objectname)"]).split("\n").filter(Boolean)) {
    const [ref, type, sha, peeledType, peeled] = line.split("\t") as [string, string, string, string, string];
    if (ref === "refs/stash") throw new Keep("a stash");
    if (ref.startsWith("refs/remotes/")) continue;
    const commit = type === "commit" ? sha : peeledType === "commit" ? peeled : undefined;
    if (!commit) throw new Keep(`${ref} is not a commit`);
    tips.set(ref, commit);
  }
  const head = headOf(gitDir);
  if (head && ![...tips.values()].includes(head)) tips.set("HEAD", head);
  const worktrees = join(gitDir, "worktrees");
  for (const name of existsSync(worktrees) ? readdirSync(worktrees) : []) {
    const admin = join(worktrees, name);
    const pointer = join(admin, "gitdir");
    if (!existsSync(pointer)) throw new Keep(`worktree record ${name} is not readable`);
    const checkout = dirname(readFileSync(pointer, "utf8").trim());
    const checkoutAt = real(checkout);
    if (checkoutAt && !inside(checkoutAt, top)) throw new Keep(`outside worktree ${checkout} still uses it`);
    if (!checkoutAt) cleanIndex(admin);
    const sha = headOf(admin);
    if (sha) tips.set(`HEAD of worktree ${name}`, sha);
  }
  requireElsewhere(gitDir, tips, root);
}

/** Also returns the sessions only this folder has. */
function prove(top: string, root: string): Found & { readonly loose: ReadonlySet<string> } {
  const found = walk(top);
  const reasons = [...found.held, ...found.mounted, ...found.reasons];
  const attempt = <A>(dir: string, check: () => A): A | undefined => {
    try { return check(); } catch (error) {
      if (!(error instanceof Keep)) throw error;
      reasons.push(`${relative(top, dir) || "."}: ${error.message}`);
      return undefined;
    }
  };
  // A tracked fixture that looks like a transcript is git's business; a copied-in session file is not.
  const tracked = new Map<string, Map<string, string>>();
  const trackedIn = (owner: string) => {
    const known = tracked.get(owner) ?? new Map((git([`--git-dir=${join(owner, ".git")}`, `--work-tree=${owner}`, "ls-files", "-s", "-z"]) ?? "").split("\0").filter(Boolean).map((entry) => {
      const cut = entry.indexOf("\t");
      return [entry.slice(cut + 1), entry.split(" ")[1]!] as const;
    }));
    tracked.set(owner, known);
    return known;
  };
  const loose = new Set<string>();
  for (const path of found.sessions) {
    const owner = found.checkouts.filter((dir) => inside(path, dir)).sort((a, b) => b.length - a.length)[0];
    const blob = owner && trackedIn(owner).get(relative(owner, path));
    const plain = lstatSync(path).isFile();
    // Tracked: the checkout must be clean and its commits elsewhere, so that copy is enough. Unless a filter (LFS) stores something
    // else than these bytes.
    if (blob !== undefined && !(request.sessions && plain && blobOf(path, blob.length) !== blob)) continue;
    if (request.sessions && plain) loose.add(path);
    else reasons.push(`agent transcript at ${relative(top, path)}`);
  }
  if (reasons.length === 0) {
    const used = new Set<string>();
    for (const dir of found.checkouts) attempt(dir, () => {
      const common = requireCleanCheckout(dir, found, loose);
      used.add(common);
      if (inside(common, top)) {
        // Its commits are proved below. A repo the walk did not recognise would slip through unproved.
        if (!found.gitDirs.includes(common)) throw new Keep(`the repo it uses, ${relative(top, common)}, was not checked`);
        return;
      }
      // The repo usually outlives this folder; only this worktree's own HEAD does not.
      const head = headOf(join(dir, ".git"));
      if (head && (cleanedOut(common, root) || !reachable(common, [head], OWN_REFS).has(head))) requireElsewhere(common, new Map([["HEAD", head]]), root);
    });
    for (const gitDir of found.gitDirs) {
      const label = basename(gitDir) === ".git" ? dirname(gitDir) : gitDir;
      attempt(label, () => requireRepoElsewhere(gitDir, used.has(gitDir), top, root));
    }
  }
  if (reasons.length > 0) throw new Keep(reasons.slice(0, REASONS_SHOWN).join("; ") + (reasons.length > REASONS_SHOWN ? `; and ${reasons.length - REASONS_SHOWN} more` : ""));
  return { ...found, loose };
}

// ---- agent sessions ----

function digest(path: string, hash = createHash("sha256")): string {
  const buffer = Buffer.allocUnsafe(1048576);
  const fd = openSync(path, "r");
  try { for (let size = readSync(fd, buffer); size > 0; size = readSync(fd, buffer)) hash.update(buffer.subarray(0, size)); }
  finally { closeSync(fd); }
  return hash.digest("hex");
}
/** The id git would give these very bytes. */
const blobOf = (path: string, idLength: number) => digest(path, createHash(idLength === 64 ? "sha256" : "sha1").update(`blob ${lstatSync(path).size}\0`));
function sync(path: string) {
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** Where clone removal keeps rescued transcripts too. One folder per scratch folder, so a retry finds what it copied before. */
const sessionsDir = () => join(homeOf(), ".local/state/transcript-rescue", `scratch-${request.slug}-${basename(request.path)}`);

/** When the last backup began that finished, and took the copies to another machine. The backup writes it (an ISO time).
 * Without it a copy on the same disk would be the only one left (Hoover, 2026-12-27). */
function offsiteSince(): number {
  try { return Date.parse(readFileSync(join(dirname(sessionsDir()), ".offsite-since"), "utf8").trim()); } catch { return NaN; }
}

/** Copies each session out and reads the copy back. One session used to keep a whole folder of checkouts (54 on one host, 2026-12-27).
 * Returns when the newest copy got its place. */
function saveSessions(top: string, sessions: ReadonlySet<string>): number {
  // A link on the way could lead back into the folder that goes, or into a held one.
  const safe = (at: string) => { if (isHeld(at) || at.split(sep).some((part) => heldList().names.has(part)) || inside(at, top) || inside(at, request.path)) throw new Keep(`cannot copy its agent sessions to ${sessionsDir()}`); };
  safe(sessionsDir());
  safe(real(dirname(sessionsDir())) ?? "/");
  mkdirSync(sessionsDir(), { recursive: true, mode: 0o700 });
  safe(realpathSync(sessionsDir()));
  const copied = new Map<string, Stats>();
  let newest = 0;
  const folders = new Set<string>();
  const unchanged = (path: string, before: Stats) => {
    const now = lstat(path);
    if (now?.ino !== before.ino || now.size !== before.size || now.mtimeMs !== before.mtimeMs || now.ctimeMs !== before.ctimeMs) throw new Keep(`agent transcript at ${relative(top, path)} changed while it was copied`);
  };
  for (const from of sessions) {
    if (Date.now() > deadline) throw new Keep("copying its agent sessions ran out of time; the next try goes on from there");
    const label = relative(top, from);
    const before = lstatSync(from);
    const sum = digest(from);
    let to = join(sessionsDir(), label);
    // A copy of an older state stays; this one goes beside it.
    if (lstat(to) && !(lstatSync(to).isFile() && digest(to) === sum)) to += `.${sum.slice(0, 16)}`;
    if (!lstat(to)) {
      mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
      const part = `${to}.part`;
      rmSync(part, { force: true });  // from a run that was killed
      copyFileSync(from, part, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      chmodSync(part, 0o600);
      utimesSync(part, before.atime, before.mtime);
      sync(part);
      linkSync(part, to);  // never replaces what another close put there
      rmSync(part);
    }
    if (!lstatSync(to).isFile() || digest(to) !== sum) throw new Keep(`the copy of the agent transcript at ${label} differs from it`);
    unchanged(from, before);
    copied.set(from, before);
    newest = Math.max(newest, lstatSync(to).ctimeMs);
    // Also for a copy found here: the run that made it may have died before this.
    for (let dir = dirname(to); inside(dir, join(homeOf(), ".local")) && !folders.has(dir); dir = dirname(dir)) folders.add(dir);
  }
  for (const dir of folders) sync(dir);
  // A writer may have come and gone while later ones were copied.
  for (const [from, before] of copied) unchanged(from, before);
  return newest;
}

// ---- the row's processes ----

/** Any process with its working folder, an open file, its program or an argument inside `top`. */
function holder(top: string, names: readonly string[]): string | undefined {
  // A longer name that only starts with this path is another folder.
  const mentions = names.map((name) => new RegExp(`${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-]|\\.removing)`));
  const mentioned = (command: string) => mentions.some((pattern) => pattern.test(command));
  const self = String(process.pid);
  if (process.platform === "linux") {
    // Another user's process, or one that just exited, cannot be read.
    const read = <A>(look: () => A): A | undefined => { try { return look(); } catch { return undefined; } };
    return readdirSync("/proc").filter((name) => /^\d+$/.test(name) && name !== self).find((pid) => {
      const at = `/proc/${pid}`;
      if (mentioned(read(() => readFileSync(`${at}/cmdline`, "utf8")) ?? "")) return true;
      const links = [`${at}/cwd`, `${at}/exe`, ...(read(() => readdirSync(`${at}/fd`)) ?? []).map((fd) => `${at}/fd/${fd}`)];
      return links.some((link) => inside(read(() => readlinkSync(link)) ?? "", top));
    });
  }
  const ask = (command: string, args: readonly string[]) => {
    const out = spawnSync(command, args, { encoding: "utf8", timeout: 60_000, maxBuffer: 256 * 1048576 }).stdout;
    if (!out) throw new Keep("could not check whether a process still uses it");
    return out;
  };
  const running = ask("ps", ["-axww", "-o", "pid=,command="]).split("\n").map((line) => /^\s*(\d+)\s(.*)$/.exec(line)).find((line) => line && line[1] !== self && mentioned(line[2]!));
  if (running) return running[1];
  let pid = "";
  for (const line of ask("lsof", ["-w", "-n", "-P", "-F", "pn"]).split("\n")) {
    if (line.startsWith("p")) pid = line.slice(1);
    else if (line.startsWith("n") && pid !== self && inside(line.slice(1), top)) return pid;
  }
  return undefined;
}

function requireUnused(top: string, names: readonly string[]) {
  for (let attempt = 1; ; attempt++) {
    const pid = holder(top, names);
    if (pid === undefined) return;
    if (attempt === HOLDER_TRIES) throw new Keep(`process ${pid} still uses it`);
    sleep(HOLDER_WAIT_MS);
  }
}

/** Another checkout that reads git objects out of `top` breaks when it goes, and no process or dirty file shows that
 * (front-desk, 2026-12-23: an open judge's seven copies borrowed from a closed row's folder). */
function requireNotLent(top: string, root: string) {
  const borrows = (gitDir: string) => {
    const objects = join(gitDir, "objects");
    let lines: string[];
    try { lines = readFileSync(join(objects, "info/alternates"), "utf8").split("\n"); } catch { return false; }
    return lines.some((line) => { const at = resolve(objects, line); return line !== "" && inside(real(at) ?? at, top); });
  };
  const check = (dir: string) => {
    if (borrows(join(dir, ".git")) || borrows(dir)) throw new Keep(`${dir} borrows git objects from it`);
  };
  for (const clone of request.clones ?? []) if (!isHeld(clone)) check(clone);
  const subfolders = (dir: string) => {
    try { return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory() && entry.name !== "node_modules").map((entry) => join(dir, entry.name)).filter((path) => !isHeld(path)); }
    catch { return []; }
  };
  const places = otherRoots().map((other) => {
    const at = real(other);
    // Home's place is made at the first launch without a setting. A remembered one was there, so its disk may be missing now.
    if (at === undefined && other !== scratchRoot(homeOf())) throw new Keep(`${other} is not there, and a checkout in it may borrow git objects from this folder`);
    return at;
  }).filter((at) => at !== undefined);
  let level = [root, ...places].flatMap(subfolders).filter((dir) => !basename(dir).startsWith(".")).flatMap(subfolders).filter((dir) => dir !== top);
  for (let depth = 0; depth <= BORROWER_DEPTH; depth++) {
    for (const dir of level) check(dir);
    level = depth === BORROWER_DEPTH ? [] : level.filter((dir) => !existsSync(join(dir, ".git")) && !looksLikeGitDir(dir)).flatMap(subfolders);
  }
}

/** A bind mount from the same filesystem has the same device number, and deleting through it empties someone else's folder. */
function requireNoMount(top: string) {
  if (process.platform !== "linux") return;
  const points = readFileSync("/proc/self/mountinfo", "utf8").split("\n").map((line) => (line.split(" ")[4] ?? "").replace(/\\([0-7]{3})/g, (_, code: string) => String.fromCharCode(parseInt(code, 8))));
  const mounted = points.find((point) => inside(point, top));
  if (mounted !== undefined) throw new Keep(`${relative(top, mounted) || "it"} is a mount`);
}

// ---- removal ----

const sleep = (ms: number) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

/** Deletes `top` one entry at a time and waits while the disk stalls. Returns how long it waited. */
function removeWithBrake(top: string, brake: ScratchBrake) {
  // Beside the folder, so on the same disk, and with a leading dot, so no search for checkouts looks at it.
  const probe = join(dirname(top), `.brake-${process.pid}`);
  let paused = 0;
  // Unlinking even a big folder takes seconds, so the first look comes before anything goes.
  let checked = 0;
  const check = () => {
    if (paused >= MAX_PAUSED_MS || Date.now() - checked < brake.everyMs) return;
    const from = Date.now();
    // A full disk fails here too, and deleting is what helps then.
    try { writeFileSync(probe, "brake"); unlinkSync(probe); } catch { /* go on */ }
    if (Date.now() - from > brake.slowMs) {
      const wait = Math.min(brake.pauseMs, MAX_PAUSED_MS - paused);
      sleep(wait);
      paused += wait;
    }
    checked = Date.now();
  };
  // Another close may be finishing the same leftovers.
  const gone = (act: () => void) => { try { act(); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; } };
  const empty = (dir: Buffer) => gone(() => {
    for (const entry of readdirSync(dir, { encoding: "buffer", withFileTypes: true })) {
      const path = Buffer.concat([dir, Buffer.from(sep), entry.name]);
      if (entry.isDirectory()) empty(path);
      else gone(() => unlinkSync(path));
      check();
    }
    rmdirSync(dir);
  });
  check();
  empty(Buffer.from(top));
  return paused;
}

// ---- verdict ----

function decide(): Verdict {
  const { action, path, root, slug, name } = request;
  const project = join(root, slug);
  const leaf = basename(path);
  if (normalize(path) !== path || dirname(path) !== project || dirname(project) !== root || !leaf.startsWith(`${name}-`) || !/^[0-9a-f]{8}$/.test(leaf.slice(name.length + 1))) throw new Keep("not this row's scratch path");
  // Before anything reads the folder.
  const held = heldPaths().find((other) => inside(other, path) || inside(path, other)) ?? [slug, leaf].find((part) => heldList().names.has(part));
  if (held !== undefined) throw new Keep(`${inside(held, path) ? relative(path, held) || "it" : held} is held: nobody may look in it or delete it`);
  const lender = bothWays(heldList().lenders).find((other) => inside(other, path) || inside(path, other));
  if (lender !== undefined) throw new Keep(`a held folder needs the git data in ${inside(lender, path) ? relative(path, lender) || "it" : lender}`);
  const target = action === "remove" ? removingPath(path) : path;
  for (const dir of [root, project, target]) {
    const stat = lstat(dir);
    if (!stat) return { result: "absent" };
    if (!stat.isDirectory()) throw new Keep(`${dir === target ? "it" : dir} is not a plain directory`);
  }
  // Only the parents of the root may be links; git and /proc report where they lead.
  const realRoot = realpathSync(root);
  const top = join(realRoot, slug, basename(target));
  requireNoMount(top);
  if (action === "prove") {
    clearStaleProofs(realRoot);
    requireUnused(top, [top, path]);
    requireNotLent(top, realRoot);
    const { files, bytes, loose } = prove(top, realRoot);
    requireUnused(top, [top, path]);
    if (loose.size === 0) return { result: "proved", files, bytes };
    // Last: a folder that stays for another reason must not get a copy at every sweep.
    if (request.sessions === "copy") {
      const newest = saveSessions(top, loose);
      if (!(offsiteSince() > newest)) throw new Keep(`${loose.size} agent session file${loose.size === 1 ? "" : "s"} copied to ${sessionsDir()}; the folder goes once a backup has them on another machine too`);
      requireUnused(top, [top, path]);
    }
    return { result: "proved", files, bytes, sessions: { count: loose.size, dir: sessionsDir() } };
  }
  // Command lines still say the old name, which a restored row may be using again.
  requireUnused(top, []);
  const found = walk(top);
  const blocked = [...found.held, ...found.mounted];
  if (blocked.length > 0) throw new Keep(short(blocked));
  const brake = scratchBrake(homeOf());
  const from = new Date();
  let pausedMs = 0;
  try {
    // A read-only directory would stop the removal halfway.
    for (const dir of found.lockedDirs) chmodSync(dir, 0o700);
    // Forced: another close may be finishing the same leftovers.
    if (brake) pausedMs = removeWithBrake(top, brake);
    else rmSync(top, { recursive: true, force: true });
  } catch (error) { throw new Keep(`removal stopped partway, the rest is in ${target}: ${error instanceof Error ? error.message : String(error)}`); }
  return { result: "removed", files: found.files, bytes: found.bytes, deleted: { from: from.toISOString(), to: new Date().toISOString(), pausedMs } };
}

let verdict: Verdict;
try { verdict = decide(); }
catch (error) { verdict = { result: "kept", why: error instanceof Error ? error.message : String(error) }; }
finally { if (proofDir) rmSync(proofDir, { recursive: true, force: true }); }
console.log(JSON.stringify(verdict));
