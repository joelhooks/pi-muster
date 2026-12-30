import { execFileSync, spawn, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { decodeScratchVerdict } from "./domain.ts";
import { removingPath, scratchBrake } from "./scratch.ts";
import { makeRepo, sh } from "./test-support.ts";

const SCRIPT = fileURLToPath(new URL("./scratch-remove.ts", import.meta.url));

function setup() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "scratch-")));
  const root = join(home, ".cache/muster-scratch");
  const path = join(root, "proj", "worker-1a2b3c4d");
  mkdirSync(path, { recursive: true });
  const source = makeRepo(join(home, "source"));
  const clone = (name = "repo", from = source) => {
    sh(home, "clone", "-q", from, join(path, name));
    return join(path, name);
  };
  const commit = (repo: string, file = "work.txt") => {
    writeFileSync(join(repo, file), file);
    sh(repo, "add", file);
    sh(repo, "commit", "-q", "-m", file);
    return sh(repo, "rev-parse", "HEAD").trim();
  };
  const request = { path, root, slug: "proj", name: "worker", source, temporary: [join(home, ".cache"), join(home, "tmp")], clones: [join(home, "other-clone")] };
  const ask = (action: "prove" | "remove", extra: Record<string, unknown> = {}, env: Record<string, string> = {}) => decodeScratchVerdict(execFileSync("node", [SCRIPT], {
    cwd: "/", encoding: "utf8", input: JSON.stringify({ action, ...request, ...extra }), env: { ...process.env, ...env },
  }));
  /** What agent_close does with the two halves. */
  const run = (extra?: Record<string, unknown>, env?: Record<string, string>) => {
    const proof = ask("prove", extra, env);
    if (proof.result !== "proved") return proof;
    renameSync(path, removingPath(path));
    return ask("remove", extra, env);
  };
  const kept = (why: RegExp, extra?: Record<string, unknown>, env?: Record<string, string>) => {
    expect(run(extra, env)).toMatchObject({ result: "kept", why: expect.stringMatching(why) });
    expect(existsSync(path)).toBe(true);
  };
  const removed = (extra?: Record<string, unknown>, env?: Record<string, string>) => {
    const verdict = run(extra, env);
    expect(verdict).toMatchObject({ result: "removed" });
    expect(existsSync(path)).toBe(false);
    expect(existsSync(removingPath(path))).toBe(false);
    expect(existsSync(join(source, "README.md"))).toBe(true);
    return verdict;
  };
  return { home, root, path, source, request, clone, commit, ask, run, kept, removed };
}

/** What a launch leaves behind for each place outside home. */
function remember(home: string, ...roots: string[]) {
  mkdirSync(join(home, ".local/state/muster"), { recursive: true });
  writeFileSync(join(home, ".local/state/muster/scratch-roots"), roots.map((root) => `\n${root}\n`).join(""));
}

/** The janitor's own list, which this check shares. */
function hold(home: string, config: unknown) {
  mkdirSync(join(home, ".config/fleet-janitor"), { recursive: true });
  writeFileSync(join(home, ".config/fleet-janitor/config.json"), typeof config === "string" ? config : JSON.stringify(config));
}

describe("held folders nobody may look at", () => {
  /** A folder nobody can list or enter: a check that looks inside fails on it, so its reason would name the wrong thing. */
  const shutDirs: string[] = [];
  const shut = (dir: string) => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "list.jsonl"), '{"type":"session"}\n'); chmodSync(dir, 0o000); shutDirs.push(dir); };
  afterEach(() => { for (const dir of shutDirs.splice(0)) for (const at of [dir, dir.replace("worker-1a2b3c4d", "worker-1a2b3c4d.removing")]) if (existsSync(at)) chmodSync(at, 0o700); });

  it("keeps a row's folder that holds one by name, without looking inside", () => {
    const s = setup();
    hold(s.home, { neverLook: ["private-lists"] });
    shut(join(s.path, "deep/private-lists"));
    s.kept(/^deep\/private-lists is held/);
  });

  it("keeps a row's folder that holds one by path, also when the path starts with ~", () => {
    for (const prefix of ["home", "~"]) {
      const s = setup();
      shut(join(s.path, "work/omit"));
      hold(s.home, { neverLook: [`${prefix === "~" ? "~" : s.home}/.cache/muster-scratch/proj/worker-1a2b3c4d/work/omit/`] });
      s.kept(/^work\/omit is held/);
    }
  });

  it("does not finish a removal that would take one along", () => {
    const s = setup();
    shut(join(s.path, "private-lists"));
    renameSync(s.path, removingPath(s.path));
    hold(s.home, { neverLook: ["private-lists"] });
    expect(s.ask("remove")).toMatchObject({ result: "kept", why: expect.stringMatching(/private-lists is held/) });
    expect(existsSync(join(removingPath(s.path), "private-lists"))).toBe(true);
  });

  // Finding out who borrows from this folder means reading the other rows' folders, open ones included.
  it.each([["name", () => "private-lists"], ["path", (dir: string) => dir]])("does not look into another row's, held by %s", (_, entry) => {
    const s = setup();
    const borrowed = s.clone();
    const other = join(s.root, "proj/open-0000000a/private-lists");
    mkdirSync(join(other, "copy/.git/objects/info"), { recursive: true });
    writeFileSync(join(other, "copy/.git/objects/info/alternates"), `${join(borrowed, ".git/objects")}\n`);
    // Read, this borrower would keep the folder. Held, it is never read.
    expect(s.run()).toMatchObject({ result: "kept", why: expect.stringMatching(/borrows git objects/) });
    hold(s.home, { neverLook: [entry(other)] });
    s.removed();
  });

  it("reads an entry written as an object, and keeps what a held folder borrows git data from", () => {
    const s = setup();
    const elsewhere = join(s.home, "evidence");
    shut(join(s.path, "work/omit"));
    hold(s.home, { neverLook: [{ path: join(s.path, "work/omit"), borrowsFrom: [], said: "why" }] });
    s.kept(/^work\/omit is held/);

    const lender = setup();
    for (const from of [lender.path, join(lender.path, "repo"), dirname(lender.path)]) {
      hold(lender.home, { neverLook: [{ path: elsewhere, borrowsFrom: [join(lender.home, "unrelated"), from] }] });
      lender.kept(/^a held folder needs the git data in/);
    }
    hold(lender.home, { neverLook: [{ path: elsewhere, borrowsFrom: [join(lender.home, "unrelated"), `${lender.path}-other`] }] });
    lender.removed();
  });

  it("keeps everything when the list cannot be read, and removes as before without one", () => {
    const s = setup();
    for (const broken of ["{", { neverLook: "private-lists" }, { neverLook: [""] }, { neverLook: ["some/relative"] }, { neverLook: [7] },
      { neverLook: [null] }, { neverLook: [{ said: "x" }] }, { neverLook: [{ path: "/x", also: "/y" }] }, { neverLook: [{ path: "/x", borrowsFrom: "/y" }] }, { neverLook: [{ path: "/x", borrowsFrom: ["y"] }] }]) {
      hold(s.home, broken);
      s.kept(/held folder/);
    }
    hold(s.home, { trashGraceDays: 3 });
    s.removed();
  });
});

describe("a closed row's scratch folder", () => {
  it("removes loose files and says how much it freed", () => {
    const s = setup();
    writeFileSync(join(s.path, "big.bin"), Buffer.alloc(3 * 1048576, 1));
    mkdirSync(join(s.path, "readonly/inner"), { recursive: true });
    writeFileSync(join(s.path, "readonly/inner/file"), "x");
    chmodSync(join(s.path, "readonly/inner"), 0o500);
    const verdict = s.removed();
    expect(verdict).toMatchObject({ files: 2 });
    expect(verdict.result === "removed" && verdict.bytes).toBeGreaterThanOrEqual(3 * 1048576);
  });

  // Linux only: APFS refuses a name that is not valid UTF-8.
  describe.runIf(process.platform === "linux")("with file names that are not valid UTF-8 (fleet #504)", () => {
    const raw = (base: string, ...rest: (string | number[])[]) => Buffer.concat([Buffer.from(base), ...rest.map((part) => Buffer.from(part as string))]);

    it("removes them, in a folder named the same way and in a clean clone", () => {
      const s = setup();
      mkdirSync(raw(s.path, "/d", [0xff]));
      writeFileSync(raw(s.path, "/d", [0xff], "/f", [0xfe]), "x");
      chmodSync(raw(s.path, "/d", [0xff]), 0o500);
      const repo = s.clone();
      writeFileSync(raw(repo, "/t", [0xff]), "x");
      sh(repo, "add", "-A");
      sh(repo, "commit", "-q", "-m", "odd name");
      sh(repo, "push", "-q", "origin", "HEAD:refs/heads/odd");
      s.removed();
    });

    it("keeps an untracked one, one hidden by the index, a repo and a transcript", () => {
      const loose = setup();
      writeFileSync(raw(loose.clone(), "/t", [0xff]), "x");
      loose.kept(/untracked/);

      const hidden = setup();
      const repo = hidden.clone();
      writeFileSync(raw(repo, "/t", [0xff]), "x");
      sh(repo, "add", "-A");
      sh(repo, "commit", "-q", "-m", "odd name");
      sh(repo, "push", "-q", "origin", "HEAD:refs/heads/odd");
      execFileSync("git", ["-C", repo, "update-index", "-z", "--skip-worktree", "--stdin"], { input: raw("t", [0xff, 0]) });
      writeFileSync(raw(repo, "/t", [0xff]), "changed");
      hidden.kept(/the index hides changes/);

      const nested = setup();
      nested.clone();
      renameSync(join(nested.path, "repo"), raw(nested.path, "/r", [0xff]));
      nested.kept(/git repo under a name this check cannot read/);

      const session = setup();
      writeFileSync(raw(session.path, "/s", [0xff], ".jsonl"), '{"type":"session"}\n');
      session.kept(/agent transcript/);
    });
  });

  it("reports a folder that is already gone", () => {
    const s = setup();
    rmSync(s.path, { recursive: true });
    expect(s.run()).toEqual({ result: "absent" });
  });

  it("removes a clean clone whose commits are in the source repo, ignored files included", () => {
    const s = setup();
    const repo = s.clone();
    writeFileSync(join(repo, ".git/info/exclude"), "node_modules/\n");
    mkdirSync(join(repo, "node_modules"));
    writeFileSync(join(repo, "node_modules/x"), "x");
    s.removed();
  });

  it("removes an empty git init and a detached HEAD the source repo holds", () => {
    const s = setup();
    sh(s.clone(), "checkout", "-q", "--detach");
    mkdirSync(join(s.path, "empty"));
    sh(join(s.path, "empty"), "init", "-q");
    s.removed();
  });

  it("keeps a dirty clone", () => {
    const s = setup();
    appendFileSync(join(s.clone(), "README.md"), "edit");
    s.kept(/repo: uncommitted.*README\.md/);
  });

  it("keeps staged work", () => {
    const s = setup();
    const repo = s.clone();
    writeFileSync(join(repo, "new"), "x");
    sh(repo, "add", "new");
    s.kept(/uncommitted.*new/);
  });

  it("keeps an untracked file, even when the repo config hides it", () => {
    const s = setup();
    const repo = s.clone();
    sh(repo, "config", "status.showUntrackedFiles", "no");
    writeFileSync(join(repo, "probe.test.ts"), "x");
    s.kept(/untracked.*probe\.test\.ts/);
  });

  it.each(["--assume-unchanged", "--skip-worktree"])("keeps an edit hidden with %s", (flag) => {
    const s = setup();
    const repo = s.clone();
    sh(repo, "update-index", flag, "README.md");
    appendFileSync(join(repo, "README.md"), "edit");
    s.kept(/hides changes.*README\.md/);
  });

  it("keeps a stash", () => {
    const s = setup();
    const repo = s.clone();
    appendFileSync(join(repo, "README.md"), "edit");
    sh(repo, "stash", "-q");
    s.kept(/stash/);
  });

  it("keeps an unpushed commit", () => {
    const s = setup();
    s.commit(s.clone());
    s.kept(/refs\/heads\/main.*not in the source repo/);
  });

  it("keeps an unpushed commit on a branch that is not checked out", () => {
    const s = setup();
    const repo = s.clone();
    sh(repo, "checkout", "-q", "-b", "side");
    s.commit(repo);
    sh(repo, "checkout", "-q", "main");
    s.kept(/refs\/heads\/side/);
  });

  it("keeps a detached HEAD that exists only there", () => {
    const s = setup();
    const repo = s.clone();
    sh(repo, "checkout", "-q", "--detach");
    s.commit(repo);
    s.kept(/HEAD.*not in the source repo/);
  });

  it("keeps an unfinished merge", () => {
    const s = setup();
    const repo = s.clone();
    writeFileSync(join(repo, ".git/MERGE_HEAD"), sh(repo, "rev-parse", "HEAD"));
    s.kept(/unfinished/);
  });

  it("does not accept the clone's own remote-tracking ref as proof", () => {
    const s = setup();
    const repo = s.clone();
    sh(repo, "update-ref", "refs/remotes/origin/main", s.commit(repo));
    s.kept(/not in the source repo/);
  });

  it("does not accept another repo in the same scratch as a remote", () => {
    const s = setup();
    const first = s.clone("first");
    s.commit(first);
    s.clone("second", first);
    s.kept(/second: refs\/heads\/main.*not in the source repo/);
  });

  it("does not accept a detached HEAD in one of the source repo's other worktrees", () => {
    const s = setup();
    const other = join(s.home, "other");
    sh(s.source, "worktree", "add", "-q", "--detach", other);
    s.commit(other);
    const repo = join(s.path, "repo");
    sh(s.home, "clone", "-q", other, repo);
    sh(repo, "remote", "remove", "origin");
    s.kept(/HEAD.*not in the source repo/);
  });

  const upstreamEnv = (upstream: string, url: string) => ({ GIT_CONFIG_COUNT: "4", GIT_CONFIG_KEY_3: `url.file://${upstream}.insteadOf`, GIT_CONFIG_VALUE_3: url });

  /** A checkout of another project that fetched `upstream`, and a scratch clone of the commit it fetched. */
  const throughCheckout = () => {
    const s = setup();
    const upstream = makeRepo(join(s.home, "upstream"));
    const url = "https://git.example.test/up.git";
    const env = upstreamEnv(upstream, url);
    const as = (...args: string[]) => execFileSync("git", args, { env: { ...process.env, ...env }, stdio: "pipe" });
    const checkout = join(s.home, "checkout");
    as("clone", "-q", url, checkout);
    s.commit(upstream, "merged later");
    as("-C", checkout, "fetch", "-q");
    const repo = join(s.path, "repo");
    as("clone", "-q", "--shared", "--no-checkout", checkout, repo);
    as("-C", repo, "fetch", "-q", "origin", "refs/remotes/origin/main");
    as("-C", repo, "checkout", "-q", "-B", "main", "FETCH_HEAD");
    return { s, upstream, checkout, repo, env };
  };

  it("accepts a commit another local checkout only fetched, when that checkout's remote still has it (fleet #767)", () => {
    const { s, env } = throughCheckout();
    s.removed({}, env);
  });

  it("does not accept what another checkout remembers once its remote no longer has it, or can't be asked", () => {
    const gone = throughCheckout();
    sh(gone.upstream, "reset", "-q", "--hard", "HEAD~1");
    gone.s.kept(/repo: refs\/heads\/main.*not in the source repo/, {}, gone.env);

    const { s, upstream, env } = throughCheckout();
    renameSync(upstream, `${upstream}-away`);
    s.kept(/repo: refs\/heads\/main.*not in the source repo.*remote origin\/origin could not be read/, {}, env);
  });

  it("accepts a commit a live remote holds, also from a shallow clone behind that remote", () => {
    const s = setup();
    const upstream = makeRepo(join(s.home, "upstream"));
    s.commit(upstream, "one");
    const url = "https://git.example.test/up.git";
    const env = upstreamEnv(upstream, url);
    execFileSync("git", ["clone", "-q", "--depth", "1", url, join(s.path, "up")], { env: { ...process.env, ...env }, stdio: "pipe" });
    s.commit(upstream, "two");
    s.removed(undefined, env);
  });

  it("keeps the folder when the remote cannot be read, without printing its address", () => {
    const s = setup();
    const upstream = makeRepo(join(s.home, "upstream"));
    s.commit(upstream, "one");
    s.clone("up", upstream);
    renameSync(upstream, `${upstream}-gone`);
    s.kept(/remote origin could not be read/);
    expect(JSON.stringify(s.run())).not.toContain(upstream);
  });

  it("removes a clean nested checkout, and keeps a dirty one", () => {
    const s = setup();
    const outer = s.clone();
    const inner = join(outer, "vendor/inner");
    sh(s.home, "clone", "-q", s.source, inner);
    writeFileSync(join(inner, "probe"), "x");
    s.kept(/repo\/vendor\/inner: untracked/);
    rmSync(join(inner, "probe"));
    s.removed();
  });

  it("keeps a bare repo with its own commits", () => {
    const s = setup();
    const repo = join(s.home, "elsewhere");
    sh(s.home, "clone", "-q", s.source, repo);
    s.commit(repo);
    sh(s.home, "clone", "-q", "--bare", repo, join(s.path, "bare.git"));
    rmSync(repo, { recursive: true });
    s.kept(/bare\.git: refs\/heads\/main/);
  });

  describe("worktrees with a .git file", () => {
    const worktree = () => {
      const s = setup();
      return { ...s, tree: join(s.path, "tree") };
    };

    it("removes a clean one and leaves its branch in the source repo", () => {
      const s = worktree();
      sh(s.source, "worktree", "add", "-q", "-b", "side", s.tree);
      const sha = s.commit(s.tree);
      s.removed();
      expect(sh(s.source, "rev-parse", "side").trim()).toBe(sha);
    });

    it("keeps a detached commit only that worktree's HEAD holds", () => {
      const s = worktree();
      sh(s.source, "worktree", "add", "-q", "--detach", s.tree);
      s.commit(s.tree);
      s.kept(/tree: HEAD/);
    });

    it("keeps a dirty one", () => {
      const s = worktree();
      sh(s.source, "worktree", "add", "-q", s.tree);
      writeFileSync(join(s.tree, "x"), "x");
      s.kept(/tree: untracked/);
    });

    it("keeps one whose .git file points nowhere", () => {
      const s = worktree();
      mkdirSync(s.tree);
      writeFileSync(join(s.tree, ".git"), "gitdir: /nonexistent/x\n");
      s.kept(/tree: git could not read/);
    });

    it("keeps a repo that an outside worktree still uses", () => {
      const s = worktree();
      sh(s.clone(), "worktree", "add", "-q", join(s.home, "outside"));
      s.kept(/repo: outside worktree .* still uses it/);
    });
  });

  it("keeps broken git metadata instead of asking an outer repo", () => {
    const s = setup();
    mkdirSync(join(s.clone(), "sub/.git"), { recursive: true });
    s.kept(/repo\/sub: git could not read/);
  });

  it("keeps another version control system's metadata", () => {
    const s = setup();
    mkdirSync(join(s.path, "j/.jj"), { recursive: true });
    s.kept(/\.jj/);
  });

  it.each([
    [".pi/agent/sessions/--x--/a.jsonl", "{}"],
    [".codex/sessions/2026/rollout", "{}"],
    ["logs/my-transcript.jsonl", "{}"],
    ["run/pi.jsonl", `{"type":"session","version":3,"id":"x"}\n`],
    ["run/claude.jsonl", `{"parentUuid":null,"sessionId":"x"}\n`],
    [".local/share/opencode/opencode.db", "x"],
    [".cursor/chats/a/b/store.db", "x"],
    [".cursor/projects/p/agent-transcripts/a/a.txt", "x"],
    [".gemini/antigravity-cli/conversations/a.pb", "x"],
    ["run/old.jsonl.zst", "x"],
    ["run/pi.jsonl.before-restart", `{"type":"session","version":3,"id":"x"}\n`],
    ["run/codex.jsonl", `{"timestamp":"2026-01-01T00:00:00Z","type":"session_meta","payload":{}}\n`],
  ])("keeps a transcript at %s", (file, text) => {
    const s = setup();
    mkdirSync(dirname(join(s.path, file)), { recursive: true });
    writeFileSync(join(s.path, file), text);
    s.kept(/agent transcript/);
  });

  it("keeps a transcript that an ignore rule hides inside a clean clone", () => {
    const s = setup();
    const repo = s.clone();
    writeFileSync(join(repo, ".git/info/exclude"), "out/\n");
    mkdirSync(join(repo, "out"));
    writeFileSync(join(repo, "out/run.jsonl"), `{"type":"session","version":3,"id":"x"}\n`);
    s.kept(/agent transcript/);
  });

  it("removes a clean clone that tracks files named like transcripts, and keeps an untracked one beside them", () => {
    const s = setup();
    mkdirSync(join(s.source, "test/sessions"), { recursive: true });
    s.commit(s.source, "test/sessions/a.jsonl");
    const repo = s.clone();
    writeFileSync(join(repo, "test/sessions/b.jsonl"), "{}");
    s.kept(/agent transcript at repo\/test\/sessions\/b\.jsonl$/);
    rmSync(join(repo, "test/sessions/b.jsonl"));
    s.removed();
  });

  describe("agent sessions, when the caller has them copied", () => {
    const copy = { sessions: "copy" };
    const SESSION = `{"type":"session","version":3,"id":"x"}\n`;
    const put = (dir: string, file: string, text = SESSION) => { mkdirSync(dirname(join(dir, file)), { recursive: true }); writeFileSync(join(dir, file), text); };
    const store = (s: ReturnType<typeof setup>) => join(s.home, ".local/state/transcript-rescue/scratch-proj-worker-1a2b3c4d");
    const files = (dir: string): string[] => existsSync(dir) ? readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1)).sort() : [];

    /** A backup that began a moment from now, so it has every copy made so far. */
    const backedUp = (s: ReturnType<typeof setup>, at = Date.now() + 60_000) => put(dirname(store(s)), ".offsite-since", `${new Date(at).toISOString()}\n`);

    it("lets the folder go only after a backup that began later than the last copy", () => {
      const s = setup();
      put(s.path, "run/a.jsonl");
      const waits = /^1 agent session file copied to .*scratch-proj-worker-1a2b3c4d; the folder goes once a backup/;
      s.kept(waits, copy);
      backedUp(s, Date.now() - 60_000);
      s.kept(waits, copy);
      put(dirname(store(s)), ".offsite-since", "soon");
      s.kept(waits, copy);
      backedUp(s);
      s.removed(copy);
      expect(files(store(s))).toEqual(["run/a.jsonl"]);
    });

    it("copies sessions into the home folder from a scratch place away from it, and reads the backup time there", () => {
      const s = setup();
      const root = join(s.home, "disk/scratch/muster");
      const path = join(root, "proj/worker-1a2b3c4d");
      const away = { ...copy, path, root, home: s.home };
      remember(s.home, root);
      put(path, "run/a.jsonl");
      expect(s.ask("prove", away)).toMatchObject({ result: "kept", why: expect.stringMatching(/the folder goes once a backup/) });
      expect(files(store(s))).toEqual(["run/a.jsonl"]);
      expect(existsSync(join(s.home, "disk/.local"))).toBe(false);
      backedUp(s);
      expect(s.ask("prove", away)).toMatchObject({ result: "proved", sessions: { count: 1, dir: store(s) } });
    });

    it("copies every kind out, also from inside a checkout, and then lets the folder go", () => {
      const s = setup();
      const repo = s.clone();
      writeFileSync(join(repo, ".git/info/exclude"), "out/\n.brain/runs/\n");
      put(s.path, ".pi/agent/sessions/--x--/a.jsonl", "{}");
      put(s.path, ".local/share/opencode/opencode.db", "db");
      put(s.path, "run/old.jsonl.zst", "z");
      put(repo, "new.jsonl");
      put(repo, "out/run.jsonl");
      put(repo, ".brain/runs/r.jsonl");
      put(s.path, "plain.txt", "not a session");
      utimesSync(join(s.path, "run/old.jsonl.zst"), 1000, 1000);
      backedUp(s);
      expect(s.ask("prove", copy)).toMatchObject({ result: "proved", sessions: { count: 6, dir: store(s) } });
      s.removed(copy);
      expect(files(store(s))).toEqual([".local/share/opencode/opencode.db", ".pi/agent/sessions/--x--/a.jsonl", "repo/.brain/runs/r.jsonl", "repo/new.jsonl", "repo/out/run.jsonl", "run/old.jsonl.zst"]);
      expect(readFileSync(join(store(s), "repo/new.jsonl"), "utf8")).toBe(SESSION);
      expect(statSync(join(store(s), "run/old.jsonl.zst")).mtimeMs).toBe(1_000_000);
      expect(statSync(join(store(s), "run/old.jsonl.zst")).mode & 0o777).toBe(0o600);
    });

    it("only counts them in a dry run", () => {
      const s = setup();
      put(s.path, "run/a.jsonl");
      expect(s.ask("prove", { sessions: "count" })).toMatchObject({ result: "proved", sessions: { count: 1, dir: store(s) } });
      expect(existsSync(join(s.home, ".local"))).toBe(false);
    });

    it("copies nothing while something else keeps the folder", () => {
      const s = setup();
      const repo = s.clone();
      put(s.path, "run/a.jsonl");
      put(repo, "unsaved.ts", "x");
      s.kept(/^repo: untracked unsaved\.ts$/, copy);
      rmSync(join(repo, "unsaved.ts"));
      s.commit(repo);
      s.kept(/not in the source repo or on a remote/, copy);
      hold(s.home, { neverLook: ["private-lists"] });
      mkdirSync(join(s.path, "private-lists"));
      s.kept(/private-lists is held/, copy);
      expect(existsSync(join(s.home, ".local"))).toBe(false);
    });

    it("does not copy again what an earlier try copied, and never overwrites an older state", () => {
      const s = setup();
      put(s.path, "run/a.jsonl");
      backedUp(s);
      s.ask("prove", copy);
      const inode = statSync(join(store(s), "run/a.jsonl")).ino;
      s.ask("prove", copy);
      expect(files(store(s))).toEqual(["run/a.jsonl"]);
      expect(statSync(join(store(s), "run/a.jsonl")).ino).toBe(inode);
      put(s.path, "run/a.jsonl", `${SESSION}more\n`);
      s.removed(copy);
      expect(files(store(s))).toEqual(["run/a.jsonl", expect.stringMatching(/^run\/a\.jsonl\.[0-9a-f]{16}$/)]);
      expect(files(store(s)).map((file) => readFileSync(join(store(s), file), "utf8"))).toEqual([SESSION, `${SESSION}more\n`]);
    });

    it("keeps the folder when a copy cannot be written, or the session is not a plain file", () => {
      const s = setup();
      put(s.path, "run/a.jsonl");
      put(s.home, ".local/state/transcript-rescue", "in the way");
      s.kept(/./, copy);
      const pipe = setup();
      mkdirSync(join(pipe.path, ".codex/sessions"), { recursive: true });
      execFileSync("mkfifo", [join(pipe.path, ".codex/sessions/live")]);
      pipe.kept(/agent transcript at \.codex\/sessions\/live/, copy);
    });

    it("needs no copy of a tracked one in a clean checkout, and still sees an edit to it", () => {
      const s = setup();
      put(s.source, "test/sessions/a.jsonl");
      sh(s.source, "add", "-A");
      sh(s.source, "commit", "-q", "-m", "fixture");
      const repo = s.clone();
      put(repo, "test/sessions/a.jsonl", `${SESSION}edited\n`);
      s.kept(/uncommitted changes to test\/sessions\/a\.jsonl/, copy);
      put(repo, "test/sessions/a.jsonl");
      s.removed(copy);
      expect(existsSync(join(s.home, ".local"))).toBe(false);
    });

    it("copies a tracked one when a filter stores something else than its bytes", () => {
      const s = setup();
      put(s.source, ".gitattributes", "*.jsonl filter=pointer\n");
      put(s.source, "run/a.jsonl", "pointer\n");
      sh(s.source, "add", "-A");
      sh(s.source, "commit", "-q", "-m", "stored elsewhere");
      backedUp(s);
      const repo = s.clone();
      sh(repo, "config", "filter.pointer.clean", "echo pointer");
      put(repo, "run/a.jsonl");
      sh(repo, "add", "run/a.jsonl");
      expect(sh(repo, "status", "--porcelain")).toBe("");
      s.removed(copy);
      expect(readFileSync(join(store(s), "repo/run/a.jsonl"), "utf8")).toBe(SESSION);
    });

    it("never writes the copies into the folder that goes, or into a held one", () => {
      const back = setup();
      put(back.path, "run/a.jsonl");
      mkdirSync(join(back.path, "in"));
      mkdirSync(join(back.home, ".local/state"), { recursive: true });
      symlinkSync(join(back.path, "in"), join(back.home, ".local/state/transcript-rescue"));
      back.kept(/cannot copy its agent sessions/, copy);
      expect(files(join(back.path, "in"))).toEqual([]);

      const held = setup();
      put(held.path, "run/a.jsonl");
      hold(held.home, { neverLook: ["transcript-rescue"] });
      held.kept(/cannot copy its agent sessions/, copy);
      hold(held.home, { neverLook: [store(held)] });
      held.kept(/cannot copy its agent sessions/, copy);
      expect(existsSync(join(held.home, ".local"))).toBe(false);
    });

    it("finishes after a run that was killed in the middle of a copy", () => {
      const s = setup();
      put(s.path, "run/a.jsonl");
      put(store(s), "run/a.jsonl.part", "half");
      backedUp(s);
      s.removed(copy);
      expect(files(store(s))).toEqual(["run/a.jsonl"]);
    });
  });

  it("keeps an ignored record under .brain, but not other ignored files", () => {
    const s = setup();
    const repo = s.clone();
    mkdirSync(join(repo, "out"));
    writeFileSync(join(repo, "out/x"), "x");
    mkdirSync(join(repo, "sub/.brain/data"), { recursive: true });
    writeFileSync(join(repo, "sub/.brain/data/retro.md"), "x");
    writeFileSync(join(repo, ".git/info/exclude"), "out/\ndata/\n");
    s.kept(/repo: ignored records in \.brain: sub\/\.brain\/data\/retro\.md/);
    rmSync(join(repo, "sub"), { recursive: true });
    s.removed();
  });

  it.each(["objects", "objects and refs"])("proves a checkout whose %s are links", (which) => {
    const s = setup();
    const repo = s.clone();
    s.commit(repo);
    for (const name of which.split(" and ")) {
      renameSync(join(repo, ".git", name), join(s.home, name));
      symlinkSync(join(s.home, name), join(repo, ".git", name));
    }
    s.kept(/repo: refs\/heads\/main.*not in the source repo/);
    sh(repo, "reset", "-q", "--hard", "HEAD~1");
    s.removed();
  });

  it.each([["another row's scratch", ".cache/muster-scratch/proj/judge-00000000/copies/review"], ["another project's scratch", ".cache/muster-scratch/other/judge-00000000/review"], ["another row's clone", "other-clone"]])(
    "is kept while %s borrows its git objects", (_, at) => {
      const s = setup();
      const lender = s.clone();
      const borrower = join(s.home, at);
      mkdirSync(dirname(borrower), { recursive: true });
      sh(s.home, "clone", "-q", "--shared", lender, borrower);
      s.kept(/borrows git objects from it/);
      rmSync(borrower, { recursive: true });
      s.removed();
    });

  it("works in a root away from home: finds the held list in home, and borrowers in both roots", () => {
    const s = setup();
    const root = join(s.home, "disk/scratch/muster");
    const path = join(root, "proj/worker-1a2b3c4d");
    const away = { path, root, home: s.home };
    remember(s.home, root);
    mkdirSync(path, { recursive: true });
    const repo = join(path, "repo");
    sh(s.home, "clone", "-q", s.source, repo);
    const borrower = join(s.root, "other/judge-00000000/review");
    mkdirSync(dirname(borrower), { recursive: true });
    sh(s.home, "clone", "-q", "--shared", repo, borrower);
    expect(s.ask("prove", away)).toMatchObject({ result: "kept", why: expect.stringMatching(/borrows git objects from it/) });
    // And the other way round: a folder in the home root that one in the other root borrows from.
    const lender = s.clone("lender");
    rmSync(borrower, { recursive: true });
    const far = join(root, "proj/judge-00000000/review");
    mkdirSync(dirname(far), { recursive: true });
    sh(s.home, "clone", "-q", "--shared", lender, far);
    s.kept(/borrows git objects from it/, { home: s.home });
    // A desk on older code names neither its home nor another place.
    s.kept(/borrows git objects from it/);

    hold(s.home, { neverLook: ["repo"] });
    expect(s.ask("prove", away)).toMatchObject({ result: "kept", why: expect.stringMatching(/^repo is held/) });
    hold(s.home, {});
    expect(s.ask("prove", away)).toMatchObject({ result: "proved" });
    renameSync(path, removingPath(path));
    expect(s.ask("remove", away)).toMatchObject({ result: "removed" });
    expect(existsSync(root)).toBe(true);
  });

  it("keeps the folder when a remembered place is not there, or the list of places cannot be read, also for an older Pi", () => {
    const s = setup();
    remember(s.home, join(s.home, "disk/unmounted"));
    s.kept(/disk\/unmounted is not there, and a checkout in it may borrow/);
    remember(s.home, "relative");
    s.kept(/^the places with scratch folders are unknown/);
    mkdirSync(join(s.home, "disk/empty"), { recursive: true });
    remember(s.home, join(s.home, "disk/empty"));
    s.removed();
  });

  describe("the brake for a stalled disk", () => {
    const brakes = (home: string, brake: unknown) => {
      mkdirSync(join(home, ".config/muster"), { recursive: true });
      writeFileSync(join(home, ".config/muster/scratch.json"), JSON.stringify({ root: join(home, "scratch"), brake }));
    };

    it("waits when a small file takes too long, says so, and deletes everything but what links point to", () => {
      const s = setup();
      s.clone();
      const locked = join(s.path, "deep/locked");
      mkdirSync(locked, { recursive: true });
      writeFileSync(join(locked, "file"), "x");
      writeFileSync(Buffer.concat([Buffer.from(join(s.path, "deep")), Buffer.from([0x2f, 0xff, 0x61])]), "a name that is not text");
      chmodSync(locked, 0o500);
      symlinkSync(s.source, join(s.path, "link"));
      // Every probe takes longer than -1 ms.
      brakes(s.home, { everyMs: 0, slowMs: -1, pauseMs: 2 });
      const started = Date.now();
      const verdict = s.removed({ home: s.home });
      expect(readdirSync(dirname(s.path))).toEqual([]);
      if (verdict.result !== "removed" || !verdict.deleted) throw new Error("no times");
      expect(Date.parse(verdict.deleted.from)).toBeGreaterThanOrEqual(started);
      expect(verdict.deleted.pausedMs).toBeGreaterThan(20);
      expect(Date.parse(verdict.deleted.to) - Date.parse(verdict.deleted.from)).toBeGreaterThanOrEqual(verdict.deleted.pausedMs);
    });

    it("is off without the setting, and a wrong setting gets the standard brake instead of stopping the clean-up", () => {
      const s = setup();
      const standard = { everyMs: 2_000, slowMs: 2_000, pauseMs: 20_000 };
      expect(scratchBrake(s.home)).toBeNull();
      brakes(s.home, undefined);
      expect(scratchBrake(s.home)).toBeNull();
      for (const wrong of [null, {}, { ...standard, slowMs: "2 s" }]) {
        brakes(s.home, wrong);
        expect(scratchBrake(s.home)).toEqual(standard);
      }
      expect(s.removed({ home: s.home })).toMatchObject({ deleted: { pausedMs: 0 } });
    });
  });

  it("answers a Pi on older code, which names no clones", () => {
    const s = setup();
    s.clone();
    s.removed({ clones: undefined });
  });

  it("is removed when its own checkouts borrow from each other", () => {
    const s = setup();
    sh(s.home, "clone", "-q", "--shared", s.clone("one"), join(s.path, "two"));
    s.removed();
  });

  it("does not count a worktree's commit as safe in the row's own clone, which goes next", () => {
    const s = setup();
    const clone = join(s.home, "worker-clone");
    sh(s.home, "clone", "-q", s.source, clone);
    const tree = join(s.path, "tree");
    sh(clone, "worktree", "add", "-q", "--detach", tree);
    sh(clone, "tag", "judge", s.commit(tree));
    s.kept(/HEAD.*not in the source repo or on a remote/, { temporary: [...s.request.temporary, clone] });
    s.removed();
  });

  describe("a shared clone whose lender is gone", () => {
    const orphan = (lend: (s: ReturnType<typeof setup>, lender: string) => void = () => {}, use: (s: ReturnType<typeof setup>, repo: string) => void = () => {}) => {
      const s = setup();
      const lender = join(s.home, "worker-clone");
      sh(s.home, "clone", "-q", s.source, lender);
      lend(s, lender);
      const repo = join(s.path, "repo");
      sh(s.home, "clone", "-q", "--shared", lender, repo);
      use(s, repo);
      rmSync(lender, { recursive: true });
      return { ...s, repo };
    };

    it("is removed when it is clean and the source repo has its commits", () => {
      const s = orphan();
      expect(spawnSync("git", ["-C", s.repo, "status"]).status).not.toBe(0);
      s.removed();
    });

    it("is kept when it has unsaved work, a commit of its own, or a commit only the lender had", () => {
      orphan(undefined, (_, repo) => writeFileSync(join(repo, "unsaved"), "x")).kept(/repo: untracked unsaved/);
      orphan(undefined, (s, repo) => { s.commit(repo); }).kept(/refs\/heads\/main.*not in the source repo/);
      orphan((s, lender) => { s.commit(lender); }).kept(/git could not read it/);
    });

    it("is kept when the source repo has the commit's files but no branch holds it", () => {
      const s = orphan((one, lender) => {
        const sha = one.commit(lender);
        sh(one.source, "fetch", "-q", lender, sha);
        rmSync(join(one.source, ".git/FETCH_HEAD"), { force: true });
      });
      s.kept(/refs\/heads\/main.*not in the source repo/);
    });
  });

  describe("a local repo as the remote", () => {
    const peer = (at: string) => {
      const s = setup();
      const dir = join(s.home, at);
      mkdirSync(dirname(dir), { recursive: true });
      sh(s.home, "clone", "-q", s.source, dir);
      const repo = s.clone("repo", dir);
      sh(repo, "checkout", "-q", "-b", "judge");
      s.commit(repo);
      return { ...s, dir, repo };
    };

    it("counts once the commit is on a branch there", () => {
      const s = peer("peer");
      sh(s.repo, "push", "-q", "origin", "judge");
      s.removed();
    });

    it("does not count when that repo only remembers the commit", () => {
      const s = peer("peer");
      sh(s.dir, "fetch", "-q", s.repo, "judge:refs/remotes/judge/judge");
      s.kept(/refs\/heads\/judge.*not in the source repo/);
    });

    it.each(["tmp/peer", ".cache/peer"])("does not count at %s, which gets cleaned out", (at) => {
      const s = peer(at);
      sh(s.repo, "push", "-q", "origin", "judge");
      s.kept(/refs\/heads\/judge.*remote origin is in a temporary folder/);
    });
  });

  const canMount = spawnSync("unshare", ["-rm", "true"]).status === 0;
  it.skipIf(!canMount)("keeps a folder with a bind mount from the same filesystem inside, and leaves the mounted files", () => {
    const s = setup();
    const outside = join(s.home, "precious folder");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep"), "x");
    mkdirSync(join(s.path, "m n"));
    const inNamespace = (action: string, at: string) => decodeScratchVerdict(execFileSync("unshare", ["-rm", "sh", "-c", 'mount --bind "$1" "$2" && exec node "$3"', "sh", outside, join(at, "m n"), SCRIPT],
      { cwd: "/", encoding: "utf8", input: JSON.stringify({ action, ...s.request }) }));
    expect(inNamespace("prove", s.path)).toEqual({ result: "kept", why: "m n is a mount" });
    renameSync(s.path, removingPath(s.path));
    expect(inNamespace("remove", removingPath(s.path))).toEqual({ result: "kept", why: "m n is a mount" });
    expect(existsSync(join(outside, "keep"))).toBe(true);
  });

  it("finishes a removal that died inside .git, without a new proof", () => {
    const s = setup();
    const repo = s.clone();
    rmSync(join(repo, ".git/HEAD"));
    renameSync(s.path, removingPath(s.path));
    expect(s.ask("remove")).toMatchObject({ result: "removed" });
    expect(existsSync(removingPath(s.path))).toBe(false);
    expect(s.ask("remove")).toEqual({ result: "absent" });
  });

  it("never removes a folder that was not renamed first, or a link in its place", () => {
    const s = setup();
    expect(s.ask("remove")).toEqual({ result: "absent" });
    expect(existsSync(s.path)).toBe(true);
    symlinkSync(s.source, removingPath(s.path));
    expect(s.ask("remove")).toMatchObject({ result: "kept", why: expect.stringMatching(/not a plain directory/) });
    expect(existsSync(join(s.source, "README.md"))).toBe(true);
  });

  it("clears proof folders a killed run left, and leaves a running one's alone", () => {
    const s = setup();
    for (const name of [".proof-old", ".proof-new"]) mkdirSync(join(s.root, name, "r-1"), { recursive: true });
    utimesSync(join(s.root, ".proof-old"), 1, 1);
    s.removed();
    expect(existsSync(join(s.root, ".proof-old"))).toBe(false);
    expect(existsSync(join(s.root, ".proof-new"))).toBe(true);
  });

  it("removes a link without touching what it points at", () => {
    const s = setup();
    const other = join(s.home, "other");
    mkdirSync(other);
    writeFileSync(join(other, "keep"), "x");
    symlinkSync(other, join(s.path, "link"));
    s.removed();
    expect(existsSync(join(other, "keep"))).toBe(true);
  });

  it.each(["folder", "project", "root"])("refuses a %s that is a link", (which) => {
    const s = setup();
    const at = which === "folder" ? s.path : which === "project" ? join(s.root, "proj") : s.root;
    const real = join(s.home, "elsewhere");
    renameSync(at, real);
    symlinkSync(real, at);
    s.kept(/not a plain directory/);
  });

  it("refuses any path that is not this row's own folder", () => {
    const s = setup();
    for (const extra of [{ path: s.source }, { path: s.root }, { path: join(s.root, "proj") }, { path: `${s.root}/proj/../proj/worker-1a2b3c4d` },
      { path: join(s.path, "deeper") }, { name: "other" }, { slug: "other" }, { name: "work" }, { path: join(s.root, "proj/worker-two-1a2b3c4d") }, { path: `${s.path}.removing` }]) s.kept(/not this row's scratch path/, extra);
    expect(existsSync(s.source)).toBe(true);
  });

  it("keeps the folder while a process still runs inside", async () => {
    const s = setup();
    const child = spawn("sleep", ["60"], { cwd: s.path });
    try {
      await new Promise((resolve) => child.once("spawn", resolve));
      s.kept(/^process \d+ still uses it/);
    } finally {
      child.kill();
    }
  });

  it.each([
    ["has a file open", (file: string) => ["tail", ["-f", file]] as const],
    ["names it on its command line", (file: string) => ["sh", ["-c", "read -r x", "sh", file]] as const],
  ])("keeps the folder while a process elsewhere %s", async (_, command) => {
    const s = setup();
    const file = join(s.path, "log");
    writeFileSync(file, "x");
    const child = spawn(...(command(file) as unknown as [string, string[]]), { cwd: "/", stdio: ["pipe", "ignore", "ignore"] });
    try {
      await new Promise((resolve) => child.once("spawn", resolve));
      s.kept(/^process \d+ still uses it/);
    } finally {
      child.kill();
    }
  });

  it("ignores a process that names a longer path", async () => {
    const s = setup();
    const child = spawn("sh", ["-c", "read -r x", "sh", `${s.path}-other/log`], { cwd: "/", stdio: ["pipe", "ignore", "ignore"] });
    try {
      await new Promise((resolve) => child.once("spawn", resolve));
      s.removed();
    } finally {
      child.kill();
    }
  });
});
