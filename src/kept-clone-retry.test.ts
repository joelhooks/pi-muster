import { expect, it } from "vitest";
import { firstFew, KEPT_CLONE_RETRY_MS, retryKeptClone } from "./ops.ts";

const proof = "harvested: landedAs 575aa0a: /clones/a; HEAD 3685f28";
const failed = { at: "2026-11-16T11:34:29.782Z", detail: `${proof}; removal failed: transcript symlink refuses retirement: x` };
const at = Date.parse(failed.at);

it("retries a changed proof at once", () => {
  expect(retryKeptClone(failed, "harvested: landedAs 9999999: /clones/a; HEAD 0000000", at + 1)).toBe(true);
});

it("holds an unchanged proof whose removal failed within the day", () => {
  expect(retryKeptClone(failed, proof, at + KEPT_CLONE_RETRY_MS - 1)).toBe(false);
});

// rats-nest, 2026-12-14: a Nov 16 rescue refusal was fixed upstream but reprinted every pass for four weeks.
it("retries an unchanged proof once the last attempt is a day old", () => {
  expect(retryKeptClone(failed, proof, at + KEPT_CLONE_RETRY_MS)).toBe(true);
  expect(retryKeptClone(failed, proof, Date.parse("2026-12-14T19:00:00Z"))).toBe(true);
});

it("retries when the recorded time does not parse", () => {
  expect(retryKeptClone({ ...failed, at: "not a date" }, proof, at)).toBe(true);
});

it("names twenty items in order and counts the rest", () => {
  const items = Array.from({ length: 5000 }, (_, i) => `"file-${String(i).padStart(4, "0")}"`).reverse();
  expect(firstFew(items)).toMatch(/^"file-0000", "file-0001", .*"file-0019" and 4980 more$/);
  expect(firstFew(items.slice(0, 20))).not.toContain("more");
  expect(firstFew(['"user.txt"'])).toBe('"user.txt"');
});
