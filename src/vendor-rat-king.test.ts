import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("restart-wave compatibility only", () => {
  it("allows the pinned env-report codec only, not a vendored Rat King transport or legacy fixtures", () => {
    const vendor = fileURLToPath(new URL("./vendor/", import.meta.url));
    const allowed = [
      "ratking-lexicon/README.md",
      "ratking-lexicon/env-report.ts",
      "ratking-lexicon/src/agentgraph.envReport.ts",
      "ratking-lexicon/src/runtime.ts",
    ];
    const files = readdirSync(vendor, { recursive: true, withFileTypes: true })
      .filter(entry => !entry.isDirectory())
      .map(entry => relative(vendor, join(entry.parentPath, entry.name))).sort();
    expect(files).toEqual(allowed);
    expect(existsSync(new URL("./__fixtures__/ratking-v0/", import.meta.url))).toBe(false);
    const pkg = readFileSync(new URL("../package.json", import.meta.url), "utf8");
    expect((pkg.match(/"src\/vendor\/[^"]+"/g) ?? []).sort()).toEqual(allowed.map(file => `"src/vendor/${file}"`));
  });
  it("drops the comms-network restart stand-in once every Pi loads post-fb2b29b code", () => {
    expect(existsSync(new URL("./comms-network.ts", import.meta.url))).toBe(false);
    expect(readFileSync(new URL("../package.json", import.meta.url), "utf8")).not.toContain("comms-network");
  });
});
