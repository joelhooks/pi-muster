import { randomUUID } from "node:crypto";
import { Effect } from "effect";
import type { ScopeLease } from "./domain.ts";
import type { CloseoutPlan, OpenPull } from "./pr-disposition.ts";

/**
 * Durable coordination client for @rat-king/work-host (WorkApi over Effect RPC NDJSON).
 *
 * Activated only when RATKING_WORK_URL and RATKING_WORK_BEARER are configured.
 * Principle 1 (refuse harm): a real ScopeConflict from WorkHost blocks launch.
 * Principle 2 (fail open on liveness): transport errors warn and never stall launch or close.
 */

const DEFAULT_TIMEOUT_MS = 3_000;
const DEFAULT_SCOPE_TTL_MS = 2 * 60 * 60 * 1_000; // 2 hours (within WorkDomain 60s..4h bounds)

const REPO_PATTERN = /^(?:[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/)?[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/u;
const BRANCH_PATTERN = /^(?!.*\.\.)(?!.*\/\/)[A-Za-z0-9][A-Za-z0-9._/+-]{0,254}$/u;
const GIT_SHA_PATTERN = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;

export interface WorkHostConfig {
  readonly url: string;
  readonly bearer: string;
  readonly timeoutMs: number;
}

export const workHostConfig = (env: NodeJS.ProcessEnv = process.env): WorkHostConfig | null => {
  const url = (env.RATKING_WORK_URL ?? "").trim();
  const bearer = (env.RATKING_WORK_BEARER ?? "").trim();
  if (!url || !bearer) return null;
  const timeoutMs = Number(env.RATKING_WORK_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS;
  return { url, bearer, timeoutMs };
};

export const sanitizeWorkOwner = (raw: string): string => {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9._:@/%+=-]/gu, "-")
    .replace(/^[^A-Za-z0-9]+/u, "")
    .slice(0, 256);
  return cleaned.length > 0 ? cleaned : "muster";
};

export const sanitizeWorkRepo = (raw: string): string | null => {
  const trimmed = raw.trim();
  return REPO_PATTERN.test(trimmed) ? trimmed : null;
};

export const sanitizeWorkBranch = (raw: string): string => {
  const trimmed = raw.trim();
  return BRANCH_PATTERN.test(trimmed) ? trimmed : "main";
};

type RpcExitResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly tag: string; readonly error: unknown };

const extractFailure = (cause: unknown): { tag: string; error: unknown } | null => {
  if (!cause || typeof cause !== "object") return null;
  if (Array.isArray(cause)) {
    for (const reason of cause) {
      const found = extractFailure(reason);
      if (found) return found;
    }
    return null;
  }
  const record = cause as Record<string, unknown>;
  if (Array.isArray(record.reasons)) {
    for (const reason of record.reasons) {
      const found = extractFailure(reason);
      if (found) return found;
    }
  }
  if (record.error && typeof record.error === "object") {
    const err = record.error as Record<string, unknown>;
    if (typeof err._tag === "string") return { tag: err._tag, error: err };
  }
  if (typeof record._tag === "string" && record._tag !== "Fail" && record._tag !== "Die") {
    return { tag: record._tag, error: record };
  }
  if (record.failure) return extractFailure(record.failure);
  return null;
};

export const parseWorkRpcExit = (ndjsonText: string): RpcExitResult => {
  for (const rawLine of ndjsonText.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    const frame = JSON.parse(line) as Record<string, unknown>;
    if (frame._tag === "Exit" && frame.exit && typeof frame.exit === "object") {
      const exit = frame.exit as Record<string, unknown>;
      if (exit._tag === "Success") return { ok: true, value: exit.value };
      if (exit._tag === "Failure") {
        const failure = extractFailure(exit.cause);
        return { ok: false, tag: failure?.tag ?? "WorkRpcFailure", error: failure?.error ?? exit.cause };
      }
    }
    if (frame._tag === "Defect") return { ok: false, tag: "Defect", error: frame.defect };
  }
  return { ok: false, tag: "EmptyRpcResponse", error: ndjsonText };
};

const sendWorkCommand = (
  config: WorkHostConfig,
  tag: string,
  target: string,
  input: Record<string, unknown>,
): Effect.Effect<RpcExitResult, Error> =>
  Effect.tryPromise({
    try: async () => {
      const frame = {
        _tag: "Request",
        id: randomUUID(),
        tag,
        payload: { target, input },
        headers: [],
      };
      const response = await fetch(config.url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${config.bearer}`,
          "content-type": "application/x-ndjson",
        },
        body: `${JSON.stringify(frame)}\n`,
        signal: AbortSignal.timeout(config.timeoutMs),
      });
      const text = await response.text();
      if (!response.ok) return { ok: false as const, tag: `Http${response.status}`, error: text.slice(0, 300) };
      return parseWorkRpcExit(text);
    },
    catch: (error) => (error instanceof Error ? error : new Error(String(error))),
  });

export type ScopeAcquireOutcome =
  | { readonly kind: "skipped" }
  | { readonly kind: "acquired"; readonly lease: ScopeLease }
  | { readonly kind: "conflict"; readonly message: string }
  | { readonly kind: "unavailable"; readonly note: string };

const formatScopeConflict = (repo: string, error: unknown): string => {
  const holders = (error && typeof error === "object" ? (error as { holders?: unknown }).holders : undefined);
  if (!Array.isArray(holders) || holders.length === 0) {
    return `write-scope conflict in ${repo}: another worker holds an overlapping scope lease`;
  }
  const summary = holders
    .map((entry) => {
      const holder = entry as {
        owner?: string;
        branch?: string;
        workerType?: string;
        overlaps?: readonly { held?: string; requested?: string }[];
      };
      const overlapText = Array.isArray(holder.overlaps)
        ? holder.overlaps.map((o) => `${o.requested ?? "?"} overlaps ${o.held ?? "?"}`).join(", ")
        : "overlapping paths";
      return `${holder.owner ?? "unknown"} (${holder.workerType ?? "worker"} on ${holder.branch ?? "?"}: ${overlapText})`;
    })
    .join("; ");
  return `agent_launch refused by WorkHost ScopeLock in ${repo}: ${summary}`;
};

export const acquireWorkScope = (params: {
  readonly repo: string;
  readonly branch: string;
  readonly claimId: string;
  readonly owner: string;
  readonly paths: readonly string[];
  readonly ttlMillis?: number | undefined;
}): Effect.Effect<ScopeAcquireOutcome> =>
  Effect.gen(function* () {
    const config = workHostConfig();
    if (!config || params.paths.length === 0) return { kind: "skipped" } as const;
    const repo = sanitizeWorkRepo(params.repo);
    if (!repo) return { kind: "skipped" } as const;
    const owner = sanitizeWorkOwner(params.owner);
    const branch = sanitizeWorkBranch(params.branch);
    const result = yield* sendWorkCommand(config, "AcquireScope", repo, {
      branch,
      claimId: params.claimId,
      owner,
      paths: [...params.paths],
      ttlMillis: params.ttlMillis ?? DEFAULT_SCOPE_TTL_MS,
      workerType: "pi-pane",
    }).pipe(
      Effect.catch((error) =>
        Effect.succeed({ ok: false as const, tag: "Unreachable", error: error.message }),
      ),
    );
    if (result.ok) {
      const value = result.value as { reply?: { lease?: { epoch?: number; paths?: readonly string[] } } } | null;
      const epoch = value?.reply?.lease?.epoch;
      const paths = value?.reply?.lease?.paths ?? params.paths;
      if (typeof epoch === "number" && epoch >= 1) {
        return {
          kind: "acquired",
          lease: { repo, claimId: params.claimId, epoch, owner, paths: [...paths] },
        } as const;
      }
      return { kind: "unavailable", note: "⚠ work-host AcquireScope returned no lease epoch; continuing without lease" } as const;
    }
    if (result.tag === "ScopeConflict") {
      return { kind: "conflict", message: formatScopeConflict(repo, result.error) } as const;
    }
    return {
      kind: "unavailable",
      note: `⚠ work-host ScopeLock unavailable (${result.tag}); continuing without enforced scope lease`,
    } as const;
  });

export const releaseWorkScope = (lease: ScopeLease | undefined): Effect.Effect<string | null> =>
  Effect.gen(function* () {
    if (!lease) return null;
    const config = workHostConfig();
    if (!config) return null;
    const result = yield* sendWorkCommand(config, "ReleaseScope", lease.repo, {
      claimId: lease.claimId,
      epoch: lease.epoch,
      owner: lease.owner,
    }).pipe(
      Effect.catch((error) =>
        Effect.succeed({ ok: false as const, tag: "Unreachable", error: error.message }),
      ),
    );
    if (result.ok || result.tag === "ScopeLost") return null;
    return `⚠ work-host ScopeLock release failed (${result.tag}) for ${lease.repo} epoch ${lease.epoch}; lease expires at TTL`;
  });

const wireDisposition = (
  plan: Extract<CloseoutPlan, { kind: "act" }>,
  pull: OpenPull,
  deskName: string,
): Record<string, unknown> => {
  switch (plan.disposition) {
    case "closed-superseded":
      return {
        _tag: "closed-superseded",
        successor: plan.successor ? `${plan.repo}#${plan.successor.number}` : pull.headSha,
      };
    case "transferred-to-desk":
      return { _tag: "transferred-to-desk", desk: deskName };
    case "retained-design-artifact":
      return { _tag: "retained-design-artifact", location: pull.url };
    case "merged":
      return { _tag: "merged", mergeSha: pull.headSha };
    case "open-needs-triage":
      return { _tag: "open-needs-triage" };
  }
};

export const mirrorPrDisposition = (params: {
  readonly plan: Extract<CloseoutPlan, { kind: "act" }>;
  readonly pull: OpenPull;
  readonly actor: string;
  readonly deskName: string;
  readonly outcome: string;
}): Effect.Effect<string | null> =>
  Effect.gen(function* () {
    const config = workHostConfig();
    if (!config) return null;
    const repo = sanitizeWorkRepo(params.plan.repo);
    if (!repo || !GIT_SHA_PATTERN.test(params.pull.headSha)) return null;
    const target = `${repo}#${params.pull.number}`;
    const proof = [
      params.plan.proofs.get(params.pull.number),
      params.plan.note,
      params.outcome,
      params.pull.url,
    ]
      .filter((part): part is string => typeof part === "string" && part.length > 0)
      .join(" | ")
      .slice(0, 4096);
    const result = yield* sendWorkCommand(config, "RecordPrDisposition", target, {
      actor: sanitizeWorkOwner(params.actor),
      disposition: wireDisposition(params.plan, params.pull, params.deskName),
      headSha: params.pull.headSha,
      number: params.pull.number,
      proof: proof || params.pull.url,
      repo,
    }).pipe(
      Effect.catch((error) =>
        Effect.succeed({ ok: false as const, tag: "Unreachable", error: error.message }),
      ),
    );
    if (result.ok || result.tag === "PrAlreadyMerged") return null;
    return `⚠ work-host PrDisposition mirror failed (${result.tag}) for ${target}`;
  });
