# Vision-Powered Kitchen → Meal Plan Loop — Design Spec (Rev 7)

Date: 2026-12-13
Status: Rev 7 (Debate Final)
Repositories:
- `kitchen-inventory` (Node.js local kitchen inventory app, single-writer store & cloud vision ingestion API)
- `weekly-meal-plans` (Python static meal-plan generator, pantry bridge, planner & local private sync dashboard)

---

## 1. Goals & Hard Constraints

### Goals
1. **Disk-backed single-writer inventory (`kitchen-inventory`):** Persist edits, uploaded photos, vision scan proposals, and sync history in gitignored `data/` files on disk via `lib/inventory-store.mjs` (served by `server.mjs` and exposed headlessly by `scripts/inventory-cli.mjs`), replacing browser-only `localStorage` as the source of truth while retaining one-time migration and `file://` fallback.
2. **Cloud vision photo scan → reviewable diff (`kitchen-inventory`):** Upload fridge/pantry/cupboard/freezer photos via Web UI or CLI, scan via **Gemini** (`GEMINI_API_KEY`) or **Anthropic** (`ANTHROPIC_API_KEY`) with zero npm dependencies, and produce a reviewable diff (`added`, `updated`, `missing_candidates` with `[x, y]` photo pins) that never mutates inventory without explicit user confirmation.
3. **Pantry-aware grocery lists (`health/meal-plan-site`):** Map 100% of canonical non-comment keys in `data/ingredients.json` (currently 69 refs, verified dynamically against `k for k in data if not k.startswith("_")`) to live `kitchen-inventory` items and split each week's computed ingredient demand into **Buy**, **Check shelf / low stock**, and **Already in kitchen**.
4. **Recipe readiness & next-week planner (`health/meal-plan-site`):** Rank all recipes and all snack variants (`snack_lookup(recipes)`, including `S4+`) by on-hand coverage and upcoming expiry dates, and generate limit-verified 7-day next-week drafts using `scripts/build.py`'s exact nutrition/clinical engine (`min` passes `>=`, `max` passes `<` on unrounded `d["exact"]`).
5. **Post-cook & shopping-trip sync (both repos):** Checking off a cooked meal or completed grocery trip updates `kitchen-inventory` quantities idempotently with full undo support, via either the local private dashboard (`127.0.0.1:3001`) or CLI.

### Hard Constraints
- **Zero external runtime dependencies:** `kitchen-inventory` uses Node 22 built-ins (`node:http`, `node:fs/promises`, `node:crypto`, `node:vm`, global `fetch`); `health/meal-plan-site` uses Python 3 stdlib only.
- **Strict privacy boundary:** Public GitHub Pages output from `health/meal-plan-site/scripts/build.py` (`index.html`, `weeks/`, `recipes/`) MUST NOT read `kitchen-inventory` or `private/` and MUST remain byte-identical before and after running any kitchen-loop workflow (`grocery`, `readiness`, `plan-week`, `cook`, `shop`). Explicit `promote-week` is the sole user-triggered action that writes a new sanitized public `data/week-NN.json`, reconstructing all nested fields strictly from validated recipe slugs, snack codes, and `data/recipes.json` / `data/config.json` templates (zero inventory names, brands, notes, or Buy/Check/Have data). All personal outputs live in gitignored `health/meal-plan-site/private/` and gitignored `kitchen-inventory/data/`.
- **Non-destructive by default:** Vision scans never auto-apply; `missing_candidates` default to unchecked unless `--full-coverage` / "covers entire location" is explicitly set (and CLI `--apply` never applies `missing_candidates` without `--apply-missing`); post-cook defaults never decrement `staple` items unless explicitly toggled; `promote-week` refuses to overwrite an existing `data/week-NN.json` without `--force`; every batch mutation writes an undoable snapshot.
- **Backwards compatibility:** All 5 existing Node tests in `kitchen-inventory` and all 61 existing `pytest` tests in `health/meal-plan-site` must continue passing unmodified.

---

## 2. `kitchen-inventory`: Single-Writer Store, Security & REST API

### 2.1 On-Disk Layout (`kitchen-inventory/data/`, gitignored, mode `0700`)
Add `data/` to `kitchen-inventory/.gitignore` (verified by a `git check-ignore` test). Files created lazily on first write with mode `0600`:
- `data/inventory.json` — **single atomic canonical state file** embedding `photos`, `items`, `bulkReplaceRevision` (integer, default `0`), and bounded `syncLog` (last 100 entries; bounds both `undoId` lifetime [`404` once evicted] and `syncId` deduplication window) so inventory mutations, `revision` increments, `syncId` records, and `undoId` snapshots commit in **one atomic `rename()`**.
- `data/photos/<photoId>.<ext>` — promoted uploaded scan photos (`.jpg`, `.png`, `.webp` only, extension derived strictly from magic-byte detection).
- `data/scans/<scanId>/scan.json` and `data/scans/<scanId>/<photoId>.<ext>` — **write-once immutable** staged scan proposal and staged photos. Never mutated after creation! On `/apply`, referenced photos are **copied** (`copy` to tmp + atomic `rename`) into `data/photos/<photoId>.<ext>`, keeping the staged copy intact until 7-day lazy TTL pruning (so undo + re-open + re-apply work cleanly within the bounded 7-day staging TTL and 100-entry `syncLog` window). Whether a scan is currently applied is tracked exclusively inside `inventory.json`'s `syncLog` (matching `scanId` with `undoneAt === null`); once evicted past the 100-entry `syncLog` cap, `undo` returns `404` and any still-staged scan is no longer marked active, and after 7 days unapplied staging directories are pruned.

### 2.2 Item Schema Extensions, v1 Compatibility & Display Helpers
Existing v1 fields (`id`, `name`, `brand`, `category`, `shelf`, `quantity`, `unit`, `confidence`, `notes`, `position`, `photo`, `location`, `status`, `shopping`, `expiry`) remain compatible with v1 backups and UI behavior:
- `photo`: `null`, seed numeric ID (`2915..2922`), or uploaded photo string ID matching `/^upload-[a-f0-9-]{36}$/` present in `photos` (or staged in `scan.json` prior to apply).
- Optional additive fields: `lowStock` (boolean, default `false`), `updatedAt` (ISO timestamp string, default `""`), `itemRevision` (positive integer, default `1`, set to new `inventory.revision` on every mutation touching the item).
- **v1 `status`/`quantity` compatibility (preserves existing UX):**
  - Existing v1 UI marks a row `"out"` without wiping its saved `quantity` so restoring it brings back that count. Both `{ status: "out", quantity > 0 }` and `{ status: "in", quantity: 0 }` remain accepted on v1 backup import and manual UI edits.
  - Consumers (`kitchen_bridge.py`, `grocery`, `readiness`, `cook`) treat any item with `status !== "in"` OR `quantity <= 0` as **out of stock** (0 available units).
  - Automated `consume` decrements `quantity` toward `0`, setting `status = "out"` and `lowStock = false` when `quantity` hits `0`.
  - Automated `restock` on an existing item with `status === "out"` resets `quantity = delta` (never adding to stale pre-out count!) and sets `status = "in"`, `lowStock = false`, `shopping = false`. On an already-`in` item, `restock` sets `quantity = quantity + delta`, `lowStock = false`, `shopping = false`.
- **Real calendar date validation for `expiry`:** `expiry` must be `""` or a genuine `YYYY-MM-DD` calendar date (rejecting impossible dates like `2026-02-31` in JS `validateItem` and `scan-diff`; legacy v1 backup imports containing an impossible date are normalized to `""` on import, and Python catches `ValueError` in `date.fromisoformat` treating invalid dates as `None` + warning).
- **Single display-helper source:** `inventory-view.js` remains the single classic-script implementation (preserving `file://` mode) adding `photoUrlFor(photoId, scanId?)` alongside `categoryFor` and `productFor`. `lib/display-helpers.mjs` loads `inventory-view.js` via `node:vm` (zero duplication). `photoUrlFor` maps numeric seed IDs to `IMG_${id}.jpeg`, upload IDs to `/api/photos/${encodeURIComponent(id)}`, and staged scan photos to `/api/scans/${encodeURIComponent(scanId)}/photos/${encodeURIComponent(id)}`. `app.js` updates `validItems` to accept `/^upload-[a-f0-9-]{36}$/`, uses `photoUrlFor` everywhere (removing raw `IMG_${id}.jpeg` interpolation and `Number(...)` coercion on `data-photo` clicks), and escapes every inventory-derived string with `escape()`. `inventory.js` remains untouched as the immutable Sep 6 seed.

### 2.3 Single-Writer Store, Side-Effect-Free Reads, Locking & Safe Undo (`lib/inventory-store.mjs`)
- **Single writer:** `lib/inventory-store.mjs` is the sole writer of `data/inventory.json`. `scripts/inventory-cli.mjs` exposes headless subcommands (`read`, `consume`, `restock`, `undo`) over JSON stdin/stdout for `health/meal-plan-site` offline fallback and CLI tooling.
- **Side-effect-free reads & fail-closed load:**
  - When `data/inventory.json` does not exist (`ENOENT`), read paths (`GET /api/inventory`, `GET /api/health`, `inventory-cli.mjs read`, `POST /api/photos/scan` context snapshot) return the validated in-memory seed (`revision: 1`, `source: "seed"`, `photos` from `KITCHEN_PHOTOS`, `syncLog: []`) **without taking `.inventory.lock` or creating files on disk**.
  - First write materializes `data/inventory.json` inside the lock.
  - On EVERY load (read or write), parse and validate against the full v2 schema. If `data/inventory.json` exists on disk but is unparseable or schema-invalid, **fail closed** (HTTP `500`, CLI non-zero exit) and refuse all writes — NEVER reseed over corrupt data and NEVER serve unvalidated data.
  - On EVERY write, run the full v2 state validator on the **post-mutation** state inside the lock before renaming to disk; reject invalid mutations with `400` and write nothing.
- **Cross-process lock & atomic rename:**
  - `server.mjs` holds no stale write-through cache; every mutation reads fresh from disk under the lock.
  - `POST /api/photos/scan` runs strictly **OUTSIDE** the write mutex and `.inventory.lock` (takes an unlocked read snapshot for prompt context, performs the 60 s network call, and writes only to its isolated UUID directory `data/scans/<scanId>/`).
  - Mutating paths serialize in-process via an async mutex queue and acquire `data/.inventory.lock` (`O_CREAT | O_EXCL | O_NOFOLLOW`, mode `0600`, `data/` mode `0700`) containing `{"pid": <pid>, "createdAt": <epoch_ms>}`. Retry every 25 ms up to 3 s.
  - **TOCTOU-safe stale recovery:** Only if `stat.mtimeMs` of `data/.inventory.lock` is > 30 s old AND the file is either empty/unparseable (crash between `open` and `write`) OR its `pid` is dead (`process.kill(pid, 0)` throws `ESRCH`), rename `data/.inventory.lock` to a unique `data/.inventory.lock.stale.<pid>.<rand>` (winner-takes-all atomic `rename`) and unlink the renamed file before retrying exclusive create.
  - Write new state to `data/.inventory.json.<pid>.<rand>.tmp` (`O_CREAT | O_EXCL | O_NOFOLLOW`, mode `0600`), `fsync`, and `rename` over `data/inventory.json`.
- **Explicit `baseRevision` & idempotency contract per route:**
  - **Staging-only (`POST /api/photos/scan`):** No `baseRevision`.
  - **UI & apply mutations (`POST /api/items`, `PATCH /api/items/:id`, `DELETE /api/items/:id`, `PUT /api/inventory`, `POST /api/scans/:scanId/apply`):** `baseRevision` is **REQUIRED** (via JSON body `baseRevision` or `If-Match` header; missing or stale returns `409 Conflict` with `{ error: "revision_conflict", revision, inventory }`). Exception: `POST /api/scans/:scanId/apply` checks `syncLog` for matching `syncId` (or active `scanId` with `undoneAt === null`) **FIRST**, returning `200 { duplicate: true, ... }` cleanly on retry instead of `409`.
  - **Sync mutations (`POST /api/sync/consume`, `POST /api/sync/restock`, `POST /api/sync/undo`):** Check `syncId` / `undoId` idempotency **FIRST** (duplicate retry returns `200 { duplicate: true }` / `{ alreadyUndone: true }`); `baseRevision` is optional (validated with `409` when supplied).
  - `PATCH /api/items/:id` applies an **explicit allowlist of patch keys** (`name`, `brand`, `category`, `location`, `shelf`, `quantity`, `unit`, `confidence`, `expiry`, `notes`, `status`, `shopping`, `lowStock`, `photo`, `position` — never `id`, `__proto__`, `constructor`, `itemRevision`).
  - `PUT /api/inventory` accepts optional `photos` (preserving `upload-*` refs on v2 backup import): every entry is schema-checked with string caps and unknown keys stripped; seed IDs must match immutable seed records, upload IDs must match `/^upload-[a-f0-9-]{36}$/` AND already exist on disk in `data/photos/` (never using client `filename` to build paths). Updates `bulkReplaceRevision = newRevision` and invalidates undo on all prior `syncLog` entries.
  - `POST /api/sync/consume` and `POST /api/sync/restock` reject duplicate `itemId` entries within the same `changes` array (`400`) and defensively record `beforeItems[itemId]` only on first touch.
  - **Browser `app.js` UX:** Uses `POST /api/items`, `PATCH /api/items/:id`, `DELETE /api/items/:id` for normal edits and `PUT /api/inventory` only for full backup import or one-time `localStorage` migration. On `409`, `app.js` reloads server inventory, re-renders, and displays a toast asking the user to re-apply their edit. Clicking **Keep disk inventory** on the one-time migration banner stores `localStorage.setItem("the-kitchen-migration-dismissed", "1")` so it never loops.
- **Monotonic revision-based `undo` (no delete-resurrection, no wall-clock races):**
  - Each `syncLog` entry stores `undoId`, `syncId`, `type` (`scan_apply|consume|restock`), `appliedRevision`, `undoneAt: null`, `beforeItems` (null-prototype map `Object.create(null)` of pre-mutation snapshots keyed by item ID), `createdIds`, `addedPhotoIds`, `scanId?`, and `summary`.
  - `POST /api/sync/undo`:
    - If `entry.undoneAt` is already set → return `{ revision, undone: false, alreadyUndone: true, items }`.
    - If `entry.appliedRevision <= inventory.bulkReplaceRevision` → return `409 Conflict` unless `force: true`.
    - Verify EVERY ID in `beforeItems` and `createdIds` still exists in `inventory.items` with `item.itemRevision === entry.appliedRevision` (so any subsequent `PATCH`, `DELETE`, or sync touching those items blocks undo with `409` instead of clobbering or resurrecting deleted rows, unless `force: true`).
    - Restore `beforeItems` (bumping `itemRevision` to new `revision`), remove `createdIds`, remove each `photoId` in `addedPhotoIds` from BOTH `inventory.photos` AND `data/photos/` (best-effort unlink) ONLY if no remaining item in `inventory.items` references `photoId`, mark `entry.undoneAt`, bump `revision`, and commit atomically.

### 2.4 HTTP API & Strict Same-Origin Loopback Security (`server.mjs`)
- Bound strictly to `127.0.0.1` (`PORT` default `3000`; tests bind port `0`).
- **Host, Origin & Content-Type guards:**
  - Read `actualPort = server.address().port`. Reject any request whose `Host` header is not `127.0.0.1:${actualPort}` or `localhost:${actualPort}` (`403`).
  - **Strictly same-origin (no cross-port CORS):** Zero cross-origin CORS headers. On mutating routes (`POST`, `PUT`, `PATCH`, `DELETE`), if `Origin` header is present, allow ONLY `http://127.0.0.1:${actualPort}` or `http://localhost:${actualPort}` (`403` otherwise).
  - Require `Content-Type: application/json` (`415` otherwise) on all `POST`, `PUT`, `PATCH` routes. For `DELETE /api/items/:id`, allow EITHER bodyless `DELETE` with required `If-Match` header (non-simple header triggers CORS preflight, never form-submittable) OR `Content-Type: application/json` body with `baseRevision`.
  - All API responses set `X-Content-Type-Options: nosniff` and `Cache-Control: no-store`.
  - Photo responses (`/api/photos/:id`, `/api/scans/:scanId/photos/:photoId`) set `X-Content-Type-Options: nosniff`, `Cross-Origin-Resource-Policy: same-origin`, and `Content-Type` from magic-byte sniffing only.
- **Streaming body size limits (enforced on incoming chunks, aborting early with `413`):**
  - Standard JSON routes: `<= 2 MiB`.
  - `PUT /api/inventory` (v1 10 MB backup compatibility): `<= 10 MiB`.
  - `POST /api/photos/scan`: `<= 24 MiB` total JSON body, `1..4` images, each `<= 5,242,880` bytes base64 (`<= ~3.75 MiB` decoded — strictly within Anthropic's 5 MB base64 cap!).
- **Explicit API Routes:**
  - `GET /api/health` → `{ ok: true, service: "kitchen-inventory", version: 2, revision, itemCount, source, providers: { gemini: bool, anthropic: bool } }`
  - `GET /api/inventory` → `{ version: 2, revision, updatedAt, source, photos, items, recentSyncs }`
  - `PUT /api/inventory`, `POST /api/items`, `PATCH /api/items/:id`, `DELETE /api/items/:id`
  - `GET /api/photos/:photoId` (`/^upload-[a-f0-9-]{36}$/`, present in `inventory.photos`)
  - `POST /api/photos/scan`, `GET /api/scans/:scanId` (`/^[a-f0-9-]{36}$/`), `GET /api/scans/:scanId/photos/:photoId` (both regexes + membership in `scan.json`), `POST /api/scans/:scanId/apply`
  - `POST /api/sync/consume`, `POST /api/sync/restock`, `POST /api/sync/undo` (`syncId`/`undoId`/`source` strings capped `<= 128` chars `/^[a-zA-Z0-9._:-]+$/`; clients always mint UUID-based `syncId`s rather than interpolating raw `recipeSlug`; `recipeSlug` allows snack variant codes including `+` via `/^[a-zA-Z0-9._:+-]+$/` `<= 128` chars; `week` positive integer `1..999`).

---

## 3. Cloud Vision Photo Scan & Reviewable Diff (`kitchen-inventory`)

### 3.1 Image Hygiene (`lib/image-utils.mjs`) & Vision Client (`lib/vision-client.mjs`)
- `lib/image-utils.mjs`:
  - `detectImageType(buf)` → `{ ext, mimeType } | null` from magic bytes only (`FFD8FF` JPEG, `89504E47` PNG, `RIFF....WEBP` WebP).
  - `stripImageMetadata(buf, ext)` (bounds-checked parser: any malformed or truncated segment/chunk length returns `400`, never loops or throws unhandled):
    - **JPEG:** Reads the EXIF `Orientation` tag (`0x0112`, values 1–8) from APP1 before removing all APP1/EXIF/GPS/XMP segments, and writes back a minimal 1-tag Orientation-only APP1 header (zero GPS/camera/timestamp tags) when `orientation !== 1` so portrait CLI uploads stay upright in vision APIs and browsers!
    - **PNG:** Strips `eXIf`, `tEXt`, `iTXt`, `zTXt` metadata chunks while preserving image chunks and CRC-32.
    - **WebP:** Steps RIFF chunks with 2-byte even padding (`size + (size & 1)`), strips `EXIF` and `XMP ` chunks, clears the `EXIF` (`0x08`) and `XMP` (`0x04`) flag bits in the `VP8X` chunk header if present, and updates the RIFF size header so strict `libwebp` decoders accept the output.
- `lib/vision-client.mjs` (`AbortSignal.timeout(60000)`):
  - **Gemini (`provider: "gemini"`):** `POST https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent` with `x-goog-api-key` header (never in URL/logs). Default `env.KITCHEN_GEMINI_MODEL || "gemini-2.5-flash"`. `generationConfig: { responseMimeType: "application/json", maxOutputTokens: 8192 }`.
  - **Anthropic (`provider: "anthropic"`):** `POST https://api.anthropic.com/v1/messages` with `x-api-key` and `anthropic-version: 2023-06-01`. Default `env.KITCHEN_ANTHROPIC_MODEL || "claude-sonnet-4-6"`. Explicit `max_tokens: 8192`.
  - **Auto-selection (`provider: "auto"`):** Gemini if `GEMINI_API_KEY` set, else Anthropic if `ANTHROPIC_API_KEY` set, else `VisionConfigError`.
  - Strips markdown fences, parses JSON, detects `MAX_TOKENS`/`max_tokens` truncation and raises a retryable error instead of accepting truncated JSON. Testable offline via `createVisionClient({ fetchImpl, env })`.

### 3.2 Hardened Deterministic Diff Engine (`lib/scan-diff.mjs`)
- Accepts `{ observed, missingItemIds }`, `currentItems`, `promptItemIds`, `location`, `stagedPhotos`, and `fullCoverage`:
  1. Caps `observed` at `<= 200` entries; drops entries missing non-empty string `name`.
  2. Sanitizes every field: trims & caps strings (`name <= 150`, `brand <= 120`, `shelf <= 150`, `unit <= 40`, `notes <= 2000`), clamps `quantity` to integer `1..9999`, clamps `position` to `[0..100, 0..100]`, validates `photoIndex` in `0..stagedPhotos.length-1`, normalizes `category` via `categoryFor`, validates `expiry` is a real calendar date else `""`, restricts `confidence` to `clear|likely|unknown`.
  3. **Strict location/prompt scoping (prompt-injection defense):**
     - `matchedItemId` accepted ONLY if in `promptItemIds`; any foreign/out-of-location ID is nulled out.
     - Fallback match searches ONLY `currentItems` in `location` (case-insensitive normalized `name`, plus matching `brand` when both non-empty).
     - `missingItemIds` filtered strictly to `promptItemIds` whose item is still `status === "in"`.
  4. Produces `added` (`selected: true`), `updated` (triggers on ANY change to `quantity`, `lowStock`, `status`, `confidence` [never auto-downgrading `"confirmed"`], `expiry`, `notes`, `shelf`, `photo`, or `position`; `selected: true`, with `before` snapshot), `unchangedCount`, and `missing_candidates` (`proposedAction: "mark_out"`, `selected: Boolean(fullCoverage)` — **unchecked by default** on partial scans).

### 3.3 Web UI & CLI Scan Flow
- **Web UI (`index.html`, `app.js`, `styles.css`):**
  - Header button **Scan photos** opens `#scan-dialog`. Selected images are downscaled client-side via `<canvas>` to max 1600 px JPEG (`quality: 0.85`), baking EXIF orientation into pixels, keeping payloads well below Anthropic's 5 MB base64 cap, and stripping all EXIF/GPS before upload.
  - Deep-link review via `/?scan=<scanId>`: client validates `scanId` against `/^[a-f0-9-]{36}$/` BEFORE calling `GET /api/scans/${scanId}` (preventing path-traversal fetch).
  - Review UI renders staged photos via `photoUrlFor(photoId, scanId)` with numbered pins + editable checkboxes + per-row confidence selector (defaulting explicitly reviewed `"clear"` proposals to `"confirmed"` in the review dialog so confirmed items satisfy the confidence criterion for `Already in kitchen` — still subject to non-expired adequate quantity, non-`lowStock`, and no shared-stock contention — while keeping `"likely"`/`"unknown"` unconfirmed until changed) + **Apply selected** (sends a fresh `syncId` + `baseRevision`) + Toast **Undo**. All strings escaped via `escape()`.
  - `POST /api/scans/:scanId/apply` accepts `"confirmed"` alongside `"clear"|"likely"|"unknown"` on user-reviewed items submitted from the review UI.
- **CLI (`scripts/scan-photos.mjs`):**
  - `node scripts/scan-photos.mjs --location Fridge [--shelf "..."] [--provider auto|gemini|anthropic] [--full-coverage] [--apply] [--apply-missing] photo1.jpg ...`
  - Rejects images whose base64 exceeds `5,242,880` bytes (~3.75 MiB raw) with a resize hint; strips EXIF/GPS while preserving JPEG Orientation; writes immutable staged scan to `data/scans/<scanId>/` and prints summary + review URL `http://127.0.0.1:${port}/?scan=${scanId}`.
  - `--apply` applies ONLY `added` and `updated` (never `missing_candidates` unless `--apply-missing` is also passed!).

---

## 4. `health/meal-plan-site`: Canonical Ingredient Bridge

### 4.1 Canonical Mapping Table (`data/kitchen-map.json`)
Committed to git (generic food aliases only — zero personal data). Covers 100% of non-comment keys in `data/ingredients.json` (currently 69 refs, validated dynamically by `test_kitchen_bridge.py`). Schema per ref:
- `aliases`: normalized match phrases
- `exclude`: disambiguating negative phrases (`pb-powdered` vs `peanut-butter`; `soy-milk-unsweetened` vs `soy-sauce-low-sodium`; `tomatoes-crushed` vs `cherry-tomatoes`; mutually exclusive oils; `chicken-thigh-raw` vs breast)
- `package_grams`: default grams per container (used ONLY when `unit` is in `unit_grams`)
- `unit_grams`: container unit map (`can`/`cans`, `bag`/`bags`, `carton`/`cartons`, `jar`, `bottle`, `box`, `pack`, `tub`, `egg`/`eggs`)
- `pool_unit` (optional): normalized common unit for shared physical items! Specifically:
  - `egg-whole` (`pool_unit: "egg"`, `grams_per_pool_unit: 50`) and `egg-white` (`pool_unit: "egg"`, `grams_per_pool_unit: 33`), with egg carton `pool_units_per_unit: { carton: 12, cartons: 12, egg: 1, eggs: 1 }` so whole eggs + egg whites pool accurately in **whole eggs** (e.g., 50 g whole + 132 g whites = `1 + 4 = 5 eggs` out of a 12-egg carton)!
  - `chicken-breast-raw` (`pool_unit: "raw_g"`, `grams_per_pool_unit: 1.0`) and `chicken-breast-cooked` (`pool_unit: "raw_g"`, `grams_per_pool_unit: 0.74`) so cooked chicken breast demand converts cleanly to raw grams (`500 / 0.74 ≈ 676 g raw`) when pooling against raw chicken breast packs!
- `consumable_mode`: `"discrete"` or `"staple"` (`spices-dry` also matches categories `"Spices & seasonings"` / `"Herbs & spices"`)
- `default_location`, `default_category`, `default_unit` (for restock item creation).

### 4.2 Bridge Loader, Unit Converter & Single-Writer Transport (`scripts/kitchen_bridge.py`)
- **Worktree/CI-safe path & API resolution (no hardcoded personal paths):**
  - `KITCHEN_INVENTORY_DIR` (env or `--kitchen-dir`), defaulting to relative `(ROOT.parent.parent / "kitchen-inventory")` when present.
  - **Explicit local path override isolation (both Read and Write):** Passing ANY explicit local path override (`--inventory <path>`, `KITCHEN_INVENTORY_PATH`, `--kitchen-dir <dir>`, or `KITCHEN_INVENTORY_DIR`) **disables implicit `http://127.0.0.1:3000` HTTP transport** on BOTH reads and writes unless `KITCHEN_API_URL` is ALSO explicitly set (preventing tests or alternate-dir CLI runs from reading/mutating Sean's live `:3000` pantry!).
  - `KITCHEN_API_URL` (defaults to `http://127.0.0.1:3000` ONLY when no explicit local path override is set) validates scheme + host strictly (`http://127.0.0.1:<port>` or `http://localhost:<port>` only; raises `ValueError` otherwise).
- **Symmetric Read & Write transport (`scripts/kitchen_bridge.py`, JS-free, side-effect-free reads, fail-closed):**
  - Helper `_is_connection_refused(err)` unwraps `urllib.error.URLError` (checking `isinstance(err.reason, ConnectionRefusedError)`) as well as bare `ConnectionRefusedError`.
  - **Read behavior:**
    1. When HTTP transport is active (`KITCHEN_API_URL` explicitly set, OR default `http://127.0.0.1:3000` with no explicit local path override): probe `GET <api_url>/api/health` (2 s timeout) and assert `ok is True and service == "kitchen-inventory"`, then read `GET <api_url>/api/inventory` and validate the shared inventory core (`version`, `revision`, `updatedAt`, `photos`, `items`) plus the HTTP envelope (`source`, `recentSyncs`) — aborting on any malformed body so HTTP and disk reads fail closed identically (disk reads validate the same core plus `bulkReplaceRevision` and `syncLog`)! On non-kitchen service or non-2xx → raise error (abort). On `_is_connection_refused` (server offline) → fall through to local disk below.
    2. If the resolved inventory file (`--inventory <path>` / `KITCHEN_INVENTORY_PATH` / `<kitchen-dir>/data/inventory.json`) exists on disk: parse & validate schema (fail loudly if corrupt — never reseed!).
    3. Else if `<kitchen-dir>/scripts/inventory-cli.mjs` exists and `node` is on PATH: invoke `subprocess.run(["node", cli_path, "read", ...resolved_path_args], shell=False, timeout=15)` — passing the **exact same** `--inventory <path>` or `--data-dir <dir>` as writes — to get validated seed JSON without mutating disk (`source = "seed_fallback"`, never accidentally reading the default live file when an explicit alternate `--inventory` path is missing!). Never `eval`/parse JS in Python!
    4. Else: return clean unavailable state (`source = "unavailable"`, actionable message).
  - **Write behavior (single-writer via HTTP or Node CLI):**
    1. When HTTP transport is active: probe `GET <api_url>/api/health` (2 s timeout) and assert `ok is True and service == "kitchen-inventory"`.
       - If verified → `POST` JSON (`Content-Type: application/json`) to `/api/sync/{consume,restock,undo}`. On non-2xx, propagate error (including `409` conflict details) — NEVER silently fall back or treat as success!
       - If `_is_connection_refused` (server offline) → fall back to `subprocess.run(["node", cli_path, cmd, ...resolved_path_args], input=json_bytes, shell=False, timeout=15)` using the exact same `resolved_path_args` (`--inventory <path>` or `--data-dir <dir>`) as reads! If `node` or `inventory-cli.mjs` is missing, fail cleanly with an actionable error.
       - If port responds with a *different* service → ABORT with explicit error ("Port 3000 is running another service; set KITCHEN_API_URL or stop it").
    2. When explicit `--inventory` override is set without `KITCHEN_API_URL` → invoke `inventory-cli.mjs <cmd> --inventory <path>` directly via `subprocess.run(..., shell=False, timeout=15)`. `inventory-cli.mjs` accepts `--data-dir` and `--inventory` uniformly across `read`, `consume`, `restock`, `undo`, scoping `.inventory.lock` and temp files to `path.dirname(inventoryPath)` when `--inventory` is passed.
- **Universal unit conversion (checked BEFORE per-ref `unit_grams`):**
  - Global mass/volume table: `g`/`gram`/`grams` → `1.0`, `kg`/`kilogram`/`kilograms` → `1000.0`, `oz`/`ounce`/`ounces` → `28.3495`, `lb`/`lbs`/`pound`/`pounds` → `453.592`, `ml` → `1.0`, `l`/`liter`/`liters` → `1000.0`.
  - Next check ref's `unit_grams[normalized_unit]`.
  - Generic/unknown container units (`"group"`, `"containers"`, `"assorted"`, unknown string) return `estimated_grams = None`.
- **User overrides (`private/kitchen-overrides.json`, gitignored):** `{ ref: { itemIds: [...], ignoreItemIds: [...] } }` applied before alias matching.

---

## 5. `health/meal-plan-site`: Grocery List, Readiness, Next-Week Planner & Sync

### 5.1 Minimal Backward-Compatible Hooks in `scripts/build.py`
`scripts/build.py` keeps 100% byte-identical public HTML output and all 61 existing tests passing, adding only two backward-compatible hooks:
1. `week_ingredients(w, recipes, include_pantry=False)`: default `False` preserves exact public output; `include_pantry=True` returns all refs including `PANTRY`. (Documented: `week_ingredients` supports `breakfastOverride`/`lunchOverride`/`dinnerOverride`, while `compute_day` applies `breakfastOverride`; `plan-week` generates override-free days.)
2. `validate_week_limits(w, recipes, ING, limits=None) -> list[dict]`: write-free extraction of `main()`'s exact limit check against unrounded `d["exact"]` (`min` passes `v >= limit`, breaches `v < limit`; `max` passes `v < limit`, breaches `v >= limit`). `main()` calls this shared helper.

### 5.2 Pantry-Aware Grocery List (`scripts/kitchen_loop.py grocery`)
- Aggregates exact weekly demand via `build.week_ingredients(w, recipes, include_pantry=True)`.
- **Pre-filter & Common-Unit Shared-Stock Pooling:**
  1. Exclude items with `status != "in"`, `quantity <= 0`, or valid `expiry < today` (expired items recorded in `expired_warnings`, NEVER counted as available stock; malformed legacy expiry strings logged in `expiry_warnings` without crashing).
  2. When multiple needed refs match the same physical `itemId`, convert each ref's demand and the physical item's estimate into the ref's `pool_unit` (e.g., whole eggs for `egg-whole`+`egg-white`; raw grams for `chicken-breast-raw`+`chicken-breast-cooked`; grams otherwise). Evaluate both the total non-expired pool and the confirmed non-`lowStock` pool separately:
     - When `pool >= total_competing_demand`, allocate **proportionally** (`pool * demand_i / total_competing_demand`), preserving the true combined coverage ratio (e.g. 36 confirmed eggs / 10 needed = `3.6×` → both refs `have`; 11 confirmed eggs / 10 needed = `1.1×` → both refs `check`).
     - When `pool < total_competing_demand`, flag `sharedStock: true` on the competing refs and allocate greedily in descending demand order so real shortfall lands in `buy` while covered refs stay `check` via `sharedStock: true`.
- **Strict, mutually exclusive classification order (top-to-bottom):**
  1. **No valid non-expired in-stock match** → **`buy`** (`reason: "missing"`).
  2. **`consumable_mode == "staple"`** → **`check`** (`reason: "staple_on_hand"`).
  3. **Any matched in-stock item has unknown unit (`estimated_grams is None`)** → **`check`** (`reason: "unknown_unit"`).
  4. **Total estimated nominal non-expired pool (using `unit_grams`/`pool_unit` defaults across all non-expired in-stock confidences) `< needed * 0.85`** → **`buy`** (`reason: "insufficient_stock"`, `estimated: true`, reporting `shortfall_grams` plus a capacity-uncertainty note when based on default container sizes such as 12-egg cartons or nominal can sizes).
  5. **Strictly `confirmed` + non-`lowStock` + non-expired pool `>= needed * 1.15` AND not `sharedStock` over-subscribed** → **`have`** (`reason: "confirmed_stock"`).
  6. **Otherwise** (includes `"clear"` photo-only observations with sufficient nominal count whose remaining contents are unverified, `"likely"`/`"unknown"` labels, `lowStock: true`, tight `0.85–1.15×` margin, or shared-stock contention) → **`check`** with explicit reason (`"unconfirmed_photo"`, `"uncertain_label"`, `"low_stock"`, `"tight_margin"`, `"shared_stock"`).
- Writes `private/week-NN-grocery.json` and printable `private/week-NN-grocery.html` (all inventory strings strictly `html.escape()`d, linking `../assets/style.css`).

### 5.3 Recipe Readiness Scoring (`scripts/kitchen_loop.py readiness`)
- Enumerates every single-dish recipe in `recipes.json` AND every snack variant from `build.snack_lookup(recipes)` (including `S1`..`S9` and `S4+`).
- Evaluates each ref for 1 batch against live non-expired inventory (`--today YYYY-MM-DD`): `have = 1.0`, `check = 0.5`, `missing = 0.0`.
- `expiring_soon`: valid `0 <= (expiry - today).days <= 7`; `expired_warnings`: valid `(expiry - today).days < 0` (excluded from `have`/`check`).
- Deterministic score: `round(core_ratio * 70 + staple_ratio * 15 + min(len(expiring_soon), 3) * 10 - len(missing_core) * 3, 2)`, tie-broken by slug/code. Writes `private/readiness.json` and `private/readiness.html` (strict `html.escape()`).

### 5.4 Two-Stage Next-Week Generator (`scripts/kitchen_loop.py plan-week` & `promote-week`)
- Command: `python3 scripts/kitchen_loop.py plan-week --week N [--style batch|varied] [--today YYYY-MM-DD] [--min-protein 165] [--min-kcal 1750] [--max-kcal 2250] [--min-fiber 38]`
- **Two-stage bounded search (deterministic, benchmarked in tests):**
  - **Stage 1 (per-day feasibility):** Precompute exact per-serving numeric macro tuples for every breakfast, lunch, dinner, and `snack_lookup` variant (excluding `low-appetite-shake` from primary breakfast unless no schedule passes). Build `valid_days` over `(b, l, dinner_or_lunch_reuse, s)` — explicitly including **both dinner recipes AND lunch recipes** in the third slot so Friday lunch-reuse (matching Week 3's `lentil-tuna-power-bowl`) is in the feasible domain! Filter in pure float arithmetic against BOTH `CONFIG["limits"]` (`min >=`, `max <`) AND daily target bands (`min_protein`, `min_kcal`, `max_kcal`, `min_fiber`).
  - **Stage 2 (7-day schedule assembly):**
    - Inherits Mon–Sun `day`/`training`/`strength` skeleton from the latest `data/week-*.json` (or default 7-day template).
    - **`batch` mode (default, adapted from Week 3's low-prep skeleton):** 1 breakfast (all 7 days) × 2 lunches (4 days `L_a`: Mon/Thu/Sat/Sun, 3 days `L_b`: Tue/Wed/Fri) × 2 dinners (4 days `D_a`: Mon/Tue/Thu/Sat, 2 days `D_b`: Wed/Sun, and Fri dinner either `L_b` reuse or `D_b`) × 1 snack (all 7 days). Checks O(1) `valid_days` membership for all 7 days first.
    - **`varied` mode:** Prunes candidate pools to top-4 breakfasts, top-4 lunches, top-6 dinners, top-3 snacks (ranked by readiness + valid-day count), and assigns **one canonical slot order per recipe set** (sorting chosen lunches/dinners by `servings` desc then readiness desc to fill the 4/3 lunch and 3/2/2 dinner [Mon/Thu/Sat, Tue/Fri, Wed/Sun] slots) — strictly bounded to `<= 4 × C(4,2) × C(6,3) × 3 = 1,440` schedule checks!
  - Verifies winning schedule through `build.compute_day()` + `build.validate_week_limits()`, maximizing `sum(distinct recipe readiness) + 15 * distinct_expiring_rescued - 4 * count(buy_items)` with deterministic slug-tuple tie-breaking. If no schedule passes within the candidate search space, exits non-zero reporting `"No valid schedule found within the candidate search space"` plus the closest candidate and breached limits.
- **Privacy-safe draft & reconstructed promotion (`promote-week`):**
  - `private/week-NN-draft.json` stores `{ week, days, _kitchen_meta }` plus recipe-only generated `subtitle`, `sheetNote`, `groceryNote`, `targets`, `panels`, `swaps` (omitting `grocery` so `build.py` computes "What to buy" cleanly).
  - `private/week-NN-preview.html` renders the 7-day macro sheet + pantry-aware grocery preview at depth 1 (`../assets/style.css`, `../recipes/<slug>.html`), with all inventory strings strictly `html.escape()`d.
  - `python3 scripts/kitchen_loop.py promote-week --week N [--force]`:
    - Validates `N` is a positive integer `1..999` and `draft["week"] == N`.
    - Refuses to overwrite an existing `data/week-NN.json` unless `--force` is passed.
    - **Reconstructs** the entire public `data/week-NN.json` from ONLY the draft's validated `week` and `days[0..6]` meal slugs/codes (`breakfast`, `lunch`, `snack`, `dinner` — verifying every meal slug exists in `data/recipes.json` and every snack exists in `snack_lookup(recipes)`, dropping ALL other draft fields including `day`, `training`, `strength`, `dinnerNote`, `panels`, `swaps`, `grocery`, `sheetNote`, `groceryNote`, `_kitchen_meta`!). `day`, `training`, and `strength` for slots `0..6` are sourced strictly from the public week skeleton (latest `data/week-*.json` or static default template), and `subtitle`, `sheetNote`, `groceryNote`, `targets`, `panels`, `swaps` are regenerated purely from `data/recipes.json` + `data/config.json` + static templates!
    - Runs `build.validate_week_limits()` before writing `data/week-NN.json`. Never runs `git commit` or `git push`.

### 5.5 Post-Cook, Shopping-Trip Sync & Private Dashboard (`scripts/kitchen_server.py`)
- **Unit-aware `cook <recipe-slug-or-snack> [--batches 1] [--include-staples] [--dry-run]`:**
  - **Step 1 (1-ref → many-items allocation):** When a single ref matches multiple non-expired in-stock items (e.g. Fridge pack + Freezer bag), sort matches deterministically by `(earliest valid expiry or "9999-99-99", not lowStock, location priority [Fridge, Pantry, Cupboards, Other, Freezer], id)`. Draw down each item's estimable capacity sequentially until the ref's demand is met (stopping at the first item when unit capacity is unknown; targeting only the single primary match for `staple` refs unless explicitly selected in UI).
  - **Step 2 (many-refs → 1-item pooling):** Aggregate allocated demand **per physical `itemId`** in `pool_unit` (so `egg-whole` + `egg-white` pool in whole eggs, and `chicken-breast-cooked` converts by `1 / 0.74` raw yield before matching raw chicken breast), emitting at most ONE change per `itemId` with a UUID-based `syncId`.
  - **Step 3 (unit-aware delta):** Computes delta in the **item's own unit**:
    - Fine mass/volume units (`g`, `oz`, `ml`): `action = "decrement"`, `amount = max(1, round(needed_in_item_unit))`.
    - Coarse mass/volume units (`kg`, `lb`, `l`) and known container `unit_grams`: compute `delta_units = needed_in_item_unit`; if `delta_units >= 0.5` → `action = "decrement"`, `amount = max(1, round(delta_units))`; if `0 < delta_units < 0.5` and `not lowStock` → `action = "mark_low"`; if already `lowStock` → `action = "decrement", amount = 1` (preventing stuck partial packages!).
    - Unknown unit: `action = "mark_low"`.
  - `staple` items skipped by default unless `--include-staples`.
- **Unit-aware `shop --week N [--refs ref1,ref2 | --all-buy] [--dry-run]`:**
  - For each ref with a shortfall, selects **one deterministic target `itemId`** (preferring an existing match in `default_location`, tie-breaking by `id`; or creating a new `"confirmed"` item if unmatched), then pools shortfalls **per target `itemId`** in `pool_unit` before emitting at most ONE change per `itemId` with a UUID-based `syncId`. Computes delta in the target item's own unit (`max(1, ceil(shortfall_in_item_unit))` for coarse/container and fine units alike, or `1` fallback). Existing matched items (including `status == "out"`) target `itemId` (`restock` resets `out` quantity cleanly to `delta`, or adds `delta` when `in`).
- **Local Private Dashboard (`scripts/kitchen_server.py`, `127.0.0.1:3001`, supports port `0` in tests):**
  - Strictly same-origin BFF (never calls `:3000` from browser JS; proxies all inventory reads/writes server-side via `kitchen_bridge.py`, forwarding client-generated `syncId` on `POST /api/cook` and `POST /api/shop` for double-click/retry idempotency and propagating `409` conflicts and `undoId` cleanly).
  - **Explicit route table ONLY** (never `SimpleHTTPRequestHandler`): `GET /`, `GET /assets/style.css`, `GET /api/health` (`{ ok: true, service: "meal-plan-kitchen-dashboard" }`), `GET /api/state?week=N`, `POST /api/cook`, `POST /api/shop`, `POST /api/undo`, `POST /api/plan-week`, `POST /api/promote-week`.
  - Enforces loopback `Host` (`127.0.0.1:${actualPort}` / `localhost:${actualPort}`), same-origin `Origin` on `POST`, `Content-Type: application/json` (`415` otherwise), integer-parsed `week`, and strict `html.escape()` / `textContent` on all inventory strings.

---

## 6. Verification & Test Plan

### `kitchen-inventory` (`npm test` via `node --test`)
1. Existing `tests/inventory.test.mjs` and `tests/display.test.mjs` pass unchanged (5 tests).
2. `tests/store.test.mjs`: side-effect-free `ENOENT` read (does not create `data/inventory.json` or lockfile), first-write materialization, fail-closed corrupt JSON rejection, post-mutation pre-commit validation (`400`, nothing written), v1 `status:"out"`/`quantity>0` & `in`/`0` import compatibility, real calendar date rejection (`2026-02-31`), atomic persistence + embedded `syncLog`, `baseRevision` matrix (required on UI/apply, optional on sync, duplicate-first before `baseRevision`), `PATCH` key allowlist (`__proto__`/`id` rejected), `DELETE` with `If-Match`, `PUT /api/inventory` 10 MiB v1 & v2 `photos` round-trip + `bulkReplaceRevision`, monotonic `itemRevision` `undo` blocking deleted/edited items with `409` + single-use idempotency + `scan_apply` photo cleanup without breaking staged scan, and `git check-ignore data/inventory.json`.
3. `tests/vision-scan.test.mjs`: Gemini & Anthropic adapters (mocked `fetch`, key in header, `max_tokens: 8192`, fenced JSON, truncation error, 429/500), magic-byte validation + `<= 5,242,880` B base64 limit + JPEG Orientation-preserving APP1 strip + PNG `eXIf` strip + WebP `VP8X` EXIF/XMP flag strip & even-byte RIFF padding + malformed-length `400` tests per format, `scan-diff` prompt-injection scoping (drops out-of-location IDs), string caps, `shelf`/`position` updates, unchecked `missing_candidates` vs `fullCoverage`, immutable staged scan photo preview → copy-on-apply (supporting `"confirmed"`) → undo → re-apply, scan runs outside write lock, and CLI `--apply` not touching `missing_candidates`.
4. `tests/server-security.test.mjs`: rejects non-loopback `Host` (`403`), rejects cross-origin `Origin` including `:3001` (`403`), enforces `Content-Type: application/json` (`415`) on POST/PUT/PATCH while permitting bodyless `DELETE` with `If-Match`, rejects path traversal on `/api/photos/..`, `GET /api/scans/..%2F..`, and `POST /api/scans/..%2F..%2Fapply`, streaming `413` body limits, `nosniff` + `CORP: same-origin` on photos, and `<img onerror=alert(1)>` XSS escaping.

### `health/meal-plan-site` (`pytest tests/`)
1. Existing `tests/test_build.py`, `tests/test_clinical.py`, `tests/test_union.py` pass unchanged (61 tests).
2. `tests/test_kitchen_bridge.py`: asserts 100% of non-comment keys in `data/ingredients.json` (all 69) exist in `data/kitchen-map.json`; false-positive guards (`pb-powdered` vs `peanut-butter`, `soy-milk-unsweetened` vs `soy-sauce-low-sodium`, `tomatoes-crushed` vs `cherry-tomatoes`, oils); universal mass/volume units & unknown-unit → `check`; `private/kitchen-overrides.json`; loopback-only `KITCHEN_API_URL`; health marker mismatch abort; fail-closed corrupt JSON & `unavailable` degraded mode; `subprocess.run(..., shell=False)` CLI fallback; self-contained fixtures.
3. `tests/test_kitchen_loop.py`: exercises `scripts/build.py` directly (`week_ingredients(..., include_pantry=True)` and `validate_week_limits()`); ordered Buy/Check/Have buckets (estimated shortfall `< 0.85×` → `buy` with `estimated: true` even for `clear` photo stock, sufficient `clear` photo → `check`, mixed known/unknown → `check`, `confirmed >= 1.15×` → `have`, expired `< today` excluded + warned, malformed legacy expiry date handled safely, common-unit egg pool `egg-whole`+`egg-white`, `chicken-breast` cooked yield, missing explicit `--inventory` override with populated default live file still returning seed rather than default live stock); `snack_lookup` including `S4+`; readiness expiry boost; two-stage `plan-week` (`batch` including Friday lunch-reuse branch, `varied` canonical bound `<= 1,440`, benchmark timing, impossible-limits error); unit-aware `cook` (including `kg`/`lb`/`l` `< 0.5` `mark_low`, `lowStock` second-cook decrement, shared-`itemId` pooling, and `cook S4+` via HTTP & CLI) + `shop` (pooled per-`itemId` + resets `out` quantity cleanly) + `undo`; `promote-week` `week == N` + `--force` overwrite guard.
4. `tests/test_kitchen_server_security.py`: explicit route table (rejects `/private/...`, `/.git/...`, `/data/...` with `404`), loopback `Host` (`403`), cross-origin `Origin` (`403`), `415` on non-JSON `POST`, invalid week rejection, and `<img onerror=alert(1)>` XSS escaping.
5. `tests/test_privacy_isolation.py`: runs `scripts/build.py` in a temp copy with and without `kitchen-inventory` + `private/` populated and asserts public HTML is byte-identical; ALSO promotes a draft generated against a canary inventory item (`"SECRET_CANARY_PANTRY_999"`) AND with canaries injected inside `draft["days"][0]["day"]`, `draft["days"][0]["training"]`, and `draft["days"][0]["dinnerNote"]`, runs `scripts/build.py`, and asserts every canary is absent from every generated public HTML file.
