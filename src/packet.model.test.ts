import { testPaths } from "@xstate/test";
import { Effect } from "effect";
import { expect, it } from "vitest";

import { packetMachine, stepPacket } from "./machines.ts";
import { assertFullModelCoverage, stateSut } from "./model-test-support.ts";

const STATES = ["reported", "verified", "committed", "rejected", "no_changes"] as const;
type State = (typeof STATES)[number];
type Event = Parameters<typeof stepPacket>[2];

it("replays every packet edge including verification in place and terminal corrections", async () => {
  const { coverage } = await testPaths(packetMachine, {
    reachable: STATES,
    pathGenerator: "edges",
    sut: stateSut("reported", (state: State, event: Event) => Effect.runSync(stepPacket("packet", state, event))),
  });
  assertFullModelCoverage(coverage, STATES);
});

it("requires verification to commit and a correction to reopen terminal packets", () => {
  const refuses = (from: State, event: Event) => {
    expect(Effect.runSync(Effect.flip(stepPacket("packet", from, event)))).toMatchObject({ _tag: "InputError" });
  };
  refuses("reported", { type: "COMMIT" });
  refuses("reported", { type: "CORRECT" });
  refuses("verified", { type: "CORRECT" });
  for (const from of ["committed", "rejected", "no_changes"] as const) {
    for (const type of ["VERIFY", "COMMIT", "REJECT", "NO_CHANGES"] as const) refuses(from, { type });
    expect(Effect.runSync(stepPacket("packet", from, { type: "CORRECT" }))).toBe("verified");
  }
});
