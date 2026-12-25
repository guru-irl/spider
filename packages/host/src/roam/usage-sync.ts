import { lstatSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { openDb, openDbReadOnly, type Db } from "@spider/db-core";
import { DEFAULT_LIMITS } from "@spider/roam/contracts";
import { readPauseGeneration } from "@spider/roam/maintenance";
import { dispatchPeers } from "@spider/roam/peer-policy";
import { callV0 } from "@spider/roam/relocate/peer-call";
import type { V0RuntimeOverrides } from "@spider/roam/relocate/runtime";
import { readLocalIdentity } from "@spider/roam/runtime";
import { isUsageRequest, USAGE_MAX_BYTES, type UsageFailure, type UsagePage } from "@spider/roam/usage-contract";
import { USAGE_SCHEMA_LAYOUT } from "../usage/schema.js";
import { readUsagePage } from "../usage/usage-export.js";
import { applyUsagePage, failUsageRequest, prepareUsageRequest, usageImportAtLimit } from "../usage/usage-import.js";
import { readUsagePolicy } from "../usage/usage-policy.js";

// Never create, repair or migrate a ledger from a roaming process.
function usageFile(root: string): string | undefined {
  const file = join(root, "usage.db");
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const stat = lstatSync(file + suffix, { throwIfNoEntry: false });
    if (!stat && suffix) continue;
    if (!stat?.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1 || (stat.mode & 0o022))
      return;
  }
  return file;
}
function ready(db: Db, machineId: string, role: "box" | "hub"): boolean {
  const version = db.pragma("user_version");
  // Export starts at v9. Only the usage writer installs the v10 import tables.
  if (version !== 10 && !(role === "box" && version === 9)) return false;
  if (role === "hub" && db.pragma("journal_mode") !== "wal") return false;
  return db.prepare("SELECT value FROM ledger_metadata WHERE key='schema-layout'").pluck().get() === USAGE_SCHEMA_LAYOUT &&
    !!db.prepare("SELECT 1 FROM usage_source WHERE id=1 AND (machine IS NULL OR machine=?)").get(machineId);
}

const failure = (error: UsageFailure["error"]): UsageFailure => ({ version: 1, ok: false, error });

/** Authorization comes from the local OS-user channel and local policy. No
 * field on the wire authenticates a hub or chooses a file or machine. */
export function exportUsage(root: string, input: unknown, explicitRoot: boolean): UsagePage {
  if (!explicitRoot) return failure("unauthorized");
  if (!isUsageRequest(input)) return failure("unsupported");
  try {
    const generation = readPauseGeneration(root);
    if (generation === null || !readUsagePolicy(root).export) return failure("disabled");
    const config = readLocalIdentity(root);
    if (!config.enabled || config.role !== "box") return failure("unauthorized");
    const file = usageFile(root);
    if (!file) return failure("not-ready");
    const db = openDbReadOnly(file, { busyTimeoutMs: 0 });
    if (!db) return failure("not-ready");
    try {
      const page = db.raw.transaction(() => ready(db, config.machineId, "box")
        ? readUsagePage(db, input, config.limits.replyBytes) : failure("not-ready"))();
      return readUsagePolicy(root).export && generation === readPauseGeneration(root) &&
        isDeepStrictEqual(readLocalIdentity(root), config) ? page : failure("disabled");
    } finally { db.close(); }
  } catch { return failure("not-ready"); }
}

function withImport<T>(root: string, machineId: string, source: string, work: (db: Db) => T): T | undefined {
  try {
    const file = usageFile(root);
    if (!file) return;
    const snapshot = openDbReadOnly(file, { busyTimeoutMs: 250 });
    if (!snapshot) return;
    try { if (!ready(snapshot, machineId, "hub")) return; } finally { snapshot.close(); }
    const db = openDb(file, { fileMustExist: true, busyTimeoutMs: 250, checkpointOnClose: false });
    try {
      if (ready(db, machineId, "hub") && db.prepare("SELECT collector FROM usage_source WHERE id=1").pluck().get() !== source)
        return work(db);
    } finally { db.close(); }
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code !== "string" || !code.startsWith("SQLITE_BUSY")) throw error;
    return;
  }
}

// Leave room for several slow peers in a default control window. Resolve and
// exec share one page allowance so stopping never waits for a whole round.
const PAGE_MS = 10_000;
const PAGES_PER_PEER = 8;
const MAX_TURNS = 64;

/** Queue only applied continuations behind the other peers. The durable request
 * is the cursor; no database handle or resolved route survives a turn. */
export function createUsagePull(root: string): NonNullable<V0RuntimeOverrides["pullUsage"]> {
  let last: string | undefined;
  return async (config, transport, admitted) => {
    if (config.role !== "hub" || !config.enabled) return;
    const deadline = performance.now() + Math.min(config.limits.controlMs, DEFAULT_LIMITS.controlMs);
    const generation = readPauseGeneration(root);
    if (generation === null) return;
    const { agents } = readUsagePolicy(root);
    if (!agents.length) return;
    const peers = dispatchPeers(config);
    const start = agents.findIndex(a => a.peer === last) + 1;
    const queue = [...agents.slice(start), ...agents.slice(0, start)].map(agent => ({ agent, page: 1 }));
    for (let i = 0; i < queue.length && i < MAX_TURNS; i++) {
      const remaining = deadline - performance.now();
      if (remaining < 1 || generation !== readPauseGeneration(root)) return;
      const { agent, page } = queue[i];
      // Don't skip a peer next cycle just because it got a sliver of time.
      // Always advance at least one turn, even if the first peer times out.
      if (i === agents.length - 1) last = queue[0].agent.peer; // Rotate the lead after a full pass.
      else if (page === 1 && (i === 0 || remaining >= PAGE_MS)) last = agent.peer;
      const peer = peers.find(p => p.machineId === agent.peer);
      if (!peer) continue;
      const current = () => {
        try {
          if (!admitted(peer) || generation !== readPauseGeneration(root)) return false;
          const now = readLocalIdentity(root);
          return now.enabled && now.role === "hub" && now.machineId === config.machineId &&
            dispatchPeers(now).some(p => isDeepStrictEqual(p, peer)) &&
            readUsagePolicy(root).agents.some(a => isDeepStrictEqual(a, agent));
        } catch { return false; } // Admission can throw for a revoked peer.
      };
      if (!current()) continue;
      const pull = withImport(root, config.machineId, agent.source, db =>
        usageImportAtLimit(db, agent) ? undefined : prepareUsageRequest(db, agent));
      if (!pull || !current()) continue;
      const now = performance.now();
      const until = Math.min(deadline, now + PAGE_MS);
      const timeoutMs = Math.floor(until - now);
      if (timeoutMs <= 0) return;
      let reply: Awaited<ReturnType<typeof callV0>> | undefined;
      let failure: "timeout" | "offline" = "timeout";
      try {
        const handle = await transport.resolve(peer, { timeoutMs });
        if (!current() || !isDeepStrictEqual(handle, peer)) continue;
        const controlMs = Math.floor(until - performance.now());
        if (controlMs > 0) reply = await callV0(transport, handle, pull.request, { controlMs,
          replyBytes: Math.min(USAGE_MAX_BYTES, config.limits.replyBytes) });
      } catch (error) {
        failure = error instanceof Error && "code" in error && error.code === "cli-timeout" ? "timeout" : "offline";
      }
      if (!current()) continue;
      const more = withImport(root, config.machineId, agent.source, db => {
        if (!reply?.ok) {
          failUsageRequest(db, pull, reply ? "invalid" : failure);
          return false;
        }
        return applyUsagePage(db, pull, reply.value, current) === "applied" && reply.value.complete === false;
      });
      if (more && page < PAGES_PER_PEER) queue.push({ agent, page: page + 1 });
    }
  };
}
