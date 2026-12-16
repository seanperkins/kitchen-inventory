# The Kitchen

A private, local-first food inventory with optional vision-powered shelf photo scanning. There are no external runtime dependencies (Node.js built-ins only). Only photo scanning needs an API key and an external service.

## Open the website

Run `npm start` in this folder, then open the localhost address printed in the terminal. The default is `http://localhost:3000`; if your environment sets `PORT`, that port is used instead. Keep using the same address and port so the browser can find your saved inventory.

You can also open `index.html` directly. That mode saves to the browser only and cannot scan photos.

## What you can do

- Browse food grouped by type by default: spices, dairy and eggs, baking, grains, sauces, and more. Change the sort to browse alphabetically or by location.
- Search foods, brands, notes and shelf locations; filter by storage location and category.
- Switch between list and card views.
- Open an item to edit its name, location, count, notes or optional expiry date.
- Review tentative identifications alongside your uploaded shelf photos, with approximate location markers.
- Set an identification to **Confirmed by me** after checking it.
- Mark a food used up, restore it using **Include used up**, or add it to your shopping list.
- Add foods manually across pantry, fridge, cupboards, freezer, or other spaces.
- Export a JSON backup and import it later. Imports replace the inventory after confirmation and offer Undo.
- Mark a food **Running low**.
- Scan shelf photos, review the proposed changes, then apply or undo them.

## How identifications work

The repository ships with a small sample inventory in `inventory.js` so you can explore the interface right away. Your real inventory and scanned photos are stored privately under `data/` (gitignored).

**Clear label** means identifiable from a label or appearance; **Likely · review** is a tentative identification; **Needs a look** means the contents could not be identified. Photo observations are not guarantees — unlabelled containers, hidden products, remaining quantities, freshness and expiry dates still benefit from an in-person check.

## Storage

When served by `npm start`, edits are saved on this computer in `data/inventory.json` (ignored by git), with uploaded photos under `data/photos/` (EXIF and GPS metadata stripped before saving). The sidebar shows the saved revision. If this browser holds older edits and the disk inventory is untouched, the page offers to import them.

Opened as a file, edits stay in that browser's `localStorage`. Exported backups list photo records but not uploaded image files, so restoring uploads needs the same `data/` folder.

There are no third-party fonts or analytics.

## Photo scanning

Set `GEMINI_API_KEY` or `ANTHROPIC_API_KEY` before `npm start`. Automatic mode uses Gemini when both are set. `KITCHEN_GEMINI_MODEL` and `KITCHEN_ANTHROPIC_MODEL` override the models. Scanned photos and the names of items in that location are sent to the provider. The browser resizes photos and drops their metadata first (and the server strips image metadata again before persisting). Nothing changes until you apply.

## Command line

```sh
node scripts/scan-photos.mjs --location Fridge photo.jpg   # prints a review URL
node scripts/inventory-cli.mjs read                        # also consume, restock, undo (JSON on stdin)
```

`scan-photos.mjs --apply` applies additions and updates; `--apply-missing` also marks missing foods used up.

## Source files

- `inventory.js`: sample seed inventory for first-time use.
- `inventory-view.js`: food-type normalization, product-photo matching, and photo URL resolution.
- `product-photos.js`: optional local product reference catalog.
- `app.js`: filtering, editing, shopping list, photo scan review, and local backups.
- `styles.css` / `index.html`: responsive interface.
- `server.mjs`: loopback-only server for the site and its same-origin JSON API.
- `lib/`: single-writer inventory store, image metadata hygiene, vision client, and scan diff engine.

Run `npm test` for inventory data, storage, scanning and server security.
