import { Effect, Schema, SchemaTransformation } from "effect";
import { modelAliases, resolveModel } from "./models.ts";
import { POST_NSID, MENTION_NSID } from "./owner-lexicon.ts";
import { DeskReport } from "./desk-report.ts";

/**
 * Muster's domain values. Every file Muster reads or writes decodes through
 * these schemas, so a hand-edited or foreign `project.json` fails at the
 * boundary instead of deep inside an operation.
 *
 * A row's lifecycle mode is one machine state (see `machines.ts`). Nothing
 * else in a row restates it: no `status` next to `state`, no booleans that
 * shadow a state.
 */

/** Local command telemetry, not an admission contract. Terminal variants cannot look live. */
const JobFacts = {
  id: Schema.String.check(Schema.isPattern(/^[a-f0-9-]{36}$/u)),
  host: Schema.String, repo: Schema.String, cwd: Schema.String, command: Schema.String,
  pid: Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0)),
  startedAt: Schema.String,
  tmpdir: Schema.optionalKey(Schema.String),
  cpuPercent: Schema.Number, rssKB: Schema.Number, peakRssKB: Schema.Number,
  cpuSeconds: Schema.Number, sampledAt: Schema.NullOr(Schema.Number),
};
const TerminalJobFacts = {
  ...JobFacts,
  // Legacy records have no provenance; don't infer it from the CPU value.
  cpuSource: Schema.optionalKey(Schema.Literals(["time", "sampled"])),
  wallMs: Schema.Number, finishedAt: Schema.String,
};
export const HeavyJob = Schema.Union([
  Schema.Struct({ ...JobFacts, state: Schema.Literal("running") }),
  Schema.Struct({ ...TerminalJobFacts, state: Schema.Literal("finished"), exit: Schema.Number }),
  Schema.Struct({ ...TerminalJobFacts, state: Schema.Literal("lost"), exit: Schema.Null, lost: Schema.Literal(true) }),
]);
export type HeavyJob = typeof HeavyJob.Type;
export const decodeHeavyJob = Schema.decodeUnknownSync(HeavyJob);
export const HeavySampleCache = Schema.Struct({
  sampledAt: Schema.Number,
  jobs: Schema.Record(Schema.String, Schema.Struct({ cpuPercent: Schema.Number, rssKB: Schema.Number, peakRssKB: Schema.Number, cpuSeconds: Schema.Number })),
});
export const decodeHeavySampleCache = Schema.decodeUnknownSync(HeavySampleCache);

export const NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;
export const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const SESSION_ID_RE = /^[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?$/;
/** Longest wake interval that keeps the provider's prompt cache warm (TTL about one hour). */
/** Past this a wake finds the one-hour prompt cache cold. A cost alarm, not a wall (rule hunt, 2026-10-17). */
export const CACHE_WARM_CADENCE_MINUTES = 55;
/** pi-until's longest fixed cadence (86400 s). */
export const MAX_CADENCE_MINUTES = 1440;

export const AgentName = Schema.String.check(
  Schema.isPattern(NAME_RE, { message: "agent name must match [a-z][a-z0-9_-]{0,31}" }),
);
export const Slug = Schema.String.check(
  Schema.isPattern(SLUG_RE, { message: "slug must be kebab-case [a-z0-9-], at most 64 chars" }),
);
export const SessionId = Schema.String.check(
  Schema.isPattern(SESSION_ID_RE, { message: "invalid Pi session id" }),
);

const RouteDelivery = Schema.Struct({ status: Schema.String, detail: Schema.optionalKey(Schema.String),
  id: Schema.optionalKey(Schema.String), senderDid: Schema.optionalKey(Schema.String), recipientDid: Schema.optionalKey(Schema.String),
  seq: Schema.optionalKey(Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1))),
});
export const DeskRouteReceipt = Schema.Struct({
  id: Schema.String, at: Schema.String, to: Schema.String, sender: SessionId,
  path: Schema.Literals(["network", "intercom-fallback", "herdr-prompt", "ratking"]),
  network: RouteDelivery,
  fallback: Schema.optionalKey(RouteDelivery),
});
export const decodeDeskRouteReceipt = Schema.decodeUnknownSync(DeskRouteReceipt);

export const OwnerKind = Schema.Literals(["fyi", "progress", "done", "question", "blocked", "action"]);
export type OwnerKind = typeof OwnerKind.Type;
const StrongRef = Schema.Struct({ uri: Schema.String, cid: Schema.String });
export const OwnerItem = Schema.Struct({
  $type: Schema.Literal(POST_NSID), uri: Schema.String, cid: Schema.String,
  author: SessionId, createdAt: Schema.String, text: Schema.String, kind: OwnerKind,
  signed: Schema.optionalKey(Schema.Unknown),
  /** Shadow mail already rendered and woke through pi-ratking; inbox remains readable. */
  renderedBy: Schema.optionalKey(Schema.Literal("ratking")),
  /** Missing on legacy posts: those never follow a project-scoped forward. */
  project: Schema.optionalKey(Schema.String),
  /** Optional cached delivery metadata; older queues usually contain only the post. */
  delivery: Schema.optionalKey(Schema.Struct({
    status: Schema.Literals(["accepted", "queued", "delivered", "acked", "expired", "failed"]),
    detail: Schema.optionalKey(Schema.String),
  })),
  lane: Schema.optional(Schema.String), refs: Schema.optional(Schema.Array(Schema.String)),
  reply: Schema.optional(Schema.Struct({ root: StrongRef, parent: StrongRef })),
  facets: Schema.optional(Schema.Array(Schema.Struct({
    index: Schema.Struct({ byteStart: Schema.Number, byteEnd: Schema.Number }),
    features: Schema.Array(Schema.Struct({ $type: Schema.Literal(MENTION_NSID), did: SessionId })),
  }))),
});
export type OwnerItem = typeof OwnerItem.Type;
export const decodeNetworkPayload = Schema.decodeUnknownSync(Schema.Union([
  Schema.Struct({ type: Schema.Literal("owner"), recipient: SessionId, item: OwnerItem }),
  Schema.Struct({ type: Schema.Literal("message"), recipient: SessionId, author: SessionId, body: Schema.String }),
]));
export type NetworkPayload = ReturnType<typeof decodeNetworkPayload>;
/** One fleet callsign claim, appended by desks to the Switchboard's callsigns.jsonl. Unknown fields are kept out. */
export const CallsignClaim = Schema.Struct({ project: Schema.String, agent: Schema.String, callsign: Schema.String.check(Schema.isPattern(/^\S+$/u)), emoji: Schema.String.check(Schema.isMinLength(1)) });
export const decodeCallsignClaim = Schema.decodeUnknownSync(CallsignClaim);
export const decodeCallsignRelease = Schema.decodeUnknownSync(Schema.Struct({ project: Schema.String, released: Schema.String }));
const decodeOwnerRecord = Schema.decodeUnknownSync(OwnerItem);
/** Normalize legacy receipt metadata on read; never rewrite the JSONL or its CID. */
export function decodeOwnerItem(input: unknown): OwnerItem {
  if (typeof input === "object" && input !== null && "delivery" in input &&
    typeof input.delivery === "object" && input.delivery !== null && "status" in input.delivery) {
    const old = input.delivery.status;
    const status = old === "sent" ? "delivered" : old === "rejected" || old === "blocked" || old === "unavailable" ? "failed" : old;
    return decodeOwnerRecord({ ...input, delivery: { ...input.delivery, status } });
  }
  return decodeOwnerRecord(input);
}
export const OwnerReader = Schema.Struct({ pid: Schema.Number, startedAt: Schema.String, heartbeatAt: Schema.String });
export const decodeOwnerReader = Schema.decodeUnknownSync(OwnerReader);
export const OwnerRouting = Schema.Struct({ via: Schema.Record(Schema.String, SessionId), mentioned: Schema.Array(Schema.String) });
export const decodeOwnerRouting = Schema.decodeUnknownSync(OwnerRouting);
const OwnerLine = Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0));
export const OwnerCursor = Schema.Struct({ cursor: OwnerLine, delivered: Schema.Array(Schema.String), sources: Schema.optional(Schema.Record(SessionId, OwnerLine)) });
export const decodeOwnerCursor = Schema.decodeUnknownSync(OwnerCursor);
export const decodeOwnerSession = Schema.decodeUnknownSync(SessionId);

/** Read-only projections of pi-ratking's state. Muster never writes these files. */
export const decodeRatkingSettings = Schema.decodeUnknownSync(Schema.Struct({ state: Schema.optionalKey(Schema.String) }));
export const decodeRatkingClaims = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Struct({ pid: Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0)), session: Schema.String })));
export const decodeRatkingDirectory = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Struct({ did: Schema.String })));
export const decodeRatkingCursor = Schema.decodeUnknownSync(Schema.Struct({ afterSeq: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)) }));
export const decodeRatkingStatus = Schema.decodeUnknownSync(Schema.Struct({
  requestId: Schema.String, name: Schema.NullOr(Schema.String), did: Schema.NullOr(Schema.String),
  reader: Schema.Literals(["live", "acquiring", "retired", "off", "send-only"]),
  leaseGeneration: Schema.optionalKey(Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0))),
  leaseUntil: Schema.optionalKey(Schema.String),
}));
export const decodeRatkingProbe = Schema.decodeUnknownSync(Schema.Struct({ name: Schema.String, did: Schema.NullOr(Schema.String), session: Schema.NullOr(Schema.String), pid: Schema.NullOr(Schema.Number), alive: Schema.Boolean, afterSeq: Schema.NullOr(Schema.Number),
  // pi-ratking rewrites its lease file after every successful consume poll, so the file's mtime shows the reader loop runs.
  lease: Schema.optionalKey(Schema.NullOr(Schema.Struct({ generation: Schema.Number, writtenAt: Schema.String }))) }));
export const decodeRatkingLease = Schema.decodeUnknownSync(Schema.Struct({ generation: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1)) }));
const Iso = Schema.String;
const Path = Schema.String;

export const Role = Schema.Literals(["desk", "hawk", "boss", "worker", "judge"]);
export type Role = typeof Role.Type;

export const Mode = Schema.Literals(["herdr-workflow", "rift-merge", "pr-merge"]);
export type Mode = typeof Mode.Type;

export const Thinking = Schema.Literals(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
export type Thinking = typeof Thinking.Type;
export const isThinking = (value: unknown): value is Thinking => (Thinking.literals as readonly unknown[]).includes(value);

export const AgentState = Schema.Literals([
  "planned",
  "launching",
  "running",
  "silent",
  "nudged",
  "restarted",
  "reported",
  "verified",
  "landed",
  "closed",
  "interrupted",
  "crashed",
  "asleep",
  "restoring",
  "failed",
]);
export type AgentState = typeof AgentState.Type;

export const LaneState = Schema.Literals(["proposed", "open", "draining", "closed"]);
export type LaneState = typeof LaneState.Type;

export const ProjectState = Schema.Literals(["setup", "active", "reviewing", "archived"]);
export type ProjectState = typeof ProjectState.Type;

export const PacketState = Schema.Literals(["reported", "verified", "committed", "rejected", "no_changes"]);
export type PacketState = typeof PacketState.Type;
export const TERMINAL_PACKET_STATES: readonly PacketState[] = ["committed", "rejected", "no_changes"];

/** What a project's role policy adds to a launch: a direct-tool list, env and system-prompt files. Lean Loadout (Joel,
 * desk page sb-desk-20261022c: "the per-role tool setting in pi-muster"). Recomputed from the policy on every launch,
 * restore and restart, never inherited from an older profile, so clearing the policy and restarting rolls it back. */
export const RoleLaunch = Schema.Struct({
  tools: Schema.optionalKey(Schema.Array(Schema.String)),
  env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  appendSystemPrompt: Schema.optionalKey(Schema.Array(Path)),
});
export type RoleLaunch = typeof RoleLaunch.Type;

/** Everything needed to start the same Pi process again. Fixed at launch; changing it means a restore. */
export const LaunchProfile = Schema.Struct({
  label: Schema.String,
  model: Schema.String,
  thinking: Schema.NullOr(Thinking),
  appendSystemPrompt: Schema.Array(Path),
  noSkills: Schema.Boolean,
  /** No extension discovery and no AGENTS.md/CLAUDE.md: only the explicit extensions load. For narrow standing roles. */
  slim: Schema.optional(Schema.Boolean),
  skills: Schema.Array(Path),
  extensions: Schema.Array(Path),
  env: Schema.Record(Schema.String, Schema.String),
  compactAt: Schema.NullOr(Schema.Number.check(Schema.isInt())),
  /** The project role policy in force when this Pi started. Absent: none. */
  policy: Schema.optional(RoleLaunch),
});
export type LaunchProfile = typeof LaunchProfile.Type;

/** A pane Muster opened. Pane ids move; the terminal id proves it is still the same pane. */
export const PaneBinding = Schema.Struct({
  paneId: Schema.String,
  terminalId: Schema.String,
  tabId: Schema.String,
  openedByMuster: Schema.Boolean,
});
export type PaneBinding = typeof PaneBinding.Type;

export const Delivery = Schema.Literals(["none", "proven", "unproven"]);
export type Delivery = typeof Delivery.Type;

export const RestoreCommand = Schema.Struct({
  cwd: Path,
  argv: Schema.Array(Schema.String),
  env: Schema.Record(Schema.String, Schema.String),
});
export type RestoreCommand = typeof RestoreCommand.Type;

// oxlint-disable-next-line no-control-regex -- a remote path must carry no control characters
const RemotePath = Schema.String.check(Schema.isPattern(/^\/[^\x00-\x1f\x7f]*$/));
export const MachineConfig = Schema.Struct({
  herdr: Schema.String,
  maxPanes: Schema.optionalKey(Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0))),
  /** Opt-in for the headless wake command; absent denies wake. */
  wake: Schema.optionalKey(Schema.Boolean),
  ssh: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_][A-Za-z0-9_.@-]*$/)),
  paths: Schema.Record(RemotePath, RemotePath),
  musterExtension: RemotePath,
  workerWorktree: RemotePath,
  env: Schema.Record(Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/)), Schema.String),
  wrap: Schema.Array(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  /** The remote Herdr socket. Unset, it is Herdr's own default under the remote HOME, resolved when the forward opens. */
  socket: Schema.optionalKey(RemotePath),
  comms: Schema.optionalKey(Schema.Struct({ config: RemotePath })),
  /** At most one machine: `agent_launch clone: true` without `machine` launches there (fleet SOP 2026-10-07). */
  cloneDefault: Schema.optionalKey(Schema.Boolean),
  /** Provider renames for this machine, e.g. openai-codex → cliproxy-codex. A mapped model must be served there. */
  providerMap: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});
export type MachineConfig = typeof MachineConfig.Type;
const decodeMachineEntries = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown));
const decodeMachine = Schema.decodeUnknownSync(MachineConfig);
export const decodeMachines = Schema.decodeUnknownSync(Schema.Record(AgentName, MachineConfig));
const decodeLocalWrapConfig = Schema.decodeUnknownSync(Schema.Struct({ wrap: Schema.Array(Schema.String) }));
export const decodeLocalWrap = (value: unknown) => decodeLocalWrapConfig(value, { onExcessProperty: "error" }).wrap;
export function decodeMachineConfigs(value: unknown) {
  const entries = decodeMachineEntries(value);
  if (Object.hasOwn(entries, "local")) throw new Error('"local" is reserved; move the local wrap to ~/.config/muster/local.json as { "wrap": [...] }');
  const remote = new Map<string, MachineConfig>();
  const skipped = new Map<string, string>();
  for (const [name, entry] of Object.entries(entries)) {
    try {
      remote.set(decodeAgentName(name), decodeMachine(entry));
    } catch (error) {
      skipped.set(name, String(error));
    }
  }
  return { remote, skipped };
}
export const decodeLocalWake = Schema.decodeUnknownSync(Schema.Struct({ local: Schema.optionalKey(Schema.Boolean) }));

export const decodeSleepJournalEntry = Schema.decodeUnknownSync(Schema.Struct({
  type: Schema.String, id: Schema.optional(Schema.String), timestamp: Schema.optional(Schema.String),
  customType: Schema.optional(Schema.String), data: Schema.optional(Schema.Unknown),
}));
// Only the facts needed to correlate Pi's crash log; never copy its message or stack to mail.
export const decodePiCrashes = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({
  timestamp: Iso,
  kind: Schema.Literals(["uncaught_exception", "fatal_error"]),
  sessionFile: Schema.NullOr(Schema.String),
})));
export const decodePiProcessVerdict = Schema.decodeUnknownSync(Schema.Literals(["live", "absent", "unverified"]));
export const decodeCrashFiles = Schema.decodeUnknownSync(Schema.Struct({ log: Schema.String, journal: Schema.String }));
export const decodeReaderExit = Schema.decodeUnknownSync(Schema.Struct({ reason: Schema.String }));
export const decodeSleepWatch = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String, label: Schema.optional(Schema.String) }));
export const decodeWakeAttempts = Schema.decodeUnknownSync(Schema.Array(Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0))));

export const decodeWakeIdentity = Schema.decodeUnknownSync(Schema.Struct({
  command: Schema.Literal("whoami"), ok: Schema.Literal(true), name: Schema.String, key: Schema.optionalKey(Schema.Struct({ held: Schema.Boolean })),
  lease: Schema.NullOr(Schema.Struct({ expiresAt: Iso, live: Schema.Boolean, session: Schema.optionalKey(Schema.String) })),
}));
export const decodeWakeReceipt = Schema.decodeUnknownSync(Schema.Struct({
  result: Schema.Literals(["restored", "alreadyLive", "refused", "failed"]),
  name: Schema.NullOr(Schema.String), project: Schema.NullOr(Schema.String), row: Schema.NullOr(Schema.String),
  machine: Schema.NullOr(Schema.String), session: Schema.NullOr(Schema.String), pane: Schema.NullOr(Schema.String),
  reason: Schema.NullOr(Schema.String), messageId: Schema.NullOr(Schema.String),
  ready: Schema.Boolean, receiptSaved: Schema.Boolean, permanent: Schema.NullOr(Schema.Boolean),
}));

const StandingText = Schema.String.check(Schema.isPattern(/^(?=.*\S)[^\p{Cc}\p{Zl}\p{Zp}]+$/u));
const standingFields = { risk: Schema.optional(StandingText), until: Schema.optional(StandingText) };

export const AgentLaunchRequest = Schema.Struct({
  ...standingFields,
  action: Schema.Literals(["launch", "fork", "restore", "adopt", "restart"]),
  name: AgentName,
  machine: Schema.optional(Schema.String), role: Schema.optional(Role), lane: Schema.optional(Schema.String),
  label: Schema.optional(Schema.String), cwd: Schema.optional(Schema.String), clone: Schema.optional(Schema.Boolean),
  hydrate: Schema.optional(Schema.Boolean),
  from: Schema.optional(Schema.String), side: Schema.optional(Schema.Boolean), at: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String), thinking: Schema.optional(Thinking), workType: Schema.optional(Schema.String), critical: Schema.optional(Schema.Boolean),
  appendSystemPrompt: Schema.optional(Schema.Array(Schema.String)), skills: Schema.optional(Schema.Array(Schema.String)),
  noSkills: Schema.optional(Schema.Boolean), slim: Schema.optional(Schema.Boolean), extensions: Schema.optional(Schema.Array(Schema.String)),
  env: Schema.optional(Schema.Record(Schema.String, Schema.String)), compactAt: Schema.optional(Schema.NullOr(Schema.Number)),
  brief: Schema.optional(Schema.String), prompt: Schema.optional(Schema.String), pane: Schema.optional(Schema.String),
  slot: Schema.optional(Schema.Literals(["root", "split"])),
  // Harm (2026-11-03): these were missing, so the decode stripped them and restart takeover and adopt-with-session
  // reached the handler without their flag or reason. Every field the tool schema offers must be listed here.
  session: Schema.optional(Schema.String), reason: Schema.optional(Schema.String), takeover: Schema.optional(Schema.Boolean),
  sleepMinutes: Schema.optional(Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(1440))),
});
export const decodeAgentLaunchRequest = Schema.decodeUnknownSync(AgentLaunchRequest);
export const LaunchJobState = Schema.Literals(["queued", "running", "succeeded", "failed"]);
export type LaunchJobState = typeof LaunchJobState.Type;
export const LaunchJobId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/));
export const decodeLaunchJobId = Schema.decodeUnknownSync(LaunchJobId);
export const LaunchJob = Schema.Struct({
  id: LaunchJobId, project: Slug, name: AgentName, sessionId: SessionId,
  pid: Schema.NullOr(Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1))), log: Path, startedAt: Iso, state: LaunchJobState,
  priorState: AgentState, owner: SessionId, request: AgentLaunchRequest,
  outcome: Schema.optionalKey(Schema.Literals(["action", "blocked"])),
  /** Why the result mail did not go out; project_status shows it to the owner instead. */
  undelivered: Schema.optionalKey(Schema.String),
});
export type LaunchJob = typeof LaunchJob.Type;
export const decodeLaunchJob = Schema.decodeUnknownSync(LaunchJob);

export const LaunchFile = Schema.Struct({
  path: Schema.String.check(Schema.isPattern(/^\/.*\/m-[a-f0-9-]{36}\.(?:launch\.sh|(?:context\.)?prompt\.txt|stderr\.log)$/)),
  dev: Schema.String.check(Schema.isPattern(/^\d+$/)),
  ino: Schema.String.check(Schema.isPattern(/^\d+$/)),
});
export type LaunchFile = typeof LaunchFile.Type;
export const decodeLaunchFile = Schema.decodeUnknownSync(LaunchFile);
/** Private host-local disposition receipts, not part of the shared project catalog. */
const RetainedLaunchFile = Schema.Struct({
  file: LaunchFile, nonce: LaunchJobId, pane: PaneBinding, machine: Schema.String,
  kind: Schema.Literals(["stderr", "system-prompt"]),
});
export type RetainedLaunchFile = typeof RetainedLaunchFile.Type;
export const decodeRetainedLaunchFiles = Schema.decodeUnknownSync(Schema.Array(RetainedLaunchFile));

export const ScopeLease = Schema.Struct({
  repo: Schema.String,
  claimId: Schema.String,
  epoch: Schema.Number,
  owner: Schema.String,
  paths: Schema.Array(Schema.String),
});
export type ScopeLease = typeof ScopeLease.Type;

export const AgentRow = Schema.Struct({
  machine: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("local"))),
  intercomAddress: Schema.optionalKey(Schema.String),
  scopeLease: Schema.optionalKey(ScopeLease),
  events: Schema.optionalKey(Schema.Array(Schema.Struct({ type: Schema.String, at: Iso, detail: Schema.String }))),
  name: AgentName,
  role: Role,
  ...standingFields,
  /** Design-only desk, sharing its parent's lane; absent in older catalogs. */
  side: Schema.NullOr(Schema.Struct({ parent: AgentName })).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  lane: Slug,
  cwd: Path,
  /** Set when Muster allocated `cwd` as a rift clone; close removes it through worker-worktree.sh. */
  clone: Schema.NullOr(Schema.Struct({
    source: Path,
    branch: Schema.String,
    /** Proven starting commit; null only for rows from older catalogs. */
    base: Schema.NullOr(Schema.Struct({ ref: Schema.String, sha: Schema.String }))
      .pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  })),
  profile: LaunchProfile,
  sessionId: SessionId,
  sessionFile: Schema.NullOr(Path),
  parentSessionFile: Schema.NullOr(Path),
  pane: Schema.NullOr(PaneBinding),
  owner: Schema.String,
  /** The owner's Rat King name, recorded at launch: rowless owners have no catalog row to resolve it from. */
  ownerName: Schema.optionalKey(Schema.String),
  brief: Schema.NullOr(Path),
  state: AgentState,
  sleep: Schema.optional(Schema.Struct({
    minutes: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(1440)),
    since: Iso, by: Schema.String,
    journalReadFailures: Schema.optionalKey(Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1), Schema.isLessThan(3))),
    wakeBlock: Schema.optionalKey(Schema.String),
  })),
  delivery: Delivery,
  restarts: Schema.Number,
  restore: Schema.NullOr(RestoreCommand),
  /**
   * rats-nest, 2026-11-14: a closed row whose Rat King retire met a live lease (a killed Pi's lease outlives its pane
   * by about five minutes). project_status retries the retire once `after` passes; restore drops it.
   */
  retirePending: Schema.optionalKey(Schema.Struct({ after: Iso, tries: Schema.Number })),
  createdAt: Iso,
  updatedAt: Iso,
});
export type AgentRow = typeof AgentRow.Type;

export const CheckOutcome = Schema.Struct({
  name: Schema.String,
  outcome: Schema.Literals(["pass", "fail", "skip"]),
  detail: Schema.optionalKey(Schema.String),
});
export type CheckOutcome = typeof CheckOutcome.Type;

const GateFields = {
  runId: Schema.String,
  host: Schema.String,
  tree: Schema.String,
  // Null when the host doesn't say which slot it took (Flagg wraps muster-heavy).
  slot: Schema.NullOr(Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0))),
  durationMs: Schema.Number.check(Schema.isGreaterThanOrEqualTo(0)),
};

/** Fleet-compute's receipt boundary; extra runner fields remain in the saved file. */
export const GateReceipt = Schema.Struct({
  ...GateFields,
  exit: Schema.NullOr(Schema.Number.check(Schema.isInt())),
  lostReason: Schema.optionalKey(Schema.String),
  /** fleet-compute: whether a flagg run started on a checkout equal to the tree. */
  exactTree: Schema.optionalKey(Schema.Boolean),
  dirtyCount: Schema.optionalKey(Schema.Number),
  /** fleet-compute: the machine a worker-host run used; display only, checks keep `host`. */
  machine: Schema.optionalKey(Schema.String),
});
export type GateReceipt = typeof GateReceipt.Type;
export const PacketGate = Schema.Struct({ ...GateFields, receipt: Path });
export type PacketGate = typeof PacketGate.Type;

const PeonSha256 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const PeonCommit = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/));
const PeonId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256), Schema.isPattern(/^[^\s\p{Cc}]+$/u));
const PeonExportReceipt = Schema.Struct({ id: PeonId, sha256: PeonSha256, location: RemotePath, mirror: Schema.optionalKey(RemotePath) });
const peonSourceFields = {
  box: PeonId,
  peon: PeonId,
  repo: RemotePath,
  base: PeonCommit,
  head: PeonCommit,
  bundle: Schema.Struct({ path: RemotePath, sha256: PeonSha256 }),
};
const PeonPacketSource = Schema.Struct({
  ...peonSourceFields,
  owner: Schema.String,
  exportReceipts: Schema.Array(Schema.Struct({ ...PeonExportReceipt.fields, attachedAt: Iso })),
});
export type PeonPacketSource = typeof PeonPacketSource.Type;
export type PeonExportReceipt = typeof PeonExportReceipt.Type;
export const decodePeonLockPid = Schema.decodeUnknownSync(Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(0x7fffffff)));
export const PeonIntake = Schema.Struct({
  lane: Slug,
  result: Schema.Struct({
    ...peonSourceFields,
    checks: Schema.Array(CheckOutcome),
    summary: Schema.String.check(Schema.isPattern(/\S/)),
    exportReceipt: Schema.optionalKey(PeonExportReceipt),
  }),
});
export const decodePeonIntake = Schema.decodeUnknownEffect(PeonIntake);
export const decodePacketReportText = Schema.decodeUnknownSync(Schema.String);
export const decodeBundleHeads = Schema.decodeUnknownSync(Schema.Array(PeonCommit));

export const Packet = Schema.Struct({
  /** Full commit id, artifact sha256, or a namespaced (box, head) id for a peon. */
  id: Schema.String,
  kind: Schema.Literals(["commit", "artifact"]),
  lane: Slug,
  agent: AgentName,
  artifact: Schema.NullOr(Path),
  report: Path,
  checks: Schema.Array(CheckOutcome),
  state: PacketState,
  verification: Schema.NullOr(Schema.Struct({
    at: Iso, checks: Schema.Array(CheckOutcome),
    baseSha: Schema.optionalKey(Schema.String), // Lane tip observed at verify, for stale evidence.
    diffBaseSha: Schema.optionalKey(Schema.String), // Starting point of the review diff.
    paths: Schema.optionalKey(Schema.Array(Schema.String)),
  })),
  review: Schema.optionalKey(Path),
  landedAs: Schema.NullOr(Schema.String),
  /** Owner vouched for this landing instead of proving packet equivalence. Absent in old catalogs. */
  attested: Schema.optionalKey(Schema.Boolean),
  /** Missing in old files means never checked. */
  autolandCheckedAt: Schema.optionalKey(Iso),
  gate: Schema.NullOr(PacketGate).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  /** Earlier packet whose commit this follow-up includes. */
  supersedes: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  /** What the owner checked and where, when the packet was recorded without a merge. */
  evidence: Schema.optionalKey(Schema.String),
  reportedAt: Iso,
  updatedAt: Iso,
  peon: Schema.optionalKey(PeonPacketSource),
});
export type Packet = typeof Packet.Type;

/** Append-only correction sidecar; not part of the versioned catalog. */
const LandingOutcome = Schema.Literals(["committed", "rejected", "no_changes"]);
export const PacketCorrection = Schema.Struct({
  packetId: Schema.String,
  at: Iso,
  by: Schema.String,
  from: Schema.Struct({
    state: LandingOutcome,
    outcome: LandingOutcome,
    landedAs: Schema.NullOr(Schema.String),
    evidence: Schema.NullOr(Schema.String),
  }),
  reason: Schema.String.check(Schema.isMinLength(1)),
});
export const decodePacketCorrection = Schema.decodeUnknownSync(PacketCorrection);
export const RemotePacket = Schema.Struct({ project: Slug, machine: Schema.String, packet: Packet, reportText: Schema.String });
export const decodeRemotePacket = Schema.decodeUnknownSync(RemotePacket);
export const decodeAgentRow = Schema.decodeUnknownSync(AgentRow);

/** Read-only projection of Pi's append-only session journal, not a catalog field. */
export const decodeFirstTurnEntry = Schema.decodeUnknownSync(Schema.Struct({
  type: Schema.String,
  customType: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.Struct({
    role: Schema.String,
    content: Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.optionalKey(Schema.String) }))])),
    stopReason: Schema.optionalKey(Schema.String),
    errorMessage: Schema.optionalKey(Schema.String),
  })),
}));
export const decodeSessionSlice = Schema.decodeUnknownSync(Schema.Struct({ size: Schema.Number, text: Schema.String }));
/** Bounded watchdog projection: never retain tool arguments, thinking or images as judge text. */
export const decodeWatchdogEntry = Schema.decodeUnknownSync(Schema.Struct({
  timestamp: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.Struct({
    role: Schema.String,
    isError: Schema.optionalKey(Schema.Boolean),
    toolCallId: Schema.optionalKey(Schema.String),
    toolName: Schema.optionalKey(Schema.String),
    content: Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.Struct({
      type: Schema.String, text: Schema.optionalKey(Schema.String), id: Schema.optionalKey(Schema.String),
      name: Schema.optionalKey(Schema.String), arguments: Schema.optionalKey(Schema.Struct({
        action: Schema.optionalKey(Schema.String), to: Schema.optionalKey(Schema.String),
        path: Schema.optionalKey(Schema.String), command: Schema.optionalKey(Schema.String),
      })),
    }))])),
  })),
}));
const WatchdogLine = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(600), Schema.isPattern(/^[^\r\n]+$/));
export const WatchdogVerdict = Schema.Struct({
  verdict: Schema.Literals(["progressing", "stuck", "drifting", "waiting"]),
  on: Schema.optionalKey(WatchdogLine), why: WatchdogLine, nudge: WatchdogLine,
});
export const decodeWatchdogVerdict = Schema.decodeUnknownSync(WatchdogVerdict, { onExcessProperty: "error" });
export const decodeWatchdogProbes = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({
  name: Schema.String, mtime: Schema.optionalKey(Schema.NullOr(Schema.Number)), artifactAt: Schema.Number, artifact: Schema.String, turns: Schema.Number,
  errors: Schema.Array(Schema.String), unavailable: Schema.optionalKey(Schema.String),
})));
export const decodeWatchdogTails = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ name: Schema.String, brief: Schema.String, tail: Schema.String, unavailable: Schema.optionalKey(Schema.String) })));
export const decodeWatchdogMemo = Schema.decodeUnknownSync(Schema.Struct({ fingerprint: Schema.String, line: Schema.String }));
export const decodeWatchdogText = Schema.decodeUnknownSync(Schema.String);
export const decodeSessionEntryCount = Schema.decodeUnknownSync(Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)));

export const LaneDelivery = Schema.Literals(["none", "landed", "deployed", "proven", "waived"]);
export type LaneDelivery = typeof LaneDelivery.Type;

export const DeployLevel = Schema.Literals([0, 1, 2, 3]);
export type DeployLevel = typeof DeployLevel.Type;
export const decodeDeployLevel = Schema.decodeUnknownSync(DeployLevel);
export const DEPLOY_RULE_CAPS = {
  "customer-facing": 1, money: 1, "outbound-sends": 1,
  irreversible: 0, "shared-infra": 2, "slow-rollback": 1,
} as const;
export const DeployRule = Schema.Literals(["customer-facing", "money", "outbound-sends", "irreversible", "shared-infra", "slow-rollback"]);
export const decodeDeployRule = Schema.decodeUnknownSync(DeployRule);
export const DEPLOY_NAMES = ["locked", "prove", "ship-and-watch", "jfdi"] as const;
export const DEPLOY_SECTION = "## Deploy posture\nLevel: 1 (prove)\nLive proof frees the slot.";

/** A malformed section never loosens the policy fallback. */
export function decodeDeploySection(text: unknown): { level?: DeployLevel; issue?: string; missing: boolean } {
  const vision = Schema.decodeUnknownSync(Schema.String)(text);
  const section = /^## Deploy posture[ \t]*\r?\n([\s\S]*?)(?=^## |$(?![\s\S]))/m.exec(vision);
  if (!section) return /^## Deploy posture[ \t]*$/m.test(vision)
    ? { missing: false, issue: "malformed Deploy posture: missing Level line" } : { missing: true };
  const first = section[1]?.trim().split(/\r?\n/)[0] ?? "";
  const match = /^Level: ([0-3])(?: \((locked|prove|ship-and-watch|jfdi)\))?$/.exec(first);
  if (!match) return { missing: false, issue: "malformed Deploy posture: expected Level: <0-3> (<name>)" };
  const level = decodeDeployLevel(Number(match[1]));
  if (match[2] && match[2] !== DEPLOY_NAMES[level]) return { missing: false, issue: "malformed Deploy posture: level and name differ" };
  return { level, missing: false };
}

export const Lane = Schema.Struct({
  slug: Slug,
  kind: Schema.Literals(["work", "role", "retro"]),
  label: Schema.String,
  goal: Schema.String,
  writeScope: Schema.Array(Schema.String),
  /** Source repo for this lane's clones and landings. Null means the project dir. */
  repo: Schema.NullOr(Path),
  /** Ref or sha worker clones start from; null uses the script's default branch. */
  base: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  /** Path prefixes a clone may leave dirty without matching the source. */
  generated: Schema.Array(Schema.String),
  tabId: Schema.NullOr(Schema.String),
  root: Schema.NullOr(PaneBinding),
  state: LaneState,
  /** Stable retro cursor; older catalogs fall back to updatedAt. */
  closedAt: Schema.optionalKey(Iso),
  /** Explicitly dropped from the proposed backlog, not finished work. */
  discarded: Schema.optionalKey(Schema.Boolean),
  deployLevel: Schema.optionalKey(DeployLevel),
  deployRule: Schema.optionalKey(DeployRule),
  /** Tools for this lane's workers, in place of the project's worker role list. Absent uses the role list. */
  workerTools: Schema.optionalKey(Schema.Array(Schema.String)),
  delivery: Schema.optionalKey(LaneDelivery),
  deliveryAt: Schema.optionalKey(Iso),
  deliveryEvidence: Schema.optionalKey(Schema.String),
  deliveryHistory: Schema.optionalKey(Schema.Array(Schema.Struct({ stage: LaneDelivery, at: Iso, evidence: Schema.String }))),
  override: Schema.optionalKey(Schema.String),
  rank: Schema.optionalKey(Schema.Number.check(Schema.isInt())),
  /** Successful opening time, distinct from time spent in the proposed backlog. */
  openedAt: Schema.optionalKey(Iso),
  archived: Schema.Boolean,
  createdAt: Iso,
  updatedAt: Iso,
});
export type Lane = typeof Lane.Type;

export const Review = Schema.Struct({
  at: Iso,
  note: Schema.String,
  proposal: Schema.Literals(["continue", "split", "archive"]),
  decision: Schema.Literals(["continue", "split", "archive"]),
});

const Minutes = Schema.Number.check(Schema.isGreaterThan(0));

/** One role's launch defaults, partially overridden. Unset keys keep the built-in default. */
export const RolePolicy = Schema.Struct({
  model: Schema.optionalKey(Schema.String),
  /** Any string decodes and is kept, so a level a newer Muster adds never fails the file; launches use only known levels. */
  thinking: Schema.optionalKey(Schema.String),
  compactAt: Schema.optionalKey(Schema.NullOr(Schema.Number.check(Schema.isInt()))),
  noSkills: Schema.optionalKey(Schema.Boolean),
  skills: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * Opt-in direct tools, emitted as Pi `--tools`. An unlisted tool is gone, codemode included: lean-loadout probed
   * 2026-11-10 and `tools.ratking` did not exist inside codemode. To keep the rest behind codemode, leave this unset
   * and set env PI_CODEMODE_MODE=only with PI_CODEMODE_DECLARE. null or absent: Pi's default registry.
   */
  tools: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
  env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  appendSystemPrompt: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type RolePolicy = typeof RolePolicy.Type;

const TOOL_NAME = /^[A-Za-z][A-Za-z0-9_.-]*$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Muster's own wiring. Some of these are set only conditionally (MUSTER_OWNER_NAME, MUSTER_COMMS, HERDR_DESK_PROJECT),
 * so a policy value would fill the gap and send reports or turn records elsewhere (Tin-Tin, #22 review). */
const RESERVED_ENV = /^(MUSTER|RATKING|HERDR|PI)_/;
/**
 * Pi's codemode switches, read at startup, are the only Pi keys a role may set: they launch a desk lean
 * (Joel, desk page sb-desk-live 2026-10-26, card cffe0ce0 "Let desks launch lean on p8": yes). Values are checked so
 * no other Pi wiring rides in. MUSTER_CAPTURE=off is the one Muster key: it keeps a role's sessions out of transcript
 * capture (agentEnv turns it into the switch the capture hooks obey).
 */
// A Map, so an env key such as "hasOwnProperty" never resolves to an inherited object member (Tin-Tin, #45 review).
const SWITCH_ENV = new Map<string, (value: string) => boolean>([
  ["PI_CODEMODE_MODE", value => value === "on" || value === "only"],
  ["PI_CODEMODE_DECLARE", value => value.split(",").every(name => TOOL_NAME.test(name))],
  ["MUSTER_CAPTURE", value => value === "off"],
]);
/** The codemode switches a profile's role policy sets, for the launch receipt; null when it sets none. */
export function codemodeNote(policy: RoleLaunch | undefined): string | null {
  const mode = policy?.env?.PI_CODEMODE_MODE;
  const declare = policy?.env?.PI_CODEMODE_DECLARE;
  return mode || declare ? `codemode (role policy): mode ${mode ?? "unset"}, declare ${declare ? declare.split(",").join(", ") : "none"}` : null;
}
/** The launch additions a project's role policy names now, checked so no value can parse as a Pi flag. */
export function roleLaunch(policy: Policy | undefined, role: Role): RoleLaunch | undefined {
  const value = policy?.roles?.[role];
  if (!value) return undefined;
  const tools = value.tools ?? undefined;
  const bad = [...(tools ?? []).filter(tool => !TOOL_NAME.test(tool)).map(tool => `tool ${JSON.stringify(tool)}`),
    ...Object.keys(value.env ?? {}).filter(key => !ENV_NAME.test(key)).map(key => `env ${JSON.stringify(key)}`),
    ...Object.keys(value.env ?? {}).filter(key => ENV_NAME.test(key) && RESERVED_ENV.test(key) && !SWITCH_ENV.has(key)).map(key => `env ${JSON.stringify(key)} (reserved: Muster, Rat King, Herdr and Pi wiring)`),
    ...Object.entries(value.env ?? {}).filter(([key, v]) => SWITCH_ENV.get(key)?.(v) === false).map(([key, v]) => `env ${key} ${JSON.stringify(v)} (${key === "PI_CODEMODE_MODE" ? "on or only" : key === "MUSTER_CAPTURE" ? "only off is supported; leave it unset to capture" : "a comma list of tool names"})`),
    ...(value.appendSystemPrompt ?? []).filter(path => !path.startsWith("/")).map(path => `appendSystemPrompt ${JSON.stringify(path)} (not absolute)`)];
  if (bad.length) throw new Error(`policy.roles.${role}: ${bad.join(", ")}`);
  const launch: RoleLaunch = {
    ...(tools && tools.length ? { tools: [...tools] } : {}),
    ...(value.env && Object.keys(value.env).length ? { env: { ...value.env } } : {}),
    ...(value.appendSystemPrompt && value.appendSystemPrompt.length ? { appendSystemPrompt: [...value.appendSystemPrompt] } : {}),
  };
  return Object.keys(launch).length ? launch : undefined;
}

/** The profile with the role policy in force now; an older profile's policy is dropped, never carried. */
/** Tool names a policy or lane may list; a bad one could parse as a Pi flag. */
export function badToolNames(tools: readonly string[]): string[] {
  return tools.filter(tool => !TOOL_NAME.test(tool));
}

/**
 * The policy a lane's worker launches under: the lane's workerTools replace the worker role's tools, with the role's
 * env and prompt files kept (Joel, desk page sb-desk-live 2026-10-26, card 013d9e0c "lanetools": yes; Servo's
 * pennywise retro: a credential lane ran with the full toolset).
 */
export function laneLaunchPolicy(policy: Policy | undefined, lane: Pick<Lane, "workerTools"> | undefined, role: Role): Policy | undefined {
  if (role !== "worker" || !lane?.workerTools?.length) return policy;
  return { ...policy, roles: { ...policy?.roles, worker: { ...policy?.roles?.worker, tools: [...lane.workerTools] } } };
}

export function withRoleLaunch<P extends { readonly policy?: RoleLaunch | undefined }>(profile: P, policy: Policy | undefined, role: Role): P {
  const { policy: _old, ...rest } = profile;
  const launch = roleLaunch(policy, role);
  return (launch ? { ...rest, policy: launch } : rest) as P;
}

/**
 * A project's tuning. Muster ships defaults that fit most work; the owner
 * shapes them to the job with `project_update` instead of reading rules.
 */
export const WatchdogPolicy = Schema.Struct({
  progressStallMin: Schema.optionalKey(Minutes),
  repeatedErrors: Schema.optionalKey(Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0))),
  errorWindow: Schema.optionalKey(Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0))),
  turnsWithoutArtifact: Schema.optionalKey(Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0))),
  model: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
});
export const RestartDistillPolicy = Schema.Struct({
  command: Schema.Array(Schema.String.check(Schema.isMinLength(1))).check(Schema.isMinLength(1)),
  minMb: Schema.optionalKey(Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0))),
  minCut: Schema.optionalKey(Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(1))),
  /** Absolute extension paths a distilled successor loads (the distiller's session_ref), only when it forks the child. */
  extensions: Schema.optionalKey(Schema.Array(Path.check(Schema.isPattern(/^\//u, { message: "distill extensions must be absolute paths" })))),
});
export type RestartDistillPolicy = typeof RestartDistillPolicy.Type;
export const decodeRestartDistillPolicy = Schema.decodeUnknownSync(RestartDistillPolicy);
export const decodeRestartDistillReceipt = Schema.decodeUnknownSync(Schema.Struct({
  pivotAllowed: Schema.Boolean,
  parentBytes: Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0)),
  childBytes: Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0)),
  child: Schema.String.check(Schema.isMinLength(1)),
  parentSha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/i)),
}));
/** Only the tool boundary fields needed to refuse a pivot with unresolved tool calls. */
export const decodeRestartToolEntry = Schema.decodeUnknownSync(Schema.Struct({
  message: Schema.optionalKey(Schema.Struct({
    role: Schema.String,
    toolCallId: Schema.optionalKey(Schema.String),
    content: Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.Struct({
      type: Schema.String, id: Schema.optionalKey(Schema.String),
    }))])),
  })),
}));
export const FleetSteerPolicy = Schema.Literals(["follow", "exempt"]);

export const Policy = Schema.Struct({
  /** Absent or follow: use the fleet route and pace hold for new worker launches. */
  fleetSteer: Schema.optionalKey(FleetSteerPolicy),
  /** Absent or null: off. Only an explicitly requested restart consults this policy. */
  distill: Schema.optionalKey(Schema.NullOr(RestartDistillPolicy)),
  watchdog: Schema.optionalKey(WatchdogPolicy),
  deployLevel: Schema.optionalKey(DeployLevel),
  wipLimit: Schema.optionalKey(Schema.NullOr(Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0)))),
  flowStallMin: Schema.optionalKey(Minutes),
  landWaitMin: Schema.optionalKey(Minutes),
  /** How long a packet_land gate may run before Muster stops waiting. Default 45; a slow suite raises it. */
  gateTimeoutMin: Schema.optionalKey(Minutes),
  /**
   * Read it through `policyComms`. Unset means ratking. Any string decodes and is written back unchanged: a value a
   * newer Muster adds never fails the file, and an unset key is never filled in, because a Muster older than d3d8d03
   * rejects the whole file over a value it does not know.
   */
  comms: Schema.optionalKey(Schema.String),
  /** Quiet minutes before the owner pass sends `esc` and a note. */
  nudgeAfterMin: Schema.optionalKey(Minutes),
  /** Quiet minutes before `/new` plus a re-prompt; null never restarts on its own. */
  restartAfterMin: Schema.optionalKey(Schema.NullOr(Minutes)),
  /** Saved machines this project's agents must never run on, e.g. a repo whose fixtures hold real customer data. */
  machines: Schema.optionalKey(Schema.Struct({ deny: Schema.optionalKey(Schema.Array(Schema.String)) })),
  roles: Schema.optionalKey(
    Schema.Struct({
      desk: Schema.optionalKey(RolePolicy),
      hawk: Schema.optionalKey(RolePolicy),
      boss: Schema.optionalKey(RolePolicy),
      worker: Schema.optionalKey(RolePolicy),
      judge: Schema.optionalKey(RolePolicy),
    }),
  ),
});
export type Policy = typeof Policy.Type;

export const COMMS_MODES = ["intercom", "network", "ratking"] as const;
export type CommsMode = typeof COMMS_MODES[number];
/** The comms mode in force: unset is ratking, and so is a value this Muster does not know. */
export const policyComms = (_policy: { readonly comms?: string | undefined } | undefined): CommsMode => "ratking";
/** A recorded comms value this Muster does not know, for the note that says it runs as ratking. */
export const unknownComms = (policy: { readonly comms?: string | undefined } | undefined): string | undefined =>
  policy?.comms !== undefined && policy.comms !== "ratking" ? policy.comms : undefined;
export const unknownCommsNote = (policy: { readonly comms?: string | undefined } | undefined): string[] => {
  const value = unknownComms(policy);
  return value === undefined ? [] : [`comms: ${JSON.stringify(value)} is ignored by this Muster; it runs as ratking. The file keeps the value.`];
};

const ProjectFields = Schema.Struct({
  version: Schema.Literal(1),
  /** Writer capability, separate from file format; newer catalogs remain readable. */
  writerSchemaVersion: Schema.optionalKey(Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0))),
  slug: Slug,
  label: Schema.String,
  dir: Path,
  outcome: Schema.String,
  reviewTrigger: Schema.String,
  /** Board frontmatter type chosen to match the repo's Brain rules. */
  boardType: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("project"))),
  criticalPath: Schema.Array(Schema.String),
  nextAction: Schema.String,
  /** What the space is doing now, for the sidebar. Falls back to `nextAction`. */
  headline: Schema.optionalKey(Schema.NullOr(Schema.String)),
  policy: Schema.optionalKey(Policy),
  mode: Mode,
  spaceId: Schema.NullOr(Schema.String),
  /**
   * Herdr merges workspace tokens from every source, last writer wins. A
   * project publishes `progress`, `agents`, and `needs` only when it owns its
   * space, so adopting a shared space never overwrites another owner's sidebar.
   */
  sidebar: Schema.Literals(["owned", "off"]),
  /** Muster refuses state under a temp dir unless the project says it is throwaway. */
  ephemeral: Schema.Boolean,
  /** Extension path agents load for packet_report and compaction; null when Muster is installed in settings. */
  musterExtension: Schema.NullOr(Path),
  deskExtension: Schema.NullOr(Path),
  cadenceMinutes: Schema.NullOr(Schema.Number),
  state: ProjectState,
  lanes: Schema.Array(Lane),
  agents: Schema.Array(AgentRow),
  packets: Schema.Array(Packet),
  reviews: Schema.Array(Review),
  lastRetroAt: Schema.optionalKey(Iso),
  createdAt: Iso,
  updatedAt: Iso,
});
// done-live shipped in 81f5baf; earlier committed work predates the live-proof rule.
const DONE_LIVE_CUTOFF = Date.parse("2026-10-05T04:14:03Z");

export const Project = ProjectFields.pipe(Schema.decode(SchemaTransformation.transform({
  decode: (project): typeof ProjectFields.Type => ({ ...project, lanes: project.lanes.map(lane => {
    if (lane.delivery !== undefined) return lane;
    const committed = project.packets.filter(packet => packet.lane === lane.slug && packet.state === "committed");
    const at = committed.map(packet => packet.updatedAt).sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1);
    if (!at) return { ...lane, delivery: "none" as const };
    const delivery = Date.parse(at) < DONE_LIVE_CUTOFF ? "proven" as const : "landed" as const;
    const evidence = delivery === "proven" ? "before done-live" : "delivery record missing (written by an older Muster); not proven";
    return { ...lane, delivery, deliveryAt: at, deliveryEvidence: evidence, deliveryHistory: [{ stage: delivery, at, evidence }] };
  }) }),
  encode: (project) => project,
})));
export type Project = typeof Project.Type;

export const DeskKind = Schema.Literals(["decision", "approval", "blocked", "done", "fyi"]);
export type DeskKind = typeof DeskKind.Type;

/**
 * One line of the desk queue (dark-wizard `herdr/desk/queue.mjs` format). The
 * desk extension ignores fields it does not know, so `resolves` rides along
 * and closes an earlier decision, approval, or blocked item.
 */
export const DeskItem = Schema.Struct({
  id: Schema.String,
  ts: Iso,
  from: Schema.String,
  kind: DeskKind,
  title: Schema.String,
  body: Schema.optionalKey(Schema.String),
  refs: Schema.optionalKey(Schema.Array(Schema.String)),
  resolves: Schema.optionalKey(Schema.String),
});
export type DeskItem = typeof DeskItem.Type;

export interface RoleDefaults {
  readonly model: string;
  readonly thinking: Thinking;
  /**
   * Compaction threshold as a cost policy. Every turn re-reads the whole
   * prefix from cache at 0.1x input price, so a lane that runs many turns pays
   * roughly `compactAt × 0.1` per turn; compaction trades one cold rebuild
   * (cacheWrite at 1.25x) for cheaper reads on every later turn.
   */
  readonly compactAt: number | null;
  readonly noSkills: boolean;
  readonly skills?: readonly string[];
}

/** Joel, 2026-10-12: Claude rows compact by 400k. Pi's own auto-compaction for claude-bridge 1M models fires at the
 * same mark (reserveTokens 600k); this caps a row's stored or policy `--compact-at` so neither runs past it. */
export const CLAUDE_COMPACT_AT_MAX = 400_000;

export const ROLE_DEFAULTS: Readonly<Record<Role, RoleDefaults>> = {
  desk: { model: "claude-bridge/claude-opus-5-6", thinking: "high", compactAt: 400_000, noSkills: false },
  hawk: { model: "claude-bridge/claude-opus-5-6", thinking: "high", compactAt: 400_000, noSkills: false },
  boss: { model: "claude-bridge/claude-opus-5-6", thinking: "high", compactAt: 400_000, noSkills: false },
  worker: { model: "claude-bridge/claude-opus-5-6", thinking: "high", compactAt: 200_000, noSkills: true },
  judge: { model: "claude-bridge/claude-opus-5-6", thinking: "high", compactAt: 350_000, noSkills: true },
};

/** A model a role may run instead of its default, with the jobs it suits. */
export const Alternate = Schema.Struct({
  model: Schema.String,
  thinking: Schema.optionalKey(Thinking),
  compactAt: Schema.optionalKey(Schema.NullOr(Schema.Number.check(Schema.isInt()))),
  noSkills: Schema.optionalKey(Schema.Boolean),
  skills: Schema.optionalKey(Schema.Array(Schema.String)),
  useFor: Schema.Array(Schema.String),
  avoidFor: Schema.optionalKey(Schema.Array(Schema.String)),
  source: Schema.optionalKey(Schema.String),
});
export type Alternate = typeof Alternate.Type;

export const RosterRole = Schema.Struct({ ...RolePolicy.fields, alternates: Schema.optionalKey(Schema.Array(Alternate)) });
export type RosterRole = typeof RosterRole.Type;

/**
 * The fleet's role-to-model table (`~/.config/muster/roster.json`, or
 * `MUSTER_ROSTER`). Data, not code: change it once and every machine that
 * reads it launches differently on the next call.
 */
export const Roster = Schema.Struct({
  version: Schema.Literal(1),
  aliases: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  roles: Schema.Struct({
    desk: Schema.optionalKey(RosterRole),
    hawk: Schema.optionalKey(RosterRole),
    boss: Schema.optionalKey(RosterRole),
    worker: Schema.optionalKey(RosterRole),
    judge: Schema.optionalKey(RosterRole),
  }),
});
export type Roster = typeof Roster.Type;
export const decodeRoster = Schema.decodeUnknownSync(Roster);

/** Writer contract for the launch-time fleet steer. Unknown fields are ignored, and only `pace` is required of a pool:
 * an additive or null optional field must never make the steer undecodable, which would drop routing and the pace hold. */
const SteerIso = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/));
const SteerModel = Schema.String.check(Schema.isPattern(/^(?:opus|[^/\s:]+\/[^/\s:]+)$/));
const SteerPool = Schema.Struct({ pace: Schema.Number, dryDays: Schema.optionalKey(Schema.Unknown), lastHour: Schema.optionalKey(Schema.Unknown),
  shortageLikely: Schema.optionalKey(Schema.Unknown), shortageAt: Schema.optionalKey(Schema.Unknown) });
export const FleetSteer = Schema.Struct({
  at: SteerIso,
  validUntil: SteerIso,
  workerDefault: SteerModel,
  claude: Schema.optionalKey(SteerPool),
  codex: Schema.optionalKey(SteerPool),
  // Each route decodes on its own when used, so one bad route never loses workerDefault.
  routes: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  source: Schema.optionalKey(Schema.String),
});
export type FleetSteer = typeof FleetSteer.Type;
export const decodeFleetSteer = Schema.decodeUnknownSync(FleetSteer);

/** A work type's route in the steer: its model, an optional thinking level, and whether the owner reviews before landing. */
const SteerRoute = Schema.Struct({ model: SteerModel, thinking: Schema.optionalKey(Schema.String), review: Schema.optionalKey(Schema.Boolean) });
const decodeSteerRoute = Schema.decodeUnknownSync(SteerRoute);

export const WORK_TYPE = /^[a-z][a-z0-9-]{0,31}$/;

export type SteerChoice = { model?: string; thinking?: Thinking; review?: boolean; route?: string; note: string };

const steerFresh = (steer: FleetSteer, now: number) => {
  const at = Date.parse(steer.at);
  const until = Date.parse(steer.validUntil);
  return Number.isFinite(at) && Number.isFinite(until) && Number.isFinite(now) && now < until && now - at < 3 * 60 * 60_000;
};

/** At or above this pace a fresh steer holds non-critical worker launches on that pool (Joel, 2026-10-10: the steer is the throttle, not a WIP count). */
export const PACE_HOLD = 1.2;
/** The hold trusts a steer only this long; routing still uses it for 3 h. Switchboard 3n4tirpd6jfyh (2026-12-17): a stale
 * steer or a cool last hour must not hold launches, since limits alarm rather than block and a spent spike is not live heat. */
export const HOLD_FRESH_MS = 30 * 60_000;
/** cliproxy publishes the fleet's capacity here on each host; agents cite it instead of estimating (Ernestine, 2026-10-11). */
export const FLEET_CAPACITY_FILE = "~/.local/state/muster/fleet-capacity.md";
export const steerPool = (model: string): "claude" | "codex" | undefined =>
  model === "opus" || /^(?:anthropic|claude-bridge)\//.test(model) ? "claude" : model === "sol" || /^(?:openai-codex|cliproxy-codex)\//.test(model) ? "codex" : undefined;

/** One-line refusal for a worker launch on a pool running hot, or null. A missing or stale steer fails open; critical work and Haiku pass. */
export function steerHold(steer: FleetSteer | undefined, now: number, model: string, workType?: string, critical = false): string | null {
  if (!steer || !steerFresh(steer, now) || critical || workType === "critical" || /haiku/i.test(model)) return null;
  if (!(now - Date.parse(steer.at) < HOLD_FRESH_MS)) return null;
  const pool = steerPool(model);
  const reading = pool ? steer[pool] : undefined;
  if (!pool || !reading) return null;
  // A reset-aware forecast decides when the steer carries it (Joel, 2026-12-19, on the always-red gauge: "Are we likely to
  // run out? Is kind of the question"). Pace above the line is ordinary heavy use; hold only when a shortage is likely
  // before relief. A 30-day back-test found the ratio rule held launches about 100 times with no real shortage.
  const forecast = typeof reading.shortageLikely === "boolean";
  if (forecast && reading.shortageLikely !== true) return null;
  if (!forecast) {
    if (!(reading.pace >= PACE_HOLD)) return null;
    // The pool pace is a multi-hour read; a last hour below the line means the heat is spent, so pass.
    if (typeof reading.lastHour === "number" && Number.isFinite(reading.lastHour) && reading.lastHour < PACE_HOLD) return null;
  }
  const at = typeof reading.shortageAt === "string" && Number.isFinite(Date.parse(reading.shortageAt)) ? reading.shortageAt : undefined;
  const why = forecast ? `shortage likely${at ? ` by ${at}` : ""} before relief, at ${reading.pace.toFixed(2)}× pace`
    : `${reading.pace.toFixed(2)}× pace${typeof reading.dryDays === "number" && Number.isFinite(reading.dryDays) ? `, dry in ${reading.dryDays.toFixed(1)} d` : ""}`;
  return `pool ${pool} ${forecast ? "" : "at "}${why} (fleet steer at ${steer.at}): worker launch on ${model} held. Pass critical: true for critical-path work (keeps the routed model), use a Haiku scan or gather, or wait for the steer to cool. For capacity detail, read and cite ${FLEET_CAPACITY_FILE}; never estimate. Move a running row to another provider only by agent_launch restart with model, never /model mid-session`;
}

/** The fresh steer's choice for a worker: the work type's route, else workerDefault. A stale steer chooses nothing. */
export function steerChoice(steer: FleetSteer | undefined, now: number, workType?: string): SteerChoice {
  if (!steer) return { note: "fleet steer unavailable; roster default" };
  if (!steerFresh(steer, now))
    return { note: `fleet steer stale (at ${steer.at}, valid until ${steer.validUntil}); roster default` };
  const fresh = `fleet steer at ${steer.at} (valid until ${steer.validUntil})`;
  if (workType === undefined) return { model: steer.workerDefault, note: fresh };
  const raw = steer.routes?.[workType];
  if (raw === undefined) return { model: steer.workerDefault, note: `${fresh}; no route for work type ${workType}, workerDefault` };
  let route: typeof SteerRoute.Type;
  try { route = decodeSteerRoute(raw); } catch { return { model: steer.workerDefault, note: `${fresh}; route ${workType} undecodable, workerDefault` }; }
  return { model: route.model, ...(isThinking(route.thinking) ? { thinking: route.thinking } : {}), ...(route.review ? { review: true } : {}), route: workType,
    note: `${fresh}; route ${workType}${route.review ? " (owner reviews before packet_land)" : ""}` };
}

/** Only the settings field used by skill discovery; other Pi settings stay Pi's. */
export const SkillSettings = Schema.Struct({ skills: Schema.optionalKey(Schema.Array(Schema.String)) });
export const decodeSkillSettings = Schema.decodeUnknownSync(SkillSettings);

export const DEFAULT_NUDGE_AFTER_MIN = 30;
export const DEFAULT_GATE_TIMEOUT_MIN = 45;
export const DEFAULT_RESTART_AFTER_MIN = 60;

export interface SilenceLimits {
  readonly nudgeMs: number;
  /** null: never restart on silence alone. */
  readonly restartMs: number | null;
}

export function silenceLimits(policy: Policy | undefined): SilenceLimits {
  const nudge = policy?.nudgeAfterMin ?? DEFAULT_NUDGE_AFTER_MIN;
  const restart = policy?.restartAfterMin === undefined ? DEFAULT_RESTART_AFTER_MIN : policy.restartAfterMin;
  return { nudgeMs: nudge * 60_000, restartMs: restart === null ? null : Math.max(restart, nudge) * 60_000 };
}

/**
 * Built-in defaults, then the roster's role, then the alternate matching the
 * chosen model, then the project's policy. Worker model precedence is explicit,
 * project pin, fresh steer (when supplied), roster, built-in. `model` is an explicit
 * launch choice; picking an alternate brings its settings (a smaller window's
 * compact-at, say) with it.
 */
/**
 * Roster keys a launch never applies. AGENTS.md: emit --tools only from a project role policy's opt-in list (Joel,
 * desk page sb-desk-20261022c); with no policy, no tool flag. lean-loadout, 2026-11-10: the roster decoded these and
 * dropped them silently, so 656 workers ran without a list the roster named. Name them instead of showing them in force.
 */
export const ROSTER_LAUNCH_IGNORED = ["tools", "appendSystemPrompt", "env"] as const;

/** Roster keys for this role that a launch ignores because the project policy does not set them. Alternates never decode them. */
export function rosterIgnoredKeys(roster: Roster | undefined, policy: Policy | undefined, role: Role): string[] {
  const entry = roster?.roles?.[role];
  const project = policy?.roles?.[role] ?? {};
  return entry ? ROSTER_LAUNCH_IGNORED.filter(key => project[key] === undefined && entry[key] !== undefined) : [];
}

function launchable<T extends object>(value: T): T {
  const copy = { ...value } as Record<string, unknown>;
  for (const key of ROSTER_LAUNCH_IGNORED) delete copy[key];
  return copy as T;
}

export function roleDefaults(roster: Roster | undefined, policy: Policy | undefined, role: Role, model?: string, slug?: string, steer?: FleetSteer, now?: number, workType?: string): RoleDefaults {
  const { alternates = [], ...fleet } = launchable(knownLevel(roster?.roles?.[role] ?? {}));
  const project = knownLevel(policy?.roles?.[role] ?? {});
  const steered = role === "worker" && now !== undefined && model === undefined && project.model === undefined ? steerChoice(steer, now, workType) : undefined;
  // Role exceptions are opt-in: an explicit launch choice or a steer route Joel ruled, never a policy or fleet default.
  const resolved = resolveModel(model ?? project.model ?? steered?.model ?? fleet.model ?? ROLE_DEFAULTS[role].model, roster, slug, model !== undefined || steered?.route !== undefined ? role : undefined);
  // A route's model and thinking travel together. A project's thinking pin without a model pin tunes the default model, not a route's.
  const routeThinking = steered?.route !== undefined ? steered.thinking : undefined;
  const chosen = resolved.model;
  const { useFor: _use, avoidFor: _avoid, source: _source, ...alternate } = alternates.find((candidate) => { try { return resolveModel(candidate.model, roster, slug, role).model === chosen; } catch { return false; } }) ?? { useFor: [] };
  return { ...ROLE_DEFAULTS[role], ...fleet, ...alternate, ...project, model: chosen, ...(routeThinking ? { thinking: routeThinking } : {}), ...(resolved.thinking ? { thinking: resolved.thinking } : {}),
    skills: [...new Set([...(fleet.skills ?? []), ...("skills" in alternate ? alternate.skills ?? [] : []), ...(project.skills ?? [])])],
  };
}

/** A thinking level this Muster does not know falls back to the next layer's. */
function knownLevel<T extends { readonly thinking?: string }>(value: T): Omit<T, "thinking"> & { thinking?: Thinking } {
  const { thinking, ...rest } = value;
  return isThinking(thinking) ? { ...rest, thinking } : rest;
}

/** Shallow per-role merge: a later patch overrides only the keys it names. */
export function mergePolicy(base: Policy | undefined, patch: Policy): Policy {
  const roles: Record<string, RolePolicy> = { ...(base?.roles ?? {}) };
  for (const [role, value] of Object.entries(patch.roles ?? {})) roles[role] = { ...(roles[role] ?? {}), ...value };
  return {
    ...(base ?? {}),
    // Ignore comms patches; preserve only the value already on disk.
    ...(patch.deployLevel !== undefined ? { deployLevel: patch.deployLevel } : {}),
    ...(patch.wipLimit !== undefined ? { wipLimit: patch.wipLimit } : {}),
    ...(patch.distill !== undefined ? { distill: patch.distill } : {}),
    ...(patch.fleetSteer !== undefined ? { fleetSteer: patch.fleetSteer } : {}),
    ...(patch.watchdog !== undefined ? { watchdog: { ...base?.watchdog, ...patch.watchdog } } : {}),
    ...(patch.flowStallMin !== undefined ? { flowStallMin: patch.flowStallMin } : {}),
    ...(patch.landWaitMin !== undefined ? { landWaitMin: patch.landWaitMin } : {}),
    ...(patch.gateTimeoutMin !== undefined ? { gateTimeoutMin: patch.gateTimeoutMin } : {}),
    ...(patch.nudgeAfterMin !== undefined ? { nudgeAfterMin: patch.nudgeAfterMin } : {}),
    ...(patch.restartAfterMin !== undefined ? { restartAfterMin: patch.restartAfterMin } : {}),
    // A deny list replaces the old one whole, so an owner can also clear it with deny: [].
    ...(patch.machines !== undefined ? { machines: patch.machines } : {}),
    ...(Object.keys(roles).length > 0 ? { roles } : {}),
  };
}

/**
 * Where an agent runs: the explicit machine, else the row's, else the clone default, else local. Switchboard,
 * 2026-10-26: rubicon's committed fixtures hold real athlete data, so its policy denies pennywise. A denied explicit or
 * row machine refuses; a denied clone default falls back to local with a note, because nobody asked for it.
 */
export function placeAgent(slug: string, policy: Policy | undefined, action: string, explicit: string | undefined, rowMachine: string | undefined, cloneDefault: string | undefined):
  { machine: string; note?: string } | { refusal: string } {
  const deny = policy?.machines?.deny ?? [];
  const chosen = explicit ?? rowMachine;
  if (chosen !== undefined && deny.includes(chosen)) {
    const rule = `project ${slug} policy machines.deny refuses ${chosen}`;
    return { refusal: explicit === undefined && action !== "launch"
      ? `${rule}; this row lives there and cannot move machines, so close it and launch again with machine: local`
      : `${rule}; use machine: local` };
  }
  if (chosen !== undefined) return { machine: chosen };
  if (cloneDefault !== undefined && deny.includes(cloneDefault))
    return { machine: "local", note: `clone default ${cloneDefault} is denied by project ${slug} policy machines.deny; launching on local` };
  return { machine: cloneDefault ?? "local" };
}

/** The policy in force, every default spelled out, so an owner sees what it is tuning. */
export function effectivePolicy(roster: Roster | undefined, policy: Policy | undefined, project?: string) {
  const limits = silenceLimits(policy);
  const roles = Object.fromEntries(
    Role.literals.map((role) => {
      const alternates = (roster?.roles?.[role]?.alternates ?? []).map(({ model, useFor, avoidFor, skills }) => ({ model, useFor, ...(avoidFor ? { avoidFor } : {}), ...(skills ? { skills } : {}) }));
      return [role, { ...roleDefaults(roster, policy, role, undefined, project), ...(alternates.length ? { alternates } : {}) }];
    }),
  );
  return { fleetSteer: policy?.fleetSteer ?? "follow", watchdog: { progressStallMin: 120, repeatedErrors: 3, errorWindow: 50, turnsWithoutArtifact: 30, model: "cliproxy-codex/gpt-5.6-terra", ...policy?.watchdog }, deployLevel: policy?.deployLevel ?? 1, machines: { deny: policy?.machines?.deny ?? [] }, wipLimit: policy?.wipLimit ?? null, flowStallMin: policy?.flowStallMin ?? 120, landWaitMin: policy?.landWaitMin ?? 30, gateTimeoutMin: policy?.gateTimeoutMin ?? DEFAULT_GATE_TIMEOUT_MIN, comms: policyComms(policy), aliases: modelAliases(roster), nudgeAfterMin: limits.nudgeMs / 60_000, restartAfterMin: limits.restartMs === null ? null : limits.restartMs / 60_000, roles };
}

/** Legacy comms hints decode tolerantly; mergePolicy never writes them. */
export const decodePolicy = Schema.decodeUnknownSync(Policy);
export const decodeProject = Schema.decodeUnknownSync(Project);
export const decodeDeskItem = Schema.decodeUnknownSync(DeskItem);
const DeskInboxDid = Schema.String.check(Schema.isPattern(/^did:[a-z0-9]+:[^\s]+$/u));
export const DeskInboxIdentities = Schema.Struct({ switchboard: DeskInboxDid, phone: DeskInboxDid });
export type DeskInboxIdentities = typeof DeskInboxIdentities.Type;
export const decodeDeskInboxIdentities = Schema.decodeUnknownSync(DeskInboxIdentities);
export const decodeDeskPhoneCards = Schema.decodeUnknownSync(DeskReport.fields.items);
const DeskDateTime = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u), Schema.makeFilter(value => Number.isFinite(Date.parse(value)), { expected: "datetime" }));
export const DeskUrgency = Schema.Literals(["now", "today", "later"]);
export const DeskGuard = Schema.Struct({ class: Schema.Literals(["money", "signature", "outward"]), specifics: Schema.String });
export const DeskAudience = Schema.Literals(["joel-only", "family-ok"]);
export const DeskStakes = Schema.String.check(Schema.isPattern(/^[^\r\n]*$/u));
export const DeskReversible = Schema.Struct({ value: Schema.Boolean, why: Schema.String });
export const DeskAssumes = Schema.Array(Schema.String).check(Schema.isMaxLength(8));
/** The decision-record fields desk_post passes through to the desk-inbox mirror. */
export const DeskDecisionFields = Schema.Struct({
  dueBy: Schema.optionalKey(DeskDateTime), urgency: Schema.optionalKey(DeskUrgency), guard: Schema.optionalKey(DeskGuard),
  audience: Schema.optionalKey(DeskAudience), stakes: Schema.optionalKey(DeskStakes), reversible: Schema.optionalKey(DeskReversible),
  assumes: Schema.optionalKey(DeskAssumes),
});
export type DeskDecisionFields = typeof DeskDecisionFields.Type;
export const decodeDeskDecisionFields = Schema.decodeUnknownSync(DeskDecisionFields);
export const DeskRecordItem = Schema.Struct({
  $type: Schema.Literal("sh.mschf.ratking.desk.item"), project: Schema.String, itemId: Schema.String,
  kind: Schema.Literals(["decision", "approval", "blocked", "done", "fyi"]), title: Schema.String,
  why: Schema.String, body: Schema.String, createdAt: Iso, refs: Schema.Array(Schema.String),
  choices: Schema.Array(Schema.Struct({ key: Schema.String, label: Schema.String, suggest: Schema.String,
    options: Schema.Array(Schema.Struct({ id: Schema.String, label: Schema.String, outcome: Schema.String })).check(Schema.isMinLength(1)),
  })),
  rows: Schema.optionalKey(Schema.Struct({ key: Schema.String, label: Schema.String,
    items: Schema.Array(Schema.Struct({ v: Schema.String, label: Schema.String, on: Schema.Boolean })),
  })), supersedes: Schema.optionalKey(Schema.String),
  // Decision-record fields (rat-king lexicon desk.item). All optional; desk_phone items carry none.
  asker: Schema.optionalKey(Schema.Struct({ name: Schema.String, messageId: Schema.String })),
  dueBy: Schema.optionalKey(DeskDateTime),
  urgency: Schema.optionalKey(DeskUrgency),
  /** Absent means later. Muster only ever writes the Later option's key, never an action. */
  default: Schema.optionalKey(Schema.Literal("later")),
  guard: Schema.optionalKey(DeskGuard),
  audience: Schema.optionalKey(DeskAudience),
  stakes: Schema.optionalKey(DeskStakes),
  reversible: Schema.optionalKey(DeskReversible),
  assumes: Schema.optionalKey(DeskAssumes),
});
export type DeskRecordItem = typeof DeskRecordItem.Type;
export const decodeDeskRecordItem = Schema.decodeUnknownSync(DeskRecordItem);
export const TurnRecord = Schema.Struct({
  $type: Schema.Literal("sh.mschf.agentgraph.turn"),
  agent: Schema.String.check(Schema.isPattern(/^(?:[a-z0-9]+(?:-[a-z0-9]+)*\/)?[a-z][a-z0-9_-]{0,31}$/u)),
  at: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u), Schema.makeFilter(value => Number.isFinite(Date.parse(value)), { expected: "datetime" })),
  session: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
  state: Schema.Literals(["working", "done", "blocked", "idle", "crashed"]),
  turnId: Schema.String.check(Schema.isPattern(/^.+:[0-9]+$/u), Schema.isMaxLength(128)),
  version: Schema.Literal("0.1"),
  stopReason: Schema.optionalKey(Schema.Literals(["stop", "aborted", "error", "length"])),
  reason: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(280))),
  generation: Schema.optionalKey(Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER))),
}).check(Schema.makeFilter(value =>
  value.turnId.startsWith(`${value.session}:`) && Number.isSafeInteger(Number(value.turnId.slice(value.session.length + 1))) &&
  (value.stopReason === undefined || value.state === "done") &&
  (value.reason === undefined || value.state === "blocked" || value.state === "crashed") &&
  (value.generation === undefined || value.state === "crashed"),
  { expected: "session:n turnId; stopReason only on done; reason only on blocked or crashed; generation only on crashed" }));
export type TurnRecord = typeof TurnRecord.Type;
export const decodeTurnRecord = Schema.decodeUnknownSync(TurnRecord);

export const DeskRecordAnswer = Schema.Struct({
  $type: Schema.Literal("sh.mschf.ratking.desk.answer"), project: Schema.String, itemId: Schema.String,
  inReplyTo: Schema.String, values: Schema.Record(Schema.String, Schema.Unknown),
  rows: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)), note: Schema.optionalKey(Schema.String),
  specificsHash: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u))),
  text: Schema.optionalKey(Schema.String),
});
export type DeskRecordAnswer = typeof DeskRecordAnswer.Type;
export const decodeDeskRecordAnswer = Schema.decodeUnknownSync(DeskRecordAnswer);
export const DeskRecordUpdate = Schema.Struct({
  $type: Schema.Literal("sh.mschf.ratking.desk.update"), project: Schema.String, itemId: Schema.String,
  state: Schema.Literals(["resolved", "superseded", "followup"]), text: Schema.optionalKey(Schema.String),
});
export type DeskRecordUpdate = typeof DeskRecordUpdate.Type;
export const decodeDeskRecordUpdate = Schema.decodeUnknownSync(DeskRecordUpdate);
export const DeskRecordReceipt = Schema.Struct({ status: Schema.Literal("delivered"), id: Schema.String,
  seq: Schema.optionalKey(Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1))),
});
export const decodeDeskRecordReceipt = Schema.decodeUnknownSync(DeskRecordReceipt);
/** Read compatibility for existing pending threads; no legacy transport or receipt writer. */
export const LegacyDeskReceipt = Schema.Struct({ receipt: Schema.Struct({ state: Schema.String,
  message: Schema.Struct({ messageId: Schema.String }),
}) });
export const decodeRatkingRecord = Schema.decodeUnknownSync(Schema.Struct({
  id: Schema.String, from: Schema.String, did: Schema.String, verified: Schema.Literal(true),
  record: Schema.Unknown, replyTo: Schema.optionalKey(Schema.String),
}));
export type RatkingRecord = ReturnType<typeof decodeRatkingRecord>;
function deskPhoneStateSchema() {
  const facts = { item: DeskRecordItem, page: Schema.String };
  const sent = { ...facts, messageTid: Schema.String, receipt: Schema.Union([DeskRecordReceipt, LegacyDeskReceipt]) };
  const entry = Schema.Union([
    Schema.Struct({ ...facts, state: Schema.Literal("sending") }),
    Schema.Struct({ ...sent, state: Schema.Literal("pending") }),
    Schema.Struct({ ...sent, state: Schema.Literal("answered"), answer: Schema.Struct({ tid: Schema.String, text: Schema.String }) }),
    Schema.Struct({ ...sent, state: Schema.Literal("resolved") }),
    Schema.Struct({ ...sent, state: Schema.Literal("closed"), updateReceipt: Schema.Union([DeskRecordReceipt, LegacyDeskReceipt]) }),
  ]);
  return Schema.Struct({ identities: DeskInboxIdentities, entries: Schema.Record(Schema.String, entry) });
}
export async function decodeDeskPhoneState(value: unknown) {
  return Schema.decodeUnknownSync(await deskPhoneStateSchema())(value);
}
export async function encodeDeskPhoneState(value: DeskPhoneState) {
  const schema = await deskPhoneStateSchema();
  const decoded = Schema.decodeUnknownSync(Schema.toType(schema))(value);
  return Schema.encodeSync(schema)(decoded);
}
export type DeskPhoneState = Awaited<ReturnType<typeof decodeDeskPhoneState>>;
/** One send of a desk record to desk-inbox: what came back, never retried by itself. */
/** reason is a fixed class, never transport detail: a refusal's text can quote the record. */
export const DeskMirrorReason = Schema.Literals(["delivered", "unknown name", "refused", "timeout", "error", "not loaded", "no message id", "not mirrored", "no receipt", "invalid"]);
export type DeskMirrorReason = typeof DeskMirrorReason.Type;
export const DeskMirrorAttempt = Schema.Struct({ at: Iso, reason: DeskMirrorReason, id: Schema.optionalKey(Schema.String) });
/** uncertain: the send may have arrived (timeout, or delivered with no id). Never resend it without reconciling. */
const mirrorFacts = { state: Schema.Literals(["sent", "unsent", "uncertain"]), attempts: Schema.Array(DeskMirrorAttempt), receipt: Schema.optionalKey(DeskRecordReceipt) };
/** An answer waits as a draft: its inReplyTo is the item's mirror receipt, which may not exist yet. */
export const DeskAnswerDraft = Schema.Struct({ itemId: Schema.String, text: Schema.String, values: Schema.Record(Schema.String, Schema.String),
  specificsHash: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u))) });
export type DeskAnswerDraft = typeof DeskAnswerDraft.Type;
/** The desk-inbox mirror beside one project's queue. Unsent entries wait for an explicit sync. */
export const DeskMirrorState = Schema.Struct({
  items: Schema.Record(Schema.String, Schema.Struct({ ...mirrorFacts, record: DeskRecordItem })),
  answers: Schema.Record(Schema.String, Schema.Struct({ ...mirrorFacts, draft: DeskAnswerDraft })),
});
export type DeskMirrorState = typeof DeskMirrorState.Type;
export const decodeDeskMirrorState = Schema.decodeUnknownSync(DeskMirrorState);
export const encodeDeskMirrorState = Schema.encodeSync(DeskMirrorState);
export type DeskPhoneEntry = DeskPhoneState["entries"][string];
export const decodeAgentName = Schema.decodeUnknownSync(AgentName);
export const decodeSlug = Schema.decodeUnknownSync(Slug);
/** The remote tool-loadout reader's output (tool-loadout.ts). */
export const decodeToolLoadout = Schema.decodeUnknownSync(Schema.Struct({ declared: Schema.Boolean, tools: Schema.Array(Schema.String) }));

/** One verdict from scratch-remove.ts. */
const ScratchVerdict = Schema.Union([
  Schema.Struct({ result: Schema.Literal("absent") }),
  Schema.Struct({ result: Schema.Literal("kept"), why: Schema.String }),
  Schema.Struct({ result: Schema.Literal("proved"), files: Schema.Number, bytes: Schema.Number,
    /** Agent sessions only this folder had, and where their copies are (in a dry run: would be). */
    sessions: Schema.optionalKey(Schema.Struct({ count: Schema.Number, dir: Schema.String })) }),
  Schema.Struct({ result: Schema.Literal("removed"), files: Schema.Number, bytes: Schema.Number,
    /** When the delete itself ran, and how long it waited for a stalled disk. */
    deleted: Schema.optionalKey(Schema.Struct({ from: Schema.String, to: Schema.String, pausedMs: Schema.Number })) }),
]);
export type ScratchVerdict = typeof ScratchVerdict.Type;
export const decodeScratchVerdict = (text: string): ScratchVerdict => Schema.decodeUnknownSync(ScratchVerdict)(JSON.parse(text));

export const TEMP_ROOTS = ["/tmp/", "/private/tmp/", "/var/folders/", "/private/var/folders/", "/Volumes/gate-tmp/"];

/** `/tmp` dies on reboot; a pilot project lost every handoff and runner there. */
export function isTempPath(path: string): boolean {
  const withSlash = path.endsWith("/") ? path : `${path}/`;
  return TEMP_ROOTS.some((root) => withSlash.startsWith(root));
}
