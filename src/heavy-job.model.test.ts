import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testPaths } from "@xstate/test";
import { expect, it } from "vitest";

import { finishJob, readJobs, registerJob, sampleJobs } from "./heavy-lock.ts";
import { heavyJobMachine } from "./machines.ts";
import { assertFullModelCoverage } from "./model-test-support.ts";

const STATES = ["running", "finished", "lost"] as const;

it("replays both finalization paths against the persisted heavy job", async () => {
  const { coverage } = await testPaths(heavyJobMachine, {
    reachable: STATES,
    pathGenerator: "shortest", // Each terminal state has exactly one incoming edge.
    sut: {
      projectModel: snapshot => snapshot.value,
      create() {
        const home = mkdtempSync(join(tmpdir(), "heavy-job-model-"));
        const options = { home, now: () => 1000 };
        const job = registerJob(options, "model job");
        sampleJobs(options, 1000, () => "");
        return {
          send(event) {
            const exit = event.type === "FINISH" ? 7 : null;
            const terminal = finishJob(options, job, exit, 1200);
            expect(terminal).toMatchObject({ exit });
            // A second finalization, even with the opposite result, is refused
            // without changing the row. finishJob returns the original record.
            expect(finishJob(options, job, exit === null ? 7 : null, 1300)).toEqual(terminal);
            expect(readJobs(home)).toEqual([terminal]);
          },
          read: () => readJobs(home)[0]?.state,
          dispose: () => rmSync(home, { recursive: true, force: true }),
        };
      },
    },
  });
  assertFullModelCoverage(coverage, STATES);
});
