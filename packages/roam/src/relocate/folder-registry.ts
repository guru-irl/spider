// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { constants, lstatSync, realpathSync, type BigIntStats } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rmdir, type FileHandle } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { hash, readPrivateJson, withProcessLock, writePrivateJson } from '@spider/herdr/sessions/registry';
import { storeScope } from '@spider/db-core/roam/codec';
import type { MachineId, StoreKey } from '@spider/db-core/roam/types';
import { matchesSavedInodeAtSamePath } from '@spider/db-core/roam/store-links';
import type { RelocateId, SessionId } from './types.js';
import { foldName, MoveRefusal, parseLogicalPath, type FolderIdentity, type LogicalPath } from './logical-path.js';
import { assertMovePolicy, compileNamePattern, policyMissing, withPolicyWrite, type MovePolicyV1, type OverrideMatch } from './move-policy.js';

export type MoveStores = readonly [Extract<StoreKey, `worktree:${string}:${string}`>, Extract<StoreKey, `repo:${string}`>];
export type NativeOrigin = { machineId: MachineId; folder: FolderIdentity; file: string };
export type MoveTargetRequest = { moveId: RelocateId; sessionId: SessionId; sourceMachine: MachineId; expectedEpoch: number; logicalPath: LogicalPath; stores: MoveStores; verifiedHubProject?: LogicalPath; requireLinks?: true; historyMachine?: MachineId };
export function parseMoveStores(value: unknown): MoveStores {
  if (!Array.isArray(value) || value.length !== 2 || value.some(key => typeof key !== 'string' || key.length > 4096 || /[\x00-\x1f\x7f]/.test(key)))
    throw new Error('Invalid move store pair');
  const [worktree, repo] = value as string[];
  if (storeScope(worktree) !== 'worktree' || storeScope(repo) !== 'repo' ||
      worktree.slice('worktree:'.length, worktree.lastIndexOf(':')) !== repo.slice('repo:'.length))
    throw new Error('Mismatched move store pair');
  return value as unknown as MoveStores;
}
type RecordState = { version: 1; box: string; path: string; moveId: string; sessionId: string; stores: MoveStores; createdAt: string; state: 'reserved' | 'proven' | 'retired'; dev?: string; ino?: string; retired: RecordState[] };
const refusal = (code: string, message: string, systemCode?: string) => new MoveRefusal(code, `${message} No workspace files were changed.`, systemCode);
const parentMissing = (path: string, box: MachineId) => refusal('destination-parent-missing', `The folder ${path} does not exist on ${box}. Ask the box owner to create or approve it, then retry.`);
const folderExists = (path: string, box: MachineId) => refusal('destination-folder-exists', `The folder ${path} on ${box} already exists and Roam cannot prove it created the folder.`);
const folded = foldName;
const below = (p: string, parent: string) => { const r = relative(parent, p); return r !== '' && r !== '..' && !r.startsWith(`..${sep}`) && !isAbsolute(r); };
const matches = (rule: OverrideMatch, req: MoveTargetRequest) => 'repoKey' in rule ? req.stores[1] === `repo:${rule.repoKey}` : !!req.verifiedHubProject && rule.hubAnchor.every((x, i) => req.verifiedHubProject![i] === x);
function sameStores(a: readonly string[], b: readonly string[]): boolean { return a.length === 2 && a[0] === b[0] && a[1] === b[1]; }
function isMissing(error: unknown): boolean { return (error as NodeJS.ErrnoException).code === 'ENOENT'; }
function validateRecord(value: unknown, box: string, path: string): RecordState | null {
  if (value === null) return null;
  if (!value || typeof value !== 'object') throw folderExists(path, box);
  const r = value as RecordState;
  if (r.version !== 1 || r.box !== box || r.path !== path || !['reserved', 'proven'].includes(r.state) || typeof r.moveId !== 'string' || !r.moveId || typeof r.sessionId !== 'string' || !r.sessionId || typeof r.createdAt !== 'string' || !Array.isArray(r.stores) || r.stores.length !== 2 || !Array.isArray(r.retired) || (r.state === 'proven' && (!/^(0|[1-9][0-9]*)$/.test(r.dev ?? '') || !/^[1-9][0-9]*$/.test(r.ino ?? '')))) throw folderExists(path, box);
  return r;
}
async function pinnedParent(parent: FolderIdentity, box: MachineId): Promise<{ handle: FileHandle; handles: FileHandle[] }> {
  const handles: FileHandle[] = [];
  try {
    let h = await open('/', constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); handles.push(h);
    for (const component of parent.path.split('/').filter(Boolean)) {
      h = await open(`/proc/self/fd/${h.fd}/${component}`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); handles.push(h);
    }
    const st = await h.stat({ bigint: true });
    if (!st.isDirectory() || String(st.dev) !== parent.dev || String(st.ino) !== parent.ino) throw parentMissing(parent.path, box);
    await recheckParent(parent, h, box);
    return { handle: h, handles };
  } catch (error) {
    await Promise.all(handles.map(h => h.close()));
    if (error instanceof MoveRefusal) throw error;
    throw parentMissing(parent.path, box);
  }
}
async function recheckParent(parent: FolderIdentity, handle: FileHandle, box: MachineId): Promise<void> {
  let st: BigIntStats;
  try {
    st = await handle.stat({ bigint: true });
    const named = await lstat(parent.path, { bigint: true });
    if (!named.isDirectory() || named.isSymbolicLink() || await realpath(parent.path) !== parent.path || String(st.dev) !== parent.dev || String(st.ino) !== parent.ino || named.dev !== st.dev || named.ino !== st.ino) throw new Error('changed parent');
  } catch { throw parentMissing(parent.path, box); }
  if ((st.mode & 0o2000n) !== 0n) throw refusal('destination-parent-setgid', `The folder ${parent.path} on ${box} has the setgid bit set. Ask the box owner to clear it, then retry.`);
  const uid = process.getuid?.();
  if (uid === undefined || st.uid !== BigInt(uid)) throw refusal('destination-parent-foreign', `The folder ${parent.path} on ${box} belongs to someone else.`);
  if ((st.mode & 0o022n) !== 0n) throw refusal('destination-parent-foreign', `The folder ${parent.path} on ${box} is writable by other users. Ask the box owner to restrict its permissions, then retry.`);
}
async function leafStat(path: string) {
  try { return await lstat(path, { bigint: true }); } catch (error) { if (isMissing(error)) return null; throw error; }
}
async function withPinnedLeaf<T>(descriptorPath: string, expected: BigIntStats, target: string, box: MachineId, run: () => Promise<T>): Promise<T> {
  let leaf: FileHandle;
  try { leaf = await open(descriptorPath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); }
  catch { throw folderExists(target, box); }
  try {
    const pinned = await leaf.stat({ bigint: true }); const named = await leafStat(descriptorPath);
    if (!named || !named.isDirectory() || named.isSymbolicLink() || pinned.dev !== expected.dev || pinned.ino !== expected.ino || named.dev !== expected.dev || named.ino !== expected.ino) throw folderExists(target, box);
    return await run();
  } finally { await leaf.close(); }
}
async function assertNoSimilar(handle: FileHandle, name: string, target: string, box: MachineId): Promise<void> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for (const raw of await readdir(`/proc/self/fd/${handle.fd}`, { encoding: 'buffer' })) {
    let entry: string;
    try { entry = decoder.decode(raw); }
    catch { throw refusal('destination-folder-similar', `Roam could not verify the spelling of an entry next to ${target} on ${box}.`); }
    if (entry !== name && folded(entry) === folded(name)) throw refusal('destination-folder-similar', `The folder ${target} on ${box} is too similar to the existing entry ${JSON.stringify(entry)}.`);
  }
}
type FolderRequest = { root: string; box: MachineId; home: string; request: MoveTargetRequest; policy: MovePolicyV1 };
type ParentRequest = Pick<FolderRequest, 'root' | 'box' | 'home' | 'policy'> & { logicalPath: LogicalPath };
async function selectApprovedParent(input: ParentRequest) {
  const { box, policy } = input;
  const logical = parseLogicalPath(input.logicalPath);
  const home = await realpath(input.home), requested = join(home, ...logical);
  const parentTarget = policy.approvedParents.find(p => p.path === requested);
  const parent = parentTarget ?? policy.approvedParents.filter(p => below(requested, p.path)).sort((a, b) => b.path.length - a.path.length)[0];
  if (!parent || !below(parent.path, home)) throw parentMissing(dirname(requested), box);
  if (!parentTarget && relative(parent.path, requested).split(sep).length !== 1)
    throw refusal('destination-parent-missing', `The folder ${requested} on ${box} exceeds the allowed depth.`);
  return { requested, parent, parentTarget };
}

/** Check the same approved parent and current space when store IDs are not assigned yet. */
export async function previewMoveParent(input: ParentRequest): Promise<string> {
  const { parent } = await selectApprovedParent(input);
  const { handles } = await pinnedParent(parent, input.box);
  try { assertMovePolicy(input.policy, 0n, parent.path); return parent.path; }
  finally { await Promise.all(handles.reverse().map(h => h.close())); }
}

async function folderSelection(input: FolderRequest, selected?: string) {
  const { root, box, request, policy } = input;
  try {
    if (!box || !request.moveId || !request.sessionId) throw new Error('Invalid claim identity');
    parseMoveStores(request.stores);
  } catch { throw refusal('store-link-conflict', 'The move request does not identify a valid folder claim and store pair.'); }
  if (policy.overrides.some(r => matches(r.match, request))) throw refusal('destination-override-required', `The move to ${box} requires an approved folder override.`);
  const { requested, parent, parentTarget } = await selectApprovedParent({ ...input, logicalPath: request.logicalPath });
  const pattern = compileNamePattern(parent.namePattern);
  const shortName = `roam-${hash(JSON.stringify(request.stores)).slice(0, 8)}`;
  const named = `${basename(requested)}-${shortName}`;
  const alternateName = parentTarget || Buffer.byteLength(named) > 255 || !pattern.test(named) ? shortName : named;
  const primary = parentTarget ? join(requested, shortName) : requested;
  const alternate = parentTarget ? primary : join(dirname(requested), alternateName);
  const protectedPath = (path: string) => policy.protectedEntries.some(p => folded(path) === folded(p) || below(folded(path), folded(p)));
  const blockedPrimary = !parentTarget && (policy.requireOverride.some(r => matches(r, request)) || protectedPath(requested) || !pattern.test(basename(requested)));
  if (selected !== undefined && selected !== primary && selected !== alternate) throw folderExists(selected, box);
  const target = selected ?? (blockedPrimary ? alternate : primary);
  if (selected === primary && blockedPrimary) throw folderExists(selected, box);
  const leaf = basename(target);
  if (protectedPath(target)) throw refusal('destination-folder-exists', `The folder ${target} on ${box} is protected by the local move policy.`);
  if (!pattern.test(leaf)) {
    if (target !== requested) throw refusal('destination-name-unsafe', `The approved parent ${parent.path} on ${box} does not allow the generated folder name ${leaf}. Ask the box owner to approve a name pattern that allows it, then retry.`);
    throw refusal('destination-name-unsafe', `The folder ${target} on ${box} does not match the approved name pattern.`);
  }
  const foldedTarget = folded(target);
  for (const dir of [root, join(root, 'roam')]) {
    try { const st = await lstat(dir); if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== process.getuid!() || (st.mode & 0o077) !== 0 || await realpath(dir) !== resolve(dir)) throw new Error(); }
    catch { throw policyMissing(); }
  }
  const recordFile = join(root, 'roam', 'move-folders', `${hash(`${box}\0${target}`)}.json`);
  return { target, parent, leaf, foldedTarget, recordFile, alternate, primary };
}

type Selection = Awaited<ReturnType<typeof folderSelection>>;
type LeafChoice = { kind: 'alternate' } | { kind: 'existing'; folder: FolderIdentity } | { kind: 'create'; old: RecordState | null };

// Both the preview and the locked claim make exactly the same leaf decision.
async function inspectSelectedFolder(input: FolderRequest, selection: Selection, handle: FileHandle, allowAlternate: boolean): Promise<LeafChoice> {
  const { root, box, request } = input;
  const { target, parent, leaf, recordFile, alternate } = selection;
  await recheckParent(parent, handle, box); await assertNoSimilar(handle, leaf, target, box);
  const descriptorPath = `/proc/self/fd/${handle.fd}/${leaf}`;
  const st = await leafStat(descriptorPath);
  const old = validateRecord(await readPrivateJson(recordFile), box, target);
  if (old && !sameStores(old.stores, request.stores) && (st || target !== selection.primary)) {
    if (allowAlternate) return { kind: 'alternate' };
    throw refusal('store-link-conflict', `The folder ${target} on ${box} is linked to different stores.`);
  }
  if (st) {
    if (!old && allowAlternate) return { kind: 'alternate' };
    if (!old || old.state !== 'proven' || !st.isDirectory() || st.isSymbolicLink() || String(st.dev) !== old.dev || String(st.ino) !== old.ino || String(st.dev) !== parent.dev) throw folderExists(target, box);
    const folder = await withPinnedLeaf(descriptorPath, st, target, box, async () => {
      await recheckParent(parent, handle, box);
      return { path: target, dev: old.dev!, ino: old.ino! };
    });
    return { kind: 'existing', folder };
  }
  if (!old && allowAlternate) {
    const alternateFile = join(root, 'roam', 'move-folders', `${hash(`${box}\0${alternate}`)}.json`);
    const saved = validateRecord(await readPrivateJson(alternateFile), box, alternate);
    if (saved?.moveId === request.moveId && saved.sessionId === request.sessionId) {
      if (!sameStores(saved.stores, request.stores)) throw refusal('store-link-conflict', `The folder ${alternate} on ${box} is linked to different stores.`);
      return { kind: 'alternate' };
    }
  }
  if (target !== selection.primary && old?.state === 'proven' && old.moveId === request.moveId) throw folderExists(target, box);
  return { kind: 'create', old };
}

/** Predict a claim without creating a folder, claim record, or lock. */
export async function previewMoveFolder(input: FolderRequest): Promise<string> {
  let selection = await folderSelection(input);
  for (;;) {
    const { handle, handles } = await pinnedParent(selection.parent, input.box);
    let choice: LeafChoice;
    try {
      assertMovePolicy(input.policy, 0n, selection.parent.path);
      choice = await inspectSelectedFolder(input, selection, handle, selection.target !== selection.alternate);
    } finally { await Promise.all(handles.reverse().map(h => h.close())); }
    if (choice.kind !== 'alternate') return selection.target;
    selection = await folderSelection(input, selection.alternate);
  }
}

export async function claimMoveFolder(input: FolderRequest & { checkApproval?: () => void }): Promise<FolderIdentity> {
  const primary = await folderSelection(input);
  const claimed = await claimSelectedFolder(input, primary, primary.target !== primary.alternate);
  if (claimed) return claimed;
  const alternate = await folderSelection(input, primary.alternate);
  const fallback = await claimSelectedFolder(input, alternate, false);
  if (!fallback) throw folderExists(alternate.target, input.box);
  return fallback;
}
async function claimSelectedFolder(input: FolderRequest & { checkApproval?: () => void }, selection: Selection, allowAlternate: boolean): Promise<FolderIdentity | null> {
  const { root, box, request, policy, checkApproval } = input;
  const { target, parent, leaf, foldedTarget, recordFile } = selection;
  return withProcessLock(join(root, 'roam', 'move-folder-locks'), `${box}\0${foldedTarget}`, async () => {
    const { handle, handles } = await pinnedParent(parent, box);
    try {
      return await withPolicyWrite(policy, 0n, parent.path, async () => {
        checkApproval?.();
        const choice = await inspectSelectedFolder(input, selection, handle, allowAlternate);
        if (choice.kind === 'alternate') return null;
        if (choice.kind === 'existing') return choice.folder;
        const { old } = choice;
        const descriptorPath = `/proc/self/fd/${handle.fd}/${leaf}`;
        const retired = old?.retired ?? [];
        if (old?.state === 'proven') retired.push({ ...old, state: 'retired', retired: [] });
        const record: RecordState = { version: 1, box, path: target, moveId: request.moveId, sessionId: request.sessionId, stores: request.stores, createdAt: new Date().toISOString(), state: 'reserved', retired };
        await writePrivateJson(recordFile, record);
        checkApproval?.();
        await recheckParent(parent, handle, box); await assertNoSimilar(handle, leaf, target, box);
        checkApproval?.();
        try { await mkdir(descriptorPath, { mode: 0o700 }); }
        catch (error) {
          const systemCode = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : undefined;
          if (systemCode === 'EEXIST') throw folderExists(target, box);
          const detail = systemCode ? ` (${systemCode})` : '';
          throw refusal('destination-folder-create-failed', `Roam could not create the folder ${target} on ${box}${detail}.`, systemCode);
        }
        const recheckCreatedParent = async () => {
          try { await recheckParent(parent, handle, box); }
          catch (error) {
            if (!(error instanceof MoveRefusal) || error.code !== 'destination-parent-missing') throw error;
            throw refusal('destination-parent-missing', `The parent folder ${parent.path} could not be verified after creating ${target}. An empty folder may remain under the moved parent.`);
          }
        };
        await recheckCreatedParent();
        const created = await leafStat(descriptorPath);
        // An identical empty 0700 replacement by a same-account process is
        // outside this guarantee: it already controls the account's files.
        if (!created || !created.isDirectory() || created.isSymbolicLink() || String(created.dev) !== parent.dev || typeof process.getuid !== 'function' || created.uid !== BigInt(process.getuid()) || (created.mode & 0o7777n) !== 0o700n || created.ino === 0n) throw folderExists(target, box);
        let entries: Buffer[];
        try { entries = await readdir(descriptorPath, { encoding: 'buffer' }); }
        catch { throw folderExists(target, box); }
        if (entries.length !== 0) throw folderExists(target, box);
        const result = { path: target, dev: String(created.dev), ino: String(created.ino) };
        return await withPinnedLeaf(descriptorPath, created, target, box, async () => {
          const lookalike = await assertNoSimilar(handle, leaf, target, box).catch((error: unknown) => ({ error }));
          await recheckCreatedParent();
          const named = await leafStat(descriptorPath);
          const stillCreated = named?.isDirectory() && named.dev === created.dev && named.ino === created.ino;
          if (lookalike) {
            // The pin prevents inode reuse. rmdir leaves non-empty folders alone.
            if (stillCreated) await rmdir(descriptorPath).catch(() => {});
            throw lookalike.error;
          }
          if (!stillCreated) throw folderExists(target, box);
          await writePrivateJson(recordFile, { ...record, state: 'proven', dev: result.dev, ino: result.ino });
          return result;
        });
      });
    } finally { await Promise.all(handles.reverse().map(h => h.close())); }
  }, { reclaimReusedOwner: true });
}
/** Effects may re-prove a claim, but must never create or adopt a new leaf. */
export async function withProvedMoveFolder<T>(input: FolderRequest, folder: FolderIdentity, bytes: bigint,
  checkApproval: () => void, run: () => Promise<T>, timeoutMs?: number): Promise<T> {
  const { root, box, request, policy } = input;
  const { target, parent, leaf, foldedTarget, recordFile } = await folderSelection(input, folder.path);
  return withProcessLock(join(root, 'roam', 'move-folder-locks'), `${box}\0${foldedTarget}`, async () => {
    const { handle, handles } = await pinnedParent(parent, box);
    try {
      return await withPolicyWrite(policy, bytes, root, async () => {
        checkApproval();
        await recheckParent(parent, handle, box);
        await assertNoSimilar(handle, leaf, target, box);
        const descriptorPath = `/proc/self/fd/${handle.fd}/${leaf}`;
        const st = await leafStat(descriptorPath);
        const saved = validateRecord(await readPrivateJson(recordFile), box, target);
        if (!st?.isDirectory() || !saved || saved.state !== 'proven' || !sameStores(saved.stores, request.stores) ||
            String(st.dev) !== saved.dev || String(st.ino) !== saved.ino || saved.dev !== folder.dev || saved.ino !== folder.ino)
          throw folderExists(target, box);
        return withPinnedLeaf(descriptorPath, st, target, box, () => {
          checkApproval();
          return run();
        });
      });
    } finally { await Promise.all(handles.reverse().map(h => h.close())); }
  }, { reclaimReusedOwner: true, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
}

export function verifyNativeReturn(origin: NativeOrigin): FolderIdentity {
  const folder = origin.folder;
  try {
    const st = lstatSync(folder.path, { bigint: true });
    if (!isAbsolute(folder.path) || resolve(folder.path) !== folder.path || realpathSync(folder.path) !== folder.path || !st.isDirectory() || st.isSymbolicLink() || !matchesSavedInodeAtSamePath(folder, st) || st.ino === 0n) throw new Error('changed folder');
    return { ...folder };
  } catch { throw refusal('return-folder-missing', `The original folder ${folder.path} on ${origin.machineId} is missing or no longer matches.`); }
}
