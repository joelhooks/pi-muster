import { describe, expect, it } from "vitest";
import { piCompactsFirst, registerCompaction } from "./compact.ts";
import type { PiCompaction } from "./compact.ts";

// MacLeod, 2026-10-17: on drovr-desk-2 compact-at and Pi's own auto-compaction both fired at 400K. compact-at's
// ctx.compact() aborted the run and left the session idle, a wake started a turn, and Pi began a second compaction.
function harness(settings: PiCompaction | undefined, threshold = 400_000) {
  const contextWindow = 1_000_000;
  const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
  const pi = {
    registerFlag: () => {}, registerCommand: () => {}, appendEntry: () => {}, getFlag: () => undefined,
    on: (name: string, handler: (event: unknown, ctx: unknown) => void) => handlers.set(name, handler),
  };
  let tokens = 0;
  let failure: string | undefined;
  const compacted: number[] = [];
  const notes: string[] = [];
  const seen: unknown[] = [];
  const ctx = {
    cwd: "/repo", model: { provider: "claude-bridge", id: "claude-opus-5-5" }, hasUI: true,
    sessionManager: { getEntries: () => [] },
    getContextUsage: () => ({ tokens, contextWindow, percent: null }),
    compact: (options?: { onError?: (error: Error) => void }) => { compacted.push(tokens); if (failure) options?.onError?.(new Error(failure)); },
    ui: { notify: (text: string) => { notes.push(text); } },
  };
  registerCompaction(pi as never, { PI_COMPACT_AT: String(threshold) }, () => {
    const snapshot = settings;
    return (model) => { seen.push(model); return snapshot; };
  });
  handlers.get("session_start")?.({}, ctx);
  const turn = (at: number) => { tokens = at; handlers.get("agent_end")?.({}, ctx); };
  const landed = () => handlers.get("session_compact")?.({}, ctx);
  return {
    turn, landed, compacted, notes, seen,
    fail: (message: string) => { failure = message; },
    setSettings: (value: PiCompaction) => { settings = value; },
  };
}

describe("compact-at and Pi's own auto-compaction", () => {
  it("knows when Pi compacts first, from the window and the reserve", () => {
    expect(piCompactsFirst(400_000, 1_000_000, { enabled: true, reserveTokens: 600_000 })).toBe(400_000);
    expect(piCompactsFirst(400_000, 1_000_000, { enabled: true, reserveTokens: 700_000 })).toBe(300_000);
    expect(piCompactsFirst(400_000, 1_000_000, { enabled: true, reserveTokens: 16_384 })).toBeNull();
    expect(piCompactsFirst(400_000, 1_000_000, { enabled: false, reserveTokens: 600_000 })).toBeNull();
    expect(piCompactsFirst(400_000, 1_000_000, undefined)).toBeNull();
    expect(piCompactsFirst(400_000, 0, { enabled: true, reserveTokens: 600_000 })).toBeNull();
  });
  it("leaves the near-line crossing to Pi and does not double-compact after Pi lands", () => {
    const h = harness({ enabled: true, reserveTokens: 600_000 });
    h.turn(400_200);
    h.turn(408_000);
    expect(h.notes).toEqual(["compact-at: Pi compacts this model at 400000 tokens, inside the run; standing down at 400000"]);
    h.landed();
    h.turn(500_000); // Even if the usage is still high at the first end after Pi lands.
    h.turn(300_000);
    expect(h.compacted).toEqual([]);
    expect(h.seen[0]).toEqual({ provider: "claude-bridge", id: "claude-opus-5-5" });
  });
  it("falls back once beyond Pi's line plus slack when no compaction lands", () => {
    const h = harness({ enabled: true, reserveTokens: 600_000 });
    h.turn(400_200);
    h.turn(416_384);
    expect(h.compacted).toEqual([]);
    h.turn(416_385);
    h.turn(500_000);
    expect(h.compacted).toEqual([416_385]);
    expect(h.notes.filter(note => note.includes("passed with no compaction"))).toEqual([
      "compact-at: Pi's line 400000 passed with no compaction; compacting at 416385",
    ]);
  });
  it("compacts at 500k even with the bridge override and no prior agent_end above compactAt", () => {
    const h = harness({ enabled: true, reserveTokens: 600_000 }, 450_000);
    h.turn(450_000);
    expect(h.compacted).toEqual([]);
    h.turn(500_000);
    expect(h.compacted).toEqual([500_000]);
    expect(h.notes).toEqual(["compact-at: Pi's line 400000 passed with no compaction; compacting at 500000"]);
  });
  it("ignores a lower Pi auto line written to settings after session start", () => {
    const h = harness({ enabled: true, reserveTokens: 16_384 }, 450_000);
    h.setSettings({ enabled: true, reserveTokens: 600_000 });
    h.turn(500_000);
    expect(h.compacted).toEqual([500_000]);
    expect(h.notes).toEqual(["compact-at: 500000 > 450000 tokens, compacting"]);
  });
  it("does not retry a fallback while Pi is already compacting, but retries other failures without repeating the alarm", () => {
    const settings = { enabled: true, reserveTokens: 600_000 };
    const busy = harness(settings, 450_000);
    busy.fail("Compaction already in progress");
    busy.turn(500_000);
    busy.turn(510_000);
    expect(busy.compacted).toEqual([500_000]);
    expect(busy.notes).toContain("compact-at: Pi is already compacting; standing down");

    const broken = harness(settings, 450_000);
    broken.fail("provider exploded");
    broken.turn(500_000);
    broken.turn(510_000);
    expect(broken.compacted).toEqual([500_000, 510_000]);
    expect(broken.notes.filter(note => note.includes("passed with no compaction"))).toHaveLength(1);
    expect(broken.notes).toContain("compact-at: compaction failed: provider exploded");
  });
  it("still compacts when Pi would wait longer, or its compaction is off or unreadable", () => {
    for (const settings of [{ enabled: true, reserveTokens: 16_384 }, { enabled: false, reserveTokens: 600_000 }, undefined]) {
      const h = harness(settings);
      h.turn(450_000);
      expect(h.compacted).toEqual([450_000]);
    }
  });
  // MacLeod, 2026-10-26: flowing-pi ccanary compacted once, then its next run grew past the threshold before any
  // agent_end saw it below, and it never compacted again.
  it("re-arms when a compaction lands, so a long run past the threshold compacts again", () => {
    const h = harness({ enabled: true, reserveTokens: 16_384 });
    h.turn(450_000);
    h.landed();
    h.turn(420_000);
    h.turn(440_000);
    h.turn(480_000);
    expect(h.compacted).toEqual([450_000, 480_000]);
  });
  // Tin-Tin, #35: a kept tail over the threshold would compact on every turn once each landing re-arms.
  it("never compacts on consecutive turns when the kept tail stays over the threshold, and says so once", () => {
    const h = harness({ enabled: true, reserveTokens: 16_384 });
    for (let turn = 0; turn < 7; turn += 1) { h.turn(410_000 + turn); if (h.compacted.length && h.compacted.at(-1) === 410_000 + turn) h.landed(); }
    expect(h.compacted).toEqual([410_000, 410_003, 410_006]);
    expect(h.notes.filter(note => note.includes("still"))).toEqual([
      "compact-at: still 410001 > 400000 tokens after a compaction; trying again in 2 turns. If it repeats, the kept tail exceeds the threshold: raise /compact-at",
      "compact-at: still 410004 > 400000 tokens after a compaction; trying again in 2 turns. If it repeats, the kept tail exceeds the threshold: raise /compact-at",
    ]);
  });
  it("re-arms fully when a turn ends at or below the threshold", () => {
    const h = harness({ enabled: true, reserveTokens: 16_384 });
    h.turn(450_000); h.landed(); h.turn(300_000); h.turn(450_000);
    expect(h.compacted).toEqual([450_000, 450_000]);
  });
  // MacLeod, 2026-10-17: Pi 1.3.0-p4 refuses a manual compaction while its own is running.
  it("treats Pi's own compaction in progress as handled: no retry, no error; other failures retry", () => {
    const busy = harness({ enabled: true, reserveTokens: 16_384 });
    busy.fail("Compaction already in progress");
    busy.turn(450_000);
    busy.turn(460_000);
    expect(busy.compacted).toEqual([450_000]);
    expect(busy.notes).toEqual(["compact-at: 450000 > 400000 tokens, compacting", "compact-at: Pi is already compacting; standing down"]);
    const broken = harness({ enabled: true, reserveTokens: 16_384 });
    broken.fail("provider exploded");
    broken.turn(450_000);
    broken.turn(460_000);
    expect(broken.compacted).toEqual([450_000, 460_000]);
    expect(broken.notes).toContain("compact-at: compaction failed: provider exploded");
  });
  // approval-binder, 2026-12-11: one brief, no agent_end for 22 hours, so compact-at 200000 never fired.
  describe("on a Pi that compacts in-run at a per-session line (p17)", () => {
    const nativeHarness = (refuse?: string) => {
      const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
      const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
      const lines: Array<number | null> = [];
      const pi = {
        registerFlag: () => {}, appendEntry: () => {}, getFlag: () => undefined,
        registerCommand: (name: string, spec: { handler: (args: string, ctx: unknown) => Promise<void> }) => commands.set(name, spec.handler),
        on: (name: string, handler: (event: unknown, ctx: unknown) => void) => handlers.set(name, handler),
        setCompactionThreshold: (tokens: number | null) => { if (refuse) throw new Error(refuse); lines.push(tokens); },
      };
      let tokens = 0;
      const compacted: number[] = [];
      const notes: string[] = [];
      const ctx = {
        cwd: "/repo", model: { provider: "claude-bridge", id: "claude-opus-5-5" }, hasUI: true,
        sessionManager: { getEntries: () => [] },
        getContextUsage: () => ({ tokens, contextWindow: 1_000_000, percent: null }),
        compact: () => { compacted.push(tokens); },
        ui: { notify: (text: string) => { notes.push(text); } },
      };
      registerCompaction(pi as never, { PI_COMPACT_AT: "200000" }, () => () => ({ enabled: true, reserveTokens: 600_000 }));
      handlers.get("session_start")?.({}, ctx);
      return { lines, compacted, notes, turn: (at: number) => { tokens = at; handlers.get("agent_end")?.({}, ctx); }, command: (args: string) => commands.get("compact-at")!(args, ctx) };
    };
    it("hands Pi the role line at session start and never compacts at agent_end itself", () => {
      const h = nativeHarness();
      expect(h.lines).toEqual([200_000]);
      h.turn(260_000); h.turn(260_000); h.turn(390_000);
      expect(h.compacted).toEqual([]);
    });
    it("hands Pi a live /compact-at change, including off", async () => {
      const h = nativeHarness();
      await h.command("150000");
      await h.command("off");
      expect(h.lines).toEqual([200_000, 150_000, null]);
    });
    it("falls back to compacting between runs, and says so, when Pi refuses the line", () => {
      const h = nativeHarness("threshold 200000 is at or above the model's 200000 window");
      expect(h.notes[0]).toContain("Pi refused 200000 in-run");
      h.turn(260_000);
      expect(h.compacted).toEqual([260_000]);
    });
  });
});
