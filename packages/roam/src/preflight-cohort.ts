import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { canonicalScopedJson } from "@spider/db-core/roam/scoped-prefix";
import { isRoamUuid } from "@spider/db-core/roam/codec";
import type { MachineId } from "@spider/db-core/roam/types";
import type { Peer, Transport } from "./contracts";
import type { LocalRequest, RehearsalRequest } from "./preflight-part";
import type { InventoryBundle } from "./ledger-upgrade-contracts";

type IO = { out(text: string): void; err(text: string): void };
type Check = { ok: true } | { ok: false; reason: string };
type Site = { globalRoot: string; machineId: MachineId; peers: readonly Peer[] };
type Ports = {
  site: Site;
  transportFactory: (site: Site) => Transport;
  makePart?: typeof import("./preflight-part").makePart;
  withParts?: typeof import("./preflight-parts").withParts;
  inspectBundleFile?: typeof import("./ledger-upgrade-inventory").inspectBundleFile;
  migrationHeld?: (result: ReturnType<typeof import("./ledger-upgrade-inventory").inspectBundleFile>) => boolean;
};
export type RehearsalOp =
  | { mode: "rehearsal"; op: "part"; machine: MachineId; request: LocalRequest }
  | { mode: "rehearsal"; op: "inspect"; request: RehearsalRequest };

const codes = new Set(["request-invalid", "cohort-incomplete", "inspection-failed", "migration-holds",
  "part-held", "source-mismatch", "metadata-mismatch", "mapping-missing", "copy-changed", "inventory-incomplete",
  "guard-unavailable", "backup-failed", "part-set", "part-size", "part-digest", "part-binding",
  "cleanup-unproved", "abandoned-scratch", "unavailable"]);
function fail(reason: string): never { throw new Error(reason); }
const reason = (error: unknown) => error instanceof Error && codes.has(error.message) ? error.message : "unavailable";
const inside = (root: string, value: string) => {
  const rel = relative(root, value);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
};
function privateDirectory(path: string) {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0 || realpathSync(path) !== path) fail("request-invalid");
}
function pathWithin(root: string, value: unknown) {
  if (typeof value !== "string" || !isAbsolute(value) || resolve(value) !== value || !inside(root, value)) fail("request-invalid");
  // Every existing component is checked; a missing suffix is left to the collector.
  let current = root;
  for (const component of relative(root, value as string).split(sep).filter(Boolean)) {
    current = join(current, component);
    try { if (lstatSync(current).isSymbolicLink()) fail("request-invalid"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") break; throw error; }
  }
}
function validate(request: LocalRequest, site: Site) {
  if (!request || !site || !isRoamUuid(request.run) || !/^[0-9a-f]{64}$/.test(request.releaseSha256) ||
      !/^[0-9a-f]{64}$/.test(request.metadataSha256) || typeof request.cohort !== "string" ||
      !/^[^\x00-\x1f\x7f]{1,128}$/.test(request.cohort) || !Array.isArray(request.machines) ||
      !Array.isArray(request.sources) || !Array.isArray(site.peers) || !isRoamUuid(site.machineId)) fail("request-invalid");
  privateDirectory(site.globalRoot);
  pathWithin(site.globalRoot, request.scratch);
  if (request.scratch === site.globalRoot) fail("request-invalid");
  privateDirectory(request.scratch);
  const admitted = [site.machineId, ...site.peers.map(peer => peer.machineId)];
  if (admitted.some(id => !isRoamUuid(id)) || new Set(admitted).size !== admitted.length ||
      new Set(request.machines).size !== request.machines.length || request.machines.length !== admitted.length ||
      request.machines.some(id => !admitted.includes(id))) fail("cohort-incomplete");
  if (request.sources.length !== admitted.length || new Set(request.sources.map(source => source.machine)).size !== admitted.length ||
      request.sources.some(source => !admitted.includes(source.machine as MachineId))) fail("cohort-incomplete");
  for (const source of request.sources) {
    if (source.version !== 1 || !Array.isArray(source.projects) || !Array.isArray(source.repos) ||
        !Array.isArray(source.transcriptRoots) || !Array.isArray(source.additional)) fail("request-invalid");
    pathWithin(request.scratch, source.globalRoot);
    for (const path of source.transcriptRoots) pathWithin(request.scratch, path);
    for (const entry of [...source.projects, ...source.repos, ...source.additional]) {
      pathWithin(request.scratch, entry.path);
      if (entry.project !== undefined) pathWithin(request.scratch, entry.project);
    }
  }
}

export async function inspectRehearsal(request: RehearsalRequest, ports?: Ports): Promise<Check> {
  try {
    if (!ports) fail("unavailable");
    validate(request, ports.site);
    if (![request.writers, request.stores, request.holders].every(Array.isArray)) fail("request-invalid");
    if (!ports.migrationHeld) fail("unavailable");
    const migrationHeld = ports.migrationHeld;
    const withParts = ports.withParts ?? (await import("./preflight-parts")).withParts;
    return await withParts(request, ports.transportFactory(ports.site), async (parts, directory) => {
      pathWithin(request.scratch, directory); privateDirectory(directory);
      if (parts.length !== request.machines.length || new Set(parts.map(part => part.machine)).size !== parts.length ||
          parts.some(part => !request.machines.includes(part.machine as MachineId) || part.cohort !== request.cohort)) fail("cohort-incomplete");
      const bundle: InventoryBundle = { version: 1, cohort: request.cohort,
        parts: parts.map(content => ({ content, sha256: createHash("sha256").update(`${canonicalScopedJson(content)}\n`).digest("hex") })),
        writers: request.writers, stores: request.stores, holders: request.holders, resolutions: [] };
      const temporary = mkdtempSync(join(directory, ".cohort-"));
      try {
        const file = join(temporary, "bundle.json");
        writeFileSync(file, JSON.stringify(bundle), { flag: "wx", mode: 0o600 });
        let result: ReturnType<typeof import("./ledger-upgrade-inventory").inspectBundleFile>;
        try { result = (ports.inspectBundleFile ?? (await import("./ledger-upgrade-inventory")).inspectBundleFile)(file); }
        catch { return { ok: false, reason: "inspection-failed" } as const; }
        return migrationHeld(result) ? { ok: false, reason: "migration-holds" } as const : { ok: true } as const;
      } finally { rmSync(temporary, { recursive: true }); }
    });
  } catch (error) { return { ok: false, reason: reason(error) }; }
}

export async function runRehearsal(input: unknown, io: IO, ports?: Ports): Promise<number> {
  const value = input as Partial<RehearsalOp> | null;
  if (!value || typeof value !== "object" || Array.isArray(value) || value.mode !== "rehearsal" || !value.request ||
      (value.op !== "part" && value.op !== "inspect") ||
      Object.keys(value).some(key => !(value.op === "part" ? ["mode", "op", "machine", "request"] : ["mode", "op", "request"]).includes(key))) {
    io.err("request-invalid\n"); return 2;
  }
  let result: Check;
  if (value.op === "inspect") result = await inspectRehearsal(value.request as RehearsalRequest, ports);
  else {
    try {
      if (!ports) fail("unavailable");
      validate(value.request, ports.site);
      if (!("machine" in value) || value.machine !== ports.site.machineId) fail("source-mismatch");
      const makePart = ports.makePart ?? (await import("./preflight-part")).makePart;
      await makePart(value.request, value.machine);
      result = { ok: true };
    } catch (error) { result = { ok: false, reason: reason(error) }; }
  }
  const report = { version: 1, run: isRoamUuid(value.request.run) ? value.request.run : null,
    ...(value.op === "part" && isRoamUuid(value.machine) ? { machine: value.machine } : {}), phase: "rehearsal",
    outcome: result.ok ? "complete" : "hold", reason: result.ok ? "none" : result.reason,
    counts: { machines: Array.isArray(value.request.machines) ? value.request.machines.length : 0 } };
  io.out(`${JSON.stringify(report)}\n`);
  return result.ok ? 0 : 1;
}
