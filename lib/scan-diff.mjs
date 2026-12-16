import { randomUUID } from "node:crypto";
import { categoryFor } from "./display-helpers.mjs";

export function isValidExpiry(value) {
  if (value === "") return true;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000")) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}

const text = (value, max) => typeof value === "string" ? value.trim().slice(0, max) : "";
const normalized = value => text(value, 2000).toLowerCase().replace(/\s+/g, " ");
const coordinate = value => Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : 50;
const observationFields = ["quantity", "lowStock", "status", "confidence", "expiry", "notes", "shelf", "photo", "position", "unit"];

export function buildScanDiff({ observed, missingItemIds, currentItems, promptItemIds, location, stagedPhotos, fullCoverage, shelf = "" }) {
  const local = currentItems.filter(item => item.location === location);
  const eligible = new Set(promptItemIds);
  const prompted = new Map(local.filter(item => eligible.has(item.id)).map(item => [item.id, item]));
  const seen = new Set();
  const added = [];
  const updated = [];
  let unchangedCount = 0;

  for (const entry of (Array.isArray(observed) ? observed.slice(0, 200) : [])) {
    const name = text(entry?.name, 150);
    if (!name) continue;
    const brand = text(entry.brand, 120);
    const before = prompted.get(entry.matchedItemId) ?? local.find(item =>
      normalized(item.name) === normalized(name) &&
      (!brand || !item.brand || normalized(item.brand) === normalized(brand))
    );
    if (before && seen.has(before.id)) continue;
    const position = Array.isArray(entry.position)
      ? [coordinate(entry.position[0]), coordinate(entry.position[1])]
      : before?.position ?? [50, 50];
    const photo = Number.isInteger(entry.photoIndex) && entry.photoIndex >= 0
      ? stagedPhotos[entry.photoIndex]?.id ?? before?.photo ?? null
      : before?.photo ?? null;
    const item = {
      id: before?.id ?? randomUUID(),
      name: before?.name ?? name,
      brand: before?.brand ?? brand,
      category: before?.category ?? categoryFor({ name, category: text(entry.category, 150) || "Other" }),
      location,
      shelf: text(entry.shelf, 150) || text(shelf, 150) || before?.shelf || "",
      quantity: Number.isFinite(entry.quantity) ? Math.min(9999, Math.max(1, Math.round(entry.quantity))) : 1,
      unit: text(entry.unit, 40) || before?.unit || "package",
      confidence: before?.confidence === "confirmed"
        ? "confirmed"
        : ["clear", "likely", "unknown"].includes(entry.confidence) ? entry.confidence : "unknown",
      expiry: entry.expiry === undefined ? before?.expiry ?? "" : isValidExpiry(entry.expiry) ? entry.expiry : "",
      notes: typeof entry.notes === "string" ? text(entry.notes, 2000) : before?.notes ?? "",
      position,
      photo,
      status: "in",
      shopping: before?.shopping ?? false,
      lowStock: typeof entry.lowStock === "boolean" ? entry.lowStock : before?.lowStock ?? false,
    };

    if (!before) {
      added.push({ item, selected: true });
      continue;
    }
    seen.add(before.id);
    const changed = observationFields.some(key => key === "position"
      ? item.position.some((value, index) => value !== before.position[index])
      : item[key] !== (key === "lowStock" ? before[key] ?? false : before[key]));
    if (changed) updated.push({ itemId: before.id, item, before, selected: true });
    else unchangedCount++;
  }

  const missing_candidates = [];
  for (const id of new Set(Array.isArray(missingItemIds) ? missingItemIds : [])) {
    const before = prompted.get(id);
    if (before?.status === "in" && !seen.has(id)) {
      missing_candidates.push({ itemId: id, before, proposedAction: "mark_out", selected: fullCoverage === true });
    }
  }
  return { added, updated, unchangedCount, missing_candidates };
}
