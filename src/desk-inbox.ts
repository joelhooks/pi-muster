import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Effect, Schema } from "effect";
import { decodeDeskItem, decodeRatkingRecord, decodeDeskRecordItem, decodeDeskRecordAnswer, decodeDeskRecordUpdate, decodeDeskInboxIdentities,
  decodeDeskDecisionFields, decodeDeskMirrorState, encodeDeskMirrorState,
  type DeskAnswerDraft, type DeskDecisionFields, type DeskInboxIdentities, type DeskItem, type DeskMirrorReason, type DeskMirrorState, type DeskRecordAnswer, type DeskRecordItem, type DeskRecordUpdate } from "./domain.ts";
import { RatkingMissing } from "./comms-ratking.ts";
import type { CommsDelivery, CommsShape } from "./runtime.ts";
import { FEEDBACK_SCHEMA, LATER, optionsOf, rulingText, rulings, type Feedback, type FeedbackValue, type ReportCard } from "./desk-report.ts";
import type { DeskAnswerInput } from "./switchboard-ops.ts";

export type { DeskInboxIdentities } from "./domain.ts";
export type DeskInboxTransport = Pick<CommsShape, "sendRecord">;
export class DeskInboxError extends Error {
  readonly _tag = "DeskInboxError";
}
const refuse = (reason: string): never => { throw new DeskInboxError(reason); };
const boundary = <A>(f: () => A) => Effect.try({ try: f, catch: error => error instanceof DeskInboxError ? error : new DeskInboxError("Invalid desk record") });
const decodeItem = decodeDeskRecordItem;
const decodeAnswer = decodeDeskRecordAnswer;
const decodeUpdate = decodeDeskRecordUpdate;
const identitiesFrom = (value: unknown): DeskInboxIdentities => {
  try { return { ...decodeDeskInboxIdentities(value) }; }
  catch { return refuse("Desk inbox identities are required and must be did: strings"); }
};

/** Marker counts as a word. Detail belongs in the card body, not the phone summary. */
export function phoneSummary(text: string, limit = 100): string {
  if (limit <= 0) return "";
  const words = text.trim().split(/\s+/).filter(Boolean);
  return words.length <= limit ? text : [...words.slice(0, Math.max(0, limit - 1)), "[trimmed]"].join(" ");
}

/** The only then/outcome translation lives at this edge. No report object is spread into a record. */
export function deskInboxItem(options: { project: string; queueItem: unknown; card: ReportCard; supersedes?: string }): DeskRecordItem {
  const queue = decodeDeskItem(options.queueItem);
  const { card } = options;
  if (card.id !== queue.id || card.extra_ids?.length) refuse("One card must cover exactly one desk item");
  const totalWords = `${queue.title} ${card.why}`.trim().split(/\s+/).filter(Boolean).length;
  const title = totalWords > 100 ? phoneSummary(queue.title, 99) : queue.title;
  const why = phoneSummary(card.why, 100 - title.trim().split(/\s+/).filter(Boolean).length);
  const trimmed = title !== queue.title || why !== card.why;
  const record = decodeItem({
    $type: "sh.mschf.ratking.desk.item", project: options.project, itemId: queue.id,
    kind: queue.kind, title, why, body: trimmed ? [queue.title, card.why, queue.body].filter(Boolean).join("\n\n") : queue.body ?? "",
    choices: card.choices.map(choice => ({ key: choice.key, label: choice.label, suggest: choice.suggest,
      options: choice.options.map(option => ({ id: option.v, label: option.label, outcome: option.then })) })),
    ...(card.rows ? { rows: { key: card.rows.key, label: card.rows.label,
      items: card.rows.items.map(([v, label, on]) => ({ v, label, on })) } } : {}),
    refs: (card.refs ?? []).map(([label]) => label), createdAt: queue.ts,
    ...(options.supersedes !== undefined ? { supersedes: options.supersedes } : {}),
  });
  validateAxes(record);
  return record;
}

function validateAxes(item: DeskRecordItem): void {
  const keys = item.choices.map(choice => choice.key);
  if (item.rows) keys.push(item.rows.key);
  if (keys.includes("t") || new Set(keys).size !== keys.length) refuse("Ambiguous desk axes");
  for (const choice of item.choices) {
    const ids = choice.options.map(option => option.id);
    if (new Set(ids).size !== ids.length || !ids.includes(choice.suggest)) refuse("Invalid desk options or suggestion");
  }
  if (item.rows && new Set(item.rows.items.map(row => row.v)).size !== item.rows.items.length) refuse("Duplicate desk rows");
}

/** Rebuild only the report fields carried by the wire contract; presentation context stays with the owner. */
export function deskInboxCard(value: unknown): ReportCard {
  const item = decodeItem(value);
  validateAxes(item);
  return {
    id: item.itemId, kind: item.kind, title: item.title, why: item.why,
    group: item.project, age: "", timeline: item.body, shows: [], not_shows: [],
    choices: item.choices.map(choice => ({ key: choice.key, label: choice.label, suggest: choice.suggest,
      options: choice.options.map(option => ({ v: option.id, label: option.label, then: option.outcome })) })),
    ...(item.rows ? { rows: { key: item.rows.key, label: item.rows.label,
      items: item.rows.items.map(row => [row.v, row.label, row.on] as const) } } : {}),
    refs: item.refs.map(label => [label, null] as const),
  };
}

export interface PendingDeskItem {
  readonly item: DeskRecordItem;
  /** Persist the send result's tid. Keep only unresolved items in this list. */
  readonly messageTid: string;
  readonly page: string;
}

/** pi-ratking owns cryptography and ack. This edge checks the configured signed phone DID,
 * the pending reference and feedback axes before producing any resolving input. */
export function consumeDeskAnswer(options: {
  identities: DeskInboxIdentities;
  event: unknown;
  pending: readonly PendingDeskItem[];
}) {
  return Effect.gen(function* () {
    const identities = yield* boundary(() => identitiesFrom(options.identities));
    return yield* boundary(() => {
      const message = decodeRatkingRecord(options.event);
      if (message.did !== identities.phone) refuse("Desk answer sender is not allowlisted");
      const answer = decodeAnswer(message.record);
      const pending = options.pending.find(entry => entry.item.project === answer.project && entry.item.itemId === answer.itemId);
      if (!pending) return refuse("Unknown or resolved desk item");
      if (answer.inReplyTo !== pending.messageTid) refuse("Desk answer references a different message");
      const card = deskInboxCard(pending.item);
      const item = decodeItem(pending.item);
      const entries: [string, FeedbackValue][] = [];
      for (const [key, value] of Object.entries(answer.values)) {
        const choice = item.choices.find(axis => axis.key === key);
        if (!choice || typeof value !== "string" || !choice.options.some(option => option.id === value)) refuse("Unknown desk axis or option");
        // value has been checked against the referenced option set.
        if (typeof value === "string") entries.push([key, value]);
      }
      for (const [key, value] of Object.entries(answer.rows ?? {})) {
        if (!item.rows || key !== item.rows.key || !Array.isArray(value) ||
          !value.every(v => typeof v === "string" && item.rows?.items.some(row => row.v === v)) || new Set(value).size !== value.length) refuse("Unknown desk row selection");
        // Decode the validated wire array to a typed feedback value.
        entries.push([key, Schema.decodeUnknownSync(Schema.Array(Schema.String))(value)]);
      }
      if (answer.note !== undefined) entries.push(["t", answer.note]);
      const feedback: Feedback = { schema: FEEDBACK_SCHEMA, page: pending.page,
        items: { [answer.itemId]: Object.fromEntries(entries) } };
      const result = rulings({ schema: "muster-desk-report.items.v1", slug: pending.page, snapshot: "", seed: "", groups: [], items: [card] }, feedback);
      const ruling = result.rulings[0];
      if (!ruling) return refuse("No desk ruling");
      return { feedback, deskAnswer: { project: answer.project, id: answer.itemId, answer: rulingText(ruling) } satisfies DeskAnswerInput, answerTid: message.id };
    });
  });
}

export function deskInboxUpdate(options: { project: string; itemId: string; state: DeskRecordUpdate["state"]; text?: string }): DeskRecordUpdate {
  return decodeUpdate({ $type: "sh.mschf.ratking.desk.update", project: options.project, itemId: options.itemId,
    state: options.state, ...(options.text !== undefined ? { text: phoneSummary(options.text) } : {}) });
}

/** Sends only named, encrypted records. No mailbox, cursor, consumer or lease belongs here. */
export function deskInbox(options: { home: string; comms: DeskInboxTransport; identities: DeskInboxIdentities }) {
  const identities = identitiesFrom(options.identities);
  const send = (record: DeskRecordItem | DeskRecordUpdate) =>
    (options.comms.sendRecord ?? RatkingMissing.sendRecord!)("joel-phone", record, { encrypt: true });
  return {
    sendItem: (input: Parameters<typeof deskInboxItem>[0]) => boundary(() => deskInboxItem(input)).pipe(Effect.flatMap(send)),
    sendUpdate: (input: Parameters<typeof deskInboxUpdate>[0]) => boundary(() => deskInboxUpdate(input)).pipe(Effect.flatMap(send)),
    consumeAnswer: (input: Omit<Parameters<typeof consumeDeskAnswer>[0], "identities">) => consumeDeskAnswer({ ...input, identities }),
  };
}

// ---------- desk-inbox mirror (decision records, step 3) ----------
// The local queue stays the source of truth until rats-nest's desk-inbox service ships. Every send
// here fails open: a refusal becomes one warning line and an unsent entry an explicit sync can resend.

/** The reserved Rat King name of rats-nest's desk queue service. */
export const DESK_INBOX_NAME = "desk-inbox";
const MIRRORED_KINDS: readonly DeskItem["kind"][] = ["decision", "approval", "blocked"];
export const deskMirrored = (kind: DeskItem["kind"]) => MIRRORED_KINDS.includes(kind);

export interface DeskPostChoice {
  readonly key: string;
  readonly label: string;
  /** A label only: a view marks it, nothing ever takes it by default. */
  readonly suggest: string;
  readonly options: ReadonlyArray<{ readonly v: string; readonly label: string; readonly then: string }>;
}
export interface DeskMirrorInput {
  readonly why?: string | undefined;
  readonly choices?: readonly DeskPostChoice[] | undefined;
  readonly fields?: DeskDecisionFields | undefined;
}

const ASK_REF = /^ratking:(\S+)$/u;

/** Map one queue item onto a desk.item record. Later is appended to every choice and is the only default. */
export function deskMirrorItem(options: { project: string; queueItem: DeskItem; askerName?: string | null | undefined; mirror: DeskMirrorInput }): DeskRecordItem {
  const queue = decodeDeskItem(options.queueItem);
  const fields = decodeDeskDecisionFields(options.mirror.fields ?? {});
  const choices = (options.mirror.choices ?? []).map(choice => ({ key: choice.key, label: choice.label, suggest: choice.suggest,
    options: optionsOf(choice).map(option => ({ id: option.v, label: option.label, outcome: option.then })) }));
  const askId = deskMirrorAskId(queue.refs ?? []);
  const record = decodeItem({
    $type: "sh.mschf.ratking.desk.item", project: options.project, itemId: queue.id, kind: queue.kind,
    title: queue.title, why: options.mirror.why?.trim() ?? "", body: queue.body ?? "", choices, refs: [...(queue.refs ?? [])], createdAt: queue.ts,
    // The lexicon's asker names the Rat King ask an answer replies to; without that ask's id there is no asker.
    ...(options.askerName && askId ? { asker: { name: options.askerName, messageId: askId } } : {}),
    ...(choices.length ? { default: LATER } : {}),
    ...fields,
  });
  validateAxes(record);
  if (record.default !== undefined && !record.choices.every(choice => choice.options.some(option => option.id === record.default))) refuse("default must be the Later option");
  return record;
}

/** The Rat King ask a `ratking:<id>` ref names, if any. Only then is an asker worth looking up. */
export const deskMirrorAskId = (refs: readonly string[]) => refs.map(ref => ASK_REF.exec(ref)?.[1]).find(Boolean);
/** Add the asker after the queue write, so the status lookup never delays a plain post. */
export function withDeskAsker(record: DeskRecordItem, name: string | null | undefined): DeskRecordItem {
  const messageId = deskMirrorAskId(record.refs);
  return name && messageId ? decodeItem({ ...record, asker: { name, messageId } }) : record;
}

/** Lowercase hex SHA-256 of NFC specifics, as rat-king's desk-guard computes it. Lone surrogates have no hash. */
export function specificsHash(specifics: string): string {
  if (/\p{Surrogate}/u.test(specifics)) return refuse("guard.specifics holds a lone UTF-16 surrogate; it has no hash");
  return createHash("sha256").update(Buffer.from(specifics.normalize("NFC"), "utf8")).digest("hex");
}

export function deskMirrorAnswer(options: { project: string; draft: DeskAnswerDraft; inReplyTo: string }): DeskRecordAnswer {
  const { draft } = options;
  return decodeAnswer({ $type: "sh.mschf.ratking.desk.answer", project: options.project, itemId: draft.itemId, inReplyTo: options.inReplyTo,
    values: { ...draft.values }, text: draft.text, ...(draft.specificsHash !== undefined ? { specificsHash: draft.specificsHash } : {}) });
}

export const deskMirrorPath = (queue: string) => `${queue.replace(/\.jsonl$/u, "")}.desk-inbox.json`;
const emptyMirror = (): DeskMirrorState => ({ items: {}, answers: {} });
export function readDeskMirror(path: string): DeskMirrorState {
  if (!existsSync(path)) return emptyMirror();
  return decodeDeskMirrorState(JSON.parse(readFileSync(path, "utf8")));
}
/** Read, change and replace in one synchronous step; the record holds plaintext desk text, so 0600. */
function updateDeskMirror(path: string, change: (state: DeskMirrorState) => DeskMirrorState): void {
  const next = encodeDeskMirrorState(change(readDeskMirror(path)));
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(next)}\n`, { flag: "wx", mode: 0o600 });
  renameSync(temp, path);
}

type MirrorTransport = Pick<CommsShape, "sendRecord">;
type MirrorAttempt = DeskMirrorState["items"][string]["attempts"][number];
type MirrorState = DeskMirrorState["items"][string]["state"];
interface MirrorResult {
  readonly state: MirrorState;
  readonly attempt: MirrorAttempt;
  readonly receipt: { readonly status: "delivered"; readonly id: string; readonly seq?: number } | undefined;
}
/** How long a desk command waits on the mirror before calling the send uncertain and moving on. */
export const DESK_MIRROR_TIMEOUT_MS = 15_000;

/** A fixed reason class only. Transport detail can quote the record, so it never reaches a line or the state file. */
function classify(delivery: CommsDelivery): Exclude<DeskMirrorReason, "not mirrored" | "no receipt" | "invalid"> {
  if (delivery.status === "delivered" || delivery.status === "acked") return typeof delivery.id === "string" && delivery.id.length > 0 ? "delivered" : "no message id";
  // accepted or queued: the mailbox may still deliver it, so it is no more certain than a missing id.
  if (delivery.status === "accepted" || delivery.status === "queued") return "no message id";
  const detail = delivery.detail ?? "";
  // No result in time, or Rat King itself could not say: the record may have left, so it is uncertain, never resent blindly.
  if (/^NOT DELIVERED: Timeout\b/u.test(detail)) return "timeout";
  if (/^NOT DELIVERED: Uncertain\b/u.test(detail) || detail === "interrupted") return "error";
  if (/UnknownName/u.test(detail)) return "unknown name";
  if (/pi-ratking not loaded/u.test(detail)) return "not loaded";
  // Only a refusal that proves nothing left this process is unsent; an unrecognised failure may have been delivered.
  if (DEFINITE_REFUSAL.test(detail)) return "refused";
  return "error";
}
/** Rat King refusals made before any request left: not attempted, an invalid or unallowed record, a plaintext desk record, a retired name, a bridge that never took the request. */
const DEFINITE_REFUSAL = /^NOT DELIVERED: (NotAttempted|InvalidRecord|DeskRecordNeedsEncrypt|Retired|TransportError: pi-ratking could not accept)\b|sender session missing|not an allowed record type/u;

const mirrorSend = (comms: MirrorTransport, record: DeskRecordItem | DeskRecordAnswer, now: Date, timeoutMs: number): Effect.Effect<MirrorResult> =>
  Effect.suspend(() => (comms.sendRecord ?? RatkingMissing.sendRecord!)(DESK_INBOX_NAME, record, { encrypt: true })).pipe(
    Effect.timeoutOption(timeoutMs),
    Effect.map((settled): MirrorResult => {
      const at = now.toISOString();
      if (settled._tag === "None") return { state: "uncertain", attempt: { at, reason: "timeout" }, receipt: undefined };
      const delivery = settled.value;
      const reason = classify(delivery);
      const id = typeof delivery.id === "string" && delivery.id.length > 0 ? delivery.id : undefined;
      const attempt = { at, reason, ...(id !== undefined ? { id } : {}) };
      if (reason === "delivered") return { state: "sent", attempt, receipt: { status: "delivered", id: id!,
        ...(typeof delivery.seq === "number" && Number.isInteger(delivery.seq) && delivery.seq >= 1 ? { seq: delivery.seq } : {}) } };
      return { state: reason === "no message id" || reason === "timeout" || reason === "error" ? "uncertain" : "unsent", attempt, receipt: undefined };
    }),
    // A thrown send may or may not have left this process; nothing proves it did not arrive.
    Effect.catchCause(() => Effect.succeed<MirrorResult>({ state: "uncertain", attempt: { at: now.toISOString(), reason: "error" }, receipt: undefined })));

function mirrorLine(what: string, result: Pick<MirrorResult, "state" | "attempt">): string | null {
  if (result.state === "sent") return null;
  if (result.state === "uncertain") return `⚠ desk-inbox mirror uncertain for ${what} (${result.attempt.reason}): it may have been delivered; reconcile before resending. The local queue holds it.`;
  // #352: no such mailbox means the queue service isn't running, which the poster can't fix.
  if (result.attempt.reason === "unknown name") return `desk-inbox mirror not sent for ${what} (unknown name): the desk-inbox service isn't up yet. The local queue holds it; nothing to do.`;
  return `⚠ desk-inbox mirror not sent for ${what} (${result.attempt.reason}). The local queue holds it; an explicit sync can resend it.`;
}
const recordLine = (what: string) => `⚠ desk-inbox mirror attempt for ${what} not recorded; the local queue holds it.`;
const skipLine = (what: string, state: MirrorState) => `desk-inbox mirror skipped for ${what}: already ${state}${state === "uncertain" ? "; reconcile before resending" : ""}.`;
const saveAttempt = (path: string, change: (state: DeskMirrorState) => DeskMirrorState) =>
  Effect.try(() => updateDeskMirror(path, change)).pipe(Effect.as(true), Effect.orElseSucceed(() => false));
const readMirror = (path: string) => Effect.try(() => readDeskMirror(path)).pipe(Effect.orElseSucceed(() => undefined));
/** sent and uncertain entries are never sent again from here; only an explicit sync that reconciles may. */
const settled = (state: MirrorState | undefined): state is "sent" | "uncertain" => state === "sent" || state === "uncertain";
/**
 * Claim an entry before sending: one synchronous read-modify-write marks it uncertain, so an overlapping call
 * sees it settled, and a failed save of the result leaves it uncertain instead of resendable.
 * Returns the prior state, "unsaved" when the claim could not be written (then nothing is sent).
 */
const claimEntry = (path: string, prior: (state: DeskMirrorState) => MirrorState | undefined, mark: (state: DeskMirrorState) => DeskMirrorState) =>
  Effect.try(() => {
    let before: MirrorState | undefined;
    updateDeskMirror(path, state => {
      before = prior(state);
      return settled(before) ? state : mark(state);
    });
    return before;
  }).pipe(Effect.orElseSucceed(() => "unsaved" as const));

/** Send one item record after its queue line exists. Never fails: returns a line, or null when sent. */
export const sendDeskMirrorItem = (options: { comms: MirrorTransport; queuePath: string; record: DeskRecordItem; now: Date; timeoutMs?: number }) => Effect.gen(function* () {
  const { record } = options;
  const what = `${record.project}#${record.itemId}`;
  const path = deskMirrorPath(options.queuePath);
  const previous = yield* claimEntry(path, state => state.items[record.itemId]?.state, state => {
    const entry = state.items[record.itemId];
    return { ...state, items: { ...state.items, [record.itemId]: { state: "uncertain", record, attempts: [...(entry?.attempts ?? [])] } } };
  });
  if (previous === "unsaved") return recordLine(what);
  if (settled(previous)) return skipLine(what, previous);
  const result = yield* mirrorSend(options.comms, record, options.now, options.timeoutMs ?? DESK_MIRROR_TIMEOUT_MS);
  const saved = yield* saveAttempt(path, state => {
    const entry = state.items[record.itemId];
    return { ...state, items: { ...state.items, [record.itemId]: { state: result.state, record,
      attempts: [...(entry?.attempts ?? []), result.attempt], ...(result.receipt ? { receipt: result.receipt } : {}) } } };
  });
  return mirrorLine(what, result) ?? (saved ? null : recordLine(what));
});

/** Send one answer record after its resolving line exists. inReplyTo is the item's mirror receipt; with none, the draft waits. */
export const sendDeskMirrorAnswer = (options: { comms: MirrorTransport; project: string; queuePath: string; draft: DeskAnswerDraft; now: Date; timeoutMs?: number }) => Effect.gen(function* () {
  const { draft } = options;
  const what = `the answer to ${options.project}#${draft.itemId}`;
  const path = deskMirrorPath(options.queuePath);
  const mirror = yield* readMirror(path);
  if (!mirror) return recordLine(what);
  const previous = yield* claimEntry(path, state => state.answers[draft.itemId]?.state, state => {
    const entry = state.answers[draft.itemId];
    return { ...state, answers: { ...state.answers, [draft.itemId]: { state: "uncertain", draft, attempts: [...(entry?.attempts ?? [])] } } };
  });
  if (previous === "unsaved") return recordLine(what);
  if (settled(previous)) return skipLine(what, previous);
  const item = mirror.items[draft.itemId];
  const inReplyTo = item?.receipt?.id;
  const record = inReplyTo === undefined ? undefined
    : yield* Effect.try(() => deskMirrorAnswer({ project: options.project, draft, inReplyTo })).pipe(Effect.orElseSucceed(() => undefined));
  const result: MirrorResult = record ? yield* mirrorSend(options.comms, record, options.now, options.timeoutMs ?? DESK_MIRROR_TIMEOUT_MS)
    : { state: "unsent", receipt: undefined, attempt: { at: options.now.toISOString(), reason: !item ? "not mirrored" : inReplyTo === undefined ? "no receipt" : "invalid" } };
  const saved = yield* saveAttempt(path, state => {
    const entry = state.answers[draft.itemId];
    return { ...state, answers: { ...state.answers, [draft.itemId]: { state: result.state, draft,
      attempts: [...(entry?.attempts ?? []), result.attempt], ...(result.receipt ? { receipt: result.receipt } : {}) } } };
  });
  return mirrorLine(what, result) ?? (saved ? null : recordLine(what));
});
