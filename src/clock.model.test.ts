import { testPaths } from "@xstate/test";
import { expect, it, vi } from "vitest";

import { assertFullModelCoverage } from "./model-test-support.ts";
import { ActivityClock, clockMachine } from "./switchboard-flame.ts";

const STATES = ["hidden", "visible", "paused"] as const;

it("replays every clock edge and ignored input through ActivityClock without a UI", async () => {
  vi.useFakeTimers();
  try {
    const { coverage } = await testPaths(clockMachine, {
      reachable: STATES,
      pathGenerator: "edges",
      checkUnhandled: { SHOW: true, HIDE: true, BLUR: true, FOCUS: true },
      sut: {
        projectModel: snapshot => snapshot.value,
        create() {
          const clock = new ActivityClock(() => {}, () => 0);
          return {
            send(event) {
              switch (event.type) {
                case "SHOW": clock.show(true); break;
                case "HIDE": clock.show(false); break;
                case "BLUR": clock.input("\x1b[O"); break;
                case "FOCUS": clock.input("\x1b[I"); break;
              }
            },
            read: () => clock.mode,
            dispose: () => clock.dispose(),
          };
        },
      },
    });
    assertFullModelCoverage(coverage, STATES);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
