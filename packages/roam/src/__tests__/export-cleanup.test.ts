import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { handleAgentOperation } from "../agent";
import { openJournal } from "../journal";
import { sweepStoreArtifacts } from "../cleanup";
import { acquireBulkArtifactLease, acquireSweepLease, acquireTransferLease, conversationStagingRoot, hash, openOutgoingStaging, openStaging, transferLockRoot } from "../staging";
import { removeOutgoing } from "../stores";
import { network, BOX } from "./sync-fixture";
const fixtures: ReturnType<typeof network>[] = [];
afterEach(() => { for (const f of fixtures.splice(0)) f.close(); });

it.each(["hub", "box"] as const)("keeps staged bytes under a move lease when swept as %s", role => {
  const f = network([]); fixtures.push(f);
  const pool = openOutgoingStaging(f.root, f.config.limits);
  const artifact = { id: "move-session", kind: "session" as const, byteLength: 0, sha256: hash(Buffer.alloc(0)), chunks: [] };
  let staged: string;
  try {
    pool.prepare(artifact, null);
    pool.commit(artifact);
    staged = pool.withPreparedFile(artifact.id, "prepared-session", 1, file => {
      writeFileSync(file, "x", { flag: "wx", mode: 0o600 });
      return file;
    });
  } finally { pool.close(); }
  const release = acquireTransferLease(f.root, BOX, f.config.limits.peerConcurrency, true);
  expect(release).not.toBeNull();
  const sweep = () => sweepStoreArtifacts(f.stores, { ...f.config, role }, {
    root: f.root, now: Number.MAX_SAFE_INTEGER, referenced: () => false, active: () => false,
  });
  try {
    sweep();
    expect(existsSync(staged)).toBe(true);
  } finally { release?.(); }
  sweep();
  expect(existsSync(staged)).toBe(false);
});
it.each(["hub", "box"] as const)("keeps old files from an unfinished v0 move when swept on the %s", role => {
  const f = network([]); fixtures.push(f);
  const journal = openJournal(join(f.global.root, "roam", "journal.db"));
  const moveId = "v0-44444444-4444-4444-8444-444444444444";
  const artifact = { id: "pending-session", kind: "session" as const, byteLength: 0, sha256: hash(Buffer.alloc(0)), chunks: [] };
  const pool = openOutgoingStaging(f.root, f.config.limits);
  let staged: string;
  try {
    pool.prepare(artifact, null); pool.commit(artifact);
    staged = pool.withPreparedFile(artifact.id, "session", 1, file => {
      writeFileSync(file, "x", { flag: "wx", mode: 0o600 }); return file;
    });
  } finally { pool.close(); }
  journal.begin({ id: moveId, kind: "relocate-v0", machineId: f.config.hubMachineId, expectedEpoch: 1, args: {} });
  journal.record(moveId, "relocate-capture", { captured: { transcriptArtifact: { id: artifact.id } } });
  sweepStoreArtifacts(f.stores, { ...f.config, role }, {
    root: f.root, now: Date.now() + f.config.limits.retentionMs + 1, referenced: journal.referenceCheck(), active: () => false,
  });
  expect(existsSync(staged)).toBe(true);
});

it("does not sweep incoming files while any bulk import is active", () => {
  const f = network([]); fixtures.push(f);
  const artifact = { id: "old-incoming", kind: "session" as const, byteLength: 0, sha256: hash(Buffer.alloc(0)), chunks: [] };
  const incoming = openStaging(f.root, BOX, f.config.limits);
  let staged: string;
  try { incoming.declare(artifact, "old-transfer"); staged = incoming.assemble(artifact); }
  finally { incoming.close(); }
  const bulk = acquireBulkArtifactLease(f.root, "other-import");
  expect(bulk).not.toBeNull();
  try {
    sweepStoreArtifacts(f.stores, f.config, { root: f.root, now: Date.now() + f.config.limits.retentionMs + 1,
      referenced: () => false, active: () => false });
    expect(existsSync(staged)).toBe(true);
  } finally { bulk?.(); }
  sweepStoreArtifacts(f.stores, f.config, { root: f.root, now: Date.now() + f.config.limits.retentionMs + 1,
    referenced: () => false, active: () => false });
  expect(existsSync(staged)).toBe(false);
});

it("sweeps an expired bulk artifact when no transfer is active", () => {
  const f = network([]); fixtures.push(f);
  const artifact = { id: "old-bulk", kind: "bulk-batch" as const, byteLength: 0, sha256: hash(Buffer.alloc(0)), chunks: [] };
  const incoming = openStaging(f.root, BOX, f.config.limits);
  let staged: string;
  try { incoming.declare(artifact, "old-bulk-transfer"); staged = incoming.assemble(artifact); }
  finally { incoming.close(); }
  sweepStoreArtifacts(f.stores, f.config, { root: f.root, now: Date.now() + f.config.limits.retentionMs + 1,
    referenced: () => false, active: () => false });
  expect(existsSync(staged)).toBe(false);
});

it("cannot bypass a bulk import lock with an unheld sweep lease", () => {
  const f = network([]); fixtures.push(f);
  const artifact = { id: "leased-bulk", kind: "bulk-batch" as const, byteLength: 0, sha256: hash(Buffer.alloc(0)), chunks: [] };
  const incoming = openStaging(f.root, BOX, f.config.limits);
  incoming.declare(artifact, "leased-bulk-transfer");
  const staged = incoming.assemble(artifact), bulk = acquireBulkArtifactLease(f.root, artifact.id);
  expect(bulk).not.toBeNull();
  try {
    expect(() => incoming.sweep(Date.now() + f.config.limits.retentionMs + 1, () => false, () => {})).toThrow();
    expect(existsSync(staged)).toBe(true);
  } finally { bulk?.(); incoming.close(); }
});

it.each(["base", "feed"] as const)("does not sweep the %s pool during an import in the other pool", target => {
  const f = network([]); fixtures.push(f);
  const feed = conversationStagingRoot(f.root), targetRoot = target === "base" ? f.root : feed;
  const activeRoot = target === "base" ? feed : f.root;
  const artifact = { id: "old-session", kind: "session" as const, byteLength: 0, sha256: hash(Buffer.alloc(0)), chunks: [] };
  const pool = openOutgoingStaging(targetRoot, f.config.limits);
  let staged: string;
  try {
    pool.prepare(artifact, null); pool.commit(artifact);
    staged = pool.withPreparedFile(artifact.id, "session", 1, file => {
      writeFileSync(file, "x", { flag: "wx", mode: 0o600 }); return file;
    });
  } finally { pool.close(); }
  const bulk = acquireBulkArtifactLease(activeRoot, "other-pool-import");
  expect(bulk).not.toBeNull();
  try {
    sweepStoreArtifacts(f.stores, f.config, { root: f.root, now: Date.now() + f.config.limits.retentionMs + 1,
      referenced: () => false, active: () => false });
    expect(existsSync(staged)).toBe(true);
  } finally { bulk?.(); }
});

it("excludes a new feed import even when the feed pool did not yet exist", () => {
  const f = network([]); fixtures.push(f);
  const feed = conversationStagingRoot(f.root);
  expect(existsSync(feed)).toBe(false);
  const pool = openOutgoingStaging(f.root, f.config.limits);
  const artifact = { id: "old-session", kind: "session" as const, byteLength: 0, sha256: hash(Buffer.alloc(0)), chunks: [] };
  try { pool.prepare(artifact, null); pool.commit(artifact); } finally { pool.close(); }
  let attempted = false, bulk: (() => void) | null = null;
  try {
    sweepStoreArtifacts(f.stores, f.config, { root: f.root, now: Date.now() + f.config.limits.retentionMs + 1,
      referenced: () => { attempted = true; bulk = acquireBulkArtifactLease(feed, "new-feed-import"); return true; }, active: () => false });
    expect(attempted).toBe(true);
    expect(bulk).toBeNull();
  } finally { if (bulk) (bulk as () => void)(); }
});

it("a sweep excludes a bulk import whose lock stripe does not yet exist", () => {
  const f = network([]); fixtures.push(f);
  const sweep = acquireSweepLease(f.root, 1);
  expect(sweep).not.toBeNull();
  let bulk: (() => void) | null = null;
  try {
    bulk = acquireBulkArtifactLease(f.root, "new-bulk-import");
    expect(bulk).toBeNull();
  } finally { bulk?.(); sweep?.(); }
});

it("a sweep excludes a first move lease before any move has run", () => {
  const f = network([]); fixtures.push(f);
  expect(existsSync(join(transferLockRoot(f.root), "slot-move.db"))).toBe(false);
  const release = acquireSweepLease(f.root, 1);
  expect(release).not.toBeNull();
  try {
    const move = acquireTransferLease(f.root, BOX, 1, true);
    try { expect(move).toBeNull(); } finally { move?.(); }
  } finally { release?.(); }
});

it("targeted release removes its artifact beyond the sweep page without deleting others", () => {
  const f = network(); fixtures.push(f);
  const pool = openOutgoingStaging(f.root, f.config.limits);
  try {
    for (let i = 0; i < 260; i++) { const manifest = { id: `keep-${i}`, kind: "batch" as const, byteLength: 0, sha256: hash(Buffer.alloc(0)), chunks: [] }; pool.prepare(manifest, null); pool.commit(manifest); }
    const target = { id: "zz-target", kind: "batch" as const, byteLength: 0, sha256: hash(Buffer.alloc(0)), chunks: [] };
    pool.prepare(target, null); pool.commit(target);
    removeOutgoing(f.root, target.id, f.config, () => true);
    expect(pool.inspect(target.id).current).toBeNull();
    expect(pool.inspect("keep-0").current).not.toBeNull();
    expect(pool.inspect("keep-259").current).not.toBeNull();
  } finally { pool.close(); }
});
it("an acknowledged agent export releases files and quota exactly once", async () => {
  const f = network(); fixtures.push(f); f.seed(); const remote = f.remotes.get(BOX)!;
  const result = await handleAgentOperation({ id: "export-a", machineId: BOX, expectedEpoch: null, kind: "export",
    args: { storeKey: remote.worktree.storeKey, after: 0, targetBytes: 4096, batchId: "batch-a" } }, remote.ports);
  expect(result.code).toBe(0);
  const descriptor = result.value!.artifact as { sha256: string };
  const op = { id: "release-a", machineId: BOX, expectedEpoch: null, kind: "release-export", args: { exportId: "export-a", sha256: descriptor.sha256 } };
  expect((await handleAgentOperation({ ...op, id: "wrong", args: { ...op.args, sha256: "f".repeat(64) } }, remote.ports)).code).not.toBe(0);
  let staging = openOutgoingStaging(remote.ports.root, f.config.limits, false);
  expect(staging.inspect("export-a").current).not.toBeNull(); staging.close();
  expect((await handleAgentOperation(op, remote.ports)).code).toBe(0);
  staging = openOutgoingStaging(remote.ports.root, f.config.limits, false);
  expect(staging.inspect("export-a").current).toBeNull(); staging.close();
  expect((await handleAgentOperation(op, remote.ports)).code).toBe(0);
});
