import { testPaths } from "@xstate/test";
import { describe, expect, it } from "vitest";
import { Effect, Exit } from "effect";
import { transition } from "xstate";

import { assertFullModelCoverage, stateSut } from "./model-test-support.ts";

import { projectMachine, stepProject } from "./machines.ts";
import type { ProjectEvent } from "./machines.ts";

const STATES = ["setup", "active", "reviewing", "archived"] as const;
type S = (typeof STATES)[number];
const EVENTS: ProjectEvent[] = [
  { type: "ACTIVATE" }, { type: "REVIEW" }, { type: "REVIEWED" },
  { type: "ARCHIVE", openLanes: 0 }, { type: "ARCHIVE", openLanes: 2 },
];

const at = (value: S) => projectMachine.resolveState({ value });
const next = (from: S, event: ProjectEvent) => transition(projectMachine, at(from), event)[0].value as S;

describe("project machine model", () => {
  it("replays every reachable edge through the production wrapper", async () => {
    const { coverage } = await testPaths(projectMachine, {
      reachable: STATES,
      pathGenerator: "edges",
      cases: { ARCHIVE: [{ openLanes: 0 }] },
      sut: stateSut("setup", (state: S, event: ProjectEvent) => Effect.runSync(stepProject("p1", state, event))),
    });
    assertFullModelCoverage(coverage, STATES);
  });

  it("archives only from reviewing and only when no lane is open", () => {
    expect(next("reviewing", { type: "ARCHIVE", openLanes: 0 })).toBe("archived");
    expect(at("reviewing").can({ type: "ARCHIVE", openLanes: 1 })).toBe(false);
    for (const state of ["setup", "active"] as const) expect(at(state).can({ type: "ARCHIVE", openLanes: 0 }), state).toBe(false);
  });

  it("treats archived as terminal: it accepts no event and stays archived", () => {
    expect(EVENTS.filter(event => at("archived").can(event))).toEqual([]);
    for (const event of EVENTS) expect(next("archived", event)).toBe("archived");
  });

  it("cannot skip activation: setup accepts only ACTIVATE", () => {
    expect(EVENTS.filter(event => at("setup").can(event))).toEqual([{ type: "ACTIVATE" }]);
  });

  it("cycles active to reviewing and back on REVIEWED, but cannot review from setup", () => {
    expect(next("active", { type: "REVIEW" })).toBe("reviewing");
    expect(next("reviewing", { type: "REVIEWED" })).toBe("active");
    expect(at("setup").can({ type: "REVIEW" })).toBe(false);
    expect(at("active").can({ type: "REVIEWED" })).toBe(false);
  });

  it("surfaces a refused event as an IllegalTransition failure from stepProject", () => {
    expect(Exit.isFailure(Effect.runSyncExit(stepProject("p1", "archived", { type: "ACTIVATE" })))).toBe(true);
    expect(Exit.isFailure(Effect.runSyncExit(stepProject("p1", "reviewing", { type: "ARCHIVE", openLanes: 3 })))).toBe(true);
  });
});
