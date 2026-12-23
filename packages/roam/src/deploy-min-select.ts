import { openDbReadOnly } from '@spider/db-core';
import { deployInventory, readableTodo } from '@spider/db-core/roam/upgrade-deploy';
import { evidenceDigest, routeRepoRows, selectedRows, validOriginalUuid, type Owner, type ReadDeparture } from '@spider/db-core/roam/upgrade-evidence';
import type { CheckedFile, Disposition, HomeCut, HomeProof, Origin, Sha } from '@spider/db-core/roam/upgrade-contracts';
import type { LegacyInventory } from '@spider/db-core/roam/upgrade-input';
import { backupSha } from './ledger-upgrade';
import { verifiedOrigin, type FileFact, type Part } from './deploy-min-facts';

type Row = Record<string, unknown>;
function disposition(instance: string, row: Row, kind: Disposition['kind']): Disposition {
  return { instance, id: String(row.id), digest: evidenceDigest(row), kind,
    reason: kind === 'unresolved' ? 'Legacy original retained pending verified ownership' : 'Checked local original' };
}

function ownersFor(parts: Part[], file: FileFact): Owner[] {
  const parents = new Map<string, string | null>();
  for (const { id, origin_machine, parent_session_id } of file.sessions) {
    const source = parts.find(p => p.machine === origin_machine);
    if (!source || !file.stream && origin_machine !== file.inventory.machine) continue;
    const child = Object.hasOwn(source.children, id) ? source.children[id] : undefined;
    if (child === null || child && parent_session_id && parent_session_id !== child) continue;
    parents.set(id, child ?? parent_session_id);
  }
  const owners: Owner[] = [];
  for (const [session, parent] of parents) {
    const seen = new Set<string>();
    let root = session;
    while (parents.get(root) && !seen.has(root)) { seen.add(root); root = parents.get(root)!; }
    if (parents.get(root) !== null) continue;
    owners.push({ machine: file.inventory.machine, project: file.inventory.storeKey ?? file.project!, instance: file.file.instance,
      root, session, ...(parent ? { parent } : {}) });
  }
  return owners;
}

function subset(file: LegacyInventory, sessions: Set<string>): LegacyInventory {
  const table = file.tables.todos;
  if (!table) return file;
  const todos = { ...table, rows: table.rows.filter(r => readableTodo(r) && validOriginalUuid(r.uuid) && sessions.has(String(r.session_id))) };
  return { ...file, tables: { ...file.tables, todos } };
}

function repoInputs(local: Part, file: FileFact, sessions: Set<string>): LegacyInventory[] {
  const result: LegacyInventory[] = [];
  for (const repo of local.files) {
    if (!repo.repoSessions.some(id => sessions.has(id)) || !!repo.stream !== !!file.stream) continue;
    const db = openDbReadOnly(repo.file.path)!;
    try {
      const inventory = deployInventory(db, 'repo', repo.project, repo.file, repo.stream?.cut ?? null, backupSha);
      result.push(subset(inventory, sessions));
    } finally { db.close(); }
  }
  return result;
}

export function selectWork(parts: Part[], local: Part, file: FileFact, inventory: LegacyInventory, departure: ReadDeparture):
  Pick<CheckedFile, 'roots' | 'dispositions' | 'childRoots'> {
  const project = inventory.storeKey ?? file.project!, instance = file.file.instance;
  const origins = new Map<string, Origin>();
  for (const member of file.members) {
    const root = member.session_id;
    try {
      const origin = verifiedOrigin(parts, project, root, departure);
      if (origin) origins.set(root, origin);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      console.warn(`Holding legacy todos for an unproved home: ${error.message}`);
    }
  }
  const owners = ownersFor(parts, file).filter(owner => !file.stream || origins.has(owner.root));
  const sessions = new Set(owners.map(owner => owner.session));
  // A repo row cannot select two worktrees merely because both have its session.
  const unique = new Set(sessions);
  for (const other of local.files) if (other !== file) for (const session of other.sessions) unique.delete(session.id);
  const files = [subset(inventory, sessions), ...repoInputs(local, file, unique)];
  const { groups, impacts } = routeRepoRows(files, owners);
  if (impacts.length) throw Error(`Invalid local original: ${impacts[0].reason}`);
  const roots: HomeCut[] = [];
  const selected = new Set<number>();
  for (const root of new Set(owners.map(o => o.root))) {
    const group = groups.find(g => g.root === root);
    const origin = origins.get(root);
    if (origin && origin.home.machine !== local.machine) {
      roots.push({ kind: 'waiting', ...origin });
      continue;
    }
    const rows = selectedRows(group);
    for (const row of rows) if (row.instance === instance) selected.add(row.id);
    if (origin) {
      // Only exact repo replicas can share a committed source mapping.
      for (const row of [...rows]) {
        if (row.instance === instance) continue;
        const repo = local.files.find(f => f.file.instance === row.instance)!;
        for (const peer of parts) if (peer !== local) for (const copy of peer.files) {
          if (copy.inventory.storeKey !== repo.inventory.storeKey || copy.repoRows !== repo.repoRows) continue;
          const { digest: _, ...fields } = { ...row, instance: copy.file.instance };
          rows.push({ ...fields, digest: evidenceDigest(fields) });
        }
      }
      roots.push({ kind: 'home', ...origin, rows });
    } else roots.push({ kind: 'native', project, root, input: evidenceDigest(group?.sources ?? []), rows });
  }
  const dispositions = (inventory.tables.todos?.rows ?? []).map(row => disposition(instance, row,
    row.done === 1 && validOriginalUuid(row.uuid) ? 'done' : selected.has(Number(row.id)) ? 'convert' : 'unresolved'));
  const childRoots = owners.filter(o => o.session !== o.root).map(({ session, root }) => ({ session, root }));
  return { roots, dispositions, childRoots };
}

export function selectRepo(file: FileFact, inventory: LegacyInventory, manifest: Sha, proofs: HomeProof[]):
  Pick<CheckedFile, 'dispositions' | 'homes'> {
  const { instance } = file.file;
  const homes = proofs.filter(home => home.root.mapping.some(row => row.instance === instance));
  const mapped = new Set<number>();
  for (const home of homes) {
    if (home.manifest !== manifest || (home.kind === 'roaming' ? home.readback !== evidenceDigest({ manifest, pin: home.pin, root: home.root }) :
        home.readback !== home.root.rows)) throw Error('Unverified repo home');
    for (const row of home.root.mapping) if (row.instance === instance) mapped.add(row.id);
  }
  const dispositions = (inventory.tables.todos?.rows ?? []).map(row => disposition(instance, row,
    row.done === 1 && validOriginalUuid(row.uuid) ? 'done' : mapped.has(Number(row.id)) ? 'convert' : 'unresolved'));
  return { homes, dispositions };
}
