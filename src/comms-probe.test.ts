import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readerJournalBinding } from "./comms-probe.ts";

// Rats Nest, 2026-12-04 (3n3ug6weqidvx): an absent journal at a guessed state path is not absence.
describe("readerJournalBinding", () => {
  const setup = () => {
    const home = mkdtempSync(join(tmpdir(), "muster-journal-"));
    const write = (path: string, body: string) => {
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, body);
    };
    const journal = (state: string, body: string) => write(join(state, "reader-journals", "proj.desk.json"), body);
    return { home, write, journal, defaultConfig: join(home, ".config/rat-king/pi.json"), defaultState: join(home, ".local/state/rat-king/pi") };
  };

  it("reads the journal from the default state when the default config is readable", () => {
    const s = setup();
    s.write(s.defaultConfig, "{}");
    expect(readerJournalBinding(s.home, "proj/desk")).toEqual({ kind: "absent" });
    s.journal(s.defaultState, JSON.stringify({ session: "old" }));
    expect(readerJournalBinding(s.home, "proj/desk")).toEqual({ kind: "session", session: "old" });
  });

  it("follows an explicit config's custom state, never the default", () => {
    const s = setup();
    const custom = join(s.home, "custom-state");
    const config = join(s.home, "elsewhere.json");
    s.write(config, JSON.stringify({ state: custom }));
    s.journal(custom, JSON.stringify({ session: "custom-owner" }));
    s.journal(s.defaultState, JSON.stringify({ session: "decoy" }));
    expect(readerJournalBinding(s.home, "proj/desk", config)).toEqual({ kind: "session", session: "custom-owner" });
  });

  it.each([
    ["a missing default config", (_s: ReturnType<typeof setup>) => undefined, "is missing"],
    ["a missing explicit config", (s: ReturnType<typeof setup>) => join(s.home, "nope.json"), "is missing"],
    ["a malformed config", (s: ReturnType<typeof setup>) => { s.write(join(s.home, "bad.json"), "{"); return join(s.home, "bad.json"); }, "does not decode"],
    ["a config whose state is not a string", (s: ReturnType<typeof setup>) => { s.write(join(s.home, "num.json"), JSON.stringify({ state: 3 })); return join(s.home, "num.json"); }, "does not decode"],
    ["a relative config path", (_s: ReturnType<typeof setup>) => "rat-king/pi.json", "is relative"],
    ["a relative state path", (s: ReturnType<typeof setup>) => { s.write(join(s.home, "rel.json"), JSON.stringify({ state: "state/pi" })); return join(s.home, "rel.json"); }, "is relative"],
  ])("is unreadable, not absent, with %s", (_label, config, said) => {
    const s = setup();
    s.journal(s.defaultState, JSON.stringify({ session: "old" }));
    const binding = readerJournalBinding(s.home, "proj/desk", config(s));
    expect(binding.kind).toBe("unreadable");
    expect(binding.kind === "unreadable" ? binding.why : "").toContain(said);
  });

  it.each([["names no session", JSON.stringify({ name: "proj/desk" })], ["is not JSON", "{"]])("is unreadable when the journal %s", (said, body) => {
    const s = setup();
    s.write(s.defaultConfig, "{}");
    s.journal(s.defaultState, body);
    const binding = readerJournalBinding(s.home, "proj/desk");
    expect(binding.kind === "unreadable" ? binding.why : binding.kind).toContain(said);
  });
});
