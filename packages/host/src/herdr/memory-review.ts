// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
// Memory review without a Pi session: the same staging functions as
// `spider control memory sub=approve|reject`, behind the CLI.
import { openExistingRepo, openGlobal, openGlobalReadOnly, openRepoReadOnly, resolveProject, type Db } from '@spider/db-core';
import { resolveSessionRunProject } from '../session-run-db.js';
import { approvePending, getMemory, rejectPending, MemoryOverflowError, PeerMemoryApprovalError, MemoryCredentialError, type MemoryApprovalRequester, type MemoryScope } from '@spider/memory';
import { listPendingWithOrigin, memoryOriginLabels } from '../pending-memory.js';

export interface MemoryReviewDbs {
  openGlobal(): Db;
  /** A bound repo's DB for reading, or null when it has no accessible DB. */
  readRepo(repoKey: string): Db | null;
  /** A bound repo's existing DB for a decision; never creates a store. */
  writeRepo(repoKey: string): Db | null;
  knowsRepo?(repoKey: string): boolean;
}
export interface MemoryReviewItem { scope: MemoryScope; repoKey: string | null; uuid: string; category: string; content: string; createdAt: number; origin?: string }
export type MemoryReviewTarget = { scope: 'global'; repoKey: null; uuid: string } | { scope: 'repo'; repoKey: string; uuid: string };
export type MemoryReviewFailure = { ok: false; code: 'unknown-repo' | 'memory-review-unbound-repo' | 'not-pending' | 'memory-full' | 'unavailable' | 'peer-approval-required' | 'credential'; message: string };
export type MemoryReviewDecision = { ok: true; op: 'approve' | 'reject'; uuid: string } | MemoryReviewFailure;

/** Repo-only operations require a registered project or a live project binding. */
function boundRepo(repoKey: string): boolean {
  const global = openGlobalReadOnly();
  if (!global) return false;
  let bindings: { worktree_root: string }[];
  try {
    if (global.prepare('SELECT 1 FROM projects WHERE repo_key = ? LIMIT 1').get(repoKey)) return true;
    bindings = global.prepare('SELECT DISTINCT worktree_root FROM session_bindings').all() as typeof bindings;
  } finally { global.close(); }
  return bindings.some(({ worktree_root }) => {
    try { return resolveProject(worktree_root, { explicitCwd: true, mode: 'read-only' }).repoKey === repoKey; }
    catch { return false; } // An unavailable or unproved binding grants no access.
  });
}
class UnboundRepoError extends Error {}
export function createMemoryReviewDbs(): MemoryReviewDbs {
  const readRepo = (repoKey: string) => boundRepo(repoKey) ? openRepoReadOnly(repoKey) ?? null : null;
  return {
    openGlobal,
    readRepo,
    knowsRepo: boundRepo,
    writeRepo(repoKey) {
      if (!boundRepo(repoKey)) {
        const existing = openRepoReadOnly(repoKey);
        if (!existing) return null;
        existing.close();
        throw new UnboundRepoError();
      }
      const db = openExistingRepo(repoKey);
      if (db && !boundRepo(repoKey)) { db.close(); throw new UnboundRepoError(); }
      return db ?? null;
    },
  };
}

export function openApprovalSnapshot(owner: { cwd: string; sessionId: string }): { global: Db; repo: { db: Db; repoKey: string } | null; repoPath: string | null } {
  const project = resolveSessionRunProject(owner.cwd, owner.sessionId, "read-only");
  const global = openGlobalReadOnly();
  if (!global) throw new Error("Global memory database is unavailable");
  try {
    const db = project.repoKey ? openRepoReadOnly(project) : undefined;
    return { global, repo: db ? { db, repoKey: project.repoKey! } : null, repoPath: project.repoKey ? project.repoDbPath : null };
  } catch (error) { global.close(); throw error; }
}

const item = (scope: MemoryScope, repoKey: string | null) => ({ uuid, category, content, createdAt, origin }: ReturnType<typeof listPendingWithOrigin>[number]): MemoryReviewItem =>
  ({ scope, repoKey, uuid, category, content, createdAt, ...(origin && { origin }) });

/** Pending memories in the global DB and each requested repo, oldest first, with their full text. */
export function listMemoryReview(dbs: MemoryReviewDbs, repoKeys: readonly string[]): { ok: true; op: 'pending'; items: MemoryReviewItem[]; unavailable: string[] } {
  const items: MemoryReviewItem[] = [], unavailable: string[] = [];
  const global = dbs.openGlobal();
  const label = memoryOriginLabels(global);
  try { items.push(...global.withRetry(() => listPendingWithOrigin(global, 'global', label)).map(item('global', null)).reverse()); }
  finally { global.close(); }
  for (const repoKey of [...new Set(repoKeys)]) {
    const db = dbs.readRepo(repoKey);
    if (!db) { unavailable.push(repoKey); continue; }
    try { items.push(...db.withRetry(() => listPendingWithOrigin(db, 'repo', label)).map(item('repo', repoKey)).reverse()); }
    finally { db.close(); }
  }
  return { ok: true, op: 'pending', items, unavailable };
}

/** Approve or reject one staged memory; anything not waiting for review is left alone. */
export function decideMemoryReview(dbs: MemoryReviewDbs, op: 'approve' | 'reject', target: MemoryReviewTarget, requester: MemoryApprovalRequester = 'agent'): MemoryReviewDecision {
  let db: Db | null;
  try { db = target.scope === 'global' ? dbs.openGlobal() : dbs.writeRepo(target.repoKey); }
  catch (error) {
    if (error instanceof UnboundRepoError) return { ok: false, code: 'memory-review-unbound-repo', message: 'Register or bind a project to this repo before reviewing its memory.' };
    throw error;
  }
  if (!db) {
    if (target.scope === 'repo' && dbs.knowsRepo?.(target.repoKey)) return { ok: false, code: 'not-pending', message: 'This repo has no memory waiting for review.' };
    return { ok: false, code: 'unknown-repo', message: "Spider doesn't know this memory's repo." };
  }
  try {
    return db.withRetry((): MemoryReviewDecision => {
      // rejectPending retires any row; check it is still staged first.
      if (getMemory(db, target.scope, target.uuid)?.status !== 'staged')
        return { ok: false, code: 'not-pending', message: 'This memory is no longer waiting for review.' };
      if (op === 'approve') {
        if (!approvePending(db, target.scope, target.uuid, requester)) return { ok: false, code: 'not-pending', message: 'This memory is no longer waiting for review.' };
      } else rejectPending(db, target.scope, target.uuid);
      return { ok: true, op, uuid: target.uuid };
    });
  } catch (error) {
    if (error instanceof PeerMemoryApprovalError) return { ok: false, code: 'peer-approval-required', message: 'Ask the user to approve it from a shell outside Pi. See Review memories in the Herdr guide.' };
    if (error instanceof MemoryOverflowError) return { ok: false, code: 'memory-full', message: 'Memory is full. In pi, forget an entry with spider control memory, then approve again.' };
    if (error instanceof MemoryCredentialError) return { ok: false, code: 'credential', message: error.message };
    throw error;
  } finally { db.close(); }
}
