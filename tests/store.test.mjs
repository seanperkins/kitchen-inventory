import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { createInventoryStore, StoreCorruptError, StoreValidationError } from "../lib/inventory-store.mjs";

const exec = promisify(execFile);

async function fixture(t, inventoryName = "inventory.json") {
  await mkdir(".tmp", { recursive: true });
  const root = await mkdtemp(".tmp/store-");
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  const inventoryPath = join(dataDir, inventoryName);
  const store = createInventoryStore({ inventoryPath });
  return { root, dataDir, inventoryPath, store, seed: await store.readInventory() };
}

const stockChange = (syncId, changes, rest = {}) => ({ syncId, source: "test", changes, ...rest });
const revisionConflict = error => error.statusCode === 409 && error.code === "revision_conflict";

test("seed reads are independent, side-effect-free and data files are ignored", async t => {
  const { dataDir, store, seed } = await fixture(t);
  assert.equal(seed.source, "seed");
  assert.equal(seed.revision, 1);
  assert.deepEqual(seed.syncLog, []);
  assert.ok(Array.isArray(seed.photos) && seed.items.length > 0);
  seed.items[0].name = "Edited without persisting";
  assert.notEqual((await store.readInventory()).items[0].name, seed.items[0].name);
  await assert.rejects(lstat(dataDir), { code: "ENOENT" });
  const result = await exec("git", ["check-ignore", "data/inventory.json"]);
  assert.equal(result.stdout.trim(), "data/inventory.json");
});

test("first write materializes v2 privately and commits stock and undo metadata together", async t => {
  const { dataDir, inventoryPath, store, seed } = await fixture(t);
  const id = seed.items[0].id;
  const result = await store.consume(stockChange("cook-1", [{ itemId: id, action: "decrement", amount: 9999 }], { recipeSlug: "S4+" }));
  const disk = JSON.parse(await readFile(inventoryPath, "utf8"));
  const item = disk.items.find(item => item.id === id);
  assert.deepEqual([item.quantity, item.status, item.lowStock, item.itemRevision], [0, "out", false, 2]);
  assert.equal(disk.revision, 2);
  assert.equal(disk.source, "disk");
  assert.equal(disk.syncLog[0].recipeSlug, "S4+");
  assert.equal(disk.syncLog[0].undoId, result.undoId);
  assert.deepEqual(disk.syncLog[0].beforeItems[id], seed.items[0]);
  assert.equal(Object.getPrototypeOf(result.inventory.syncLog[0].beforeItems), null);
  assert.equal((await lstat(inventoryPath)).mode & 0o777, 0o600);
  assert.equal((await lstat(dataDir)).mode & 0o777, 0o700);
  assert.deepEqual(await readdir(dataDir), ["inventory.json"]);
});

test("invalid saved contents fail closed on reads and writes", async t => {
  const { dataDir, inventoryPath, store, seed } = await fixture(t);
  await mkdir(dataDir);
  for (const raw of ["{ broken", JSON.stringify({ ...seed, syncLog: [{ undoId: "bad" }] }),
    JSON.stringify({ ...seed, items: [{ ...seed.items[0], photo: 9999 }] })]) {
    await writeFile(inventoryPath, raw);
    await assert.rejects(store.readInventory(), StoreCorruptError);
    await assert.rejects(store.patchItem({ baseRevision: 1, id: seed.items[0].id, patch: { quantity: 2 } }), StoreCorruptError);
    assert.equal(await readFile(inventoryPath, "utf8"), raw);
  }
});

test("invalid mutations never persist and PATCH uses an explicit allowlist", async t => {
  const { store, seed, inventoryPath } = await fixture(t);
  const id = seed.items[0].id;
  for (const patch of [{ expiry: "2026-02-31" }, { quantity: -1 }, { id: "different" },
    { constructor: "blocked" }, JSON.parse('{"__proto__":{}}'), { itemRevision: 10 }]) {
    await assert.rejects(store.patchItem({ baseRevision: 1, id, patch }), StoreValidationError);
    await assert.rejects(lstat(inventoryPath), { code: "ENOENT" });
  }
  const valid = await store.patchItem({ baseRevision: 1, id, patch: { expiry: "0096-02-29" } });
  const original = await readFile(inventoryPath, "utf8");
  await assert.rejects(store.patchItem({ baseRevision: valid.revision, id, patch: { expiry: "1900-02-29" } }), StoreValidationError);
  assert.equal(await readFile(inventoryPath, "utf8"), original);
});

test("v1 imports preserve out/in counts and normalize impossible dates", async t => {
  const { store, seed } = await fixture(t);
  const [first, second] = seed.items;
  const replaced = await store.replaceInventory({ baseRevision: 1, version: 1, items: [
    { ...first, status: "out", quantity: 5, expiry: "2026-02-31" },
    { ...second, status: "in", quantity: 0, expiry: "2028-02-29" },
  ] });
  assert.deepEqual(replaced.items.map(item => [item.status, item.quantity, item.expiry]), [
    ["out", 5, ""], ["in", 0, "2028-02-29"],
  ]);
  assert.equal(replaced.inventory.bulkReplaceRevision, replaced.revision);
  const restocked = await store.restock(stockChange("shop", [{ itemId: first.id, amount: 2 }], { week: 3 }));
  assert.deepEqual(restocked.items.map(item => [item.status, item.quantity, item.shopping]), [
    ["in", 2, false], ["in", 0, second.shopping],
  ]);
  const added = await store.restock(stockChange("new", [{ item: {
    name: "Beans", unit: "can", category: "Beans & legumes", location: "Pantry",
  }, amount: 3 }]));
  assert.equal(added.items.at(-1).confidence, "confirmed");
  assert.equal(added.items.at(-1).quantity, 3);
  assert.equal((await store.undo({ undoId: added.undoId })).items.length, 2);
});

test("UI operations require revision; sync uses optional revision with duplicate-first retries", async t => {
  const { store, seed } = await fixture(t);
  const item = seed.items[0];
  const id = item.id;
  await assert.rejects(store.createItem({ item }), revisionConflict);
  await assert.rejects(store.patchItem({ id, patch: {} }), revisionConflict);
  await assert.rejects(store.deleteItem({ id }), revisionConflict);
  await assert.rejects(store.replaceInventory({ items: seed.items }), revisionConflict);
  const changes = [{ itemId: id, action: "mark_low" }];
  await assert.rejects(store.consume(stockChange("same", changes, { baseRevision: 0 })), revisionConflict);
  const applied = await store.consume(stockChange("same", changes));
  assert.equal(applied.items.find(item => item.id === id).lowStock, true);
  const duplicate = await store.consume(stockChange("same", changes, { baseRevision: 0 }));
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.undoId, applied.undoId);
  assert.equal(duplicate.revision, applied.revision);
  await assert.rejects(store.undo({ undoId: applied.undoId, baseRevision: 1 }), revisionConflict);
  await assert.rejects(store.consume(stockChange("new", [...changes, ...changes])), StoreValidationError);
  await assert.rejects(store.restock(stockChange("another", [{ itemId: id, amount: 1 }, { itemId: id, amount: 2 }])), StoreValidationError);
  assert.equal((await store.readInventory()).revision, 2);
  const created = await store.createItem({ baseRevision: 2, item: { ...item, id: "new-item" } });
  assert.equal(created.item.itemRevision, 3);
  assert.equal((await store.deleteItem({ baseRevision: 3, id: "new-item" })).deleted, true);
});

test("undo is monotonic, single-use, and guards edits, deletion, and backup replacement", async t => {
  const { store, seed } = await fixture(t);
  const [first, second, third] = seed.items;
  const apply = (syncId, itemId) => store.consume(stockChange(syncId, [{ itemId, action: "mark_low" }]));
  const applied = await apply("first", first.id);
  const undone = await store.undo({ undoId: applied.undoId });
  assert.equal(undone.undone, true);
  assert.equal(undone.items[0].itemRevision, 3);
  const retry = await store.undo({ undoId: applied.undoId, baseRevision: 1 });
  assert.equal(retry.alreadyUndone, true);
  assert.equal(retry.revision, undone.revision);
  const edited = await apply("second", second.id);
  await store.patchItem({ baseRevision: edited.revision, id: second.id, patch: { notes: "later edit" } });
  const deleted = await apply("third", third.id);
  await store.deleteItem({ baseRevision: deleted.revision, id: third.id });
  for (const undoId of [edited.undoId, deleted.undoId]) {
    await assert.rejects(store.undo({ undoId }), { statusCode: 409, code: "undo_conflict" });
  }
  assert.equal((await store.readInventory()).items.some(item => item.id === third.id), false);
  const forced = await store.undo({ undoId: deleted.undoId, force: true });
  assert.equal(forced.items.find(item => item.id === third.id).itemRevision, forced.revision);
  const replaced = await apply("fourth", first.id);
  const emptySync = await store.consume(stockChange("empty-before-replace", []));
  await store.replaceInventory({ baseRevision: emptySync.revision, items: seed.items, photos: seed.photos });
  await assert.rejects(store.undo({ undoId: replaced.undoId }), { statusCode: 409, code: "undo_conflict" });
  await assert.rejects(store.undo({ undoId: emptySync.undoId }), { statusCode: 409, code: "undo_conflict" });
});

test("undo and deduplication are bounded to 100 sync entries", async t => {
  const { store } = await fixture(t);
  const first = await store.restock(stockChange("first", []));
  for (let index = 0; index < 100; index++) await store.consume(stockChange(`cook-${index}`, []));
  assert.equal((await store.readInventory()).syncLog.length, 100);
  await assert.rejects(store.undo({ undoId: first.undoId }), { statusCode: 404 });
  const reapplied = await store.restock(stockChange("first", []));
  assert.equal(reapplied.duplicate, false);
});

function inventoryCLI(args, payload) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["scripts/inventory-cli.mjs", ...args]);
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", code => {
      try {
        resolve({ code, data: JSON.parse(code === 0 ? stdout : stderr) });
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.end(payload === undefined ? undefined : JSON.stringify(payload));
  });
}

test("CLI resolves the same custom inventory and serializes independent stale-lock contenders", async t => {
  const { store, seed, dataDir, inventoryPath } = await fixture(t, "custom.json");
  const where = ["--inventory", inventoryPath];
  const stale = join(dataDir, ".inventory.lock");
  await mkdir(dataDir);
  await writeFile(stale, "");
  const past = new Date(Date.now() - 35_000);
  await utimes(stale, past, past);
  const id = seed.items[0].id;
  const result = await Promise.all(Array.from({ length: 8 }, (_, index) => inventoryCLI(
    ["restock", ...where], stockChange(`cli-${index}`, [{ itemId: id, amount: 1 }]),
  )));
  assert.ok(result.every(response => response.code === 0), JSON.stringify(result.map(({ code, data }) => ({ code, error: data.error }))));
  assert.deepEqual(result.map(response => response.data.revision).sort((a,b) => a-b), [2, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal((await store.readInventory()).items[0].quantity, seed.items[0].quantity + 8);

  const consume = await inventoryCLI(["consume", ...where], stockChange("cli-S4", [
    { itemId: id, action: "decrement", amount: 1 },
  ], { recipeSlug: "S4+" }));
  assert.equal(consume.code, 0);
  assert.equal((await inventoryCLI(["undo", ...where], { undoId: consume.data.undoId })).data.undone, true);
  assert.equal((await inventoryCLI(["read", ...where])).data.revision, 11);
  assert.equal((await inventoryCLI(["read", "--data-dir", dataDir])).data.source, "seed");
  assert.deepEqual(await readdir(dataDir), ["custom.json"]);
  await writeFile(inventoryPath, "corrupt");
  const failed = await inventoryCLI(["read", ...where]);
  assert.equal(failed.code, 1);
  assert.equal(failed.data.error, "inventory_corrupt");
});
