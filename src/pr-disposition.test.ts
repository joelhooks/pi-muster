import { utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { queuePath, readDesk } from "./desk.ts";
import { FINISHED_WORKER_IDLE_MS, agentClose, agentLaunchForeground, laneOpen, packetLand, packetReport, packetVerify, projectOpen, projectStatus } from "./ops.ts";
import { githubRepo, packetLandingProof, planCloseout, type OpenPull, type SuccessorFact } from "./pr-disposition.ts";
import type { Packet } from "./domain.ts";
import { ProcError } from "./errors.ts";
import { load } from "./store.ts";
import { forkHarness, harness, makeRepo, runWith, sh } from "./test-support.ts";

const pull: OpenPull = { number: 77, url: "https://github.com/owner/repo/pull/77", headSha: "a".repeat(40), base: "main" };
const none = { successor: null, proofs: new Map<number, string>() };
const successor = (over: Partial<SuccessorFact> = {}): SuccessorFact => ({ number: 78, state: "open", merged: false, url: "https://github.com/owner/repo/pull/78", ...over });

describe("planCloseout", () => {
  it("does nothing without an open PR, whatever the disposition", () => {
    expect(planCloseout("owner/repo", "worker/w", [], { prDisposition: "closed-superseded" }, none)).toEqual({ kind: "none" });
  });

  it("defaults an open PR to open-needs-triage: kept open, sent to the desk", () => {
    const plan = planCloseout("owner/repo", "worker/w", [pull], {}, none);
    expect(plan).toMatchObject({ kind: "act", disposition: "open-needs-triage", close: false, desk: true });
  });

  it("refuses merged while the PR is open", () => {
    const plan = planCloseout("owner/repo", "worker/w", [pull], { prDisposition: "merged" }, none);
    expect(plan.kind).toBe("refuse");
    expect(plan.kind === "refuse" && plan.message).toMatch(/#77 on worker\/w is still open.*Nothing was closed/);
  });

  it("closes as superseded only with a live or merged successor that is not itself", () => {
    expect(planCloseout("owner/repo", "worker/w", [pull], { prDisposition: "closed-superseded", successorPr: 78 }, { ...none, successor: successor() }))
      .toMatchObject({ kind: "act", close: true, desk: false });
    expect(planCloseout("owner/repo", "worker/w", [pull], { prDisposition: "closed-superseded", successorPr: 78 }, { ...none, successor: successor({ state: "closed", merged: true }) }))
      .toMatchObject({ kind: "act", close: true });
    expect(planCloseout("owner/repo", "worker/w", [pull], { prDisposition: "closed-superseded", successorPr: 78 }, none).kind).toBe("refuse");
    expect(planCloseout("owner/repo", "worker/w", [pull], { prDisposition: "closed-superseded", successorPr: 78 }, { ...none, successor: successor({ state: "closed" }) }).kind).toBe("refuse");
    expect(planCloseout("owner/repo", "worker/w", [pull], { prDisposition: "closed-superseded", successorPr: 77 }, { ...none, successor: successor({ number: 77 }) }).kind).toBe("refuse");
  });

  it("closes as superseded without a successor only when every open head is proven landed", () => {
    const refused = planCloseout("owner/repo", "worker/w", [pull], { prDisposition: "closed-superseded" }, none);
    expect(refused.kind === "refuse" && refused.message).toMatch(/may hold unmerged work.*transferred-to-desk/);
    expect(planCloseout("owner/repo", "worker/w", [pull], { prDisposition: "closed-superseded" }, { successor: null, proofs: new Map([[77, "head is on main"]]) }))
      .toMatchObject({ kind: "act", close: true });
  });

  it("keeps transferred and retained PRs open; only transferred goes to the desk", () => {
    expect(planCloseout("owner/repo", "worker/w", [pull], { prDisposition: "transferred-to-desk" }, none)).toMatchObject({ close: false, desk: true });
    expect(planCloseout("owner/repo", "worker/w", [pull], { prDisposition: "retained-design-artifact" }, none)).toMatchObject({ close: false, desk: false });
  });

  it("reads GitHub repos from every origin spelling and nothing else", () => {
    for (const url of ["https://github.com/owner/repo.git", "git@github.com:owner/repo.git", "ssh://git@github.com/owner/repo", "https://github.com/owner/repo\n"]) expect(githubRepo(url)).toBe("owner/repo");
    expect(githubRepo("/srv/code/repo")).toBeNull();
    expect(githubRepo("https://gitlab.com/owner/repo.git")).toBeNull();
  });

  it("proves a landing only from this agent's committed packet at the PR head", () => {
    const packet = { id: pull.headSha, agent: "w", state: "committed", landedAs: "b".repeat(40) } as Packet;
    expect(packetLandingProof([packet], "w", pull.headSha)).toMatch(/^packet aaaaaaaaaaaa landed as bbbbbbbbbbbb$/);
    expect(packetLandingProof([{ ...packet, state: "verified" }], "w", pull.headSha)).toBeNull();
    expect(packetLandingProof([packet], "other", pull.headSha)).toBeNull();
  });
});

let template: ReturnType<typeof harness>;
let templateDir: string;
beforeAll(async () => {
  vi.stubEnv("MUSTER_PROJECT", "");
  vi.stubEnv("MUSTER_FLEET_COMPUTE", "off");
  template = harness();
  templateDir = makeRepo(join(template.root, "repo"));
  await runWith(template, projectOpen({ dir: templateDir, slug: "prs", outcome: "no orphaned PRs", nextAction: "test", reviewTrigger: "weekly", space: "w1", ephemeral: true, cadenceMinutes: null, musterExtension: templateDir, deskExtension: null }));
  await runWith(template, laneOpen(templateDir, { slug: "work", label: "🧾 work", goal: "no orphaned PRs" }));
  await runWith(template, agentLaunchForeground(templateDir, { action: "launch", name: "worker", lane: "work", role: "worker", label: "🧾 worker", clone: true, prompt: "work" }));
});
afterEach(() => vi.unstubAllEnvs());

/** A landed worker whose source has a GitHub origin and one open PR on its branch, with gh and shitrat recorded. */
async function fixture({ ghFails = false, ghGarbage = false, successorState = "open" } = {}) {
  vi.stubEnv("MUSTER_PROJECT", "");
  vi.stubEnv("MUSTER_FLEET_COMPUTE", "off");
  const { h, dir } = forkHarness(template, templateDir);
  const row = (await runWith(h, load(dir))).agents[0]!;
  writeFileSync(join(row.cwd, "work.txt"), "work"); sh(row.cwd, "add", "work.txt"); sh(row.cwd, "commit", "-q", "-m", "work");
  const id = sh(row.cwd, "rev-parse", "HEAD").trim();
  await runWith(h, packetReport({ dir, agent: row.name, owner: h.sessionId, cwd: row.cwd, commit: id, summary: "work", checks: [] }));
  await runWith(h, packetVerify(dir, id));
  sh(dir, "fetch", "-q", row.cwd, id); sh(dir, "merge", "-q", "--ff-only", "FETCH_HEAD");
  await runWith(h, packetLand(dir, { id, outcome: "committed", landedAs: sh(dir, "rev-parse", "HEAD").trim() }));
  const gh: string[] = [];
  const shitrat: string[][] = [];
  const inner = h.proc;
  h.proc = { run: (command, args, options) => {
    // Only GitHub lookups see the GitHub origin; the harvest proof keeps fetching the real local source.
    if (command === "git" && args[0] === "remote" && args[1] === "get-url" && options.env?.GH_PROMPT_DISABLED) return Effect.succeed({ code: 0, stdout: "git@github.com:owner/repo.git\n", stderr: "" });
    if (command === "gh") {
      const path = args.at(-1)!;
      gh.push(path);
      if (ghFails) return Effect.fail(new ProcError({ command: "gh", code: null, stderr: "", message: "spawn gh ENOENT" }));
      const json = (value: unknown) => Effect.succeed({ code: 0, stdout: JSON.stringify(value), stderr: "" });
      if (ghGarbage) return json({ message: "an unexpected shape" });
      if (path.startsWith("repos/owner/repo/pulls?state=open")) {
        return json(path.includes(encodeURIComponent(`owner:${row.clone!.branch}`)) ? [{ number: 77, html_url: pull.url, head: { sha: id }, base: { ref: "main" } }] : []);
      }
      if (path === "repos/owner/repo/pulls/78") return json({ number: 78, html_url: "https://github.com/owner/repo/pull/78", state: successorState, merged_at: null });
      return Effect.succeed({ code: 1, stdout: "", stderr: "HTTP 404: Not Found" });
    }
    if (command === "shitrat") { shitrat.push([...args]); return Effect.succeed({ code: 0, stdout: JSON.stringify({ ok: true }), stderr: "" }); }
    return inner.run(command, args, options);
  } };
  const project = () => runWith(h, load(dir));
  const events = async () => ((await project()).agents.find(agent => agent.name === row.name)!.events ?? []).filter(event => event.type === "pr-disposition").map(event => event.detail);
  const desk = async () => readDesk(queuePath((await project()).slug, h.home));
  return { h, dir, row, id, gh, shitrat, project, events, desk };
}

describe("agent_close never drops an open PR", () => {
  it("the owner pass closes a finished worker, keeps its PR open as open-needs-triage, and tells the desk", async () => {
    const f = await fixture();
    const at = new Date(f.h.now.getTime() - FINISHED_WORKER_IDLE_MS - 60_000); utimesSync(f.row.sessionFile!, at, at);
    const result = await runWith(f.h, projectStatus(f.dir, { act: true }));
    expect([result.board, ...result.notes].join("\n")).toContain("closed finished worker worker");
    expect((await f.project()).agents[0]!.state).toBe("closed");
    expect(await f.events()).toEqual([`#77 open-needs-triage ${pull.url}; left open`]);
    expect((await f.desk()).map(item => item.title)).toContain("PR #77 from closed worker worker needs a disposition");
    expect(f.shitrat).toEqual([]);
  });

  it("refuses merged for an open PR and leaves the row open", async () => {
    const f = await fixture();
    await expect(runWith(f.h, agentClose(f.dir, { name: "worker", prDisposition: "merged" }))).rejects.toThrow(/#77 on worker\/worker is still open/);
    expect((await f.project()).agents[0]!.state).not.toBe("closed");
    expect(await f.events()).toEqual([]);
  });

  it("closes a superseded PR as the bot with a pointer comment, keeps the branch, and records the successor", async () => {
    const f = await fixture();
    const result = await runWith(f.h, agentClose(f.dir, { name: "worker", prDisposition: "closed-superseded", successorPr: 78, prNote: "carried into #78" }));
    expect(result.row.state).toBe("closed");
    expect(f.shitrat.map(args => args[0])).toEqual(["comment", "edit-pr"]);
    expect(f.shitrat[0]!.join(" ")).toMatch(/Superseded by #78 \(open\)[\s\S]*Branch `worker\/worker` is kept/);
    expect(f.shitrat[1]).toEqual(["edit-pr", "--state", "closed", "owner/repo", "77"]);
    expect(f.shitrat.flat().some(arg => /delete/i.test(arg))).toBe(false);
    expect(await f.events()).toEqual([`#77 closed-superseded by #78: carried into #78 ${pull.url}; closed by Muster, branch kept`]);
    expect(result.notes).toContain("PR #77 closed-superseded: closed by Muster, branch kept");
  });

  it("closes as superseded without a successor when the worker's packet at the PR head landed", async () => {
    const f = await fixture();
    const result = await runWith(f.h, agentClose(f.dir, { name: "worker", prDisposition: "closed-superseded" }));
    expect(result.row.state).toBe("closed");
    expect(f.shitrat.map(args => args[0])).toEqual(["comment", "edit-pr"]);
    expect((await f.events())[0]).toMatch(new RegExp(`^#77 closed-superseded \\(packet ${f.id.slice(0, 12)} landed as [0-9a-f]{12}\\)`));
  });

  it("refuses a successor that was closed without merging", async () => {
    const f = await fixture({ successorState: "closed" });
    await expect(runWith(f.h, agentClose(f.dir, { name: "worker", prDisposition: "closed-superseded", successorPr: 78 }))).rejects.toThrow(/closed without merging/);
    expect(f.shitrat).toEqual([]);
  });

  it("records a retained design artifact without touching the PR or the desk", async () => {
    const f = await fixture();
    await runWith(f.h, agentClose(f.dir, { name: "worker", prDisposition: "retained-design-artifact", prNote: "spec PR" }));
    expect(f.shitrat).toEqual([]);
    expect(await f.events()).toEqual([`#77 retained-design-artifact: spec PR ${pull.url}; left open`]);
    expect((await f.desk()).some(item => item.title.includes("#77"))).toBe(false);
  });

  it("closes anyway with a warning when GitHub cannot be read", async () => {
    const f = await fixture({ ghFails: true });
    const result = await runWith(f.h, agentClose(f.dir, { name: "worker" }));
    expect(result.row.state).toBe("closed");
    expect(result.notes.some(note => /⚠ open-PR check for worker\/worker in owner\/repo unavailable/.test(note))).toBe(true);
    expect(await f.events()).toEqual([]);
  });

  it("closes anyway with a warning when GitHub answers with an unexpected shape", async () => {
    const f = await fixture({ ghGarbage: true });
    const result = await runWith(f.h, agentClose(f.dir, { name: "worker" }));
    expect(result.row.state).toBe("closed");
    expect(result.notes.some(note => /⚠ open-PR check for worker\/worker in owner\/repo unavailable \(unexpected pull list shape/.test(note))).toBe(true);
  });
});
