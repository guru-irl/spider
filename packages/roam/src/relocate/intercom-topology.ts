export const TOPOLOGY_RECHECK_MS = 86_400_000;

export interface TopologyWarning {
  code: "box-route-to-box";
  coreId: string;
}

export type TopologyRefusal = "topology-unavailable" | "box-route-to-hub";
export type TopologyVerdict =
  | { ok: true; warnings: TopologyWarning[] }
  | { ok: false; code: TopologyRefusal; warnings: TopologyWarning[] };

export interface BoxTopologyInventory {
  readonly coreIds: ReadonlySet<string>;
  readonly complete: boolean;
}

// Match the enrolled core identity rules without normalizing IDs for comparison.
function validCoreId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 4096 && value.trim() === value
    && !/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(value);
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** A valid ID is still evidence of a route even if another row is malformed. */
export function readBoxTopology(raw: unknown): BoxTopologyInventory {
  const coreIds = new Set<string>();
  let rows: unknown;
  try {
    if (raw instanceof Uint8Array) raw = new TextDecoder("utf-8", { fatal: true }).decode(raw);
    if (typeof raw === "string") raw = JSON.parse(raw);
    rows = record(raw) && Object.hasOwn(raw, "machines") ? raw.machines : undefined;
  } catch { return { coreIds, complete: false }; }
  if (!Array.isArray(rows)) return { coreIds, complete: false };
  let complete = true;
  for (let index = 0; index < rows.length; index++) {
    try {
      const row = rows[index];
      const id = record(row) && Object.hasOwn(row, "id") ? row.id : undefined;
      if (validCoreId(id)) coreIds.add(id);
      else complete = false;
    } catch { complete = false; }
  }
  return { coreIds, complete };
}

/** Direct routes are decided by the locally inventoried hub IDs alone. */
export function checkLinkTopology(input: {
  hubCoreIds: ReadonlySet<string>;
  otherEnrolledCoreIds: ReadonlySet<string>;
  inventory: BoxTopologyInventory;
}): TopologyVerdict {
  const { hubCoreIds, otherEnrolledCoreIds, inventory } = input;
  const complete = inventory.complete && hubCoreIds.size > 0 && [...hubCoreIds].every(validCoreId) &&
    [...otherEnrolledCoreIds].every(validCoreId);
  let hubRoute = false;
  const warnedCores: string[] = [];
  for (const id of inventory.coreIds) {
    if (hubCoreIds.has(id)) hubRoute = true;
    else if (otherEnrolledCoreIds.has(id)) warnedCores.push(id);
  }
  const warnings: TopologyWarning[] = warnedCores.sort().map(coreId => ({ code: "box-route-to-box", coreId }));
  if (hubRoute) return { ok: false, code: "box-route-to-hub", warnings };
  if (!complete) return { ok: false, code: "topology-unavailable", warnings };
  return { ok: true, warnings };
}
