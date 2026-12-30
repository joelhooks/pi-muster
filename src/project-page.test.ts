import { expect, it } from "vitest";
import { decodeProject } from "./domain.ts";
import { brainSummary, PAGE_SECTION_LINES } from "./ops.ts";

const at = "2026-12-30T12:00:00.000Z";
const lane = (slug: string, over: object = {}) => ({ slug, label: `lane ${slug}`, kind: "work", goal: `goal ${slug}`, writeScope: [], repo: null, generated: [], tabId: null, root: null, state: "open", archived: false, createdAt: at, updatedAt: at, ...over });
const row = (name: string, lane: string, state: string) => ({ name, role: "worker", lane, label: name, cwd: `/tmp/${name}`, clone: null, pane: null, sessionId: name, sessionFile: null, profile: { label: name, env: {}, model: "sol", thinking: "medium", compactAt: null, noSkills: true, skills: [], appendSystemPrompt: [], extensions: [], slim: false }, brief: null, parentSessionFile: null, restore: null, state, delivery: "none", restarts: 0, owner: "owner-session", ownerName: "probe/desk", createdAt: at, updatedAt: at });
const packet = (i: number, lane: string, state: string) => ({ id: i.toString(16).padStart(40, "0"), kind: "commit", lane, agent: "done-one", artifact: null, report: `/tmp/r${i}`, checks: [], state, verification: null, landedAs: null, gate: null, supersedes: null, reportedAt: at, updatedAt: at });
const project = (over: object = {}) => decodeProject({ version: 1, slug: "probe", label: "Probe", dir: "/tmp/probe", outcome: "ship", reviewTrigger: "weekly", criticalPath: ["first"], nextAction: "go on", mode: "pr-merge", state: "active", sidebar: "off", ephemeral: false, musterExtension: null, deskExtension: null, spaceId: null, cadenceMinutes: null, lanes: [], agents: [], packets: [], reviews: [], createdAt: at, updatedAt: at, ...over });

it("says what runs, what waits and on whom, what is stuck and what is next", () => {
  const page = brainSummary(project({
    lanes: [lane("a"), lane("b"), lane("c"), lane("d", { state: "proposed" }), lane("e", { state: "closed", closedAt: at })],
    agents: [row("busy", "a", "running"), row("broken", "a", "crashed"), row("done-one", "b", "closed")],
    packets: [packet(1, "b", "verified"), packet(2, "b", "committed")],
  }), [
    { id: "abc", ts: at, from: "probe/desk", kind: "decision", title: "Ship it?" },
    { id: "def", ts: at, from: "probe/desk", kind: "fyi", title: "Just so you know" },
  ]);
  const part = (title: string) => page.split(`## ${title}`)[1]!.split("\n## ")[0]!;
  expect(part("Running")).toContain("`busy`"); expect(part("Running")).not.toContain("broken");
  expect(part("Waiting on Joel")).toContain("Ship it?"); expect(page).not.toContain("Just so you know");
  expect(part("Finished, waiting for a ruling")).toMatch(/^, newest first \(1\)[\s\S]*000000000000[\s\S]*waits on probe\/desk/);
  expect(part("Stuck")).toContain("`broken` crashed");
  expect(part("Open lanes with nobody in them")).toContain("`c`"); expect(part("Open lanes with nobody in them")).not.toContain("`b`");
  expect(part("Next")).toContain("goal d");
  expect(part("Finished lanes")).toContain("lane e");
});

it("stays one page however long the project has run", () => {
  const page = brainSummary(project({
    criticalPath: Array.from({ length: 90 }, (_, i) => `${i + 1}. step ${i + 1}`),
    lanes: Array.from({ length: 500 }, (_, i) => lane(`l${i}`, { state: i % 2 ? "closed" : "open", goal: "x".repeat(5000) })),
    agents: [row("done-one", "l0", "closed")],
    packets: Array.from({ length: 4000 }, (_, i) => packet(i + 1, "l0", i < 300 ? "reported" : "committed")),
  }));
  expect(page.length).toBeLessThan(20_000);
  expect(page).toContain("waiting for a ruling, newest first (300)");
  expect(page).toContain(`and ${300 - PAGE_SECTION_LINES} more`);
  expect(page).toContain(`\n${PAGE_SECTION_LINES}. step ${PAGE_SECTION_LINES}\n\nAnd ${90 - PAGE_SECTION_LINES} more steps.`);
});

it("says the queue is unreadable instead of claiming nothing waits on Joel", () => {
  expect(brainSummary(project(), null)).toContain("Unknown: the desk queue could not be read.");
});
