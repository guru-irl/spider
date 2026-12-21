import {managerTransition} from './deploy-manager-transition';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { readAdmission, withDeployAdmission } from './deploy-admission';
import { ledgerTimer, namedRestarterHold, createRestarterControl, type InhibitionJournal as Ref, type PinnedCoreRoute, type RestarterCheck, type RestarterPorts, type RestarterRecord } from './deploy-inhibit';
import { changeRestarter, observeRestarters, sources } from './deploy-ledger-managers';
import { artifactPath, canonicalJson, type Site, type Stage } from './deploy-wire';
import type { ManagerCommandPorts } from './maintenance-jobs';

type At = Stage['manifest']['from'];
const held: RestarterCheck = { strictness: 'migration', ok: false, reason: 'restarter-unverified' };
function failure(error:unknown):RestarterCheck {
  return error instanceof Error && namedRestarterHold(error.message)?{strictness:'migration',ok:false,reason:error.message}:held;
}
function check(value: unknown): asserts value {
  if (!value) throw Error('restarter-unverified');
}

// A10 verifies the digest-bound references. Also require its exact per-switch intent
// before undo, and its completed readback before admitting any cold operation.
function requireFile(site: Site, from: At, name: string, value: unknown) {
  const path = artifactPath(site, from.run, from.action, from.slot, name);
  const bytes = Buffer.from(canonicalJson(value));
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    check(before.isFile() && before.size === BigInt(bytes.length) && before.nlink === 1n && before.uid === BigInt(process.getuid!()) && (before.mode & 0o7777n) === 0o600n);
    check(readFileSync(fd).equals(bytes));
    const after = lstatSync(artifactPath(site, from.run, from.action, from.slot, name), { bigint: true });
    check(before.ino === after.ino && before.dev === after.dev && before.ctimeNs === after.ctimeNs && before.mtimeNs === after.mtimeNs);
  } finally { closeSync(fd); }
  return { name, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
}

// A10 creates the generation journal lazily. Even an already cold site needs
// that binding for later checks. No changes are possible in this branch.
async function unchanged(site: Site, prior: Ref, at: At): Promise<Ref> {
  return withDeployAdmission(site.root, async () => {
    const fence = await readAdmission(site.root);
    check(fence.state === 'valid' && fence.mode === 'closed' && fence.run === at.run);
    const generation = fence.generation;
    requireFile(site, at, 'inhibit.json', { version: 1, run: at.run, generation, prior: prior.artifact.sha256 });
    const { name, sha256, bytes } = prior.artifact;
    const value = { version: 1, source: at, prior: { artifact: { name, sha256, bytes }, from: prior.from }, generation };
    const path = artifactPath(site, at.run, at.action, at.slot, 'journal.json');
    const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { writeFileSync(fd, canonicalJson(value)); fsyncSync(fd); } finally { closeSync(fd); }
    const dir = openSync(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(dir); } finally { closeSync(dir); }
    return { artifact: requireFile(site, at, 'journal.json', value), from: at };
  });
}

type Restore = { journal: Ref; terminals: Readonly<Record<string, string>> };
function strictPorts(site: Site, route: PinnedCoreRoute, manager: ManagerCommandPorts, restore?: Restore, pause?:{prior:Ref;at:At}): RestarterPorts {
  let last: Awaited<ReturnType<typeof observeRestarters>> | undefined;
  async function observe(run: string) {
    return observeRestarters(site, run, route, manager, restore?.terminals);
  }
  async function change(target: Site, row: RestarterRecord, undo: boolean) {
    check(site === target && last && undo === !!restore);
    const run = last.frame.run;
    const fresh = await observe(run);
    check(canonicalJson(last) === canonicalJson(fresh));
    const ordered = [...fresh.inventory.entries].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const index = ordered.findIndex(r => r.id === row.id);
    const before = ordered[index];
    // A10 checks this action's restore intent before resuming after enable.
    const enabled=undo && ledgerTimer(row) && row.enabled && row.active && before?.enabled;
    check(before && canonicalJson(before) === canonicalJson(undo ? { ...row, enabled, recovery:enabled, active: row.kind === 'timer' ? false : row.active } : row));
    const fence = await readAdmission(site.root);
    check(fence.state === 'valid' && fence.run === run && fence.mode === (undo ? 'normal' : 'closed'));
    if (restore) requireFile(site, restore.journal.from, `inhibit-${index}.json`, {
      version: 1, run, generation: fence.generation, id: row.id, definition: row.definition,
    });
    if(row.kind==='service'){
      check(!undo && pause && pause.at.run===run);
      await managerTransition(site,pause.prior,pause.at,fence.generation).inhibit();
    }else await changeRestarter(sources(site), fresh, row, undo);
    const after = await observe(run);
    // Reject collateral changes, including a second automatic switch being
    // cleared as a side effect. A10 then independently reads the inventory.
    before.enabled = undo && row.enabled;
    if (row.kind === 'timer') before.active = undo && row.active;
    before.recovery = before.enabled || (row.kind === 'timer' && before.active);
    if (row.kind !== 'service') {
      const trigger = fresh.frame.triggers.find(t => `${t.channel}:${t.label}` === row.id);
      check(trigger && 'enabled' in trigger);
      trigger.enabled = undo && row.enabled;
      if (trigger.channel === 'timer') trigger.active = undo && row.active;
      check(canonicalJson(after.frame) === canonicalJson(fresh.frame));
    }
    check(canonicalJson(after.inventory) === canonicalJson(fresh.inventory));
    last = after;
  }
  return {
    exactTimerState: true,
    async inventory(target, run) {
      check(site === target);
      last = await observe(run);
      return last.inventory;
    },
    inhibit: (target, row) => change(target, row, false),
    restore: (target, row) => change(target, row, true),
  };
}

export function ledgerRestarterPorts(site: Site, route: PinnedCoreRoute, manager: ManagerCommandPorts): RestarterPorts {
  return strictPorts(site, route, manager);
}

export async function inhibitLedger(site: Site, prior: Ref, route: PinnedCoreRoute, at: At): Promise<{ check: RestarterCheck; journal: Ref | null }> {
  try {
    const fence=await readAdmission(site.root),source=sources(site);
    check(fence.state==='valid' && fence.mode==='closed' && fence.run===at.run && canonicalJson(source.route)===canonicalJson(route));
    const transition=managerTransition(site,prior,at,fence.generation);
    if(transition.pending())return {check:{strictness:'migration',ok:true},journal:await transition.resume()};
    const control = createRestarterControl(strictPorts(site,route,source.manager,undefined,{prior,at}));
    const result = await control.inhibit(site, prior.artifact, prior.from, at, 'migration');
    const journal = result.journal ? { artifact: result.journal, from: at } : result.check.ok ? await unchanged(site, prior, at) : null;
    return { check: { ...result.check, strictness: 'migration' }, journal };
  } catch (error) { return { check: failure(error), journal: null }; }
}

export async function checkLedgerInhibition(site: Site, prior: Ref, journal: Ref, route: PinnedCoreRoute, at: At): Promise<RestarterCheck> {
  try {
    const fence = await readAdmission(site.root);
    check(fence.state === 'valid' && fence.run === at.run && fence.mode === 'closed');
    await managerTransition(site,prior,journal.from,fence.generation).checkCold();
    requireFile(site, journal.from, 'inhibit.json', { version: 1, run: at.run, generation: fence.generation, prior: prior.artifact.sha256 });
    const control = createRestarterControl(ledgerRestarterPorts(site, route, sources(site).manager));
    return await control.inhibited(site, prior.artifact, prior.from, journal, at, 'migration');
  } catch (error) { return failure(error); }
}

export async function undoLedgerInhibition(site: Site, prior: Ref, journal: Ref, verified: boolean, terminals: Readonly<Record<string, string>>, at: At): Promise<RestarterCheck> {
  try {
    const fence = await readAdmission(site.root);
    check(verified === true && fence.state === 'valid' && fence.run === at.run && fence.mode === 'normal');
    const { route, manager } = sources(site);
    const control = createRestarterControl(strictPorts(site, route, manager, { journal, terminals: { ...terminals } }));
    return await control.restoreExternal(site, prior.artifact, prior.from, journal, verified, at, 'migration');
  } catch (error) { return failure(error); }
}
