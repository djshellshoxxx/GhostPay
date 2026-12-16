// The repository's network and local-state inventory (docs/privacy/network-egress-inventory.json), read by row id. The
// static detectors use it for one purpose: a reviewed name that is not part of the base inventory (see
// INVENTORY_BACKED_NAMES in policy.mjs) is accepted only when this inventory carries the row that documents it. The
// built artifact does not contain the inventory, so run.mjs reads the one from the checkout the artifact was built from
// (`--inventory`) or, by default, from the checkout that holds this runner.
import { readFileSync } from 'node:fs';

/** @typedef {{ rows: Map<string, Record<string, unknown>>, source: string }} Inventory */

/** Builds an Inventory from parsed JSON. Throws when the shape is not an inventory. */
export function inventoryFromJson(json, source = '(memory)') {
  if (json === null || typeof json !== 'object' || !Array.isArray(json.surfaces)) throw new Error(`inventory ${source}: no "surfaces" array`);
  const rows = new Map();
  for (const row of json.surfaces) {
    if (row === null || typeof row !== 'object' || typeof row.id !== 'string' || row.id === '') throw new Error(`inventory ${source}: a surface has no string id`);
    rows.set(row.id, row);
  }
  return { rows, source };
}

/** Reads and parses an inventory file. Throws with the path when it cannot be read or is not an inventory. */
export function loadInventory(path) {
  let text;
  try { text = readFileSync(path, 'utf8'); } catch (e) { throw new Error(`inventory not readable: ${path} (${e instanceof Error ? e.message : String(e)})`); }
  let json;
  try { json = JSON.parse(text); } catch { throw new Error(`inventory is not JSON: ${path}`); }
  return inventoryFromJson(json, path);
}

/**
 * Whether `inventory` backs `name` under `entry` (`row` id and `list` field). The row must exist, be zero-egress
 * (`transport` none, no `sensitiveData`) and list the name in the named field. Returns `{ ok, reason }`.
 */
export function inventoryBacks(inventory, entry, name) {
  if (inventory === undefined || inventory === null) return { ok: false, reason: 'no inventory was loaded' };
  const row = inventory.rows.get(entry.row);
  if (row === undefined) return { ok: false, reason: `inventory row ${entry.row} is not present` };
  if (row['transport'] !== 'none') return { ok: false, reason: `inventory row ${entry.row} is not zero-egress (transport ${String(row['transport'])})` };
  if (!Array.isArray(row['sensitiveData']) || row['sensitiveData'].length > 0) return { ok: false, reason: `inventory row ${entry.row} lists sensitiveData` };
  const list = row[entry.list];
  if (!Array.isArray(list) || !list.includes(name)) return { ok: false, reason: `inventory row ${entry.row} does not list it in ${entry.list}` };
  return { ok: true, reason: '' };
}
