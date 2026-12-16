import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import { createKitchenServer } from "../server.mjs";

const MiB = 1024 * 1024;
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lp0AAAAASUVORK5CYII=",
  "base64",
);

function fakeVision(observed = [{ name: "Test berries", photoIndex: 0, confidence: "clear" }]) {
  return {
    providers: { gemini: true, anthropic: false },
    scan: async () => ({ observed, missingItemIds: [], provider: "gemini", model: "gemini-2.5-flash" }),
  };
}

async function fixture(t, visionClient = fakeVision()) {
  await mkdir(".tmp", { recursive: true });
  const dir = await mkdtemp(".tmp/server-");
  const server = createKitchenServer({
    dataDir: join(dir, "data"),
    port: 0,
    env: {},
    visionClient,
  });
  const port = await server.start();
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });

  function request(method, path, { body, headers = {}, type } = {}) {
    const payload =
      body === undefined || typeof body === "string" || Buffer.isBuffer(body)
        ? body
        : JSON.stringify(body);
    const sent = { host: `127.0.0.1:${port}`, ...headers };
    if (payload !== undefined) {
      sent["content-type"] ??= type ?? "application/json";
      sent["content-length"] = Buffer.byteLength(payload);
    }
    return new Promise((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port, method, path, headers: sent, agent: false },
        (res) => {
          const chunks = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () => {
            const bytes = Buffer.concat(chunks);
            let data;
            try {
              data = JSON.parse(bytes.toString("utf8"));
            } catch {
              data = bytes.toString("utf8");
            }
            resolve({ status: res.statusCode, headers: res.headers, data, bytes });
          });
        },
      );
      req.on("error", reject);
      req.end(payload);
    });
  }
  return { server, port, request };
}

const newItem = (name) => ({
  name,
  brand: "",
  category: "Produce",
  location: "Fridge",
  shelf: "",
  quantity: 2,
  unit: "bags",
  confidence: "confirmed",
  expiry: "",
  notes: "",
  status: "in",
  shopping: false,
  photo: null,
  position: [50, 50],
});

test("listens on loopback and rejects foreign Host headers", async (t) => {
  const { server, port, request } = await fixture(t);
  assert.equal(server.address().address, "127.0.0.1");
  for (const host of ["evil.example:3000", "127.0.0.1", `127.0.0.1:${port + 1}`]) {
    const response = await request("GET", "/api/inventory", { headers: { host } });
    assert.equal(response.status, 403, host);
  }
  const page = await request("GET", "/", { headers: { host: "evil.example" } });
  assert.equal(page.status, 403);
  const local = await request("GET", "/api/health", { headers: { host: `localhost:${port}` } });
  assert.equal(local.status, 200);
});

test("mutations require a same-origin Origin and never send CORS headers", async (t) => {
  const { port, request } = await fixture(t);
  const body = { baseRevision: 1, item: newItem("Kale") };
  for (const origin of ["http://127.0.0.1:3001", "https://evil.example", `https://127.0.0.1:${port}`, "null"]) {
    for (const [method, path] of [["POST", "/api/items"], ["PUT", "/api/inventory"], ["PATCH", "/api/items/x"], ["DELETE", "/api/items/x"]]) {
      const response = await request(method, path, { body, headers: { origin } });
      assert.equal(response.status, 403, `${method} ${origin}`);
      assert.equal(response.headers["access-control-allow-origin"], undefined);
    }
  }
  const preflight = await request("OPTIONS", "/api/items", { headers: { origin: "https://evil.example" } });
  assert.equal(preflight.headers["access-control-allow-origin"], undefined);
  const same = await request("POST", "/api/items", { body, headers: { origin: `http://localhost:${port}` } });
  assert.equal(same.status, 200);
  assert.equal(same.headers["access-control-allow-origin"], undefined);
});

test("mutations require JSON, and DELETE accepts a bodyless If-Match", async (t) => {
  const { request } = await fixture(t);
  for (const [method, path] of [["POST", "/api/items"], ["PUT", "/api/inventory"], ["PATCH", "/api/items/x"], ["POST", "/api/sync/undo"], ["DELETE", "/api/items/x"]]) {
    const response = await request(method, path, { body: "{}", type: "text/plain" });
    assert.equal(response.status, 415, `${method} ${path}`);
  }
  const bad = await request("POST", "/api/items", { body: "{" });
  assert.equal(bad.status, 400);
  const created = await request("POST", "/api/items", {
    body: { baseRevision: 1, item: newItem("Kale") },
    type: "application/json; charset=utf-8",
  });
  const path = `/api/items/${created.data.item.id}`;
  assert.equal((await request("DELETE", path)).status, 409);
  assert.equal((await request("DELETE", path, { headers: { "if-match": '"1"' } })).status, 409);
  const deleted = await request("DELETE", path, { headers: { "if-match": 'W/"2"' } });
  assert.equal(deleted.status, 200);
  assert.equal(deleted.data.revision, 3);
  const second = deleted.data.items[0].id;
  const viaBody = await request("DELETE", `/api/items/${second}`, { body: { baseRevision: 3 } });
  assert.equal(viaBody.status, 200);
});

test("traversal and private files are rejected", async (t) => {
  const { request } = await fixture(t);
  const attempts = [
    ["GET", "/api/photos/..%2F..%2Fpackage.json", 400],
    ["GET", "/api/scans/..%2F..%2Fpackage", 400],
    ["GET", "/api/scans/..%2F..%2Fpackage/photos/x", 400],
    ["POST", "/api/scans/..%2F..%2Fpackage/apply", 400],
    ["GET", "/api/photos/%E0%A4%A", 400],
    ["GET", "/data/inventory.json", 404],
    ["GET", "/package.json", 404],
    ["GET", "/lib/inventory-store.mjs", 404],
    ["GET", "/server.mjs", 404],
    ["GET", "/.git/config", 404],
    ["GET", "/assets/products/..%2F..%2F..%2Fpackage.json", 404],
    ["GET", "/IMG_2915.jpeg", 404],
    ["POST", "/index.html", 404],
  ];
  for (const [method, path, status] of attempts) {
    const response = await request(method, path, method === "POST" ? { body: {} } : {});
    assert.equal(response.status, status, path);
  }
  for (const path of ["/", "/app.js", "/inventory.js"]) {
    assert.equal((await request("GET", path)).status, 200, path);
  }
});

test("body limits are enforced per route", async (t) => {
  const { port, request } = await fixture(t);
  const declared = (method, path, length) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port, method, path, agent: false, headers: { "content-type": "application/json", "content-length": length } },
        (res) => {
          resolve(res.statusCode);
          req.destroy();
        },
      );
      req.on("error", reject);
      req.write("{");
    });
  assert.equal(await declared("POST", "/api/items", 2 * MiB + 1), 413);
  assert.equal(await declared("PUT", "/api/inventory", 10 * MiB + 1), 413);
  assert.equal(await declared("POST", "/api/photos/scan", 24 * MiB + 1), 413);
  const scan = await request("POST", "/api/photos/scan", { body: { pad: "a".repeat(3 * MiB) } });
  assert.equal(scan.status, 400);

  const chunked = await new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method: "POST", path: "/api/items", agent: false, headers: { "content-type": "application/json" } },
      (res) => resolve(res.statusCode),
    );
    req.on("error", reject);
    req.write(Buffer.alloc(2 * MiB + 1, "a"));
  });
  assert.equal(chunked, 413);

  const items = Array.from({ length: 1600 }, (_, i) => ({ ...newItem(`Item ${i}`), id: `big-${i}`, notes: "n".repeat(2000) }));
  const backup = JSON.stringify({ baseRevision: 1, version: 1, items });
  assert.ok(backup.length > 3 * MiB);
  const restored = await request("PUT", "/api/inventory", { body: backup });
  assert.equal(restored.status, 200);
  assert.equal(restored.data.items.length, 1600);
});

test("health and inventory reads expose no undo snapshots", async (t) => {
  const { request } = await fixture(t);
  const health = await request("GET", "/api/health");
  assert.deepEqual(
    [health.data.ok, health.data.service, health.data.version, health.data.revision, health.data.source],
    [true, "kitchen-inventory", 2, 1, "seed"],
  );
  assert.deepEqual(health.data.providers, { gemini: true, anthropic: false });
  assert.equal(health.headers["cache-control"], "no-store");
  assert.equal(health.headers["x-content-type-options"], "nosniff");
  const { data } = await request("GET", "/api/inventory");
  const id = data.items[0].id;
  const consumed = await request("POST", "/api/sync/consume", {
    body: { syncId: "cook-1", source: "test", recipeSlug: "S4+", changes: [{ itemId: id, action: "mark_low" }] },
  });
  assert.equal(consumed.status, 200);
  assert.equal(consumed.data.items.find((item) => item.id === id).lowStock, true);
  const repeat = await request("POST", "/api/sync/consume", {
    body: { syncId: "cook-1", source: "test", changes: [] },
  });
  assert.equal(repeat.data.duplicate, true);
  const restocked = await request("POST", "/api/sync/restock", {
    body: { syncId: "shop-1", source: "test", changes: [{ itemId: id, amount: 1 }] },
  });
  assert.equal(restocked.status, 200);
  const after = (await request("GET", "/api/inventory")).data;
  assert.deepEqual(Object.keys(after).sort(), ["items", "photos", "recentSyncs", "revision", "source", "updatedAt", "version"]);
  assert.equal(after.recentSyncs.length, 2);
  assert.ok(after.recentSyncs.every((entry) => entry.undoId && !("beforeItems" in entry)));
  const blocked = await request("POST", "/api/sync/undo", { body: { undoId: consumed.data.undoId } });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.data.error, "undo_conflict");
  assert.equal(blocked.data.inventory.syncLog, undefined);
});

test("items, scan, apply, photos and undo work end to end", async (t) => {
  const { request } = await fixture(t);
  const created = await request("POST", "/api/items", { body: { baseRevision: 1, item: newItem("Kale") } });
  const id = created.data.item.id;
  const patched = await request("PATCH", `/api/items/${id}`, {
    body: { patch: { quantity: 5 } },
    headers: { "if-match": String(created.data.revision) },
  });
  assert.equal(patched.data.item.quantity, 5);
  const stale = await request("PATCH", `/api/items/${id}`, { body: { baseRevision: 1, patch: { quantity: 9 } } });
  assert.equal(stale.status, 409);
  assert.equal(stale.data.error, "revision_conflict");
  assert.equal(stale.data.revision, 3);
  assert.equal(stale.data.inventory.items.find((item) => item.id === id).quantity, 5);
  assert.equal(stale.data.inventory.syncLog, undefined);

  const scan = await request("POST", "/api/photos/scan", {
    body: { location: "Fridge", images: [png.toString("base64")] },
  });
  assert.equal(scan.status, 200);
  assert.equal(scan.data.provider, "gemini");
  assert.equal(scan.data.reviewUrl, `/?scan=${scan.data.scanId}`);
  const [photo] = scan.data.photos;
  const staged = await request("GET", `/api/scans/${scan.data.scanId}/photos/${photo.id}`);
  assert.equal(staged.status, 200);
  assert.deepEqual(staged.bytes, png);
  assert.equal((await request("GET", `/api/photos/${photo.id}`)).status, 404);
  const saved = await request("GET", `/api/scans/${scan.data.scanId}`);
  assert.equal(saved.data.applied, false);

  const addedId = scan.data.diff.added[0].item.id;
  const apply = {
    syncId: "apply-1",
    baseRevision: 3,
    added: [{ itemId: addedId, item: { id: addedId, confidence: "confirmed" } }],
  };
  const applied = await request("POST", `/api/scans/${scan.data.scanId}/apply`, { body: apply });
  assert.equal(applied.status, 200);
  assert.equal(applied.data.items.find((item) => item.id === addedId).confidence, "confirmed");
  const retried = await request("POST", `/api/scans/${scan.data.scanId}/apply`, { body: apply });
  assert.equal(retried.data.duplicate, true);

  for (const path of [`/api/photos/${photo.id}`, `/api/scans/${scan.data.scanId}/photos/${photo.id}`]) {
    const response = await request("GET", path);
    assert.equal(response.status, 200);
    assert.equal(response.headers["content-type"], "image/png");
    assert.equal(response.headers["x-content-type-options"], "nosniff");
    assert.equal(response.headers["cross-origin-resource-policy"], "same-origin");
  }

  const undone = await request("POST", "/api/sync/undo", { body: { undoId: applied.data.undoId } });
  assert.equal(undone.status, 200);
  assert.equal(undone.data.undone, true);
  assert.ok(!undone.data.items.some((item) => item.id === addedId));
  assert.equal((await request("GET", `/api/photos/${photo.id}`)).status, 404);
});

test("errors never carry upstream secrets or stack traces", async (t) => {
  const vision = fakeVision();
  vision.scan = async () => {
    throw new Error("secret-api-key leaked at /Users/someone");
  };
  const { request } = await fixture(t, vision);
  t.mock.method(console, "error", () => {});
  const response = await request("POST", "/api/photos/scan", {
    body: { location: "Fridge", images: [png.toString("base64")] },
  });
  assert.equal(response.status, 500);
  assert.deepEqual(response.data, { error: "internal_error", message: "Something went wrong" });
});

function runApp({ protocol, search = "", saved, responses = {} }) {
  const elements = new Map();
  const element = () => ({
    innerHTML: "",
    textContent: "",
    hidden: false,
    open: false,
    before() {},
    setAttribute() {},
    showModal() {
      this.open = true;
    },
    close() {
      this.open = false;
    },
  });
  const $ = (selector) => {
    if (!elements.has(selector)) elements.set(selector, element());
    return elements.get(selector);
  };
  const storage = new Map(saved ? [["the-kitchen-inventory-v1", saved]] : []);
  const requests = [];
  const context = {
    window: { location: { protocol, search, pathname: "/" }, history: { replaceState() {} } },
    document: {
      body: {},
      querySelector: $,
      querySelectorAll: () => [],
      createElement: element,
      addEventListener() {},
    },
    localStorage: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: (key) => storage.delete(key),
    },
    fetch: async (url) => {
      requests.push(url);
      return { ok: url in responses, status: url in responses ? 200 : 404, json: async () => responses[url] ?? {} };
    },
    structuredClone,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    crypto,
  };
  $("#migration-banner").hidden = true;
  vm.createContext(context);
  for (const file of ["inventory.js", "product-photos.js", "inventory-view.js", "app.js"]) {
    vm.runInContext(readFileSync(new URL(`../${file}`, import.meta.url), "utf8"), context);
  }
  return { $, requests };
}

const hostile = "<img onerror=alert(1)>";
const escaped = "&lt;img onerror=alert(1)&gt;";

test("app.js escapes hostile names from browser storage", () => {
  const items = [{ ...newItem(hostile), id: "x", brand: hostile, shelf: hostile, unit: hostile, notes: hostile }];
  const { $ } = runApp({ protocol: "file:", saved: JSON.stringify({ version: 1, items }) });
  const html = $("#items").innerHTML;
  assert.ok(html.includes(escaped));
  assert.ok(!html.includes(hostile));
});

test("app.js offers migration only for real browser edits and clears impossible dates", async () => {
  const inventory = { version: 2, revision: 1, photos: [], items: [] };
  const boot = async (items) => {
    const app = runApp({
      protocol: "http:",
      saved: JSON.stringify({ version: 1, items }),
      responses: { "/api/inventory": inventory },
    });
    await new Promise((resolve) => setImmediate(resolve));
    return app;
  };
  const edited = await boot([{ ...newItem("Old jam"), id: "x", expiry: "2026-02-31" }]);
  assert.equal(edited.$("#migration-banner").hidden, false);

  const context = vm.createContext({ window: {} });
  vm.runInContext(readFileSync(new URL("../inventory.js", import.meta.url), "utf8"), context);
  const untouched = await boot(context.window.KITCHEN_SEED);
  assert.equal(untouched.$("#migration-banner").hidden, true);
});

test("app.js escapes hostile server and scan strings, and fetches only valid scan IDs", async () => {
  const scanId = "11111111-1111-1111-1111-111111111111";
  const photoId = `upload-${scanId}`;
  const item = { ...newItem(hostile), id: "x", unit: hostile, itemRevision: 1 };
  const inventory = { version: 2, revision: 2, photos: [], items: [item] };
  const scan = {
    scanId,
    applied: false,
    photos: [{ id: photoId, title: hostile, location: "Fridge", description: hostile }],
    added: [{ item: { ...item, id: "y", photo: photoId }, selected: true }],
    updated: [{ itemId: "x", item: { ...item, notes: hostile }, before: item, selected: true }],
    missing_candidates: [{ itemId: "x", before: item, selected: false }],
  };
  const app = runApp({
    protocol: "http:",
    search: `?scan=${scanId}`,
    responses: { "/api/inventory": inventory, [`/api/scans/${scanId}`]: scan },
  });
  await new Promise((resolve) => setImmediate(resolve));
  const review = app.$("#scan-review").innerHTML;
  assert.ok(review.includes(escaped));
  assert.ok(review.includes(`/api/scans/${scanId}/photos/${photoId}`));
  assert.ok(!review.includes(hostile));
  assert.ok(!app.$("#items").innerHTML.includes(hostile));
  assert.equal(app.$("#scan-dialog").open, true);
  assert.equal(app.$("#storage-status").textContent, "Saved to disk · rev 2");

  const traversal = runApp({
    protocol: "http:",
    search: "?scan=..%2F..%2Fpackage",
    responses: { "/api/inventory": inventory },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(traversal.requests, ["/api/inventory"]);
});
