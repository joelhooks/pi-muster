import { defineConfig } from "vitest/config";

// Only Muster's own tests: mirrored sources under .agent_sources carry their own suites.
// globalSetup scopes every fixture's tmpdir() to one run root and removes it afterwards.
// Tests spawn real git, node and shells. At load 260 on 56 cores the 5 s default failed healthy tests; a hang still fails.
export default defineConfig({ test: { include: ["src/**/*.test.ts"], globalSetup: ["src/test-tmp.ts"], setupFiles: ["src/test-setup.ts"], testTimeout: 30_000, hookTimeout: 30_000 } });
