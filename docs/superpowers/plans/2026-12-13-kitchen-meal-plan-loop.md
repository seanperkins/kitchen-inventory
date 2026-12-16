# Vision-Powered Kitchen → Meal Plan Loop — Implementation Plan

Spec: [2026-12-13-kitchen-meal-plan-loop-design.md](../specs/2026-12-13-kitchen-meal-plan-loop-design.md) (Rev 7, `23c95bf`, `plan-7d539d0186d6`)
Date: 2026-12-13

## Tracks

- **Track 1 (`w-kitchen-core`, repo `kitchen-inventory`, parallel):** Single-writer store, locking, schema validation, display helper loader, EXIF/metadata image hygiene, Gemini + Anthropic vision client, hardened diff engine, headless CLI (`inventory-cli.mjs` + `scan-photos.mjs`), and unit tests (`store.test.mjs`, `vision-scan.test.mjs`).
- **Track 2 (`w-kitchen-web`, repo `kitchen-inventory`, `after: w-kitchen-core`):** Strict same-origin HTTP API (`server.mjs`), browser UI disk sync + granular edits + `409` reload + one-time `localStorage` migration + `<canvas>` downscaled Scan Photos & Review Scan UI + `/?scan=<scanId>` deep link (`inventory-view.js`, `index.html`, `app.js`, `styles.css`, `README.md`), and `tests/server-security.test.mjs`.
- **Track 3 (`w-meal-bridge`, repo `weekly-meal-plans`, parallel with Track 1):** Minimal backward-compatible hooks in `scripts/build.py` (`include_pantry=False`, `validate_week_limits`), 69-ref canonical mapping `data/kitchen-map.json`, symmetric HTTP/CLI bridge & universal unit converter `scripts/kitchen_bridge.py`, and `tests/test_kitchen_bridge.py`.
- **Track 4 (`w-meal-loop`, repo `weekly-meal-plans`, `after: w-meal-bridge` + `w-kitchen-core`):** Pantry-aware grocery list, recipe readiness, two-stage `plan-week` + reconstructed `promote-week`, unit-aware `cook`/`shop`/`undo` (`scripts/kitchen_loop.py`), same-origin BFF dashboard (`scripts/kitchen_server.py` on `127.0.0.1:3001`), and `tests/test_kitchen_loop.py`, `tests/test_kitchen_server_security.py`, `tests/test_privacy_isolation.py`, plus `README.md`.

---

## Task 1: Single-Writer Store, Vision Client, Diff Engine & CLIs (`w-kitchen-core`)

**Files (`kitchen-inventory`):**
- Modify: `.gitignore` (add `data/`)
- Create: `lib/display-helpers.mjs`
- Create: `lib/image-utils.mjs`
- Create: `lib/inventory-store.mjs`
- Create: `lib/vision-client.mjs`
- Create: `lib/scan-diff.mjs`
- Create: `scripts/inventory-cli.mjs`
- Create: `scripts/scan-photos.mjs`
- Create: `tests/store.test.mjs`
- Create: `tests/vision-scan.test.mjs`

**Key Contracts:**
- `lib/display-helpers.mjs`: loads `inventory-view.js` via `node:vm` (single source of truth for `categoryFor`, `photoUrlFor`).
- `lib/image-utils.mjs`: `detectImageType(buf)` magic-byte sniffing (`jpg`/`png`/`webp`), `stripImageMetadata(buf, ext)` with strict bounds checking (returns typed 400 error on malformed/truncated segments/chunks): JPEG strips APP1/EXIF/GPS/XMP while preserving minimal 1-tag Orientation APP1 if `orientation !== 1`; PNG strips `eXIf`/`tEXt`/`iTXt`/`zTXt`; WebP steps even-byte RIFF padding, strips `EXIF`/`XMP `, clears `VP8X` `0x08`/`0x04` flags, updates RIFF size. Base64 cap `<= 5,242,880` bytes per image.
- `lib/inventory-store.mjs`:
  - `data/` mode `0700`, files `0600`.
  - Side-effect-free `readInventory()` on `ENOENT` (returns validated in-memory seed from `inventory.js`, `revision: 1`, `source: "seed"`, `bulkReplaceRevision: 0`, `syncLog: []` without taking `.inventory.lock` or writing disk).
  - Fail-closed load on corrupt/invalid `data/inventory.json` (never reseeds, refuses writes).
  - Post-mutation full v2 validation inside the lock before atomic tmp (`O_CREAT|O_EXCL|O_NOFOLLOW`) + `fsync` + `rename`.
  - TOCTOU-safe `.inventory.lock` (`O_CREAT|O_EXCL|O_NOFOLLOW`, 25ms retry up to 3s, >30s mtime + empty/unparseable OR dead PID `ESRCH` reclaimed via atomic rename-to-stale + unlink).
  - Preserves v1 `{ status: "out", quantity > 0 }` and `{ status: "in", quantity: 0 }` on import/manual edit; real calendar date validation for `expiry` (rejects `2026-02-31`; legacy v1 import normalizes invalid expiry to `""`).
  - Operations: `createItem`, `patchItem` (explicit key allowlist, rejects `id`/`__proto__`/`constructor`/`itemRevision`), `deleteItem`, `replaceInventory` (validates optional `photos` against seed records or existing `data/photos/` upload UUIDs, sets `bulkReplaceRevision`), `applyScan` (checks `syncId` / active `scanId` first, validates proposal membership + full item schema, copies staged photos into `data/photos/`, accepts `"confirmed"`), `consume` / `restock` (checks `syncId` BEFORE `baseRevision`, rejects duplicate `itemId`s with `400`, `restock` resets `out` quantity to `delta` and adds `delta` when `in`, `consume` clamps at `0` setting `status: "out"`), `undo` (single-use `undoneAt`, monotonic `itemRevision === appliedRevision` & `appliedRevision > bulkReplaceRevision` conflict checks, guards BOTH `inventory.photos` removal and `data/photos/` unlink on remaining item references).
  - Immutable write-once staging in `data/scans/<scanId>/` (`scan.json` + staged photos) + 7-day lazy TTL pruning of unapplied dirs.
- `lib/vision-client.mjs`: Gemini (`x-goog-api-key`, `maxOutputTokens: 8192`) + Anthropic (`x-api-key`, `anthropic-version: 2023-06-01`, `max_tokens: 8192`) via native `fetch` (`AbortSignal.timeout(60000)`), fenced JSON stripping, truncation detection, injectable `{ fetchImpl, env }`.
- `lib/scan-diff.mjs`: caps `observed <= 200`, string length caps, real date validation, strict `promptItemIds` scoping, `updated` on any field/shelf/photo/position change, `missing_candidates` unchecked unless `fullCoverage: true`.
- `scripts/inventory-cli.mjs`: accepts `--data-dir <dir>` and `--inventory <path>` uniformly across `read`, `consume`, `restock`, `undo` (JSON stdin/stdout, scoping `.inventory.lock` to `path.dirname(inventoryPath)`).
- `scripts/scan-photos.mjs`: CLI photo scanner; `--apply` applies ONLY `added`+`updated` unless `--apply-missing` is also passed.
- Verification: `npm test` (existing 5 + all new store/vision tests pass, 0 failures).

---

## Task 2: Strict Same-Origin HTTP API & Browser UI (`w-kitchen-web`, `after: w-kitchen-core`)

**Files (`kitchen-inventory`):**
- Modify: `inventory-view.js` (add `photoUrlFor(photoId, scanId?)`)
- Modify: `server.mjs`
- Modify: `index.html`, `app.js`, `styles.css`, `README.md`
- Create: `tests/server-security.test.mjs`

**Key Contracts:**
- `server.mjs`: export `createServer({ root, dataDir, port, visionClient })` (auto-listen only when run as main module so tests can bind port `0`).
  - Loopback `Host` guard against `server.address().port` (`403`).
  - Strictly same-origin (ZERO cross-port CORS); `Origin` check on mutating routes (`403`).
  - `Content-Type: application/json` (`415`) on `POST`/`PUT`/`PATCH`; `DELETE /api/items/:id` accepts bodyless `If-Match` OR JSON body with `baseRevision`.
  - Streaming body size limits (`2 MiB` default, `10 MiB` `PUT /api/inventory`, `24 MiB` `POST /api/photos/scan`).
  - `GET /api/health` (`service: "kitchen-inventory"`), `GET/PUT /api/inventory`, `POST /api/items`, `PATCH/DELETE /api/items/:id`, `GET /api/photos/:photoId`, `POST /api/photos/scan` (outside write lock), `GET /api/scans/:scanId`, `GET /api/scans/:scanId/photos/:photoId`, `POST /api/scans/:scanId/apply`, `POST /api/sync/{consume,restock,undo}`.
  - Strict UUID regex validation on `scanId` and `photoId` before any fs call; `nosniff` + `CORP: same-origin` on photos.
- `app.js` / `index.html` / `styles.css`:
  - Loads from `GET /api/inventory` when over HTTP (`file://` keeps `localStorage` fallback); granular `POST`/`PATCH`/`DELETE /api/items` edits with `409` reload + toast; one-time `localStorage` migration banner with persistent `"the-kitchen-migration-dismissed" = "1"` dismissal.
  - Uses `photoUrlFor` everywhere, updates client `validItems` regex for upload IDs, removes `Number(...)` coercion on `data-photo` clicks, escapes all inventory strings via `escape()`.
  - **Scan photos** button + `#scan-dialog`: `<canvas>` client-side downscale to max 1600 px JPEG (`0.85`), provider/location/full-coverage controls, Review Scan view with numbered pins, editable rows (defaulting reviewed `"clear"` proposals to `"confirmed"`), fresh UUID `syncId`, Apply + Undo toast; `/?scan=<scanId>` deep-link validated client-side with `/^[a-f0-9-]{36}$/` before fetching.
- Verification: `npm test` (all existing 5 + store + vision + security tests pass).

---

## Task 3: Canonical Ingredient Map & Symmetric Bridge (`w-meal-bridge`, parallel with Task 1)

**Files (`weekly-meal-plans`):**
- Modify: `scripts/build.py` (add `include_pantry=False` to `week_ingredients` and extract `validate_week_limits(w, recipes, ING, limits=None)`)
- Create: `data/kitchen-map.json` (all 69 non-comment refs in `data/ingredients.json`)
- Create: `scripts/kitchen_bridge.py`
- Create: `tests/test_kitchen_bridge.py`

**Key Contracts:**
- `scripts/build.py`: 100% byte-identical public HTML output; `main()` delegates limit checking to `validate_week_limits()` (`min` passes `v >= limit`, `max` passes `v < limit` on unrounded `d["exact"]`).
- `data/kitchen-map.json`: covers every key `{k for k in ingredients if not k.startswith("_")}` with `aliases`, `exclude`, `package_grams`, `unit_grams`, `consumable_mode`, optional `pool_unit` / `grams_per_pool_unit` / `pool_units_per_unit` (`egg-whole`/`egg-white` in whole eggs; `chicken-breast-raw`/`chicken-breast-cooked` in `raw_g` with `0.74` yield), `default_location`, `default_category`, `default_unit`.
- `scripts/kitchen_bridge.py`:
  - Worktree/CI-safe relative default `(ROOT.parent.parent / "kitchen-inventory")` (zero hardcoded user home paths).
  - ANY explicit local path override (`--inventory`, `KITCHEN_INVENTORY_PATH`, `--kitchen-dir`, `KITCHEN_INVENTORY_DIR`) disables implicit `http://127.0.0.1:3000` on BOTH read and write unless `KITCHEN_API_URL` is explicitly set.
  - Validates `KITCHEN_API_URL` is strictly `http://127.0.0.1:<port>` or `http://localhost:<port>`.
  - Symmetric Read & Write: HTTP path probes `/api/health` (`ok is True and service == "kitchen-inventory"`), aborts on foreign service or non-2xx, falls back ONLY on `URLError(ConnectionRefusedError)` / `ConnectionRefusedError` using exact `resolved_path_args` (`--inventory` or `--data-dir`) via `subprocess.run(..., shell=False, timeout=15)`.
  - Shared core v2 validation (`version == 2`, `revision`, `updatedAt`, `photos`, `items`) + separate envelope check (HTTP: `source`, `recentSyncs`; disk: `bulkReplaceRevision`, `syncLog`). Fail-closed on corrupt/malformed data; graceful `source = "unavailable"` when missing.
  - Universal unit converter (`g`, `kg`, `oz`, `lb`, `ml`, `l`) checked before per-ref `unit_grams`; unknown units return `None`; safe calendar date parsing (`date.fromisoformat` with `ValueError` caught).
  - `private/kitchen-overrides.json` pin & ignore precedence.
- Verification: `pytest tests/` (all 61 existing + `test_kitchen_bridge.py` pass).

---

## Task 4: Grocery Split, Readiness, Planner, Sync & Private Dashboard (`w-meal-loop`, `after: w-meal-bridge` + `w-kitchen-core`)

**Files (`weekly-meal-plans`):**
- Create: `scripts/kitchen_loop.py`
- Create: `scripts/kitchen_server.py`
- Create: `tests/test_kitchen_loop.py`
- Create: `tests/test_kitchen_server_security.py`
- Create: `tests/test_privacy_isolation.py`
- Modify: `README.md` (short local kitchen-loop section)

**Key Contracts:**
- `scripts/kitchen_loop.py` subcommands (`grocery`, `readiness`, `plan-week`, `promote-week`, `cook`, `shop`, `undo`):
  - `grocery`: uses `build.week_ingredients(w, recipes, include_pantry=True)`; excludes `status != "in"`, `quantity <= 0`, expired `< today`; proportional shared-stock allocation when `pool >= total_competing_demand` (evaluated separately for total & confirmed non-`lowStock` pools) and greedy descending allocation (`sharedStock: true`) when `pool < total_competing_demand`; strict 6-step Buy/Check/Have order (`estimated: true` on nominal shortfall); outputs `private/week-NN-grocery.{json,html}` (`html.escape()`).
  - `readiness`: scores every recipe + every `build.snack_lookup(recipes)` variant (including `S4+`) with expiry boost (`0..7d`) and `expired_warnings` (`< 0d`); outputs `private/readiness.{json,html}`.
  - `plan-week`: Stage 1 feasibility table over `(b, l, dinner_or_lunch_reuse, s)` against `CONFIG["limits"]` + target bands; Stage 2 `batch` (Week 3 4/3 lunch + 4/2/1 dinner-or-lunch-reuse skeleton) and `varied` (canonical slot order `<= 1,440` checks); verified through `build.compute_day()` + `build.validate_week_limits()`; writes `private/week-NN-draft.json` (omitting `grocery`) and depth-1 `private/week-NN-preview.html`.
  - `promote-week --week N [--force]`: validates `draft["week"] == N`, refuses overwrite without `--force`, reconstructs public `data/week-NN.json` from ONLY validated meal slugs/snack codes + public skeleton `day`/`training`/`strength` + regenerated `subtitle`/`sheetNote`/`groceryNote`/`targets`/`panels`/`swaps`, runs `validate_week_limits()`.
  - `cook` & `shop`: deterministic 1-ref→many-items allocation (`expiry`, `lowStock`, location priority, `id`), per-`itemId` pooling in `pool_unit` (including `0.74` raw yield), coarse-unit (`kg`/`lb`/`l`) `< 0.5` `mark_low` / second-cook decrement, `max(1, ceil(...))` shop floor, UUID-based `syncId` (`recipeSlug` accepts `S4+`).
- `scripts/kitchen_server.py` (`127.0.0.1:3001`, port `0` in tests): strict same-origin BFF with explicit route table (`GET /`, `GET /assets/style.css`, `GET /api/health`, `GET /api/state`, `POST /api/{cook,shop,undo,plan-week,promote-week}`), loopback `Host` (`403`), same-origin `Origin` (`403`), `Content-Type: application/json` (`415`), forwards client `syncId`, integer `week`, strict `html.escape()` / `textContent`.
- Verification: `pytest tests/` (all 61 existing + all new loop, security, and canary privacy-isolation tests pass).
