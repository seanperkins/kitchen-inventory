import http from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  createInventoryStore,
  SCAN_ID_PATTERN,
  UPLOAD_ID_PATTERN,
} from "./lib/inventory-store.mjs";
import { createVisionClient, stagePhotoScan } from "./lib/vision-client.mjs";

const MiB = 1024 * 1024;
const types = {
  ".html": "text/html",
  ".css": "text/css",
  ".js": "text/javascript",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
};
const allowed = new Set([
  "index.html",
  "styles.css",
  "app.js",
  "inventory.js",
  "inventory-view.js",
  "product-photos.js",
  "favicon.svg",
]);
const paramPatterns = {
  item: /^[\s\S]+$/,
  photo: UPLOAD_ID_PATTERN,
  scan: SCAN_ID_PATTERN,
};

function httpError(statusCode, code, message) {
  return Object.assign(new Error(message), { statusCode, code });
}

function view({ version, revision, updatedAt, source, photos, items, syncLog }) {
  const recentSyncs = syncLog
    .slice(-20)
    .map(({ beforeItems, createdIds, addedPhotoIds, ...summary }) => summary);
  return { version, revision, updatedAt, source, photos, items, recentSyncs };
}

function mutationResult({ inventory, items, revision, ...fields }) {
  const { updatedAt, photos } = inventory;
  return { ...fields, revision, updatedAt, photos, items };
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const tooLarge = () => {
      chunks.length = 0;
      req.removeAllListeners("data");
      req.resume();
      reject(httpError(413, "body_too_large", "Request body is too large"));
    };
    if (Number(req.headers["content-length"]) > limit) return tooLarge();
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) tooLarge();
      else chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    const aborted = () =>
      reject(httpError(400, "invalid_request", "Request was interrupted"));
    req.on("error", aborted);
    req.on("close", () => req.complete || aborted());
  });
}

function parseBody(text) {
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw httpError(400, "invalid_json", "Expected a JSON object");
  }
  return body;
}

function parseIfMatch(header) {
  if (header === undefined) return undefined;
  const match = /^(?:W\/)?"?(\d+)"?$/.exec(header.trim());
  return match ? Number(match[1]) : NaN;
}

function matchRoute(routes, method, segments) {
  for (const route of routes) {
    const [routeMethod, pattern] = route;
    const parts = pattern.split("/");
    if (routeMethod !== method || parts.length !== segments.length) continue;
    const params = {};
    const matches = parts.every((part, index) => {
      if (!part.startsWith(":")) return part === segments[index];
      params[part.slice(1)] = segments[index];
      return true;
    });
    if (matches) return { route, params };
  }
  return null;
}

function decode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw httpError(400, "invalid_path", "Invalid URL");
  }
}

export function createKitchenServer({
  root = fileURLToPath(new URL(".", import.meta.url)),
  dataDir,
  inventoryPath,
  env = process.env,
  port = Number(env.PORT || 3000),
  visionClient = createVisionClient({ env }),
} = {}) {
  const store = createInventoryStore({ root, dataDir, inventoryPath });
  const providers = () => ({
    gemini: Boolean(visionClient.providers?.gemini),
    anthropic: Boolean(visionClient.providers?.anthropic),
  });
  const mutation = async (operation) => ({
    json: mutationResult(await operation),
  });
  const photo = async (read) => ({ photo: await read });

  async function health() {
    const { revision, items, source } = await store.readInventory();
    return {
      json: {
        ok: true,
        service: "kitchen-inventory",
        version: 2,
        revision,
        itemCount: items.length,
        source,
        providers: providers(),
      },
    };
  }

  async function scanPhotos({ body }) {
    const { location, shelf, provider = "auto", fullCoverage, images } = body;
    const scan = await stagePhotoScan({
      store,
      visionClient,
      location,
      shelf,
      provider,
      fullCoverage,
      images,
    });
    const { added, updated, unchangedCount, missing_candidates } = scan;
    return {
      json: {
        scanId: scan.scanId,
        provider: scan.provider,
        model: scan.model,
        location: scan.location,
        fullCoverage: scan.fullCoverage,
        photos: scan.photos,
        diff: { added, updated, unchangedCount, missing_candidates },
        reviewUrl: `/?scan=${scan.scanId}`,
      },
    };
  }

  const routes = [
    ["GET", "health", health],
    ["GET", "inventory", async () => ({ json: view(await store.readInventory()) })],
    ["PUT", "inventory", ({ body, baseRevision }) =>
      mutation(store.replaceInventory({ ...body, baseRevision })), 10 * MiB],
    ["POST", "items", ({ body, baseRevision }) =>
      mutation(store.createItem({ baseRevision, item: body.item }))],
    ["PATCH", "items/:item", ({ body, params, baseRevision }) =>
      mutation(store.patchItem({ baseRevision, id: params.item, patch: body.patch }))],
    ["DELETE", "items/:item", ({ params, baseRevision }) =>
      mutation(store.deleteItem({ baseRevision, id: params.item }))],
    ["GET", "photos/:photo", ({ params }) =>
      photo(store.readPromotedPhoto(params.photo))],
    ["POST", "photos/scan", scanPhotos, 24 * MiB],
    ["GET", "scans/:scan", async ({ params }) => ({
      json: await store.readScan(params.scan),
    })],
    ["GET", "scans/:scan/photos/:photo", ({ params }) =>
      photo(store.readStagedPhoto(params.scan, params.photo))],
    ["POST", "scans/:scan/apply", ({ body, params, baseRevision }) =>
      mutation(store.applyScan({ ...body, scanId: params.scan, baseRevision }))],
    ...["consume", "restock", "undo"].map((action) => [
      "POST",
      `sync/${action}`,
      ({ body, baseRevision }) =>
        mutation(store[action]({ ...body, baseRevision })),
    ]),
  ];

  async function handleApi(req, segments) {
    const found = matchRoute(routes, req.method, segments);
    if (!found) throw httpError(404, "not_found", "Not found");
    const [, , handler, limit = 2 * MiB] = found.route;
    const params = {};
    for (const [name, value] of Object.entries(found.params)) {
      params[name] = decode(value);
      if (!paramPatterns[name].test(params[name])) {
        throw httpError(400, "invalid_id", "Invalid ID");
      }
    }
    const json =
      (req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase() ===
      "application/json";
    const hasBody =
      Number(req.headers["content-length"]) > 0 ||
      req.headers["transfer-encoding"] !== undefined;
    if (
      (["POST", "PUT", "PATCH"].includes(req.method) && !json) ||
      (req.method === "DELETE" && hasBody && !json)
    ) {
      throw httpError(415, "unsupported_media_type", "Send application/json");
    }
    let body = {};
    if (req.method !== "GET" && (req.method !== "DELETE" || hasBody)) {
      body = parseBody(await readBody(req, limit));
    }
    const baseRevision =
      body.baseRevision ?? parseIfMatch(req.headers["if-match"]);
    return handler({ body, params, baseRevision });
  }

  async function handle(req, res) {
    const actualPort = server.address().port;
    const hosts = [`127.0.0.1:${actualPort}`, `localhost:${actualPort}`];
    if (!hosts.includes(req.headers.host)) {
      throw httpError(403, "forbidden_host", "Forbidden");
    }
    const { origin } = req.headers;
    if (
      ["POST", "PUT", "PATCH", "DELETE"].includes(req.method) &&
      origin !== undefined &&
      !hosts.some((host) => origin === `http://${host}`)
    ) {
      throw httpError(403, "forbidden_origin", "Forbidden");
    }
    const pathname = req.url.split("?")[0];
    if (pathname.startsWith("/api/")) {
      const result = await handleApi(req, pathname.slice(5).split("/"));
      if (result.photo) {
        res.writeHead(200, {
          "Content-Type": result.photo.mimeType,
          "X-Content-Type-Options": "nosniff",
          "Cross-Origin-Resource-Policy": "same-origin",
          "Cache-Control": "no-store",
        });
        res.end(result.photo.bytes);
      } else {
        sendJson(res, 200, result.json);
      }
      return;
    }
    const filename = decode(pathname).slice(1) || "index.html";
    if (
      !["GET", "HEAD"].includes(req.method) ||
      (!allowed.has(filename) &&
        !/^assets\/products\/photo-\d+-\d+\.(jpg|png|webp|avif)$/.test(filename))
    ) {
      throw httpError(404, "not_found", "Not found");
    }
    const data = await readFile(path.join(root, filename)).catch((error) => {
      if (error.code !== "ENOENT") throw error;
      throw httpError(404, "not_found", "Not found");
    });
    res.writeHead(200, {
      "Content-Type":
        types[path.extname(filename)] || "application/octet-stream",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-cache",
    });
    res.end(data);
  }

  function sendJson(res, status, payload, headers = {}) {
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
      ...headers,
    });
    res.end(JSON.stringify(payload));
  }

  function sendError(res, error) {
    if (res.headersSent) return res.destroy();
    const known =
      Number.isInteger(error.statusCode) && typeof error.code === "string";
    if (!known) console.error("Request failed:", error.code ?? error.name);
    const status = known ? error.statusCode : 500;
    const payload = known
      ? { error: error.code, message: error.message }
      : { error: "internal_error", message: "Something went wrong" };
    if (status === 409 && error.inventory) {
      payload.revision = error.revision;
      payload.inventory = view(error.inventory);
    }
    sendJson(res, status, payload, status === 413 ? { Connection: "close" } : {});
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => sendError(res, error));
  });
  server.start = () =>
    new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        server.off("error", reject);
        resolve(server.address().port);
      });
    });
  return server;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const port = await createKitchenServer().start();
  console.log(`Your kitchen is ready at http://localhost:${port}`);
}
