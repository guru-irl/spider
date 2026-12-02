export const TOPOLOGY_RECHECK_MS = 86_400_000;

export interface TopologyWarning {
  code: "box-route-to-box";
  coreId: string;
}

export type TopologyVerdict =
  | { ok: true; warnings: TopologyWarning[] }
  | { ok: false; code: "topology-unavailable" | "box-route-to-hub"; warnings: TopologyWarning[]; unmatchedCore?: true };

// Match the enrolled core identity rules without normalizing IDs for comparison.
function validCoreId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 4096 && value.trim() === value
    && !/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(value);
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Check a successful machine-list reply as parsed data, JSON text, or UTF-8 bytes.
 * The caller owns the pinned route, command timeout and refresh schedule. A
 * blocked verdict retains any independently observed other-box warnings.
 */
export async function checkLinkTopology(input: {
  hubCoreIds: ReadonlySet<string>;
  otherEnrolledCoreIds: ReadonlySet<string>;
  hasUnknownEnrolledCores?: boolean;
  ownCoreId?: string;
  readBoxMachines(): Promise<unknown>;
}): Promise<TopologyVerdict> {
  let incomplete = input.hubCoreIds.size === 0;
  for (const id of input.hubCoreIds) if (!validCoreId(id)) incomplete = true;
  const otherCores = new Set<string>();
  for (const id of input.otherEnrolledCoreIds) {
    if (validCoreId(id)) otherCores.add(id);
    else incomplete = true;
  }

  let rows: unknown;
  try {
    let raw = await input.readBoxMachines();
    if (raw instanceof Uint8Array) raw = new TextDecoder("utf-8", { fatal: true }).decode(raw);
    if (typeof raw === "string") raw = JSON.parse(raw);
    rows = record(raw) && Object.hasOwn(raw, "machines") ? raw.machines : undefined;
  } catch {
    return { ok: false, code: "topology-unavailable", warnings: [] };
  }
  if (!Array.isArray(rows)) return { ok: false, code: "topology-unavailable", warnings: [] };

  let hubRoute = false, unmatchedCore = false;
  const warnedCores = new Set<string>();
  for (let index = 0; index < rows.length; index++) {
    let id: unknown;
    try {
      const row = rows[index];
      id = record(row) && Object.hasOwn(row, "id") ? row.id : undefined;
    } catch {
      incomplete = true;
      continue;
    }
    if (!validCoreId(id)) {
      incomplete = true;
      continue;
    }
    if (input.hubCoreIds.has(id)) hubRoute = true;
    else if (otherCores.has(id)) warnedCores.add(id);
    else if (input.hasUnknownEnrolledCores && id !== input.ownCoreId) unmatchedCore = true;
  }
  const warnings: TopologyWarning[] = [...warnedCores].sort().map(coreId => ({ code: "box-route-to-box", coreId }));
  // A known hub route remains the most specific refusal even if another row is incomplete.
  if (hubRoute) return { ok: false, code: "box-route-to-hub", warnings };
  if (unmatchedCore) return { ok: false, code: "topology-unavailable", warnings, unmatchedCore: true };
  if (incomplete) return { ok: false, code: "topology-unavailable", warnings };
  return { ok: true, warnings };
}
