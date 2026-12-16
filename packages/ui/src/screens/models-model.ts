import type { ModelEntry, Tier } from "@spider/models";

/** Keep internal policy keys recognizable for existing settings, but not assignable. */
const MODEL_ROLE_KIND: Record<string, "agent" | "profile" | "internal"> = {
  worker: "agent", worker_complex: "profile", reviewer: "agent", planner: "agent", researcher: "agent",
  oracle: "agent", scout: "agent", watcher: "agent", digest: "internal", self_name: "internal", upstream_watch: "internal",
};
export const MODEL_ROLES: string[] = Object.keys(MODEL_ROLE_KIND);

export const CONFIGURABLE_MODEL_ROLES: string[] = MODEL_ROLES.filter(role => MODEL_ROLE_KIND[role] !== "internal");

export function isAgentModelRole(role: string): boolean {
  return MODEL_ROLE_KIND[role] === "agent";
}

/** Tier render order — light → standard → heavy. */
const TIER_ORDER: Tier[] = ["light", "standard", "heavy"];

/** One catalog row: a ModelEntry flattened with its provider/id ref and the roles it
 *  is the configured default for. */
export interface CatalogRow {
  provider: string; id: string; ref: string; tier: Tier;
  available: boolean; thinking: boolean; vision: boolean; isDefaultFor: string[]; thinkingLevels: readonly string[];
}

/** Host-computed presentation data. The UI never imports the model policy. */
export interface ModelThinkingDisplay {
  levelsByRef: Record<string, readonly string[]>;
  baseDefaults: Record<string, string>;
}

/** A tier bucket of catalog rows (only non-empty tiers survive). */
export interface TierGroup { tier: Tier; rows: CatalogRow[]; }

/** Group model entries by tier (light→standard→heavy, empty groups dropped). Each row's
 *  `isDefaultFor` lists the roles in `defaults` whose value === that row's `ref`. */
export function catalogRows(entries: ModelEntry[], defaults: Record<string, string>, thinking?: ModelThinkingDisplay): TierGroup[] {
  const groups: TierGroup[] = [];
  for (const tier of TIER_ORDER) {
    const rows: CatalogRow[] = [];
    for (const e of entries) {
      if (e.tier !== tier) continue;
      const ref = `${e.provider}/${e.id}`;
      const isDefaultFor = Object.keys(defaults).filter((role) => (thinking?.baseDefaults[role] ?? defaults[role]) === ref);
      rows.push({ provider: e.provider, id: e.id, ref, tier: e.tier, available: e.available, thinking: e.thinking, vision: e.vision, isDefaultFor, thinkingLevels: thinking?.levelsByRef[ref] ?? [] });
    }
    if (rows.length) groups.push({ tier, rows });
  }
  return groups;
}

/** Resolve a role's configured default ref — but only if that ref is still present AND
 *  available in `entries`; otherwise undefined (the config points at a vanished model). */
export function resolveDefault(defaults: Record<string, string>, role: string, entries: ModelEntry[], baseDefaults: Record<string, string> = defaults): string | undefined {
  const ref = defaults[role];
  if (!ref) return undefined;
  const hit = entries.find((e) => `${e.provider}/${e.id}` === baseDefaults[role]);
  return hit && hit.available ? ref : undefined;
}
