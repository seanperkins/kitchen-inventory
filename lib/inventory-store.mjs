import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, readdir, rename, rm, unlink, link } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { detectImageType } from "./image-utils.mjs";
import { isValidExpiry } from "./scan-diff.mjs";

export const SCAN_ID_PATTERN = /^[a-f0-9-]{36}$/;
export const UPLOAD_ID_PATTERN = /^upload-[a-f0-9-]{36}$/;
export const LOCATIONS = ["Pantry", "Fridge", "Cupboards", "Freezer", "Other"];
const confidences = ["clear", "likely", "unknown", "confirmed"];
const photoExtensions = ["jpg", "png", "webp"];
const itemStrings = { name: 150, brand: 2000, category: 2000, shelf: 2000, unit: 2000, notes: 2000 };
const mutableFields = [
  ...Object.keys(itemStrings), "location", "quantity", "confidence", "expiry", "status",
  "shopping", "lowStock", "photo", "position",
];
const wireId = /^[a-zA-Z0-9._:-]+$/;
const recipeId = /^[a-zA-Z0-9._:+-]+$/;
const createExclusive = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
const defaultRoot = fileURLToPath(new URL("../", import.meta.url));
const scanTTL = 7 * 24 * 60 * 60 * 1000;
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const int = (value, min, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(value) && value >= min && value <= max;
const string = (value, max) => typeof value === "string" && value.length <= max;
const token = (value, pattern = wireId) => string(value, 128) && pattern.test(value);
const itemId = value => string(value, 149) && Boolean(value.trim());
const uploadId = value => typeof value === "string" && UPLOAD_ID_PATTERN.test(value);
const scanIdValid = value => typeof value === "string" && SCAN_ID_PATTERN.test(value);
const timestamp = value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value) && Number.isFinite(Date.parse(value));

class StoreError extends Error {
  constructor(message, statusCode, code, details) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    Object.assign(this, details);
  }
}

export class StoreValidationError extends StoreError {
  constructor(message) { super(message, 400, "invalid_inventory"); }
}

export class StoreCorruptError extends StoreError {
  constructor() { super("The saved inventory is unreadable or invalid", 500, "inventory_corrupt"); }
}

function check(valid, message) {
  if (!valid) throw new StoreValidationError(message);
}

function notFound(message) {
  return new StoreError(message, 404, "not_found");
}

function requireRevision(inventory, baseRevision, required = true) {
  if ((required || baseRevision !== undefined) && baseRevision !== inventory.revision) {
    throw new StoreError("Inventory revision changed", 409, "revision_conflict", {
      revision: inventory.revision,
      inventory,
    });
  }
}

function checkItem(item, photoIds, revision = Number.MAX_SAFE_INTEGER) {
  check(isObject(item) && itemId(item.id) && string(item.name, 150) && item.name.trim(), "Invalid item ID or name");
  for (const [key, cap] of Object.entries(itemStrings)) check(string(item[key], cap), `Invalid item ${key}`);
  check(LOCATIONS.includes(item.location) && confidences.includes(item.confidence), "Invalid item location or confidence");
  check(int(item.quantity, 0, 9999) && ["in", "out"].includes(item.status), "Invalid item quantity or status");
  if (!Object.hasOwn(item, "lowStock")) item.lowStock = false;
  if (!Object.hasOwn(item, "updatedAt")) item.updatedAt = "";
  if (!Object.hasOwn(item, "itemRevision")) item.itemRevision = 1;
  check(typeof item.shopping === "boolean" && typeof item.lowStock === "boolean", "Invalid item flags");
  check(isValidExpiry(item.expiry), "Invalid item expiry date");
  check(Array.isArray(item.position) && item.position.length === 2 &&
    item.position.every(value => Number.isFinite(value) && value >= 0 && value <= 100), "Invalid item position");
  const validPhoto = item.photo === null || int(item.photo, 1, 999999) || uploadId(item.photo);
  check(validPhoto && (item.photo === null || !photoIds || photoIds.has(item.photo)), "Invalid item photo");
  check((item.updatedAt === "" || timestamp(item.updatedAt)) && int(item.itemRevision, 1, revision), "Invalid item revision metadata");
}

function normalizeItem(item, { legacy = false, id = item?.id, revision = 1, updatedAt = "" } = {}) {
  check(isObject(item), "Expected an item object");
  const fields = Object.fromEntries(mutableFields.filter(key => Object.hasOwn(item, key)).map(key => [key, item[key]]));
  if (!Object.hasOwn(fields, "lowStock")) fields.lowStock = false;
  if (legacy && !isValidExpiry(fields.expiry)) fields.expiry = "";
  return { ...fields, id, itemRevision: revision, updatedAt };
}

function checkPhoto(photo, seedPhotos) {
  check(isObject(photo), "Invalid photo record");
  if (typeof photo.id === "number") {
    const seed = seedPhotos.find(record => record.id === photo.id);
    check(seed && Object.entries(seed).every(([key, value]) => photo[key] === value), "Invalid seed photo record");
  } else {
    check(uploadId(photo.id) && photoExtensions.includes(photo.ext), "Invalid upload photo record");
  }
  check(string(photo.title, 150) && string(photo.description, 2000) && LOCATIONS.includes(photo.location), "Invalid photo metadata");
}

function checkSync(entry, revision, bulkReplaceRevision) {
  check(isObject(entry) && token(entry.undoId) && token(entry.syncId) &&
    ["scan_apply", "consume", "restock"].includes(entry.type) &&
    int(entry.appliedRevision, 2, revision) && entry.appliedRevision !== bulkReplaceRevision &&
    (entry.undoneAt === null || timestamp(entry.undoneAt)) && string(entry.summary, 2000), "Invalid sync log entry");
  check(entry.type === "scan_apply" ? scanIdValid(entry.scanId) : entry.scanId === undefined, "Invalid sync scan ID");
  if (entry.source !== undefined) check(token(entry.source), "Invalid sync source");
  if (entry.recipeSlug !== undefined) check(token(entry.recipeSlug, recipeId), "Invalid sync recipe");
  if (entry.week !== undefined) check(int(entry.week, 1, 999), "Invalid sync week");
  check(isObject(entry.beforeItems) && Array.isArray(entry.createdIds) && Array.isArray(entry.addedPhotoIds), "Invalid undo snapshot");
  const ids = Object.keys(entry.beforeItems);
  for (const [id, item] of Object.entries(entry.beforeItems)) {
    checkItem(item, null, entry.appliedRevision - 1);
    check(item.id === id, "Invalid undo item key");
  }
  check(entry.createdIds.every(itemId) && new Set([...ids, ...entry.createdIds]).size === ids.length + entry.createdIds.length &&
    entry.addedPhotoIds.every(uploadId) && new Set(entry.addedPhotoIds).size === entry.addedPhotoIds.length, "Invalid undo IDs");
  entry.beforeItems = Object.assign(Object.create(null), entry.beforeItems);
}

function checkState(state, seedPhotos) {
  check(isObject(state) && state.version === 2 && int(state.revision, 1) &&
    int(state.bulkReplaceRevision, 0, state.revision) &&
    (state.source === "seed" || state.source === "disk") &&
    (state.updatedAt === "" || timestamp(state.updatedAt)), "Invalid inventory envelope");
  check(Array.isArray(state.photos) && Array.isArray(state.items) && state.items.length <= 10000 &&
    Array.isArray(state.syncLog) && state.syncLog.length <= 100, "Invalid inventory collections");
  for (const photo of state.photos) checkPhoto(photo, seedPhotos);
  const photoIds = new Set(state.photos.map(photo => photo.id));
  check(photoIds.size === state.photos.length, "Duplicate photo IDs");
  for (const item of state.items) checkItem(item, photoIds, state.revision);
  check(new Set(state.items.map(item => item.id)).size === state.items.length, "Duplicate item IDs");
  let previous = 1;
  for (const entry of state.syncLog) {
    checkSync(entry, state.revision, state.bulkReplaceRevision);
    check(entry.appliedRevision > previous, "Invalid sync log order");
    previous = entry.appliedRevision;
  }
  for (const key of ["undoId", "syncId"]) {
    check(new Set(state.syncLog.map(entry => entry[key])).size === state.syncLog.length, "Duplicate sync log IDs");
  }
}

async function atomicWrite(target, bytes, { exclusive = false } = {}) {
  const temp = join(dirname(target), `.${basename(target)}.${process.pid}.${randomUUID()}.tmp`);
  const handle = await open(temp, createExclusive, 0o600);
  try {
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (exclusive) await link(temp, target);
    else await rename(temp, target);
  } finally {
    await unlink(temp).catch(() => {});
  }
}

function lockIdentity(stat) {
  return `${stat.dev}-${stat.ino}-${stat.birthtimeMs}`;
}

async function staleLock(path) {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile() || Date.now() - stat.mtimeMs <= 30_000) return null;
    const bytes = Buffer.alloc(256);
    const { bytesRead } = await handle.read(bytes);
    let lock;
    try {
      lock = JSON.parse(bytes.toString("utf8", 0, bytesRead));
    } catch {
      return lockIdentity(stat);
    }
    if (!int(lock?.pid, 1, 2 ** 31 - 1)) return lockIdentity(stat);
    try {
      process.kill(lock.pid, 0);
    } catch (error) {
      if (error.code === "ESRCH") return lockIdentity(stat);
    }
    return null;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  } finally {
    await handle?.close();
  }
}

async function tryLock(path) {
  try {
    await atomicWrite(path, JSON.stringify({ pid: process.pid, createdAt: Date.now() }), { exclusive: true });
    return true;
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  const identity = await staleLock(path);
  if (!identity) return false;
  // Serialize recovery of this inode before rechecking the canonical path.
  const claim = join(dirname(path), `.inventory.reap.${identity}`);
  if (!await tryLock(claim)) return false;
  try {
    if (await staleLock(path) !== identity) return false;
    const stale = join(dirname(path), `.inventory.lock.stale.${process.pid}.${randomUUID()}`);
    try {
      await rename(path, stale);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      return false;
    }
    await unlink(stale);
    return false;
  } finally {
    await unlink(claim);
  }
}

async function lockInventory(path) {
  const deadline = Date.now() + 3000;
  do {
    if (await tryLock(path)) return () => unlink(path);
    await delay(25);
  } while (Date.now() < deadline);
  throw new StoreError("Inventory is busy. Try again shortly.", 503, "inventory_busy");
}

async function readPhotoFile(path, ext) {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!(await handle.stat()).isFile()) throw notFound("Photo not found");
    const bytes = await handle.readFile();
    const type = detectImageType(bytes);
    if (!type || type.ext !== ext) throw new StoreCorruptError();
    return { bytes, ...type };
  } catch (error) {
    if (["ENOENT", "ELOOP"].includes(error.code)) throw notFound("Photo not found");
    throw error;
  } finally {
    await handle?.close();
  }
}

export function createInventoryStore({ root = defaultRoot, dataDir, inventoryPath } = {}) {
  const statePath = inventoryPath ? resolve(inventoryPath) : resolve(dataDir ?? join(root, "data"), "inventory.json");
  const directory = dirname(statePath);
  const lockPath = join(directory, ".inventory.lock");
  const scanDir = join(directory, "scans");
  const photoDir = join(directory, "photos");
  let seed;
  let queue = Promise.resolve();

  async function getSeed() {
    if (!seed) seed = readFile(join(root, "inventory.js"), "utf8").then(script => {
      const window = {};
      runInNewContext(script, { window });
      return {
        version: 2, revision: 1, updatedAt: "", source: "seed",
        photos: structuredClone(window.KITCHEN_PHOTOS),
        items: Array.from(window.KITCHEN_SEED, item => normalizeItem(item)),
        bulkReplaceRevision: 0, syncLog: [],
      };
    });
    return seed;
  }

  async function readInventory() {
    const original = await getSeed();
    let raw;
    try {
      raw = await readFile(statePath, "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") throw new StoreCorruptError();
    }
    try {
      const state = raw === undefined ? structuredClone(original) : JSON.parse(raw);
      checkState(state, original.photos);
      return state;
    } catch {
      throw new StoreCorruptError();
    }
  }

  function mutate(operation) {
    const task = queue.then(async () => {
      await mkdir(directory, { mode: 0o700, recursive: true });
      const unlock = await lockInventory(lockPath);
      try {
        const inventory = await readInventory();
        const revision = inventory.revision + 1;
        const updatedAt = new Date().toISOString();
        const result = await operation(inventory, revision, updatedAt);
        if (!result.skip) {
          Object.assign(inventory, { revision, updatedAt, source: "disk" });
          checkState(inventory, (await getSeed()).photos);
          try {
            await result.beforeCommit?.();
            await atomicWrite(statePath, JSON.stringify(inventory));
          } catch (error) {
            await result.rollback?.();
            throw error;
          }
          await result.afterCommit?.();
        }
        return { revision: inventory.revision, items: inventory.items, inventory, ...result.fields };
      } finally {
        await unlock();
      }
    });
    queue = task.catch(() => {});
    return task;
  }

  const photoPath = (dir, photo) => join(dir, `${photo.id}.${photo.ext}`);
  function requireItem(inventory, id) {
    const item = inventory.items.find(candidate => candidate.id === id);
    if (!item) throw notFound("Item not found");
    return item;
  }

  function createItem({ baseRevision, item }) {
    return mutate((inventory, revision, updatedAt) => {
      requireRevision(inventory, baseRevision);
      check(isObject(item), "Expected an item object");
      const created = normalizeItem(item, { id: item.id ?? randomUUID(), revision, updatedAt });
      inventory.items.push(created);
      return { fields: { item: created } };
    });
  }

  function patchItem({ baseRevision, id, patch }) {
    return mutate((inventory, revision, updatedAt) => {
      requireRevision(inventory, baseRevision);
      check(isObject(patch) && Object.keys(patch).every(key => mutableFields.includes(key)), "Invalid item patch");
      const item = requireItem(inventory, id);
      Object.assign(item, patch, { itemRevision: revision, updatedAt });
      return { fields: { item } };
    });
  }

  function deleteItem({ baseRevision, id }) {
    return mutate(inventory => {
      requireRevision(inventory, baseRevision);
      const item = requireItem(inventory, id);
      inventory.items.splice(inventory.items.indexOf(item), 1);
      return { fields: { deleted: true } };
    });
  }

  function replaceInventory({ baseRevision, items, photos, version = photos === undefined ? 1 : 2 }) {
    return mutate(async (inventory, revision, updatedAt) => {
      requireRevision(inventory, baseRevision);
      check([1, 2].includes(version) && Array.isArray(items) && items.length <= 10000, "Invalid inventory backup");
      if (photos !== undefined) {
        check(Array.isArray(photos), "Invalid backup photos");
        const seedPhotos = (await getSeed()).photos;
        inventory.photos = [];
        for (const photo of photos) {
          checkPhoto(photo, seedPhotos);
          if (uploadId(photo.id)) {
            try {
              await readPhotoFile(photoPath(photoDir, photo), photo.ext);
            } catch (error) {
              if (error.statusCode === 404 || error instanceof StoreCorruptError) {
                throw new StoreValidationError("Backup references an unavailable uploaded photo");
              }
              throw error;
            }
            const { id, ext, title, location, description } = photo;
            inventory.photos.push({ id, ext, title, location, description });
          } else {
            inventory.photos.push(seedPhotos.find(seedPhoto => seedPhoto.id === photo.id));
          }
        }
      }
      inventory.items = items.map(item => normalizeItem(item, { legacy: version === 1, revision, updatedAt }));
      inventory.bulkReplaceRevision = revision;
      return {};
    });
  }

  function activeScan(inventory, scanId) {
    return scanId && inventory.syncLog.find(entry => entry.scanId === scanId && entry.undoneAt === null);
  }

  async function loadScan(scanId) {
    if (!scanIdValid(scanId)) throw notFound("Scan not found");
    let raw;
    try {
      raw = await readFile(join(scanDir, scanId, "scan.json"), "utf8");
    } catch (error) {
      if (error.code === "ENOENT") throw notFound("Scan not found");
      throw error;
    }
    try {
      const scan = JSON.parse(raw);
      check(scan.scanId === scanId && timestamp(scan.createdAt) && Array.isArray(scan.photos) &&
        ["added", "updated", "missing_candidates"].every(key => Array.isArray(scan[key])), "Invalid saved scan");
      for (const photo of scan.photos) {
        check(uploadId(photo?.id), "Invalid staged photo ID");
        checkPhoto(photo, []);
      }
      return scan;
    } catch {
      throw new StoreError("The saved scan is invalid", 500, "scan_corrupt");
    }
  }

  async function pruneScans(inventory) {
    const active = new Set(inventory.syncLog.filter(entry => entry.undoneAt === null).map(entry => entry.scanId));
    for (const dir of await readdir(scanDir, { withFileTypes: true })) {
      if (!dir.isDirectory() || !scanIdValid(dir.name) || active.has(dir.name)) continue;
      const path = join(scanDir, dir.name);
      try {
        if (Date.now() - (await lstat(path)).mtimeMs >= scanTTL && !activeScan(await readInventory(), dir.name)) {
          await rm(path, { recursive: true, force: true });
        }
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
  }

  async function stageScan({ scanId, scanData, stagedImages }) {
    check(scanIdValid(scanId) && isObject(scanData) && Array.isArray(stagedImages) &&
      stagedImages.length >= 1 && stagedImages.length <= 4, "Invalid staged scan");
    check(["added", "updated", "missing_candidates"].every(key => Array.isArray(scanData[key])), "Invalid scan proposal");
    const photos = stagedImages.map(({ bytes, id, title, location, description }) => {
      const photo = { id, title, location, description, ext: detectImageType(bytes)?.ext };
      check(uploadId(id), "Invalid staged photo ID");
      checkPhoto(photo, []);
      return photo;
    });
    check(new Set(photos.map(photo => photo.id)).size === photos.length, "Duplicate staged photos");
    const inventory = await readInventory();
    await mkdir(directory, { mode: 0o700, recursive: true });
    await mkdir(scanDir, { mode: 0o700, recursive: true });
    await pruneScans(inventory);
    const path = join(scanDir, scanId);
    try {
      await mkdir(path, { mode: 0o700 });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      throw new StoreError("Scan ID already exists", 409, "scan_exists");
    }
    try {
      for (const [index, photo] of photos.entries()) {
        await atomicWrite(photoPath(path, photo), stagedImages[index].bytes);
      }
      const scan = { ...scanData, scanId, photos, createdAt: new Date().toISOString() };
      await atomicWrite(join(path, "scan.json"), JSON.stringify(scan));
      return scan;
    } catch (error) {
      await rm(path, { recursive: true, force: true });
      throw error;
    }
  }

  async function readScan(scanId) {
    const scan = await loadScan(scanId);
    const active = activeScan(await readInventory(), scanId);
    return { ...scan, applied: Boolean(active), undoId: active?.undoId ?? null };
  }

  async function readStagedPhoto(scanId, photoId) {
    if (!uploadId(photoId)) throw notFound("Photo not found");
    const scan = await loadScan(scanId);
    const photo = scan.photos.find(candidate => candidate.id === photoId);
    if (!photo) throw notFound("Photo not found");
    return readPhotoFile(photoPath(join(scanDir, scanId), photo), photo.ext);
  }

  async function readPromotedPhoto(photoId) {
    if (!uploadId(photoId)) throw notFound("Photo not found");
    const { photos } = await readInventory();
    const photo = photos.find(candidate => candidate.id === photoId);
    if (!photo) throw notFound("Photo not found");
    return readPhotoFile(photoPath(photoDir, photo), photo.ext);
  }

  function duplicate(inventory, syncId, scanId) {
    const match = inventory.syncLog.find(entry => entry.syncId === syncId) ?? activeScan(inventory, scanId);
    if (match) return { skip: true, fields: { duplicate: true, undoId: match.undoId, summary: match.summary } };
    return null;
  }

  function record(inventory, metadata, revision) {
    const entry = {
      ...metadata, undoId: randomUUID(), appliedRevision: revision, undoneAt: null,
      beforeItems: Object.create(null), createdIds: [], addedPhotoIds: [],
    };
    inventory.syncLog.push(entry);
    if (inventory.syncLog.length > 100) inventory.syncLog.shift();
    return entry;
  }

  function applyScan({ scanId, syncId, baseRevision, added = [], updated = [], missing = [] }) {
    return mutate(async (inventory, revision, updatedAt) => {
      check(token(syncId), "Invalid sync ID");
      if (!scanIdValid(scanId)) throw notFound("Scan not found");
      const prior = duplicate(inventory, syncId, scanId);
      if (prior) return prior;
      requireRevision(inventory, baseRevision);
      check([added, updated, missing].every(Array.isArray) && added.length + updated.length + missing.length > 0,
        "Select at least one scan change to apply");
      const scan = await loadScan(scanId);
      const stagedPhotos = new Map(scan.photos.map(photo => [photo.id, photo]));
      const photosToCopy = new Map();
      const appliedIds = new Set();
      const entry = record(inventory, { scanId, syncId, type: "scan_apply",
        summary: `Scan applied: ${added.length} added, ${updated.length} updated, ${missing.length} marked out` }, revision);
      for (const [changes, proposals, create] of [[added, scan.added, true], [updated, scan.updated, false]]) {
        const byId = new Map(proposals.map(row => [row.itemId ?? row.item?.id, row]));
        for (const change of changes) {
          const id = typeof change === "string" ? change : change?.itemId ?? change?.item?.id ?? change?.id;
          const proposal = byId.get(id);
          check(proposal && !appliedIds.has(id), "Item is not a unique member of this scan proposal");
          appliedIds.add(id);
          const reviewed = typeof change === "string" ? proposal.item : change.item ?? change;
          const item = normalizeItem({ ...proposal.item, ...reviewed }, { id, revision, updatedAt });
          check(reviewed.id === undefined || reviewed.id === id, "Invalid reviewed item ID");
          check(item.location === proposal.item.location, "Reviewed item must stay in the scanned location");
          check(item.photo === null || stagedPhotos.has(item.photo) || item.photo === proposal.item.photo ||
            item.photo === proposal.before?.photo, "Photo is not a member of this scan proposal");
          if (stagedPhotos.has(item.photo) && !inventory.photos.some(photo => photo.id === item.photo)) {
            const photo = stagedPhotos.get(item.photo);
            inventory.photos.push(photo);
            entry.addedPhotoIds.push(photo.id);
            photosToCopy.set(photo.id, photo);
          }
          if (create) {
            check(!inventory.items.some(candidate => candidate.id === id), "Scan item ID already exists");
            inventory.items.push(item);
            entry.createdIds.push(id);
          } else {
            const before = requireItem(inventory, id);
            check(before.location === proposal.item.location, "Item is no longer in the scanned location");
            entry.beforeItems[id] = before;
            inventory.items[inventory.items.indexOf(before)] = item;
          }
        }
      }
      const missingById = new Map(scan.missing_candidates.map(row => [row.itemId, row]));
      for (const change of missing) {
        const id = typeof change === "string" ? change : change?.itemId;
        const proposal = missingById.get(id);
        check(proposal && !appliedIds.has(id), "Missing item is not a unique member of this scan proposal");
        appliedIds.add(id);
        const item = requireItem(inventory, id);
        check(item.location === proposal.before.location, "Item is no longer in the scanned location");
        entry.beforeItems[id] = { ...item };
        Object.assign(item, { status: "out", lowStock: false, itemRevision: revision, updatedAt });
      }
      const copied = [];
      return {
        fields: { applied: true, undoId: entry.undoId, summary: entry.summary },
        async beforeCommit() {
          if (!photosToCopy.size) return;
          await mkdir(photoDir, { mode: 0o700, recursive: true });
          for (const photo of photosToCopy.values()) {
            const { bytes } = await readStagedPhoto(scanId, photo.id);
            const target = photoPath(photoDir, photo);
            await atomicWrite(target, bytes);
            copied.push(target);
          }
        },
        async rollback() {
          for (const target of copied) await unlink(target).catch(() => {});
        },
      };
    });
  }

  function changeStock(type, { syncId, source, recipeSlug, week, baseRevision, changes }) {
    return mutate((inventory, revision, updatedAt) => {
      check(token(syncId), "Invalid sync ID");
      const prior = duplicate(inventory, syncId);
      if (prior) return prior;
      requireRevision(inventory, baseRevision, false);
      check(token(source) && (recipeSlug === undefined || token(recipeSlug, recipeId)) &&
        (week === undefined || int(week, 1, 999)), "Invalid sync metadata");
      check(Array.isArray(changes) && changes.length <= 10000, "Invalid stock changes");
      const entry = record(inventory, { type, syncId, source, recipeSlug, week,
        summary: `${type === "consume" ? "Consumed from" : "Restocked"} ${changes.length} inventory rows` }, revision);
      const touched = new Set();
      for (const change of changes) {
        check(isObject(change), "Invalid stock change");
        const { itemId: id, action, amount } = change;
        if (id !== undefined) {
          check(itemId(id) && !touched.has(id), "Duplicate or invalid stock change item ID");
          touched.add(id);
        }
        if (type === "consume") {
          check(id !== undefined && (action === "mark_low" || (action === "decrement" && int(amount, 1, 9999))), "Invalid consume action");
          const item = requireItem(inventory, id);
          if (item.status !== "in" || item.quantity === 0) continue;
          entry.beforeItems[id] = { ...item };
          if (action === "mark_low") item.lowStock = true;
          else item.quantity = Math.max(0, item.quantity - amount);
          if (!item.quantity) Object.assign(item, { status: "out", lowStock: false });
          Object.assign(item, { itemRevision: revision, updatedAt });
        } else if (id !== undefined) {
          check(int(amount, 1, 9999), "Invalid restock amount");
          const item = requireItem(inventory, id);
          entry.beforeItems[id] = { ...item };
          Object.assign(item, { quantity: (item.status === "in" ? item.quantity : 0) + amount,
            status: "in", lowStock: false, shopping: false, itemRevision: revision, updatedAt });
        } else {
          const item = change.item;
          const quantity = amount ?? item?.quantity;
          check(isObject(item) && int(quantity, 1, 9999), "Invalid new restock item or amount");
          const created = normalizeItem({
            brand: "", shelf: "", notes: "", expiry: "", photo: null, position: [50, 50],
            ...item, quantity, status: "in", lowStock: false, shopping: false, confidence: "confirmed",
          }, { id: item.id ?? randomUUID(), revision, updatedAt });
          entry.createdIds.push(created.id);
          inventory.items.push(created);
        }
      }
      return { fields: { duplicate: false, undoId: entry.undoId, summary: entry.summary } };
    });
  }

  function undo({ undoId, baseRevision, force = false }) {
    return mutate((inventory, revision, updatedAt) => {
      check(token(undoId), "Invalid undo ID");
      const entry = inventory.syncLog.find(event => event.undoId === undoId);
      if (!entry) throw notFound("Undo record not found");
      if (entry.undoneAt) return { skip: true, fields: { undone: false, alreadyUndone: true } };
      requireRevision(inventory, baseRevision, false);
      check(typeof force === "boolean", "Invalid force flag");
      const byId = new Map(inventory.items.map(item => [item.id, item]));
      const affected = [...Object.keys(entry.beforeItems), ...entry.createdIds];
      if (!force && (entry.appliedRevision <= inventory.bulkReplaceRevision ||
        affected.some(id => byId.get(id)?.itemRevision !== entry.appliedRevision))) {
        throw new StoreError("Inventory changed since this action", 409, "undo_conflict", {
          revision: inventory.revision, inventory,
        });
      }
      for (const id of entry.createdIds) byId.delete(id);
      for (const [id, before] of Object.entries(entry.beforeItems)) {
        byId.set(id, { ...before, itemRevision: revision, updatedAt });
      }
      inventory.items = [...byId.values()];
      const added = new Set(entry.addedPhotoIds);
      const referenced = new Set(inventory.items.map(item => item.photo));
      const removed = inventory.photos.filter(photo => added.has(photo.id) && !referenced.has(photo.id));
      const removedIds = new Set(removed.map(photo => photo.id));
      inventory.photos = inventory.photos.filter(photo => !removedIds.has(photo.id));
      entry.undoneAt = updatedAt;
      return {
        fields: { undone: true, alreadyUndone: false },
        async afterCommit() {
          for (const photo of removed) await unlink(photoPath(photoDir, photo)).catch(() => {});
        },
      };
    });
  }

  return {
    readInventory, createItem, patchItem, deleteItem, replaceInventory,
    stageScan, readScan, readStagedPhoto, readPromotedPhoto, applyScan, undo,
    consume: input => changeStock("consume", input),
    restock: input => changeStock("restock", input),
  };
}
