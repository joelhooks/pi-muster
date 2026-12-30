import { decodeDeskRecordItem } from "./domain.ts";

export const phoneItem = decodeDeskRecordItem({
  $type: "sh.mschf.ratking.desk.item", project: "rats-nest", itemId: "sample-001", kind: "decision",
  title: "Ship?", why: "Choose a reversible path", body: "Queue context", createdAt: "2026-10-10T19:00:00.000Z", refs: ["Receipt"],
  choices: [{ key: "path", label: "Path", suggest: "hold", options: [
    { id: "hold", label: "Hold", outcome: "Keep it reversible" }, { id: "ship", label: "Ship", outcome: "Go live" },
  ] }], rows: { key: "checks", label: "Checks", items: [{ v: "codec", label: "Codec", on: true }] },
});
