import { expect, it } from "vitest";
import { needsRenewal, parseDeskWake, probeRefusal } from "./desk-wake-gate.ts";

const now = Date.parse("2026-12-19T03:00:00Z");

it("admits sleep only when the probe is ok, listed, readable and the chain works", () => {
  expect(probeRefusal({ ok: true, listed: true, healthReadable: true, chainOk: true })).toBeNull();
  expect(probeRefusal({ ok: true, listed: true, healthReadable: false, chainOk: false })).toBe("alarm wake not proven (healthReadable=false, chainOk=false)");
  expect(probeRefusal({ ok: false, error: "inbox missing" })).toBe("inbox missing");
  expect(probeRefusal({ ok: true })).toMatch(/listed=false/);
});

it("lets the canary sleep through a firing chain so the chain can be retried", () => {
  expect(probeRefusal({ ok: true, listed: true, healthReadable: true, chainOk: false }, true)).toBeNull();
  expect(probeRefusal({ ok: true, listed: true, healthReadable: false, chainOk: false }, true)).toBe("alarm wake not proven (healthReadable=false)");
});

it("reads the CLI's last JSON line and treats anything else as a failed call", () => {
  expect(parseDeskWake('noise\n{"ok":true,"listed":true}\n')).toEqual({ ok: true, listed: true });
  expect(parseDeskWake("")).toEqual({ ok: false, error: "desk-wake printed nothing" });
  expect(parseDeskWake("panic").ok).toBe(false);
});

it("renews an unlisted, unexpiring or soon-expiring registration and keeps a fresh one", () => {
  expect(needsRenewal({ ok: true, listed: false }, now)).toBe(true);
  expect(needsRenewal({ ok: true, listed: true, expiresAt: null }, now)).toBe(true);
  expect(needsRenewal({ ok: true, listed: true, expiresAt: "2026-12-19T20:00:00Z" }, now)).toBe(true);
  expect(needsRenewal({ ok: true, listed: true, expiresAt: "2026-12-24T03:00:00Z" }, now)).toBe(false);
  expect(needsRenewal({ ok: false }, now)).toBe(true);
});
