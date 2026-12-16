import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { photoUrlFor } from "../lib/display-helpers.mjs";
import { decodeScanImage, detectImageType, ImageFormatError, MAX_IMAGE_BASE64_BYTES, stripImageMetadata } from "../lib/image-utils.mjs";
import { createInventoryStore } from "../lib/inventory-store.mjs";
import { buildScanDiff } from "../lib/scan-diff.mjs";
import { createVisionClient, stagePhotoScan, VisionConfigError } from "../lib/vision-client.mjs";
import { runScanPhotos } from "../scripts/scan-photos.mjs";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lp0AAAAASUVORK5CYII=", "base64");
const proposal = { observed: [{ name: "Blueberries", quantity: 2, photoIndex: 0, position: [26, 32], confidence: "clear" }], missingItemIds: [] };
const vision = { async scan() { return proposal; } };

async function fixture(t) {
  await mkdir(".tmp", { recursive: true });
  const root = await mkdtemp(".tmp/scans-");
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  const store = createInventoryStore({ dataDir });
  return { root, dataDir, store };
}

function jpegSegment(marker, payload) {
  const head = Buffer.from([0xff, marker, 0, 0]);
  head.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([head, payload]);
}

function pngChunk(type, bytes) {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(bytes.length);
  header.write(type, 4);
  return Buffer.concat([header, bytes, Buffer.alloc(4)]);
}

function riffChunk(type, data) {
  const header = Buffer.alloc(8);
  header.write(type);
  header.writeUInt32LE(data.length, 4);
  return Buffer.concat([header, data, Buffer.alloc(data.length % 2)]);
}

function webp(...chunks) {
  const file = Buffer.concat([Buffer.from("RIFF0000WEBP"), ...chunks]);
  file.writeUInt32LE(file.length - 8, 4);
  return file;
}

test("JPEG stripping preserves only EXIF orientation, including little-endian input", () => {
  const exif = Buffer.from("45786966000049492a0008000000010012010300010000000600000000000000", "hex");
  const start = Buffer.from("ffd8", "hex");
  const end = Buffer.from("ffd9", "hex");
  const scan = Buffer.concat([
    jpegSegment(0xda, Buffer.from([0, 0])),
    Buffer.from([1, 0xff, 0x00, 2, 0xff, 0xd0, 3]),
  ]);
  const photo = Buffer.concat([
    start, jpegSegment(0xe1, Buffer.concat([exif, Buffer.from("GPS canary")])),
    jpegSegment(0xe1, Buffer.from("XMP canary")), jpegSegment(0xed, Buffer.from("APP13 canary")),
    scan, jpegSegment(0xfe, Buffer.from("comment canary")), end,
  ]);
  const stripped = stripImageMetadata(photo, "jpg");
  assert.deepEqual(detectImageType(photo), { ext: "jpg", mimeType: "image/jpeg" });
  assert.equal(stripped.readUInt16BE(4), 34);
  assert.equal(stripped.readUInt16BE(30), 6);
  assert.equal(stripped.includes(Buffer.from("canary")), false);
  assert.deepEqual(stripped.subarray(38), Buffer.concat([scan, end]));
  assert.deepEqual(stripImageMetadata(stripped), stripped);
});

test("PNG text and eXIf chunks are dropped while original image bytes and CRCs survive", () => {
  const end = png.length - 12;
  const photo = Buffer.concat([
    png.subarray(0, end),
    ...["eXIf", "tEXt", "iTXt", "zTXt"].map(type => pngChunk(type, Buffer.from("private"))),
    png.subarray(end),
  ]);
  assert.deepEqual(detectImageType(photo), { ext: "png", mimeType: "image/png" });
  assert.deepEqual(stripImageMetadata(photo), png);
});

test("WebP stripping honors odd chunk padding, clears flag bits, and updates RIFF length", () => {
  const flags = Buffer.from([0x2c, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const pixels = riffChunk("VP8 ", Buffer.from([1, 2, 3]));
  const photo = webp(riffChunk("VP8X", flags), riffChunk("EXIF", Buffer.from([4, 5, 6])),
    riffChunk("XMP ", Buffer.from([7])), pixels);
  const stripped = stripImageMetadata(photo);
  assert.deepEqual(detectImageType(photo), { ext: "webp", mimeType: "image/webp" });
  assert.equal(stripped.readUInt32LE(4), stripped.length - 8);
  assert.equal(stripped[20], 0x20);
  assert.deepEqual(stripped.subarray(30), pixels);
});

test("magic detection, base64 limits and malformed image lengths fail with typed 400", () => {
  assert.equal(detectImageType(Buffer.from("<img>")), null);
  assert.throws(() => stripImageMetadata(Buffer.from("89504e47", "hex")), ImageFormatError);
  for (const malformed of [
    Buffer.from("ffd8ffe10040ffd9", "hex"),
    Buffer.concat([png.subarray(0, 8), Buffer.from("ffffff0049444154", "hex"), Buffer.alloc(4)]),
    webp(Buffer.from("56503820ffffff00", "hex")),
    webp(riffChunk("VP8X", Buffer.from([0x08]))),
  ]) {
    assert.throws(() => stripImageMetadata(malformed), { statusCode: 400 });
  }
  const max = Buffer.alloc(MAX_IMAGE_BASE64_BYTES / 4 * 3);
  assert.equal(decodeScanImage(max.toString("base64")).length, max.length);
  assert.throws(() => decodeScanImage(`${max.toString("base64")}AAAA`), /Resize the image/);
  assert.throws(() => decodeScanImage("a !?"), ImageFormatError);
});

test("Gemini and Anthropic use header keys, native multimodal payloads and fenced JSON", async () => {
  const calls = [];
  const env = { GEMINI_API_KEY: "secret-g", ANTHROPIC_API_KEY: "secret-a" };
  const client = createVisionClient({ env, fetchImpl: async (url, init) => {
    calls.push({ url, ...init, body: JSON.parse(init.body) });
    const text = `\`\`\`json\n${JSON.stringify(proposal)}\n\`\`\``;
    return Response.json(calls.length === 1
      ? { candidates: [{ content: { parts: [{ text, thought: false }] }, finishReason: "STOP" }] }
      : { content: [{ type: "text", text }], stop_reason: "end_turn" });
  } });
  const input = { prompt: "Find berries", images: [{ mimeType: "image/png", base64: png.toString("base64") }] };
  assert.deepEqual(await client.scan(input), { ...proposal, provider: "gemini", model: "gemini-2.5-flash" });
  assert.deepEqual(await client.scan({ ...input, provider: "anthropic" }), {
    ...proposal, provider: "anthropic", model: "claude-sonnet-4-6",
  });
  assert.deepEqual(client.providers, { gemini: true, anthropic: true });
  const [gemini, anthropic] = calls;
  assert.match(gemini.url, /gemini-2\.5-flash:generateContent$/);
  assert.equal(gemini.headers["x-goog-api-key"], env.GEMINI_API_KEY);
  assert.equal(gemini.url.includes(env.GEMINI_API_KEY), false);
  assert.equal(gemini.body.generationConfig.maxOutputTokens, 8192);
  assert.equal(gemini.body.contents[0].parts[1].inlineData.data, input.images[0].base64);
  assert.equal(gemini.signal.aborted, false);
  assert.match(anthropic.url, /\/v1\/messages$/);
  assert.equal(anthropic.headers["x-api-key"], env.ANTHROPIC_API_KEY);
  assert.equal(anthropic.headers["anthropic-version"], "2023-06-01");
  assert.equal(anthropic.url.includes(env.ANTHROPIC_API_KEY), false);
  assert.equal(anthropic.body.max_tokens, 8192);
  assert.equal(anthropic.body.messages[0].content[0].source.media_type, "image/png");
});

test("vision rejects truncation and provider failures without leaking keys or bodies", async () => {
  const env = { GEMINI_API_KEY: "private-g", ANTHROPIC_API_KEY: "private-a" };
  const responses = [
    Response.json({ candidates: [{ finishReason: "MAX_TOKENS" }] }),
    Response.json({ stop_reason: "max_tokens" }),
    new Response("private-g", { status: 429 }),
    new Response("private-a", { status: 500 }),
    Response.json({ candidates: [{ content: { parts: [{ text: "private-g" }] } }] }),
  ];
  const client = createVisionClient({ env, fetchImpl: async () => responses.shift() });
  const input = { prompt: "", images: [] };
  await assert.rejects(client.scan(input), { retryable: true, message: /truncated/ });
  await assert.rejects(client.scan({ ...input, provider: "anthropic" }), { retryable: true, message: /truncated/ });
  await assert.rejects(client.scan(input), { statusCode: 429, retryable: true, message: /HTTP 429$/ });
  await assert.rejects(client.scan({ ...input, provider: "anthropic" }), { statusCode: 502, retryable: true, message: /HTTP 500$/ });
  await assert.rejects(client.scan(input), { message: "Vision provider returned invalid scan data" });
  await assert.rejects(createVisionClient({ env: {} }).scan(input), VisionConfigError);
  const unreachable = createVisionClient({ env, fetchImpl: () => { throw Error("private-g"); } });
  await assert.rejects(unreachable.scan(input), { message: "Could not reach the vision provider" });
});

test("diff limits observations, sanitizes values and scopes candidate IDs to the scan location", async t => {
  const { store } = await fixture(t);
  const { items } = await store.readInventory();
  const [one, two] = items.filter(item => item.location === "Pantry");
  one.confidence = "confirmed";
  const foreign = items.find(item => item.location === "Fridge");
  const long = "x".repeat(5000);
  const inputs = {
    observed: [
      { name: one.name, matchedItemId: foreign.id, brand: one.brand, shelf: "Moved", position: [-2, 500],
        quantity: one.quantity, confidence: "unknown", photoIndex: 0 },
      { name: long, brand: long, shelf: long, unit: long, notes: long, expiry: "2026-02-31", quantity: 50000 },
      ...Array.from({ length: 200 }, () => ({ name: "extra" })),
    ],
    currentItems: items, promptItemIds: [one.id, two.id, foreign.id], location: "Pantry",
    stagedPhotos: [{ id: `upload-${randomUUID()}` }], missingItemIds: [one.id, two.id, foreign.id, "../../"],
  };
  const result = buildScanDiff(inputs);
  assert.equal(result.updated.length, 1);
  const changed = result.updated[0];
  assert.equal(changed.itemId, one.id);
  assert.equal(changed.item.confidence, "confirmed");
  assert.equal(changed.item.shelf, "Moved");
  assert.equal(changed.item.photo, inputs.stagedPhotos[0].id);
  assert.deepEqual(changed.item.position, [0, 100]);
  assert.equal(result.added.length, 199);
  const { name, brand, shelf, unit, notes, expiry, quantity } = result.added[0].item;
  assert.deepEqual([name.length, brand.length, shelf.length, unit.length, notes.length, expiry, quantity],
    [150, 120, 150, 40, 2000, "", 9999]);
  assert.deepEqual(result.missing_candidates.map(({ itemId, selected }) => [itemId, selected]), [[two.id, false]]);
  assert.equal(buildScanDiff({ ...inputs, fullCoverage: true }).missing_candidates[0].selected, true);
});

test("scan is staged immutably and can be applied, retried, undone and reapplied", async t => {
  const { store, dataDir } = await fixture(t);
  const scan = await stagePhotoScan({ store, visionClient: vision, images: [png], location: "Fridge" });
  const stagedPath = join(dataDir, "scans", scan.scanId, "scan.json");
  const original = await readFile(stagedPath, "utf8");
  const photo = scan.photos[0];
  const item = scan.added[0].item;
  assert.equal(photoUrlFor(2915), "IMG_2915.jpeg");
  assert.equal(photoUrlFor(photo.id, scan.scanId), `/api/scans/${scan.scanId}/photos/${photo.id}`);
  assert.equal(photoUrlFor(photo.id), `/api/photos/${photo.id}`);
  assert.deepEqual((await store.readStagedPhoto(scan.scanId, photo.id)).bytes, png);
  await assert.rejects(lstat(join(dataDir, "inventory.json")), { code: "ENOENT" });
  await assert.rejects(store.readPromotedPhoto(photo.id), { statusCode: 404 });
  await assert.rejects(store.stageScan({ scanId: scan.scanId, scanData: scan, stagedImages: [{ ...photo, bytes: png }] }), { statusCode: 409 });
  const change = { scanId: scan.scanId, added: [{ ...item, confidence: "confirmed" }] };
  await assert.rejects(store.applyScan({ ...change, syncId: "scan-1" }), { statusCode: 409 });
  await assert.rejects(store.applyScan({ ...change, syncId: "scan-1", baseRevision: 1,
    added: [{ ...item, photo: `upload-${randomUUID()}` }] }), { statusCode: 400 });
  await assert.rejects(store.applyScan({ ...change, syncId: "scan-1", baseRevision: 1,
    updated: [item.id] }), { statusCode: 400 });
  const applied = await store.applyScan({ ...change, syncId: "scan-1", baseRevision: 1 });
  assert.equal(applied.items.find(row => row.id === item.id).confidence, "confirmed");
  assert.equal((await store.readScan(scan.scanId)).applied, true);
  assert.equal((await store.applyScan({ ...change, syncId: "scan-1", baseRevision: 1 })).duplicate, true);
  assert.equal((await store.applyScan({ ...change, syncId: "scan-2" })).duplicate, true);
  assert.deepEqual((await store.readPromotedPhoto(photo.id)).bytes, png);
  const undone = await store.undo({ undoId: applied.undoId });
  assert.equal((await store.readScan(scan.scanId)).applied, false);
  await assert.rejects(store.readPromotedPhoto(photo.id), { statusCode: 404 });
  await assert.rejects(lstat(join(dataDir, "photos", `${photo.id}.png`)), { code: "ENOENT" });
  assert.deepEqual((await store.readStagedPhoto(scan.scanId, photo.id)).bytes, png);
  const reapplied = await store.applyScan({ ...change, syncId: "scan-2", baseRevision: undone.revision });
  assert.equal(reapplied.applied, true);
  assert.equal(await readFile(stagedPath, "utf8"), original);
});

test("undo preserves photos still referenced by other rows and v2 backups verify physical photos", async t => {
  const { store, dataDir } = await fixture(t);
  const scan = await stagePhotoScan({ store, visionClient: vision, images: [png], location: "Fridge" });
  const photo = scan.photos[0];
  const applied = await store.applyScan({
    scanId: scan.scanId, syncId: "scan", baseRevision: scan.baseRevision, added: [scan.added[0].item.id],
  });
  const first = applied.items[0];
  const patched = await store.patchItem({ baseRevision: applied.revision, id: first.id, patch: { photo: photo.id } });
  const undone = await store.undo({ undoId: applied.undoId, baseRevision: patched.revision });
  assert.equal(undone.inventory.photos.some(row => row.id === photo.id), true);
  assert.deepEqual((await store.readPromotedPhoto(photo.id)).bytes, png);

  const imported = await store.replaceInventory({
    baseRevision: undone.revision, version: 2, items: undone.items,
    photos: undone.inventory.photos.map(row => ({ ...row, filename: "../untrusted" })),
  });
  assert.equal(imported.items[0].photo, photo.id);
  assert.equal(imported.inventory.photos.at(-1).filename, undefined);
  await assert.rejects(store.replaceInventory({
    baseRevision: imported.revision, version: 2, items: imported.items,
    photos: [...imported.inventory.photos, { ...photo, id: `upload-${randomUUID()}` }],
  }), { statusCode: 400 });
  const forgedSeed = [
    ...imported.inventory.photos,
    { id: 2915, title: "altered", location: "Pantry", description: "forged" },
  ];
  await assert.rejects(store.replaceInventory({
    baseRevision: imported.revision, version: 2, items: imported.items, photos: forgedSeed,
  }), { statusCode: 400 });
  assert.equal(JSON.parse(await readFile(join(dataDir, "inventory.json"), "utf8")).revision, imported.revision);
});

test("vision waits outside the write lock, and staging prunes expired inactive scans only", async t => {
  const { store, dataDir } = await fixture(t);
  const inventory = await store.readInventory();
  const old = await stagePhotoScan({ store, visionClient: vision, images: [png], location: "Fridge" });
  const active = await stagePhotoScan({ store, visionClient: vision, images: [png], location: "Pantry" });
  const applied = await store.applyScan({
    scanId: active.scanId, baseRevision: 1, syncId: "active", added: [active.added[0].item.id],
  });
  const past = new Date(Date.now() - 8 * 86400_000);
  for (const { scanId } of [old, active]) await utimes(join(dataDir, "scans", scanId), past, past);
  const started = Promise.withResolvers();
  const complete = Promise.withResolvers();
  const pending = stagePhotoScan({
    store, images: [png], location: "Fridge",
    visionClient: { scan() { started.resolve(); return complete.promise; } },
  });
  await started.promise;
  try {
    await assert.rejects(lstat(join(dataDir, ".inventory.lock")), { code: "ENOENT" });
    await store.patchItem({ baseRevision: applied.revision, id: inventory.items[0].id, patch: { quantity: 7 } });
  } finally {
    complete.resolve(proposal);
    await pending;
  }
  await assert.rejects(store.readScan(old.scanId), { statusCode: 404 });
  assert.equal((await store.readScan(active.scanId)).applied, true);
});

test("CLI --apply does not mark missing rows out without --apply-missing", async t => {
  const { root, dataDir, store } = await fixture(t);
  const target = (await store.readInventory()).items.find(item => item.location === "Fridge");
  const path = join(root, "input.bin");
  await writeFile(path, png);
  const args = ["--location", "Fridge", "--apply", "--full-coverage", "--data-dir", dataDir, "--port", "3100", path];
  const stub = { async scan() { return { ...proposal, missingItemIds: [target.id] }; } };
  const output = await runScanPhotos(args, { visionClient: stub });
  assert.equal(output.applied, true);
  assert.equal(output.missingCandidates, 1);
  assert.match(output.reviewUrl, /^http:\/\/127\.0\.0\.1:3100\/\?scan=/);
  assert.equal((await store.readInventory()).items.find(item => item.id === target.id).status, "in");
  await runScanPhotos([...args, "--apply-missing"], { visionClient: stub });
  assert.equal((await store.readInventory()).items.find(item => item.id === target.id).status, "out");
});
