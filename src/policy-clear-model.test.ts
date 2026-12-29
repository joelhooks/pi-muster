import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { expect, it } from "vitest";
import { projectOpen, projectUpdate, splitClearedRoleSettings } from "./ops.ts";
import { load, mutate } from "./store.ts";
import { failWith, harness, runWith } from "./test-support.ts";

it("splits null model/thinking settings off a role patch and leaves everything else to the decoder", () => {
  expect(splitClearedRoleSettings({ roles: { worker: { model: null } } })).toEqual({ policy: undefined, cleared: [{ role: "worker", field: "model" }] });
  expect(splitClearedRoleSettings({ roles: { worker: { thinking: null } } })).toEqual({ policy: undefined, cleared: [{ role: "worker", field: "thinking" }] });
  expect(splitClearedRoleSettings({ wipLimit: 2, roles: { worker: { model: null, thinking: "high" } } })).toEqual({ policy: { wipLimit: 2, roles: { worker: { thinking: "high" } } }, cleared: [{ role: "worker", field: "model" }] });
  expect(splitClearedRoleSettings({ roles: { worker: { model: "openai-codex/gpt-6.1-sol" } } }).cleared).toEqual([]);
});

it.each([
  { patch: { thinking: null }, expected: { model: "openai-codex/gpt-6.1-sol", compactAt: 120000 } },
  { patch: { model: null, thinking: null }, expected: { compactAt: 120000 } },
  { patch: { thinking: null, model: "openai-codex/gpt-6.1-sol" }, expected: { model: "openai-codex/gpt-6.1-sol", compactAt: 120000 } },
])("project_update clears role settings with $patch", async ({ patch, expected }) => {
  const h = harness();
  const dir = join(h.home, "alpha"); mkdirSync(dir, { recursive: true });
  await runWith(h, projectOpen({ dir, slug: "alpha", outcome: "o", reviewTrigger: "r", nextAction: "n", ephemeral: true, createSpace: true }));
  await runWith(h, mutate(dir, p => Effect.succeed([{ ...p, policy: { ...p.policy, comms: "network" as const, roles: { worker: { model: "openai-codex/gpt-6.1-sol", thinking: "medium" as const, compactAt: 120000 }, judge: { thinking: "high" as const } } } }, undefined] as const)));
  await runWith(h, projectUpdate(dir, { policy: { roles: { worker: patch } } }));
  const policy = (await runWith(h, load(dir))).policy;
  expect(policy?.roles?.worker).toEqual(expected);
  expect(policy?.roles?.judge).toEqual({ thinking: "high" });
  expect(policy?.comms).toBe("network");
  const error = await failWith(h, projectUpdate(dir, { policy: { roles: { worker: { model: null, thinking: 42 } } } }));
  expect(error.message).toContain("thinking");
  expect((await runWith(h, load(dir))).policy).toEqual(policy);
});

// A pinned worker model outranks the fleet steer; the Switchboard had no way to unpin one.
it("project_update with roles.worker.model null clears the stored pin and keeps the role's other settings", async () => {
  const h = harness();
  const dir = join(h.home, "alpha"); mkdirSync(dir, { recursive: true });
  await runWith(h, projectOpen({ dir, slug: "alpha", outcome: "o", reviewTrigger: "r", nextAction: "n", ephemeral: true, createSpace: true }));
  await runWith(h, mutate(dir, p => Effect.succeed([{ ...p, policy: { ...p.policy, comms: "network" as const, roles: { worker: { model: "openai-codex/gpt-6.1-sol", thinking: "medium" as const }, desk: { model: "opus" } } } }, undefined] as const)));
  await runWith(h, projectUpdate(dir, { policy: { roles: { worker: { model: null } } } }));
  const policy = (await runWith(h, load(dir))).policy;
  expect(policy?.roles?.worker).toEqual({ thinking: "medium" });
  expect(policy?.roles?.desk).toEqual({ model: "opus" });
  expect(policy?.comms).toBe("network");
});
