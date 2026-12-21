import http from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Effect } from "effect";
import { agentClose, agentLaunchForeground, laneOpen, projectOpen } from "./ops.ts";
import { load } from "./store.ts";
import { harness, makeRepo, runWith } from "./test-support.ts";
import { acquireWorkScope, mirrorPrDisposition, parseWorkRpcExit, releaseWorkScope } from "./work-host.ts";
import type { CloseoutPlan, OpenPull } from "./pr-disposition.ts";

interface CapturedRequest {
  authorization: string | undefined;
  contentType: string | undefined;
  frame: { _tag: string; id: string; tag: string; payload: { target: string; input: Record<string, unknown> } };
}

const startFakeWorkHost = (handler: (frame: CapturedRequest["frame"]) => { status?: number; frame: unknown }) => {
  const requests: CapturedRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        res.writeHead(400);
        res.end();
        return;
      }
      const frame = JSON.parse(raw) as CapturedRequest["frame"];
      requests.push({ authorization: req.headers.authorization, contentType: req.headers["content-type"], frame });
      const reply = handler(frame);
      res.writeHead(reply.status ?? 200, { "content-type": "application/x-ndjson" });
      res.end(`${JSON.stringify(reply.frame)}\n`);
    });
  });
  return new Promise<{ url: string; requests: CapturedRequest[]; close: () => Promise<void> }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}`,
        requests,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
};

const savedEnv = {
  RATKING_WORK_URL: process.env.RATKING_WORK_URL,
  RATKING_WORK_BEARER: process.env.RATKING_WORK_BEARER,
  RATKING_WORK_TIMEOUT_MS: process.env.RATKING_WORK_TIMEOUT_MS,
};

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("work-host client", () => {
  it("skips immediately when RATKING_WORK_URL / RATKING_WORK_BEARER are unset", async () => {
    delete process.env.RATKING_WORK_URL;
    delete process.env.RATKING_WORK_BEARER;
    const outcome = await Effect.runPromise(
      acquireWorkScope({
        repo: "joelhooks/demo",
        branch: "worker/a",
        claimId: "claim-1",
        owner: "demo/a",
        paths: ["src/**"],
      }),
    );
    expect(outcome).toEqual({ kind: "skipped" });
  });

  it("acquires and releases a ScopeLease over WorkApi NDJSON with Bearer auth", async () => {
    const srv = await startFakeWorkHost((frame) => {
      if (frame.tag === "AcquireScope") {
        return {
          frame: {
            _tag: "Exit",
            requestId: frame.id,
            exit: { _tag: "Success", value: { reply: { lease: { epoch: 7, paths: ["src/**"] } }, version: 1 } },
          },
        };
      }
      return {
        frame: {
          _tag: "Exit",
          requestId: frame.id,
          exit: { _tag: "Success", value: { version: 2 } },
        },
      };
    });
    try {
      process.env.RATKING_WORK_URL = srv.url;
      process.env.RATKING_WORK_BEARER = "secret-bearer-test";
      const acquired = await Effect.runPromise(
        acquireWorkScope({
          repo: "joelhooks/demo",
          branch: "worker/alpha",
          claimId: "muster:demo:alpha:1",
          owner: "demo/alpha",
          paths: ["src/**"],
        }),
      );
      expect(acquired).toEqual({
        kind: "acquired",
        lease: { repo: "joelhooks/demo", claimId: "muster:demo:alpha:1", epoch: 7, owner: "demo/alpha", paths: ["src/**"] },
      });
      if (acquired.kind !== "acquired") throw new Error("expected acquired");

      const releaseNote = await Effect.runPromise(releaseWorkScope(acquired.lease));
      expect(releaseNote).toBeNull();
      expect(srv.requests.map((r) => r.frame.tag)).toEqual(["AcquireScope", "ReleaseScope"]);
      expect(srv.requests[0]!.authorization).toBe("Bearer secret-bearer-test");
      expect(srv.requests[0]!.contentType).toBe("application/x-ndjson");
      expect(srv.requests[1]!.frame.payload.input).toEqual({
        claimId: "muster:demo:alpha:1",
        epoch: 7,
        owner: "demo/alpha",
      });
    } finally {
      await srv.close();
    }
  });

  it("refuses with a human-readable conflict message on ScopeConflict", async () => {
    const srv = await startFakeWorkHost((frame) => ({
      frame: {
        _tag: "Exit",
        requestId: frame.id,
        exit: {
          _tag: "Failure",
          cause: {
            reasons: [
              {
                _tag: "Fail",
                error: {
                  _tag: "ScopeConflict",
                  holders: [
                    {
                      owner: "t3/worker-1",
                      branch: "worker/other",
                      workerType: "t3-worktree",
                      overlaps: [{ held: "src/**", requested: "src/ops.ts" }],
                    },
                  ],
                },
              },
            ],
          },
        },
      },
    }));
    try {
      process.env.RATKING_WORK_URL = srv.url;
      process.env.RATKING_WORK_BEARER = "secret-bearer-test";
      const outcome = await Effect.runPromise(
        acquireWorkScope({
          repo: "joelhooks/demo",
          branch: "worker/beta",
          claimId: "muster:demo:beta:1",
          owner: "demo/beta",
          paths: ["src/ops.ts"],
        }),
      );
      expect(outcome.kind).toBe("conflict");
      if (outcome.kind === "conflict") {
        expect(outcome.message).toContain("t3/worker-1");
        expect(outcome.message).toContain("src/ops.ts overlaps src/**");
      }
    } finally {
      await srv.close();
    }
  });

  it("fails open with a warning note when WorkHost is unreachable", async () => {
    process.env.RATKING_WORK_URL = "http://127.0.0.1:1";
    process.env.RATKING_WORK_BEARER = "secret-bearer-test";
    process.env.RATKING_WORK_TIMEOUT_MS = "250";
    const outcome = await Effect.runPromise(
      acquireWorkScope({
        repo: "joelhooks/demo",
        branch: "worker/gamma",
        claimId: "muster:demo:gamma:1",
        owner: "demo/gamma",
        paths: ["src/**"],
      }),
    );
    expect(outcome.kind).toBe("unavailable");
  });

  it("mirrors closed-superseded PR dispositions to WorkHost", async () => {
    const srv = await startFakeWorkHost((frame) => ({
      frame: {
        _tag: "Exit",
        requestId: frame.id,
        exit: { _tag: "Success", value: { version: 1 } },
      },
    }));
    try {
      process.env.RATKING_WORK_URL = srv.url;
      process.env.RATKING_WORK_BEARER = "secret-bearer-test";
      const pull: OpenPull = {
        number: 42,
        url: "https://github.com/joelhooks/demo/pull/42",
        headSha: "a".repeat(40),
        base: "main",
      };
      const plan: Extract<CloseoutPlan, { kind: "act" }> = {
        kind: "act",
        repo: "joelhooks/demo",
        branch: "worker/old",
        disposition: "closed-superseded",
        pulls: [pull],
        close: true,
        desk: false,
        successor: { number: 99, state: "open", merged: false, url: "https://github.com/joelhooks/demo/pull/99" },
        proofs: new Map(),
        note: "replaced by #99",
      };
      const note = await Effect.runPromise(
        mirrorPrDisposition({ plan, pull, actor: "alpha", deskName: "joelhooks/demo/desk", outcome: "closed by Muster" }),
      );
      expect(note).toBeNull();
      expect(srv.requests).toHaveLength(1);
      expect(srv.requests[0]!.frame.tag).toBe("RecordPrDisposition");
      expect(srv.requests[0]!.frame.payload.target).toBe("joelhooks/demo#42");
      expect(srv.requests[0]!.frame.payload.input.disposition).toEqual({
        _tag: "closed-superseded",
        successor: "joelhooks/demo#99",
      });
    } finally {
      await srv.close();
    }
  });

  it("parses Defect RPC frames and Effect 4 array causes cleanly", () => {
    const parsed = parseWorkRpcExit(`${JSON.stringify({ _tag: "Defect", defect: "boom" })}\n`);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.tag).toBe("Defect");

    const arrayCause = parseWorkRpcExit(
      `${JSON.stringify({
        _tag: "Exit",
        requestId: "arr-1",
        exit: { _tag: "Failure", cause: [{ _tag: "Fail", error: { _tag: "ScopeConflict", holders: [] } }] },
      })}\n`,
    );
    expect(arrayCause.ok).toBe(false);
    if (!arrayCause.ok) expect(arrayCause.tag).toBe("ScopeConflict");
  });

  it("enforces ScopeLock on agentLaunchForeground, refuses ScopeConflict, and releases on agentClose", async () => {
    vi.stubEnv("MUSTER_PROJECT", "");
    vi.stubEnv("MUSTER_FLEET_COMPUTE", "off");
    let activeHolder: { owner: string; branch: string; epoch: number; claimId: string } | null = null;
    const srv = await startFakeWorkHost((frame) => {
      if (frame.tag === "AcquireScope") {
        if (activeHolder) {
          return {
            frame: {
              _tag: "Exit",
              requestId: frame.id,
              exit: {
                _tag: "Failure",
                cause: {
                  reasons: [
                    {
                      _tag: "Fail",
                      error: {
                        _tag: "ScopeConflict",
                        holders: [
                          {
                            owner: activeHolder.owner,
                            branch: activeHolder.branch,
                            workerType: "pi-pane",
                            overlaps: [{ held: "src/**", requested: "src/**" }],
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          };
        }
        activeHolder = {
          owner: String(frame.payload.input.owner),
          branch: String(frame.payload.input.branch),
          claimId: String(frame.payload.input.claimId),
          epoch: 1,
        };
        return {
          frame: {
            _tag: "Exit",
            requestId: frame.id,
            exit: { _tag: "Success", value: { reply: { lease: { epoch: 1, paths: ["src/**"] } }, version: 1 } },
          },
        };
      }
      if (frame.tag === "ReleaseScope") {
        activeHolder = null;
        return {
          frame: {
            _tag: "Exit",
            requestId: frame.id,
            exit: { _tag: "Success", value: { version: 2 } },
          },
        };
      }
      return { frame: { _tag: "Exit", requestId: frame.id, exit: { _tag: "Success", value: {} } } };
    });

    try {
      process.env.RATKING_WORK_URL = srv.url;
      process.env.RATKING_WORK_BEARER = "e2e-muster-bearer";
      const h = harness();
      const dir = makeRepo(join(h.root, "repo"));
      await runWith(
        h,
        projectOpen({
          dir,
          slug: "scoped",
          outcome: "enforced scope leases",
          nextAction: "test",
          reviewTrigger: "weekly",
          space: "w1",
          ephemeral: true,
          cadenceMinutes: null,
          musterExtension: dir,
          deskExtension: null,
        }),
      );
      await runWith(h, laneOpen(dir, { slug: "lane-a", label: "🔒 lane-a", goal: "edit src", writeScope: ["src/**"] }));
      await runWith(
        h,
        agentLaunchForeground(dir, {
          action: "launch",
          name: "alpha",
          lane: "lane-a",
          role: "worker",
          label: "🔒 alpha",
          cwd: dir,
          prompt: "work",
        }),
      );

      const afterFirst = await runWith(h, load(dir));
      expect(afterFirst.agents.find((a) => a.name === "alpha")?.scopeLease).toMatchObject({
        repo: "scoped",
        epoch: 1,
        owner: "scoped/alpha",
        paths: ["src/**"],
      });

      await expect(
        runWith(
          h,
          agentLaunchForeground(dir, {
            action: "launch",
            name: "beta",
            lane: "lane-a",
            role: "worker",
            label: "🔒 beta",
            cwd: dir,
            prompt: "collide",
          }),
        ),
      ).rejects.toThrow(/ScopeLock.*scoped\/alpha/);

      await runWith(h, agentClose(dir, { name: "alpha" }));
      const afterClose = await runWith(h, load(dir));
      expect(afterClose.agents.find((a) => a.name === "alpha")?.scopeLease).toBeUndefined();
      expect(activeHolder).toBeNull();
      expect(srv.requests.map((r) => r.frame.tag)).toEqual(["AcquireScope", "AcquireScope", "ReleaseScope"]);
    } finally {
      vi.unstubAllEnvs();
      await srv.close();
    }
  }, 30_000);
});
