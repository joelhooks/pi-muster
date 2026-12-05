import { testPaths, propertyTest } from "@xstate/test";
import { constant } from "fast-check";
import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { transition } from "xstate";

import { assertFullModelCoverage, stateSut } from "./model-test-support.ts";

import { LIVE_STATES, PANE_GONE_STATES, PROCESS_STATES, agentMachine, stepAgent } from "./machines.ts";
import type { AgentEvent } from "./machines.ts";

const reportChain = ["reported", "verified", "landed"] as const;
const reportingWorkers = ["running", "silent", "nudged", "restarted"] as const;

const STATES = ["planned", "launching", "running", "silent", "nudged", "restarted", "reported", "verified", "landed", "interrupted", "crashed", "asleep", "restoring", "failed", "closed"] as const;
type S = (typeof STATES)[number];

const EVENTS: AgentEvent[] = [
  { type: "QUEUE_RESTORE" }, { type: "LAUNCH" }, { type: "STARTED" }, { type: "ADOPT" }, { type: "LAUNCH_FAILED" }, { type: "SILENT" },
  { type: "REBIND" }, { type: "CLONE_TARGET_GONE" },
  { type: "NUDGE" }, { type: "RESTART" }, { type: "RESTARTED" }, { type: "ACTIVE" }, { type: "REPORT", paneLive: true }, { type: "VERIFY" },
  { type: "REWORK" }, { type: "LAND" }, { type: "PANE_GONE" }, { type: "CRASH" }, { type: "DRAINED" }, { type: "RESTORE" }, { type: "CLOSE" }, { type: "FAIL" },
];

const at = (value: S) => agentMachine.resolveState({ value });
const next = (from: S, event: AgentEvent) => transition(agentMachine, at(from), event)[0].value as S;
const accepted = (from: S) => EVENTS.filter(event => at(from).can(event));

describe("agent machine model", () => {
  it("replays every reachable edge through the production wrapper", async () => {
    const { coverage } = await testPaths(agentMachine, {
      reachable: STATES,
      pathGenerator: "edges",
      cases: { REPORT: [{ paneLive: true }, { paneLive: false }, {}] },
      sut: stateSut("planned", (state: S, event: AgentEvent) => Effect.runSync(stepAgent("a1", state, event))),
    });
    assertFullModelCoverage(coverage, STATES);
  });

  it("exercises REPORT before and after review with live, dead and unspecified panes", async () => {
    await propertyTest(agentMachine, {
      seed: 1205,
      numRuns: 160,
      maxCommands: 30,
      events: {
        LAUNCH: { generate: constant({}), when: ({ snapshot, event }) => snapshot.can(event) },
        STARTED: { generate: constant({}), when: ({ snapshot, event }) => snapshot.can(event) },
        VERIFY: { generate: constant({}), when: ({ snapshot, event }) => snapshot.can(event) },
        LAND: { generate: constant({}), when: ({ snapshot, event }) => snapshot.can(event) },
        // Do not filter REPORT through can(): a refused report must reach stepAgent too.
        REPORT: [
          { case: "live", generate: constant({ paneLive: true }) },
          { case: "dead", generate: constant({ paneLive: false }) },
          { case: "unspecified", generate: constant({}) },
        ],
      },
      sut: stateSut("planned", (state: S, event: AgentEvent) => {
        const result = stepAgent("a1", state, event);
        if (event.type === "REPORT" && !reportingWorkers.some(worker => worker === state)
          && !(event.paneLive === true && reportChain.some(reported => reported === state))) {
          expect(Effect.runSync(Effect.flip(result))).toMatchObject({ _tag: "IllegalTransition", from: state, event: "REPORT" });
          return state;
        }
        return Effect.runSync(result);
      }),
      invariant: ({ previousSnapshot, event, label }) => {
        if (event?.type !== "REPORT") return;
        const from = previousSnapshot?.value;
        const pane = event.paneLive === true ? "live" : event.paneLive === false ? "dead" : "unspecified";
        if (from === "running" || reportChain.some(reported => reported === from)) label(`${from}:${pane}`);
      },
      expectLabels: Object.fromEntries(["running", ...reportChain].flatMap(state =>
        ["live", "dead", "unspecified"].map(pane => [`${state}:${pane}`, { minCount: 1 }]))),
    });
  });

  it("guards REPORT on a live pane only where a report already happened, so a dead pane cannot re-report", () => {
    for (const state of reportChain) {
      expect(at(state).can({ type: "REPORT", paneLive: false }), state).toBe(false);
      expect(at(state).can({ type: "REPORT" }), state).toBe(false);
    }
    for (const state of reportingWorkers) expect(at(state).can({ type: "REPORT" }), state).toBe(true);
    for (const state of ["planned", "launching", "interrupted", "restoring", "failed", "closed"] as const) expect(at(state).can({ type: "REPORT", paneLive: true }), state).toBe(false);
  });

  it("moves a running agent to reported on REPORT", () => {
    expect(next("running", { type: "REPORT" })).toBe("reported");
  });

  it("closes from every live or restorable state except the transient restoring and the already closed", () => {
    for (const state of STATES.filter(s => s !== "restoring" && s !== "closed")) {
      expect(next(state, { type: "CLOSE" }), state).toBe("closed");
    }
  });

  it("refuses CLOSE from restoring until it settles, and from closed", () => {
    expect(at("restoring").can({ type: "CLOSE" })).toBe(false);
    expect(at("closed").can({ type: "CLOSE" })).toBe(false);
  });

  it("limits departures from closed to restore, explicit rebind, or a missing clone target", () => {
    expect(accepted("closed").map(event => event.type).sort()).toEqual(["CLONE_TARGET_GONE", "QUEUE_RESTORE", "REBIND", "RESTORE"]);
    expect(next("closed", { type: "QUEUE_RESTORE" })).toBe("launching");
    expect(next("closed", { type: "RESTORE" })).toBe("restoring");
    expect(next("closed", { type: "REBIND" })).toBe("running");
    expect(next("closed", { type: "CLONE_TARGET_GONE" })).toBe("failed");
  });

  it("cannot jump from planned or restoring straight to reported, verified or landed", () => {
    for (const state of ["planned", "restoring"] as const) {
      for (const target of ["reported", "verified", "landed"]) {
        expect(accepted(state).map(event => next(state, event)), state).not.toContain(target);
      }
    }
  });

  it("only moves forward through the report chain: reported to verified to landed, never backwards", () => {
    expect(next("reported", { type: "VERIFY" })).toBe("verified");
    expect(next("verified", { type: "LAND" })).toBe("landed");
    expect(at("verified").can({ type: "VERIFY" })).toBe(false);
    expect(at("landed").can({ type: "VERIFY" })).toBe(false);
    expect(at("landed").can({ type: "LAND" })).toBe(false);
    expect(at("reported").can({ type: "LAND" })).toBe(true);
  });

  // ADOPT is reached only by the explicit foreign adopt after its pane-gone and process-gone proof (Rats Nest, 2026-12-04).
  it("requires an explicit restore, close or foreign adopt after a crash", () => {
    expect(accepted("crashed").map(event => event.type).sort()).toEqual(["ADOPT", "CLOSE", "QUEUE_RESTORE", "RESTORE"]);
  });

  it("fails a launch only from launching or restoring", () => {
    const failing = STATES.filter(state => at(state).can({ type: "LAUNCH_FAILED" }));
    expect(failing.sort()).toEqual(["launching", "restoring"]);
    for (const state of failing) expect(next(state, { type: "LAUNCH_FAILED" })).toBe("failed");
  });

  it("accepts PANE_GONE exactly in PANE_GONE_STATES, the set ops.ts uses to record a dead pane", () => {
    const accepting = STATES.filter(state => at(state).can({ type: "PANE_GONE" }));
    expect([...accepting].sort()).toEqual([...PANE_GONE_STATES].sort());
  });

  it("accepts CLOSE in LIVE_STATES except restoring, plus planned, and refuses it in closed", () => {
    const accepting = STATES.filter(state => at(state).can({ type: "CLOSE" }));
    const expected = [...LIVE_STATES.filter(state => state !== "restoring"), "planned"];
    expect([...accepting].sort()).toEqual(expected.sort());
    expect(LIVE_STATES).not.toContain("planned");
    expect(LIVE_STATES).not.toContain("closed");
  });

  it("keeps PROCESS_STATES to the states that die on ordinary pane loss before reporting", () => {
    // An asleep row already expects a missing pane. Only journal loss invokes PANE_GONE there.
    const reportChain = ["reported", "verified", "landed", "asleep"];
    const dyingWithPane = STATES.filter(state => at(state).can({ type: "PANE_GONE" }) && !reportChain.includes(state));
    expect([...PROCESS_STATES].sort()).toEqual([...dyingWithPane].sort());
  });

  it("lets every PROCESS_STATES member except restoring and launching go quiet or report, the way ops.ts treats a running row", () => {
    for (const state of PROCESS_STATES.filter(s => s !== "restoring" && s !== "launching")) {
      expect(at(state).can({ type: "REPORT" }), state).toBe(true);
      expect(at(state).can({ type: "FAIL" }), state).toBe(true);
    }
    expect(at("restoring").can({ type: "REPORT" })).toBe(false);
  });
});
