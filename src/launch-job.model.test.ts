import { testPaths } from "@xstate/test";
import { Effect } from "effect";
import { expect, it } from "vitest";

import { launchJobMachine, stepLaunchJob } from "./machines.ts";
import type { LaunchJobEvent } from "./machines.ts";
import { assertFullModelCoverage, stateSut } from "./model-test-support.ts";

const STATES = ["queued", "running", "succeeded", "failed"] as const;
type State = (typeof STATES)[number];

it("replays every launch job edge through stepLaunchJob", async () => {
  const { coverage } = await testPaths(launchJobMachine, {
    reachable: STATES,
    pathGenerator: "simple",
    sut: stateSut("queued", (state: State, event: LaunchJobEvent) => Effect.runSync(stepLaunchJob("job", state, event))),
  });
  assertFullModelCoverage(coverage, STATES);
});

it("refuses success before running, a second RUN, and every event from a terminal state", () => {
  const refuses = (from: State, event: LaunchJobEvent) => {
    expect(Effect.runSync(Effect.flip(stepLaunchJob("job", from, event)))).toMatchObject({ _tag: "InputError" });
  };
  refuses("queued", { type: "SUCCEED" });
  refuses("running", { type: "RUN" });
  for (const from of ["succeeded", "failed"] as const) {
    for (const type of ["RUN", "SUCCEED", "FAIL"] as const) refuses(from, { type });
  }
});
