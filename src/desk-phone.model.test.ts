import { testPaths } from "@xstate/test";
import { describe, expect, it } from "vitest";
import { Effect, Exit } from "effect";
import { transition } from "xstate";

import { assertFullModelCoverage } from "./model-test-support.ts";

import { deskPhoneMachine, stepDeskPhone } from "./machines.ts";

const STATES = ["sending", "pending", "answered", "resolved", "closed"] as const;
type S = (typeof STATES)[number];
type E = { type: "SENT" | "ANSWER" | "RESOLVE" | "UPDATE" };
const EVENTS: E[] = [{ type: "SENT" }, { type: "ANSWER" }, { type: "RESOLVE" }, { type: "UPDATE" }];

const at = (value: S) => deskPhoneMachine.resolveState({ value });
const next = (from: S, event: E) => transition(deskPhoneMachine, at(from), event)[0].value as S;
const accepted = (from: S) => EVENTS.filter(event => at(from).can(event)).map(event => event.type);
const ok = (from: S, event: E, to: S) => Exit.isSuccess(Effect.runSyncExit(stepDeskPhone(from, event, to)));

describe("desk phone machine model", () => {
  it("replays every reachable edge through the production wrapper", async () => {
    const { coverage } = await testPaths(deskPhoneMachine, {
      reachable: STATES,
      pathGenerator: "edges",
      sut: {
        projectModel: snapshot => snapshot.value,
        create() {
          let state: S = "sending";
          return {
            send(event, { snapshot }) {
              // stepDeskPhone validates a proposed persisted state; it does not return one.
              Effect.runSync(stepDeskPhone(state, event, snapshot.value));
              state = snapshot.value;
            },
            read: () => state,
          };
        },
      },
    });
    assertFullModelCoverage(coverage, STATES);
  });

  it("persists intent before send: sending accepts only SENT, so no answer or resolve skips the send", () => {
    expect(accepted("sending")).toEqual(["SENT"]);
    expect(next("sending", { type: "SENT" })).toBe("pending");
  });

  it("takes feedback before resolution but allows resolving a pending entry directly", () => {
    expect(accepted("pending")).toEqual(["ANSWER", "RESOLVE"]);
    expect(next("pending", { type: "ANSWER" })).toBe("answered");
    expect(next("pending", { type: "RESOLVE" })).toBe("resolved");
    expect(accepted("answered")).toEqual(["RESOLVE"]);
  });

  it("updates receipts last: UPDATE is accepted only from resolved", () => {
    for (const state of STATES) expect(at(state).can({ type: "UPDATE" }), state).toBe(state === "resolved");
    expect(next("resolved", { type: "UPDATE" })).toBe("closed");
  });

  it("treats closed as final: it accepts no event and stays closed", () => {
    expect(accepted("closed")).toEqual([]);
    for (const event of EVENTS) expect(next("closed", event)).toBe("closed");
  });

  it("never moves backwards: a resolved entry cannot be answered again", () => {
    expect(at("resolved").can({ type: "ANSWER" })).toBe(false);
    expect(at("answered").can({ type: "ANSWER" })).toBe(false);
    expect(at("pending").can({ type: "SENT" })).toBe(false);
  });

  it("rejects a stepDeskPhone claim that names a wrong target or a refused event", () => {
    expect(ok("pending", { type: "ANSWER" }, "resolved")).toBe(false);
    expect(ok("pending", { type: "ANSWER" }, "answered")).toBe(true);
    expect(ok("closed", { type: "UPDATE" }, "closed")).toBe(false);
    expect(ok("sending", { type: "RESOLVE" }, "resolved")).toBe(false);
  });
});
