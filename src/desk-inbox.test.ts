import { describe, expect, it } from "vitest";
import { deskInboxCard, deskInboxItem, deskInboxUpdate } from "./desk-inbox.ts";
import { phoneItem as item } from "./desk-record-fake.ts";

const card = deskInboxCard(item);
const queue = { id: item.itemId, ts: item.createdAt, from: "sample-owner", kind: item.kind, title: item.title, body: item.body, refs: ["https://private.example.invalid/receipt"] };
const noThen = (value: unknown): void => {
  if (value && typeof value === "object") {
    expect(Object.keys(value)).not.toContain("then");
    for (const child of Object.values(value)) noThen(child);
  }
};

describe("desk inbox record contract edge", () => {
  it("round trips queue and report to an explicit wire record without private ref links", () => {
    const record = deskInboxItem({ project: item.project, queueItem: queue, card });
    expect(record).toEqual(item); expect(deskInboxCard(record)).toEqual(card);
    expect(record.choices[0]?.options[0]?.outcome).toBe(card.choices[0]?.options[0]?.then);
    expect(JSON.stringify(record)).not.toContain("private.example"); noThen(record);
  });
  it("produces resolution updates and other allowed update states", () => {
    for (const state of ["resolved", "superseded", "followup"] as const) {
      const update = deskInboxUpdate({ project: item.project, itemId: item.itemId, state, text: "Resolved" });
      expect(update).toEqual({ $type: "sh.mschf.ratking.desk.update", project: item.project, itemId: item.itemId, state, text: "Resolved" }); noThen(update);
    }
  });
  it("refuses ambiguous cards and suggestions", () => {
    expect(() => deskInboxItem({ project: item.project, queueItem: queue, card: { ...card, extra_ids: ["other"] } })).toThrow("exactly one");
    expect(() => deskInboxItem({ project: item.project, queueItem: queue, card: { ...card, choices: card.choices.map(c => ({ ...c, suggest: "missing" })) } })).toThrow("suggestion");
    expect(() => deskInboxItem({ project: item.project, queueItem: queue, card: { ...card, choices: [...card.choices, ...card.choices] } })).toThrow("Ambiguous");
    expect(() => deskInboxItem({ project: item.project, queueItem: queue, card: { ...card, choices: card.choices.map(c => ({ ...c, key: "t" })) } })).toThrow("Ambiguous");
  });
});
