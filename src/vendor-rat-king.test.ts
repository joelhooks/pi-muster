import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("restart-wave compatibility only", () => {
  it("allows the pinned env-report codec only, not a vendored Rat King transport or legacy fixtures", () => {
    const vendor = fileURLToPath(new URL("./vendor/", import.meta.url));
    const pins = {
      "ratking-lexicon/env-report.ts": "d67f510e8d5cf6969e89cea320915396850cf63198ce672b9697e46f92215394",
      "ratking-lexicon/src/agentgraph.envReport.ts": "f2f26531fb49241af3ac75b815b27c5c4e69ef4dea32b2c0caae8406e762fabc",
      "ratking-lexicon/src/runtime.ts": "1452823d8da89d90abdfffbda143dc37f58e736841d46093d6e01e9a7cb1e2f4",
    };
    // pi-ratking is Muster's only transport (fb2b29b). Vendoring a mailbox client,
    // envelope or transport would bypass the session's single owner for keys, leases and delivery.
    const allowed = ["ratking-lexicon/README.md", ...Object.keys(pins)].sort();
    const files = readdirSync(vendor, { recursive: true, withFileTypes: true })
      .filter(entry => !entry.isDirectory())
      .map(entry => relative(vendor, join(entry.parentPath, entry.name))).sort();
    expect(files).toEqual(allowed);
    for (const [file, hash] of Object.entries(pins)) {
      expect(createHash("sha256").update(readFileSync(join(vendor, file))).digest("hex"), file).toBe(hash);
    }
    expect(existsSync(new URL("./__fixtures__/ratking-v0/", import.meta.url))).toBe(false);
    const pkg = readFileSync(new URL("../package.json", import.meta.url), "utf8");
    expect((pkg.match(/"src\/vendor\/[^"]+"/g) ?? []).sort()).toEqual(allowed.map(file => `"src/vendor/${file}"`));
  });
  it("drops the comms-network restart stand-in once every Pi loads post-fb2b29b code", () => {
    expect(existsSync(new URL("./comms-network.ts", import.meta.url))).toBe(false);
    expect(readFileSync(new URL("../package.json", import.meta.url), "utf8")).not.toContain("comms-network");
  });
});
