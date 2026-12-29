import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_ALIASES, deskModelRefusal } from "./models.ts";
import { projectOpen, projectUpdate } from "./ops.ts";
import { failWith, harness, makeRepo, runWith } from "./test-support.ts";

// Joel, 2026-12-06 22:46Z (Switchboard session 01a23c83): "move them, gpt cant be a desl only task workers".
describe("desk-class roles never run on GPT", () => {
  it.each(["desk", "hawk", "boss"] as const)("refuses a %s on every GPT route and alias, quoting Joel", role => {
    for (const model of ["openai-codex/gpt-6.1-sol", "openai-codex/gpt-6-luna:high"]) {
      const refusal = deskModelRefusal(role, model);
      expect(refusal, model).toContain("\"move them, gpt cant be a desl only task workers\"");
      expect(refusal, model).toContain("model: \"opus\"");
    }
    expect(deskModelRefusal(role, "claude-bridge/claude-opus-5-5")).toBeNull();
    expect(deskModelRefusal(role, "opus")).toBeNull();
  });

  it.each(["worker", "judge"] as const)("leaves a %s free to use GPT", role => {
    expect(deskModelRefusal(role, "cliproxy-codex/gpt-6.2-sol")).toBeNull();
  });

  it("project_update refuses a desk-class GPT pin and still accepts worker pins and clearing", async () => {
    const h = harness();
    const dir = makeRepo(join(h.root, "repo"));
    await runWith(h, projectOpen({ dir, slug: "probe", outcome: "o", reviewTrigger: "weekly", nextAction: "n", space: "w1", ephemeral: true }));
    const refused = await failWith(h, projectUpdate(dir, { policy: { roles: { desk: { model: "openai-codex/gpt-6.1-sol" } } } }));
    expect(refused.message).toContain("policy.roles.desk.model");
    expect(refused.message).toContain("gpt cant be a desl only task workers");
    expect(refused.message).toContain("project_update with model: \"opus\"");
    await runWith(h, projectUpdate(dir, { policy: { roles: { worker: { model: "openai-codex/gpt-6.1-sol" } } } }));
    await runWith(h, projectUpdate(dir, { policy: { roles: { desk: { model: null } } } }));
  });
});

describe("Joel's named GPT desk exception", () => {
  it("lets Bastion (security/desk) run on Astra 6.3 and nothing else", () => {
    const bastion = { project: "security", row: "desk" };
    expect(deskModelRefusal("desk", "cliproxy-codex/gpt-6.3-astra", undefined, bastion)).toBeNull();
    expect(deskModelRefusal("desk", "cliproxy-codex/gpt-6.3-astra:max", undefined, bastion)).toBeNull();
    expect(deskModelRefusal("desk", "cliproxy-codex/gpt-6.2-sol", undefined, bastion)).toMatch(/cannot run/);
    expect(deskModelRefusal("desk", "cliproxy-codex/gpt-6.3-astra", undefined, { project: "security", row: "hawk" })).toMatch(/cannot run/);
    expect(deskModelRefusal("desk", "cliproxy-codex/gpt-6.3-astra", undefined, { project: "drovr", row: "desk" })).toMatch(/cannot run/);
    expect(deskModelRefusal("desk", "cliproxy-codex/gpt-6.3-astra")).toMatch(/cannot run/);
    expect(deskModelRefusal("desk", "cliproxy-codex-persistent/gpt-6.3-astra:max", undefined, bastion)).toBeNull();
    expect(deskModelRefusal("desk", "cliproxy-codex-persistent/gpt-6.3-astra", undefined, { project: "drovr", row: "desk" })).toMatch(/cannot run/);
  });
});

describe("mega swarm boss (Joel, 2026-12-18)", () => {
  const aliases = { ...DEFAULT_ALIASES, megaswarm: "cliproxy-codex/gpt-6.3-astra" };
  it("lets a boss run on the megaswarm alias route, by alias or by route", () => {
    expect(deskModelRefusal("boss", "megaswarm", aliases)).toBeNull();
    expect(deskModelRefusal("boss", "cliproxy-codex/gpt-6.3-astra:high", aliases)).toBeNull();
  });
  it("still refuses desks and hawks on it, other GPT bosses, and any boss when no megaswarm alias exists", () => {
    expect(deskModelRefusal("desk", "megaswarm", aliases)).toMatch(/cannot run/);
    expect(deskModelRefusal("hawk", "cliproxy-codex/gpt-6.3-astra", aliases)).toMatch(/cannot run/);
    expect(deskModelRefusal("boss", "cliproxy-codex/gpt-6.2-sol", aliases)).toMatch(/cannot run/);
    expect(deskModelRefusal("boss", "cliproxy-codex/gpt-6.3-astra")).toMatch(/cannot run/);
  });
});
