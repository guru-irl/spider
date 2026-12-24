import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { assertTestConfigPath, openDbReadOnly } from "@spider/db-core";
import { readLocalRoamIdentity } from "@spider/roam/local-identity";
import { isMachineId } from "@spider/roam/machine-id";
import { readPause, readPauseGeneration } from "@spider/roam/maintenance";
import { dispatchPeers } from "@spider/roam/peer-policy";
import { readPrivateProvisionJson } from "@spider/roam/provision-input";
import { isRevoked } from "@spider/roam/revocation";
import { isUsageRequest } from "@spider/roam/usage-contract";
import type { UsagePeer } from "./usage-import.js";

export type { UsagePeer } from "./usage-import.js";
export interface UsagePolicy {
  readonly agents: readonly UsagePeer[];
  readonly export: boolean;
  readonly capture: boolean;
  readonly aliases: ReadonlyMap<string, string>;
}

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const label = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 128 &&
  v.trim() === v && !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(v);
function agent(v: unknown): v is UsagePeer {
  return record(v) && Object.keys(v).length === 3 && isMachineId(v.peer) && typeof v.source === "string" &&
    typeof v.generation === "string" && isUsageRequest({ version: 1, kind: "usage", mode: "delta",
      source: v.source, generation: v.generation, after: 0, through: null });
}

/** The private file grants no routes. Only currently dispatchable, non-forgotten
 * enrollments may contribute to a dashboard snapshot or receive a request. */
export function readUsagePolicy(root: string): UsagePolicy {
  const off: UsagePolicy = { agents: [], export: false, capture: false, aliases: new Map() };
  let local = off;
  try {
    const file = join(root, "usage-policy.json");
    assertTestConfigPath(file);
    const dir = lstatSync(root);
    if (realpathSync(root) !== root || !dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o022)) return off;
    const value = readPrivateProvisionJson(file, 64 * 1024);
    if (!record(value) || value.version !== 1 || Object.keys(value).some(k =>
      !["version", "machineId", "hubMachineId", "agents", "export", "aliases"].includes(k))) return off;
    const aliases = new Map<string, string>();
    if (value.aliases !== undefined) {
      if (!record(value.aliases)) return off;
      for (const [key, name] of Object.entries(value.aliases)) {
        if (!label(key) || !label(name)) return off;
        aliases.set(key, name);
      }
    }
    const agents = value.agents === undefined ? [] : value.agents;
    if (!Array.isArray(agents) || !agents.every(agent) || new Set(agents.map(a => a.peer)).size !== agents.length ||
        new Set(agents.map(a => a.source)).size !== agents.length ||
        value.export !== undefined && typeof value.export !== "boolean" || value.export && agents.length) return off;
    local = { ...off, aliases };
    if (!value.export && !agents.length) return local;
    const config = readLocalRoamIdentity(root, assertTestConfigPath);
    if (!config.enabled || config.machineId !== value.machineId || config.hubMachineId !== value.hubMachineId) return local;
    local = { ...local, capture: config.role === "box" ? value.export === true : agents.length > 0 };
    if (readPause(root) !== null || readPauseGeneration(root) === null) return local;
    if (config.role === "box") return { ...local, export: value.export === true };
    if (!agents.length) return local;
    const enrolled = new Set(dispatchPeers(config).map(p => p.machineId));
    const journal = openDbReadOnly(join(root, "roam", "journal.db"), { busyTimeoutMs: 0 });
    if (!journal) return local;
    try { return { ...local, agents: agents.filter(a => enrolled.has(a.peer) && !isRevoked(journal, a.peer)) }; }
    finally { journal.close(); }
  } catch { return local; }
}
