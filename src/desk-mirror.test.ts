import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import { DESK_INBOX_NAME, deskMirrorItem, deskMirrorPath, readDeskMirror, specificsHash } from "./desk-inbox.ts";
import { queuePath, readDesk } from "./desk.ts";
import { deskPost, projectOpen } from "./ops.ts";
import { Comms, type CommsDelivery } from "./runtime.ts";
import { deskAnswer, registryPath } from "./switchboard-ops.ts";
import { harness, makeRepo, runWith, failWith, type Harness } from "./test-support.ts";

type Sent = { to: string; record: Record<string, unknown> & { $type: string }; options: { encrypt?: boolean } | undefined };

/** A Comms whose record sends and status are ours; everything else is the harness's fake Rat King. */
function mirrorComms(reply: (sent: Sent) => CommsDelivery = () => ({ status: "delivered", id: "3n4item", seq: 4 })) {
  const sent: Sent[] = [];
  const sendRecord = vi.fn((to: string, record: { readonly $type: string }, options?: { readonly encrypt?: boolean }) =>
    Effect.sync(() => { const call = { to, record: record as Sent["record"], options }; sent.push(call); return reply(call); }));
  const status = () => Effect.succeed({ requestId: "r", name: "probe/owner", did: "did:web:owner.example.invalid", reader: "live" as const });
  const provide = <A, E, R>(program: Effect.Effect<A, E, R>) => Effect.gen(function* () {
    const base = yield* Comms;
    return yield* program.pipe(Effect.provideService(Comms, { ...base, sendRecord, status }));
  });
  return { sent, sendRecord, provide };
}

async function project(h: Harness) {
  const dir = makeRepo(join(h.root, "repo"));
  await runWith(h, projectOpen({ dir, slug: "probe", outcome: "o", reviewTrigger: "r", nextAction: "n", space: "w1", sidebar: true, ephemeral: true, musterExtension: h.root, deskExtension: null }));
  mkdirSync(join(h.home, ".local", "state", "muster"), { recursive: true });
  writeFileSync(registryPath(h.home), `${JSON.stringify({ slug: "probe", dir, spaceId: "w1", ts: h.now.toISOString() })}\n`);
  return dir;
}

const choices = [{ key: "path", label: "Path", suggest: "ship", options: [{ v: "ship", label: "Ship", then: "Goes live tonight" }, { v: "hold", label: "Hold", then: "Stays as is" }] }];

describe("desk_post mirrors to desk-inbox", () => {
  it("sends a decision item encrypted to desk-inbox with the mapped fields and records the receipt", async () => {
    const h = harness(); const dir = await project(h); const m = mirrorComms();
    const posted = await runWith(h, m.provide(deskPost(dir, {
      kind: "decision", title: "Ship the probe?", body: "Context", refs: ["ratking:3n4ask", "https://example.invalid/pr/1"],
      why: "It changes a customer email", choices, dueBy: "2026-12-21T17:00:00Z", urgency: "today",
      guard: { class: "outward", specifics: "Hi there.\n\nSR 🐀" }, audience: "joel-only", stakes: "A wrong email to 10k people",
      reversible: { value: false, why: "Sent mail stays sent" }, assumes: ["List is clean"],
    })));
    expect(posted.notes.join("\n")).not.toContain("desk-inbox");
    expect(m.sent).toHaveLength(1);
    const [call] = m.sent;
    expect(call!.to).toBe(DESK_INBOX_NAME);
    expect(call!.options).toEqual({ encrypt: true });
    expect(call!.record).toEqual({
      $type: "sh.mschf.ratking.desk.item", project: "probe", itemId: posted.record.id, kind: "decision",
      title: "Ship the probe?", why: "It changes a customer email", body: "Context", createdAt: posted.record.ts,
      refs: ["ratking:3n4ask", "https://example.invalid/pr/1"],
      choices: [{ key: "path", label: "Path", suggest: "ship", options: [
        { id: "ship", label: "Ship", outcome: "Goes live tonight" }, { id: "hold", label: "Hold", outcome: "Stays as is" },
        { id: "later", label: "Later", outcome: "Nothing happens now; the item stays open." },
      ] }],
      asker: { name: "probe/owner", messageId: "3n4ask" },
      default: "later", dueBy: "2026-12-21T17:00:00Z", urgency: "today",
      guard: { class: "outward", specifics: "Hi there.\n\nSR 🐀" }, audience: "joel-only", stakes: "A wrong email to 10k people",
      reversible: { value: false, why: "Sent mail stays sent" }, assumes: ["List is clean"],
    });
    const path = deskMirrorPath(queuePath("probe", h.home));
    expect(readDeskMirror(path).items[posted.record.id]).toMatchObject({ state: "sent", receipt: { status: "delivered", id: "3n4item", seq: 4 }, attempts: [{ status: "delivered", id: "3n4item" }] });
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it.each(["approval", "blocked"] as const)("mirrors %s items too", async kind => {
    const h = harness(); const dir = await project(h); const m = mirrorComms();
    await runWith(h, m.provide(deskPost(dir, { kind, title: "Need a hand" })));
    expect(m.sent.map(call => [call.to, call.record.kind, call.options?.encrypt])).toEqual([[DESK_INBOX_NAME, kind, true]]);
    // No ask to reply on and no choices: no asker and no default.
    expect(m.sent[0]!.record).not.toHaveProperty("asker");
    expect(m.sent[0]!.record).not.toHaveProperty("default");
  });

  it.each(["fyi", "done"] as const)("does not mirror %s items", async kind => {
    const h = harness(); const dir = await project(h); const m = mirrorComms();
    const posted = await runWith(h, m.provide(deskPost(dir, { kind, title: "Shipped" })));
    expect(m.sendRecord).not.toHaveBeenCalled();
    expect(posted.notes.join("\n")).not.toContain("desk-inbox");
  });

  it.each([
    ["unknown name", () => ({ status: "failed" as const, detail: "UnknownName: desk-inbox" })],
    ["thrown send", () => { throw new Error("socket closed"); }],
    ["delivered without an id", () => ({ status: "delivered" as const })],
  ])("keeps desk_post green on a %s, with one warning line and the attempt recorded", async (_label, reply) => {
    const h = harness(); const dir = await project(h); const m = mirrorComms(reply);
    const posted = await runWith(h, m.provide(deskPost(dir, { kind: "decision", title: "Ship?" })));
    expect(readDesk(queuePath("probe", h.home)).map(item => item.id)).toEqual([posted.record.id]);
    const warnings = posted.notes.filter(note => note.includes("desk-inbox"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^⚠ desk-inbox mirror not sent for probe#\w+: .+\. The local queue holds it/);
    const entry = readDeskMirror(deskMirrorPath(queuePath("probe", h.home))).items[posted.record.id];
    expect(entry).toMatchObject({ state: "unsent", record: { itemId: posted.record.id } });
    expect(entry?.attempts).toHaveLength(1);
    expect(entry).not.toHaveProperty("receipt");
    // Resend is an explicit sync, never a retry inside desk_post.
    expect(m.sendRecord).toHaveBeenCalledOnce();
  });

  it("stays green when pi-ratking is not loaded", async () => {
    const h = harness(); const dir = await project(h);
    const posted = await runWith(h, Effect.gen(function* () {
      const base = yield* Comms;
      const { sendRecord: _drop, ...rest } = base;
      return yield* deskPost(dir, { kind: "blocked", title: "Stuck" }).pipe(Effect.provideService(Comms, rest));
    }));
    expect(posted.notes.some(note => note.startsWith("⚠ desk-inbox mirror not sent") && note.includes("pi-ratking not loaded"))).toBe(true);
  });

  it("refuses bad decision fields before anything is queued or sent", async () => {
    const h = harness(); const dir = await project(h); const m = mirrorComms();
    const bad = [
      { stakes: "two\nlines" }, { dueBy: "tomorrow" }, { assumes: Array.from({ length: 9 }, (_, i) => `a${i}`) },
      { choices: [{ ...choices[0]!, suggest: "nope" }] }, { choices: [{ ...choices[0]!, key: "t" }] },
    ];
    for (const extra of bad) {
      const error = await failWith(h, m.provide(deskPost(dir, { kind: "decision", title: "Ship?", ...extra } as Parameters<typeof deskPost>[1])));
      expect(error.message).toContain("nothing queued");
    }
    expect(readDesk(queuePath("probe", h.home))).toEqual([]);
    expect(m.sendRecord).not.toHaveBeenCalled();
  });
});

describe("default is never an action", () => {
  const queueItem = { id: "d1", ts: "2026-12-19T20:00:00.000Z", from: "owner", kind: "decision" as const, title: "Ship?" };
  it("is Later when there are choices and absent without them", () => {
    expect(deskMirrorItem({ project: "probe", queueItem, mirror: { choices } }).default).toBe("later");
    expect(deskMirrorItem({ project: "probe", queueItem, mirror: {} })).not.toHaveProperty("default");
  });
  it("keeps the suggestion a label even when the suggestion is the first option", () => {
    const record = deskMirrorItem({ project: "probe", queueItem, mirror: { choices } });
    expect(record.choices[0]?.suggest).toBe("ship");
    expect(record.default).not.toBe(record.choices[0]?.suggest);
    expect(record.choices.every(choice => choice.options.some(option => option.id === "later"))).toBe(true);
  });
  it("does not duplicate a Later the caller already gave", () => {
    const withLater = [{ ...choices[0]!, options: [...choices[0]!.options, { v: "later", label: "Not now", then: "Wait" }] }];
    const ids = deskMirrorItem({ project: "probe", queueItem, mirror: { choices: withLater } }).choices[0]!.options.map(option => option.id);
    expect(ids).toEqual(["ship", "hold", "later"]);
  });
});

describe("desk_answer mirrors to desk-inbox", () => {
  it("sends the answer encrypted, replying to the item's mirror message, with no specificsHash for a typed answer", async () => {
    const h = harness(); const dir = await project(h);
    const m = mirrorComms(call => call.record.$type === "sh.mschf.ratking.desk.item" ? { status: "delivered", id: "3n4item" } : { status: "delivered", id: "3n4answer" });
    const posted = await runWith(h, m.provide(deskPost(dir, { kind: "decision", title: "Ship?", choices })));
    const answered = await runWith(h, m.provide(deskAnswer({ project: "probe", id: posted.record.id, answer: " Hold it. " })));
    expect(answered.mirror).toBeNull();
    expect(readDesk(queuePath("probe", h.home)).at(-1)).toMatchObject({ resolves: posted.record.id });
    expect(m.sent).toHaveLength(2);
    expect(m.sent[1]).toEqual({ to: DESK_INBOX_NAME, options: { encrypt: true }, record: {
      $type: "sh.mschf.ratking.desk.answer", project: "probe", itemId: posted.record.id, inReplyTo: "3n4item", values: {}, text: "Hold it.",
    } });
    expect(readDeskMirror(deskMirrorPath(queuePath("probe", h.home))).answers[posted.record.id]).toMatchObject({ state: "sent", receipt: { id: "3n4answer" } });
  });

  it("carries values and specificsHash only when a view showed the specifics", async () => {
    const h = harness(); const dir = await project(h); const m = mirrorComms();
    const specifics = "Caf\u00e9 order: $40.\n\nSR 🐀";
    const posted = await runWith(h, m.provide(deskPost(dir, { kind: "approval", title: "Pay?", choices, guard: { class: "money", specifics } })));
    await runWith(h, m.provide(deskAnswer({ project: "probe", id: posted.record.id, answer: "Path: Ship", values: { path: "ship" }, shownSpecifics: specifics })));
    expect(m.sent[1]!.record).toMatchObject({ values: { path: "ship" }, specificsHash: specificsHash(specifics) });
    // NFC first: the composed and decomposed forms share a hash.
    expect(specificsHash("Cafe\u0301 order: $40.\n\nSR 🐀")).toBe(specificsHash(specifics));
    expect(specificsHash("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(() => specificsHash("bad \ud800")).toThrow("lone UTF-16 surrogate");
  });

  it("keeps desk_answer green when the item was never mirrored or the send fails, and records the attempt", async () => {
    const h = harness(); const dir = await project(h);
    let fail = true;
    const m = mirrorComms(() => fail ? { status: "failed", detail: "UnknownName" } : { status: "delivered", id: "x" });
    const first = await runWith(h, m.provide(deskPost(dir, { kind: "decision", title: "One?" })));
    const unmirrored = await runWith(h, m.provide(deskAnswer({ project: "probe", id: first.record.id, answer: "yes" })));
    expect(unmirrored.mirror).toMatch(/not sent for the answer to probe#\w+: its item has no desk-inbox receipt yet/);
    expect(m.sendRecord).toHaveBeenCalledOnce();
    fail = false;
    const second = await runWith(h, m.provide(deskPost(dir, { kind: "decision", title: "Two?" })));
    fail = true;
    const failed = await runWith(h, m.provide(deskAnswer({ project: "probe", id: second.record.id, answer: "no" })));
    expect(failed.mirror).toContain("failed: UnknownName");
    const state = readDeskMirror(deskMirrorPath(queuePath("probe", h.home)));
    expect(state.answers[first.record.id]).toMatchObject({ state: "unsent", attempts: [{ status: "skipped" }], draft: { text: "yes" } });
    expect(state.answers[second.record.id]).toMatchObject({ state: "unsent", attempts: [{ status: "failed" }] });
    expect(readDesk(queuePath("probe", h.home)).filter(item => item.resolves)).toHaveLength(2);
  });

  it("answers to items posted before the mirror existed say so", async () => {
    const h = harness(); await project(h); const m = mirrorComms();
    mkdirSync(join(h.home, ".local", "state", "herdr-desk"), { recursive: true });
    writeFileSync(queuePath("probe", h.home), `${JSON.stringify({ id: "old1", ts: h.now.toISOString(), from: "desk", kind: "decision", title: "Old?" })}\n`);
    const answered = await runWith(h, m.provide(deskAnswer({ project: "probe", id: "old1", answer: "fine" })));
    expect(answered.mirror).toContain("its item was never mirrored");
    expect(m.sendRecord).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(deskMirrorPath(queuePath("probe", h.home)), "utf8")).answers.old1.state).toBe("unsent");
  });
});
