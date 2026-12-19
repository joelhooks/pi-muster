import { existsSync } from "node:fs";
import { Effect, Schema } from "effect";
import type { AgentRow, Packet, Project } from "./domain.ts";
import { Proc } from "./runtime.ts";

/**
 * drovr, 2026-12-19: agent_close harvested the worker branch and retired the clone, and never looked at GitHub,
 * so 40-odd worker drafts stayed open after their rows closed. Close now names what happens to every open PR on
 * the row's branch, and records it on the row as a `pr-disposition` event. With no disposition given, the PR stays
 * open as `open-needs-triage` and the desk gets an item: never silently dropped, never blocking the close.
 */
export const PR_DISPOSITIONS = ["merged", "closed-superseded", "transferred-to-desk", "retained-design-artifact", "open-needs-triage"] as const;
export type PrDisposition = typeof PR_DISPOSITIONS[number];
export const PR_DISPOSITION_EVENT = "pr-disposition";

export interface PrCloseoutInput {
  readonly prDisposition?: PrDisposition | undefined;
  /** The PR that replaces this one; required for closed-superseded unless every open PR's head already landed. */
  readonly successorPr?: number | undefined;
  readonly prNote?: string | undefined;
}

export interface OpenPull { readonly number: number; readonly url: string; readonly headSha: string; readonly base: string }
export interface SuccessorFact { readonly number: number; readonly state: string; readonly merged: boolean; readonly url: string }

export type CloseoutPlan =
  | { readonly kind: "none" }
  | { readonly kind: "unavailable"; readonly note: string }
  | { readonly kind: "refuse"; readonly message: string }
  | {
    readonly kind: "act"; readonly repo: string; readonly branch: string; readonly disposition: PrDisposition;
    readonly pulls: readonly OpenPull[]; readonly close: boolean; readonly desk: boolean;
    readonly successor: SuccessorFact | null; readonly proofs: ReadonlyMap<number, string>; readonly note: string | null;
  };

const GITHUB = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/;
export const githubRepo = (url: string): string | null => GITHUB.exec(url.trim())?.[1] ?? null;

/** A committed packet whose commit is the PR head proves the head landed; Muster already checked it on the base. */
export const packetLandingProof = (packets: readonly Packet[], agent: string, headSha: string): string | null => {
  const packet = packets.find(p => p.agent === agent && p.id === headSha && p.state === "committed");
  return packet ? `packet ${packet.id.slice(0, 12)} landed${packet.landedAs ? ` as ${packet.landedAs.slice(0, 12)}` : ""}` : null;
};

const label = (pulls: readonly OpenPull[]) => pulls.map(pull => `#${pull.number}`).join(", ");

/** Pure: what closing this row does to its open PRs. */
export const planCloseout = (
  repo: string, branch: string, pulls: readonly OpenPull[], input: PrCloseoutInput,
  facts: { readonly successor: SuccessorFact | null; readonly proofs: ReadonlyMap<number, string> },
): CloseoutPlan => {
  if (!pulls.length) return { kind: "none" };
  const disposition = input.prDisposition ?? "open-needs-triage";
  const act = (close: boolean, desk: boolean): CloseoutPlan => ({
    kind: "act", repo, branch, disposition, pulls, close, desk, successor: facts.successor, proofs: facts.proofs, note: input.prNote?.trim() || null,
  });
  const choices = "closed-superseded (with successorPr, or once its head landed), transferred-to-desk, retained-design-artifact or open-needs-triage";
  switch (disposition) {
    case "merged":
      return { kind: "refuse", message: `agent_close refused: ${label(pulls)} on ${branch} is still open in ${repo}, so it is not merged. Pass prDisposition: ${choices}. Nothing was closed` };
    case "closed-superseded": {
      const successor = facts.successor;
      if (input.successorPr !== undefined) {
        if (!successor) return { kind: "refuse", message: `agent_close refused: successor PR #${input.successorPr} was not found in ${repo}. Pass the replacement PR's number, or use prDisposition: transferred-to-desk. Nothing was closed` };
        if (pulls.some(pull => pull.number === successor.number)) return { kind: "refuse", message: `agent_close refused: #${successor.number} cannot supersede itself. Pass the replacement PR's number. Nothing was closed` };
        if (successor.state !== "open" && !successor.merged) return { kind: "refuse", message: `agent_close refused: successor #${successor.number} was closed without merging, so it carries nothing forward. Pass a live or merged replacement, or use prDisposition: transferred-to-desk. Nothing was closed` };
        return act(true, false);
      }
      const unproven = pulls.filter(pull => !facts.proofs.has(pull.number));
      if (unproven.length) return { kind: "refuse", message: `agent_close refused: ${label(unproven)} on ${branch} may hold unmerged work: no successor PR was named and its head is not proven on ${unproven[0]!.base}. Pass successorPr: <n>, or prDisposition: transferred-to-desk to hand it to the desk. Nothing was closed` };
      return act(true, false);
    }
    case "transferred-to-desk":
    case "open-needs-triage":
      return act(false, true);
    case "retained-design-artifact":
      return act(false, false);
  }
};

/** The row event; pr-lifecycle-reconciler reads `#<n> <disposition>` back from it. */
export const dispositionDetail = (plan: Extract<CloseoutPlan, { kind: "act" }>, pull: OpenPull, outcome: string | null) =>
  [`#${pull.number} ${plan.disposition}`, plan.successor ? ` by #${plan.successor.number}` : "", plan.proofs.get(pull.number) ? ` (${plan.proofs.get(pull.number)})` : "",
    plan.note ? `: ${plan.note}` : "", ` ${pull.url}`, outcome ? `; ${outcome}` : ""].join("");

export const supersededComment = (plan: Extract<CloseoutPlan, { kind: "act" }>, pull: OpenPull, row: string) => [
  plan.successor
    ? `Superseded by #${plan.successor.number} (${plan.successor.merged ? "merged" : "open"}). Muster closed worker \`${row}\`.`
    : `Muster closed worker \`${row}\`; this PR's head already landed: ${plan.proofs.get(pull.number) ?? "proven on the base"}.`,
  ...(plan.note ? ["", plan.note] : []),
  "",
  `Branch \`${plan.branch}\` is kept. Reopen this PR if anything on it is still needed.`,
  "",
  "SR 🐀",
].join("\n");

const Pulls = Schema.Array(Schema.Struct({
  number: Schema.Number, html_url: Schema.String,
  head: Schema.Struct({ sha: Schema.String }), base: Schema.Struct({ ref: Schema.String }),
}));
const decodeWith = <A>(decode: (raw: unknown) => A, what: string) => (raw: unknown) =>
  Effect.try({ try: () => decode(raw), catch: () => new Error(`unexpected ${what} shape from gh api`) });
const decodePulls = decodeWith(Schema.decodeUnknownSync(Pulls), "pull list");
const Pull = Schema.Struct({ number: Schema.Number, html_url: Schema.String, state: Schema.String, merged_at: Schema.NullOr(Schema.String) });
const decodePull = decodeWith(Schema.decodeUnknownSync(Pull), "pull");
const Compare = Schema.Struct({ ahead_by: Schema.Number });
const decodeCompare = decodeWith(Schema.decodeUnknownSync(Compare), "compare");

const LOOKUP_MS = 15_000;

/**
 * Read the facts and plan. A row whose source has no GitHub origin has nothing to check. A failed lookup is a
 * warning, never a refusal: a close must not wait on GitHub, and the reconciler still sees the PR.
 */
export const prCloseoutPlan = (project: Project, row: AgentRow, input: PrCloseoutInput) => Effect.gen(function* () {
  if (!row.clone || row.state === "closed") return { kind: "none" } as CloseoutPlan;
  const proc = yield* Proc;
  const deadline = Date.now() + LOOKUP_MS;
  const run = (command: string, args: readonly string[], cwd: string) => proc.run(command, args, {
    cwd, timeoutMs: Math.max(1, deadline - Date.now()), env: { GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" },
  });
  if (!existsSync(row.clone.source)) return { kind: "unavailable", note: `⚠ open-PR check for ${row.clone.branch} skipped: its source checkout ${row.clone.source} is gone, so its repo is unknown; check its PRs by hand` } as CloseoutPlan;
  const cwd = row.clone.source;
  const origin = yield* run("git", ["remote", "get-url", "origin"], cwd).pipe(Effect.orElseSucceed(() => ({ code: -1, stdout: "", stderr: "" })));
  const repo = origin.code === 0 ? githubRepo(origin.stdout) : null;
  if (!repo) return { kind: "none" } as CloseoutPlan;
  const branch = row.clone.branch;
  const gh = (path: string) => run("gh", ["api", path], cwd).pipe(Effect.flatMap(result => result.code === 0
    ? Effect.try({ try: () => JSON.parse(result.stdout) as unknown, catch: () => new Error(`invalid JSON from gh api ${path}`) })
    : Effect.fail(new Error(`gh api ${path} failed: ${(result.stderr || result.stdout).trim().split("\n").at(-1) ?? result.code}`))));
  const owner = repo.split("/")[0]!;
  return yield* Effect.gen(function* () {
    const pulls = (yield* decodePulls(yield* gh(`repos/${repo}/pulls?state=open&per_page=100&head=${encodeURIComponent(`${owner}:${branch}`)}`)))
      .map(pull => ({ number: pull.number, url: pull.html_url, headSha: pull.head.sha, base: pull.base.ref }));
    if (!pulls.length) return { kind: "none" } as CloseoutPlan;
    let successor: SuccessorFact | null = null;
    if (input.successorPr !== undefined) {
      successor = yield* gh(`repos/${repo}/pulls/${input.successorPr}`).pipe(
        Effect.flatMap(decodePull),
        Effect.map(pull => ({ number: pull.number, state: pull.state, merged: pull.merged_at !== null, url: pull.html_url })),
        Effect.orElseSucceed(() => null),
      );
    }
    const proofs = new Map<number, string>();
    if (input.prDisposition === "closed-superseded" && input.successorPr === undefined) {
      for (const pull of pulls) {
        const packet = packetLandingProof(project.packets, row.name, pull.headSha);
        if (packet) { proofs.set(pull.number, packet); continue; }
        const ahead = yield* gh(`repos/${repo}/compare/${encodeURIComponent(pull.base)}...${pull.headSha}`).pipe(
          Effect.flatMap(decodeCompare), Effect.map(compare => compare.ahead_by), Effect.orElseSucceed(() => null));
        if (ahead === 0) proofs.set(pull.number, `head ${pull.headSha.slice(0, 12)} is on ${pull.base}`);
      }
    }
    return planCloseout(repo, branch, pulls, input, { successor, proofs });
  }).pipe(Effect.catch(error => Effect.succeed({ kind: "unavailable", note: `⚠ open-PR check for ${branch} in ${repo} unavailable (${error.message.slice(0, 200)}); check its PRs by hand or let pr-lifecycle-reconciler flag them` } as CloseoutPlan)));
});

/** Close one PR as the ShitRat bot, keeping the branch: comment first, then edit-pr --state closed. */
export const closeSupersededPull = (plan: Extract<CloseoutPlan, { kind: "act" }>, pull: OpenPull, row: string, cwd: string) => Effect.gen(function* () {
  const proc = yield* Proc;
  const shitrat = (args: readonly string[]) => proc.run("shitrat", args, { cwd, timeoutMs: 30_000 }).pipe(
    Effect.map(result => {
      let ok = result.code === 0;
      try { ok = ok && (JSON.parse(result.stdout) as { ok?: unknown }).ok !== false; } catch { /* plain output: the exit code decides */ }
      return ok ? null : `shitrat ${args[0]} failed: ${(result.stderr || result.stdout).trim().split("\n").at(-1) ?? result.code}`;
    }),
    Effect.catch(error => Effect.succeed(`shitrat ${args[0]} unavailable: ${error.message}`)),
  );
  const commented = yield* shitrat(["comment", "--body", supersededComment(plan, pull, row), plan.repo, String(pull.number)]);
  if (commented) return commented;
  return yield* shitrat(["edit-pr", "--state", "closed", plan.repo, String(pull.number)]);
});
