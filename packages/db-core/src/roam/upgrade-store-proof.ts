import type { Db } from "../db";
import { isRoamUuid } from "./codec";
import type { Cut, Sha, StoreProof } from "./upgrade-contracts";
import type { MachineId } from "./types";

export function canonicalScopedJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
}


export function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function fields(value: Record<string, unknown>, expected: readonly string[]): boolean {
  return Object.keys(value).sort().join("\0") === [...expected].sort().join("\0");
}

export function text(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !value.includes("\0");
}

export function sha(value: unknown): boolean {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

export function validCut(value: unknown): value is Cut {
  return object(value) && fields(value, ["machine", "key", "instance", "stream", "through", "digest"]) &&
    text(value.machine) && text(value.key) && sha(value.instance) && text(value.stream) &&
    typeof value.through === "number" && Number.isSafeInteger(value.through) && value.through >= 0 && sha(value.digest);
}

function validDispositions(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  let previous: string | undefined;
  for (const item of value) {
    if (!object(item) || !fields(item, ["instance", "id", "digest", "reason", "kind"]) ||
        !sha(item.instance) || !text(item.id) || !sha(item.digest) || !text(item.reason) ||
        !["convert", "superseded", "done", "deleted", "replica", "retire", "unresolved"].includes(String(item.kind))) return false;
    const identity = canonicalScopedJson([item.instance, item.id]);
    if (previous !== undefined && identity <= previous) return false;
    previous = identity;
  }
  return true;
}

export type LocalBinding = { generation: Sha; hub: MachineId; hubCut?: Cut };

export function validLocalBinding(value: unknown, key: unknown, machine: unknown): value is LocalBinding {
  if (!object(value) || !sha(value.generation) || !isRoamUuid(value.hub)) return false;
  if (!Object.hasOwn(value, "hubCut")) return fields(value, ["generation", "hub"]);
  const cut = value.hubCut;
  return fields(value, ["generation", "hub", "hubCut"]) && validCut(cut) && object(cut) &&
    cut.machine === value.hub && cut.machine !== machine && cut.key === key && isRoamUuid(cut.stream);
}

function decodeStoreProof(encoded: unknown): StoreProof {
  if (typeof encoded !== "string") throw new Error("Missing store proof");
  const value: unknown = JSON.parse(encoded);
  if (!object(value)) throw new Error("Malformed store proof");
  const base = ["instance", "key", "kind", "machine", "scope", "stream", "version"];
  const initial = value.kind === "fresh" || value.kind === "noLegacy";
  const upgraded = value.kind === "native" || value.kind === "upgrade";
  const hasBinding = Object.hasOwn(value, "binding");
  const validBinding = !hasBinding || validLocalBinding(value.binding, value.key, value.machine);
  const hasSessions = Object.hasOwn(value, "sessions");
  const validSessions = !hasSessions || Array.isArray(value.sessions) && value.sessions.every((id, i, ids) =>
    text(id) && (i === 0 || ids[i - 1] < id));
  const validUpgrade = upgraded && fields(value, [...base, "release", "manifest", "backup", "inventory", "roots", "cut", "dispositions",
    ...(hasBinding ? ["binding"] : []), ...(hasSessions ? ["sessions"] : [])]) && validBinding && validSessions &&
    text(value.key) && sha(value.release) && sha(value.manifest) && sha(value.backup) && sha(value.inventory) && sha(value.roots) &&
    (value.cut === null || validCut(value.cut)) && validDispositions(value.dispositions);
  if (canonicalScopedJson(value) !== encoded || value.version !== 1 ||
      !(initial && fields(value, base) || validUpgrade) ||
      (value.scope !== "global" && value.scope !== "repo" && value.scope !== "worktree") ||
      !sha(value.instance) || !text(value.machine) || typeof value.key !== "string" || value.key.includes("\0") ||
      (value.stream !== null && !text(value.stream))) {
    throw new Error("Malformed or unsupported store proof");
  }
  return value as unknown as StoreProof;
}

/** Read the local store record; missing or malformed proof is never fresh proof. */
export function readUpgrade(db: Db): StoreProof {
  const row = db.prepare('SELECT proof FROM main.roam_ledger_upgrade WHERE k=?').get('["store"]') as { proof: unknown } | undefined;
  return decodeStoreProof(row?.proof);
}

