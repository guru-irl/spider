// packages/host/src/__tests__/integration.smoke.test.ts
//
// Phase 1 closing smoke test: threads the whole memory write -> approve ->
// snapshot -> embed -> knn pipeline plus Ledger add/list through a hermetic temp
// project DB under the scratch root (NEVER /tmp).
import { describe, it, expect, afterEach } from "vitest";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { installLedgerSchema, openDbAt, type Db } from "@spider/db-core";
import { testScratchPath } from "./testutil.js";
import {
  stageWrite,
  listPending,
  approvePending,
  rejectPending,
  getMemory,
  assembleSnapshot,
  enqueueEmbed,
  drainEmbedQueue,
  knn,
  type Embedder,
} from "@spider/memory";
import {
  commitPreparedAdd, makeLedger, prepareAdd, readWork, type Owner,
} from "@spider/ledger";

// A deterministic fake embedder matching the real Embedder interface:
// char-code hashing into 8 nonzero buckets of a 384-dimensional vector, L2-normalized.
const fakeEmbedder: Embedder = {
  model: "fake",
  dim: 384,
  async embed(texts: string[]): Promise<Float32Array[]> {
    return texts.map((text) => {
      const buckets = new Float32Array(384);
      for (let i = 0; i < text.length; i++) {
        buckets[text.charCodeAt(i) % 8] += 1;
      }
      let norm = 0;
      for (const v of buckets) norm += v * v;
      norm = Math.sqrt(norm) || 1;
      for (let i = 0; i < buckets.length; i++) buckets[i] /= norm;
      return buckets;
    });
  },
};

function makeProjectDb(): { db: Db; repoDb: Db; dbPath: string; repoPath: string; cleanup(): void } {
  const scratchRoot = testScratchPath(".spider-test");
  const dbPath = join(scratchRoot, `smoke-wt-${randomUUID()}.db`);
  const repoPath = join(scratchRoot, `smoke-repo-${randomUUID()}.db`);
  const db = openDbAt(dbPath, "worktree");
  const repoDb = openDbAt(repoPath, "repo");
  return {
    db,
    repoDb,
    dbPath,
    repoPath,
    cleanup() {
      db.close();
      repoDb.close();
      for (const suffix of ["", "-wal", "-shm"]) {
        try {
          rmSync(`${dbPath}${suffix}`, { force: true });
          rmSync(`${repoPath}${suffix}`, { force: true });
        } catch {
          // ignore cleanup errors
        }
      }
    },
  };
}

describe("Phase 1 integration smoke: memory write->approve->snapshot->embed->knn + Ledger add/list", () => {
  let project: { db: Db; repoDb: Db; dbPath: string; repoPath: string; cleanup(): void } | undefined;

  afterEach(() => {
    project?.cleanup();
    project = undefined;
  });

  it("threads the full pipeline end-to-end on a hermetic scratch-root temp DB", async () => {
    project = makeProjectDb();
    const { db, repoDb, dbPath } = project;

    // --- Guard: scratch db is NOT under /tmp, and IS under the scratch root. ---
    expect(dbPath).not.toContain("/tmp");
    expect(dbPath.startsWith(testScratchPath(".spider-test"))).toBe(true);

    const content = "spider uses a shared sqlite db as the single source of truth";

    // --- 1. Stage a background ("auto") write: must land STAGED, not active. ---
    const staged = stageWrite(repoDb, "repo", {
      category: "insight",
      content,
      link: null,
      source: "auto",
    });
    expect(staged.status).toBe("staged");
    expect(staged.uuid).toBeTruthy();
    const uuid = staged.uuid!;

    const preApprovalRecord = getMemory(repoDb, "repo", uuid);
    expect(preApprovalRecord?.status).toBe("staged");

    // A pre-approval snapshot must NOT include the staged (not-yet-active) content.
    const preApprovalSnapshot = assembleSnapshot({ repo: repoDb });
    expect(preApprovalSnapshot).not.toContain(content);

    // --- 2. listPending contains the staged uuid. ---
    const pending = listPending(repoDb, "repo");
    expect(pending.some((r) => r.uuid === uuid)).toBe(true);

    // --- 3. Approve -> active. ---
    const approved = approvePending(repoDb, "repo", uuid);
    expect(approved?.status).toBe("active");
    const activeRecord = getMemory(repoDb, "repo", uuid);
    expect(activeRecord?.status).toBe("active");

    // --- 4. Snapshot now contains the approved content. ---
    const snapshot = assembleSnapshot({ repo: repoDb });
    expect(snapshot).toContain(content);

    // --- 5. Embeddings: drain the queue entry enqueued by the write, then knn. ---
    const drained = await drainEmbedQueue(repoDb, fakeEmbedder);
    expect(drained).toBeGreaterThanOrEqual(1);

    const [queryVec] = await fakeEmbedder.embed(["shared sqlite source of truth"]);
    const hits = knn(repoDb, queryVec, 5, "memory");
    expect(hits.some((h) => h.ownerId === uuid)).toBe(true);

    // --- 6. Add and list a commitment in the same scratch worktree. ---
    installLedgerSchema(db);
    const owner: Owner = { project: "smoke-project", sessionId: "smoke-sess", home: "native" };
    db.prepare("UPDATE roam_meta SET store_key=? WHERE id=1").run(owner.project);
    db.prepare(`INSERT INTO sessions(id, started_at, origin_machine)
      SELECT ?, 1, machine_id FROM roam_meta WHERE id=1`).run(owner.sessionId);
    let granted = false;
    const options = {
      skipReason: "reviewer disabled" as const,
      assertCanWrite() { if (!granted) throw new Error("No host grant"); },
    };
    const ledger = makeLedger({
      db, reader: { kind: "parent", owner, indexRevision: 1 },
      writes: {
        assertCanWrite: options.assertCanWrite,
        async reviewedAdd(store, authority, input) {
          const prepared = await prepareAdd(store, authority, input, options);
          return commitPreparedAdd(store, authority, prepared);
        },
      },
    });
    const goal = "write the smoke test";
    const add = { op: "add", operationId: "smoke-add", goal, doneWhen: "Checks pass", next: "Run checks" };
    expect((await ledger.execute(add)).isError).toBe(true);
    granted = true;
    expect((await ledger.execute({ op: "list" })).details.rows).toEqual([]);
    const added = await ledger.execute(add);
    expect(added.isError).toBeUndefined();
    expect(added.content[0].text).toContain("Duplicate review skipped: reviewer disabled");
    const id = added.details.rows[0].id;
    expect(readWork(db, owner, id)).toMatchObject({ goal, state: "next" });
    const listed = await ledger.execute({ op: "list" });
    expect(listed.isError).toBeUndefined();
    expect(listed.details.rows).toEqual([expect.objectContaining({ id, text: goal })]);
  });

  it("rejectPending marks a staged memory rejected and it never reaches the snapshot", () => {
    project = makeProjectDb();
    const { repoDb } = project;

    const content2 = "reject-path memory content, never approved";
    const staged = stageWrite(repoDb, "repo", {
      category: "insight",
      content: content2,
      link: null,
      source: "auto",
    });
    expect(staged.status).toBe("staged");
    const uuid = staged.uuid!;

    rejectPending(repoDb, "repo", uuid);
    const rec = getMemory(repoDb, "repo", uuid);
    expect(rec?.status).toBe("rejected");

    const snapshot = assembleSnapshot({ repo: repoDb });
    expect(snapshot).not.toContain(content2);

    // rejected memories must not surface in listPending anymore either.
    const pending = listPending(repoDb, "repo");
    expect(pending.some((r) => r.uuid === uuid)).toBe(false);
  });
});
