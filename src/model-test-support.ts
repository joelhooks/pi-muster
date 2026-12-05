import { assertTestCoverage } from "@xstate/test";
import type { TestCoverage } from "@xstate/test";
import { expect } from "vitest";

export function stateSut<S extends string, E>(initial: NoInfer<S>, step: (state: S, event: E) => S) {
  return {
    projectModel: (snapshot: { value: unknown }) => snapshot.value,
    create() {
      let state = initial;
      return {
        send(event: E) { state = step(state, event); },
        read: () => state,
      };
    },
  };
}

export function assertFullModelCoverage(coverage: TestCoverage, states: readonly string[]) {
  // The beta considers the universe of serialized states unknown even for
  // flat machines. `reachable` in each campaign names the expected states.
  assertTestCoverage(coverage, { states: 1, stateNodes: 1, transitions: 1, sutComparisons: 1 });
  assertTestCoverage(coverage, { stateNodes: 1, transitions: 1, unknown: "fail" });
  // These dimensions are measured against the current model. Keep a separate
  // expectation for states that would otherwise disappear from the denominator.
  expect(coverage.states.covered).toHaveLength(states.length);
}
