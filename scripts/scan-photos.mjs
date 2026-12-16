import { readFile, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createInventoryStore, StoreValidationError } from "../lib/inventory-store.mjs";
import { ImageFormatError, MAX_IMAGE_BASE64_BYTES } from "../lib/image-utils.mjs";
import { createVisionClient, stagePhotoScan } from "../lib/vision-client.mjs";

export async function runScanPhotos(args, { visionClient = createVisionClient(), env = process.env } = {}) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      location: { type: "string" }, shelf: { type: "string" }, provider: { type: "string" },
      "full-coverage": { type: "boolean" }, apply: { type: "boolean" },
      "apply-missing": { type: "boolean" }, "data-dir": { type: "string" }, port: { type: "string" },
    },
  });
  const port = Number(values.port ?? env.PORT ?? 3000);
  if (!values.location || positionals.length < 1 || positionals.length > 4 ||
      !Number.isInteger(port) || port < 1 || port > 65535 ||
      (values["apply-missing"] && !values.apply)) {
    throw new StoreValidationError("Usage: scan-photos.mjs --location Fridge [--shelf SHELF] [--provider auto|gemini|anthropic] [--full-coverage] [--apply [--apply-missing]] [--data-dir DIR] [--port PORT] PHOTO...");
  }
  const images = [];
  for (const path of positionals) {
    const file = await stat(path);
    if (!file.isFile() || 4 * Math.ceil(file.size / 3) > MAX_IMAGE_BASE64_BYTES) {
      throw new ImageFormatError("Each photo must be a file within the 5,242,880 byte base64 limit. Resize the image and try again.");
    }
    images.push(await readFile(path));
  }
  const store = createInventoryStore({ dataDir: values["data-dir"] });
  const scan = await stagePhotoScan({
    store, visionClient, images, location: values.location, shelf: values.shelf,
    provider: values.provider, fullCoverage: values["full-coverage"] ?? false,
  });
  let result;
  if (values.apply) {
    const added = scan.added.filter(row => row.selected).map(row => row.item.id);
    const updated = scan.updated.filter(row => row.selected).map(row => row.itemId);
    const missing = values["apply-missing"] ? scan.missing_candidates.map(row => row.itemId) : [];
    if (added.length + updated.length + missing.length) {
      result = await store.applyScan({
        scanId: scan.scanId, syncId: randomUUID(), baseRevision: scan.baseRevision, added, updated, missing,
      });
    }
  }
  return {
    scanId: scan.scanId,
    reviewUrl: `http://127.0.0.1:${port}/?scan=${scan.scanId}`,
    added: scan.added.length,
    updated: scan.updated.length,
    unchanged: scan.unchangedCount,
    missingCandidates: scan.missing_candidates.length,
    applied: Boolean(result),
    undoId: result?.undoId,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await runScanPhotos(process.argv.slice(2));
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
