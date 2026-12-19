import { expect, it } from "vitest";

// Capture at module load: setup must run before modules read the caller's identity.
const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith("MUSTER_") || key.startsWith("RATKING_")));

it("starts test modules without the caller's Muster or Rat King environment", () => {
  // The only Rat King variables setup itself sets point the wake alarm paths at a dead location.
  expect(inherited).toEqual({
    RATKING_DESK_WAKE_INBOX: "/nonexistent/muster-test/desk-wake/requests",
    RATKING_DESK_WAKE_STATUS: "/nonexistent/muster-test/desk-wake/status.json",
  });
});
