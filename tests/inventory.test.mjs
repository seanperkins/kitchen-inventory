import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";

const context = vm.createContext({ window: {} });
vm.runInContext(
  await readFile(new URL("../inventory.js", import.meta.url), "utf8"),
  context,
);
const { KITCHEN_SEED: items, KITCHEN_PHOTOS: photos } = context.window;

test("sample seed entries have valid metadata and no bundled personal photos", () => {
  assert.ok(Array.isArray(photos) && photos.length === 0);
  assert.ok(items.length >= 10);
  assert.equal(new Set(items.map((i) => i.id)).size, items.length);
  const locations = new Set(["Pantry", "Fridge", "Cupboards", "Freezer", "Other"]);
  for (const item of items) {
    assert.ok(item.name && item.notes && item.shelf);
    assert.ok(locations.has(item.location), item.location);
    assert.ok(["clear", "likely", "unknown", "confirmed"].includes(item.confidence));
    assert.equal(item.photo, null);
    assert.ok(item.position.every((n) => n >= 0 && n <= 100));
    assert.ok(Number.isInteger(item.quantity) && item.quantity > 0);
    assert.equal(item.expiry, "", "Do not infer expiry dates in seed data");
  }
});

test("sample seed covers core storage locations without duplicate names", () => {
  assert.equal(new Set(items.map((i) => i.name)).size, items.length);
  for (const location of ["Pantry", "Fridge", "Cupboards", "Freezer"]) {
    assert.ok(
      items.some((i) => i.location === location),
      `Expected at least one sample item in ${location}`,
    );
  }
});
