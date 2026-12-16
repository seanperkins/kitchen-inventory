import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";

const context = vm.createContext({ window: {} });
for (const file of ["inventory.js", "product-photos.js", "inventory-view.js"]) {
  vm.runInContext(
    await readFile(new URL(`../${file}`, import.meta.url), "utf8"),
    context,
  );
}
const {
  KITCHEN_SEED: items,
  KITCHEN_PRODUCT_PHOTOS: catalog,
  KITCHEN_DISPLAY: display,
} = context.window;

test("default product reference catalog is an object and productFor rejects mismatched items", () => {
  assert.equal(typeof catalog, "object");
  assert.ok(catalog !== null && !Array.isArray(catalog));
  const vinegar = items.find((i) => i.name === "Apple cider vinegar");
  assert.ok(vinegar);
  catalog[vinegar.id] = {
    name: vinegar.name,
    brand: vinegar.brand,
    asset: "assets/products/sample.jpg",
    source: "https://example.com/product",
  };
  try {
    assert.ok(display.productFor(vinegar));
    assert.equal(display.productFor({ ...vinegar, name: "Rice vinegar" }), null);
    assert.equal(display.productFor({ ...vinegar, brand: "Another brand" }), null);
    assert.equal(display.productFor({ ...vinegar, confidence: "likely" }), null);
    assert.equal(display.productFor({ ...vinegar, confidence: "unknown" }), null);
    assert.ok(
      display.productFor({ ...vinegar, notes: "Almost finished", quantity: 0 }),
    );
  } finally {
    delete catalog[vinegar.id];
  }
});

test("food types group across storage spaces without changing quantities or notes", () => {
  const type = (name) =>
    display.categoryFor(items.find((i) => i.name === name));
  assert.equal(type("Eggs"), type("Oat milk"));
  assert.equal(type("Curry powder"), "Spices & seasonings");
  assert.equal(type("Basil paste"), "Spices & seasonings");
  assert.equal(type("Apple cider vinegar"), "Oils & vinegars");
  assert.equal(type("Cannellini beans"), "Beans & legumes");
  const saved = {
    name: "My own food",
    category: "Custom category",
    notes: "Keep this note",
    quantity: 3,
  };
  const before = JSON.stringify(saved);
  assert.equal(display.categoryFor(saved), "Custom category");
  assert.equal(JSON.stringify(saved), before);
});
