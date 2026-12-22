import { isSessionId } from './session-id';
import { createHash } from 'node:crypto';
import { registryId } from './deploy-inhibit-compatible';
import { managers, type Managed } from './deploy-inhibit-managers';
import { relevantManager } from './deploy-manager-relevance';
import type { CoreEpoch, PinnedCoreRoute, RestarterInventory, RestarterRecord } from './deploy-inhibit';
import { canonicalJson, type Site } from './deploy-wire';
import type { ManagerCommandPorts } from './maintenance-jobs';

import {restarterChannels as channels} from './deploy-ledger-policy';
type Channel = typeof channels[number];
type Pin = { channel: Channel; label: string; definition: string };
type Expected = Pin & ({ owned: true } | { unrelated: string });
type Holder = { address: string; createdAt: number; pid: number; birth: string };
type Switch = { channel: 'timer'; target: string; enabled: boolean } | { channel: 'router' | 'watchdog' | 'shell' | 'resume' | 'side'; enabled: boolean };
type Pane = { channel: 'keep'; session: string; enabled: boolean; original: Holder; holder: Holder | null; finished: boolean; authorized: boolean };
export type LedgerTrigger = Pin & (
  | { unrelated: string }
  | { channel:'login'|'retry';linked:'service' }
  | { channel:'shell'|'recovery';linked:'core-and-keep' }
  | ({ queued: boolean; active: boolean; persistent: boolean } & (
      | Switch | Pane | { channel: 'login' | 'retry' | 'target' | 'recovery' | 'cron'; enabled: boolean }
    ))
);
export type LedgerObservation = {
  machine: string; run: string; boot: string; core: PinnedCoreRoute; epoch: CoreEpoch; owner: RestarterInventory['owner'];
  coverage: Readonly<Record<Channel, boolean>>; expected: readonly Expected[]; triggers: readonly LedgerTrigger[];
  service: { priorDefinition?:string; original: { pid: number; birth: string } | null; definition: string; pid: number | null; birth: string | null; authorized: boolean };
};
// The adapter binds the approved inventory independently of discovery. Each write must
// compare the supplied observation under its native lock and sync before returning.
export interface LedgerSources {
  manager: ManagerCommandPorts;
  serviceBaseline: 'enabled'|'disabled';
  verifyStopped():Promise<void>;
  route: PinnedCoreRoute;
  observe(site: Site, run: string): Promise<LedgerObservation>;
  setKeep(frame: LedgerObservation, pane: Pane & Pin, enabled: boolean): Promise<void>;
  setTrigger(frame: LedgerObservation, trigger: Switch & Pin, enabled: boolean, active: boolean): Promise<void>;
}
export const ledgerSources: unique symbol = Symbol('ledger-restarters');
export function sources(site: Site & { [ledgerSources]?: LedgerSources }): LedgerSources {
  const value = site[ledgerSources];
  if (!value) throw Error('ledger-sources-missing');
  return value;
}
function requireProof(value: unknown): asserts value {
  if (!value) throw Error('ledger-restarter-unverified');
}
const digest = (value: string) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const id = (p: Pin) => `${p.channel}:${p.label}`;
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;

async function reconcile(backend: ReturnType<typeof managers>, frame: LedgerObservation, linux: boolean) {
  const managerChannels=['timer','target','router','watchdog','side'];
  const policy=new Set(frame.expected.filter(pin=>managerChannels.includes(pin.channel)).map(pin=>pin.label));
  const listed = await backend.inventory(frame.owner?.label ?? null,policy);
  const jobs = new Set<string>();
  for (const trigger of frame.triggers) {
    if (['timer', 'target', 'router', 'watchdog', 'side'].includes(trigger.channel)) {
      requireProof(!jobs.has(trigger.label));
      jobs.add(trigger.label);
    }
  }
  for(const label of listed.jobs) {
    if(relevantManager(linux?'linux':'darwin',label,policy) && !jobs.has(label)) throw Error(`manager-trigger-missing:${label}`);
  }
  const cron = frame.triggers.filter(t => t.channel === 'cron' && 'unrelated' in t).map(t => t.definition).sort();
  requireProof(canonicalJson(cron) === canonicalJson(listed.cron));
  for (const t of frame.triggers) {
    if ('unrelated' in t || 'linked' in t || (t.channel !== 'timer' && t.channel !== 'target')) continue;
    try {
      requireProof(linux && listed.jobs.includes(t.label));
      const timer = t.channel === 'timer';
      if (timer) {
        requireProof(t.label.endsWith('.timer') && frame.triggers.some(other =>
          other.channel === 'target' && !('unrelated' in other) && other.label === t.target));
      } else requireProof(t.label.endsWith('.service'));
      const unit = await backend.read(timer ? { kind: 'systemd-timer', id: t.label, drain: t.target } :
        { kind: 'systemd-service', id: t.label });
      requireProof(unit.sha === t.definition && unit.loaded && unit.active === t.active && (!unit.active || timer) &&
        (t.enabled ? unit.enabled === 'enabled' : unit.enabled==='disabled' || !timer && unit.enabled==='static'));
    } catch(error) {
      const timer=t.channel==='timer'?t:frame.triggers.find(row=>row.channel==='timer' && 'target' in row && row.target===t.label);
      if(timer)throw Error(`timer-drift:${timer.label}`);
      throw error;
    }
  }
}

async function managed(root:string, manager: ManagerCommandPorts, frame: LedgerObservation) {
  const backend = managers(manager, null, root), spec = backend.targets[0];
  await reconcile(backend, frame, manager.platform === 'linux');
  const job = await backend.read(spec);
  const s = frame.service;
  requireProof(digest(s.definition) && job.sha === s.definition && job.pid === s.pid &&
    (s.pid === null ? s.birth === null : positive(s.pid) && typeof s.birth === 'string' && s.birth.length > 0));
  if (manager.platform === 'linux') {
    requireProof(job.loaded && ['enabled','disabled'].includes(job.enabled) && !job.masked);
  } else {
    const reply = await manager.run(['/bin/launchctl','print-disabled',`gui/${manager.uid}`]);
    requireProof(reply.code===0 && !reply.stderr.length && reply.stdout.length<=512*1024);
    const lines=new TextDecoder('utf8',{fatal:true}).decode(reply.stdout).split('\n').map(line=>line.trim()).filter(Boolean);
    requireProof(lines.shift()==='disabled services = {' && lines.pop()==='}');
    const states=new Map<string,string>();
    for(const line of lines){
      const match=/^"([A-Za-z0-9][A-Za-z0-9_.@:-]{0,254})"\s*=>\s*(enabled|disabled)$/.exec(line);
      requireProof(match && !states.has(match[1]));states.set(match[1],match[2]);
    }
    requireProof(job.loaded===job.active);
    job.enabled=states.get(job.id)??'enabled';
  }
  return job;
}

// Each row represents one activation switch, not a process to be launched. Running
// services arm their retry switch; only A21 can return them to that state.
function record(label: string, key: string, definition: string, enabled: boolean, kind: RestarterRecord['kind'], session: string | null = null, active = false): RestarterRecord {
  return { id: key, label, definition, identity: createHash('sha256').update(definition).digest('hex'), kind,
    owned: true, session, enabled, loaded: false, active, masked: false, queued: false, recovery: enabled || active, pid: null, birth: null };
}

export async function observeRestarters(site: Site, run: string, route: PinnedCoreRoute, manager: ManagerCommandPorts,
  terminals?: Readonly<Record<string, string>>,transition?:'pause'|'restore'): Promise<{ inventory: RestarterInventory; frame: LedgerObservation; job: Managed }> {
  const source = sources(site);
  requireProof(source.manager === manager && canonicalJson(source.route) === canonicalJson(route) &&
    manager.platform === (site.role === 'hub' ? 'darwin' : 'linux'));
  requireProof(Number.isSafeInteger(manager.uid) && manager.uid >= 0);
  const frame = structuredClone(await source.observe(site, run));
  if(frame.core.coreId!==route.coreId)throw Error('herdr-core-restarted');
  requireProof(frame.epoch && positive(frame.epoch.pid) && frame.epoch.birth && Number.isFinite(frame.epoch.startedAt) && frame.epoch.startedAt>0);
  requireProof(frame.machine === site.machine && frame.run === run && canonicalJson(frame.core) === canonicalJson(route) &&
    channels.every(c => frame.coverage[c] === true) && frame.triggers.length <= 4096 && frame.expected.length === frame.triggers.length);
  requireProof(site.role === 'box' ? frame.owner === null : frame.owner?.label === `com.spider.deploy.${run}`);
  requireProof(frame.triggers.every(t => typeof t.label === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.@:-]{0,254}$/.test(t.label)));
  const job = await managed(site.root, manager, frame);
  const service = frame.service;
  const switchDefinition=service.priorDefinition??job.sha;
  requireProof(digest(switchDefinition) && (service.priorDefinition===undefined || manager.platform==='linux' && service.priorDefinition!==job.sha));
  const baseline=source.serviceBaseline;
  requireProof(baseline==='enabled' || baseline==='disabled');
  if(!transition)requireProof(job.enabled===(job.active?baseline:'disabled'));
  if(manager.platform==='darwin')requireProof((baseline==='enabled')===(service.original!==null));
  if (service.original !== null) requireProof(positive(service.original.pid) && service.original.birth);
  if (job.active) {
    requireProof(service.original && (terminals || transition==='restore' ? service.authorized === true :
      service.pid === service.original.pid && service.birth === service.original.birth));
  }
  const expected = new Map(frame.expected.map(pin => [id(pin), pin]));
  requireProof(expected.size === frame.expected.length);
  const entries: RestarterRecord[] = [], targets = new Set<string>(), panes = new Set<string>();
  const excluded: string[] = [], sessions = new Set<string>();
  for (const t of frame.triggers) {
    const pin = expected.get(id(t));
    requireProof(pin && channels.includes(t.channel) && digest(t.definition) && pin.definition === t.definition && expected.delete(id(t)));
    if ('unrelated' in t) {
      requireProof('unrelated' in pin && pin.unrelated === t.unrelated && digest(t.unrelated) && !('enabled' in t) && t.channel !== 'keep');
      excluded.push(canonicalJson(t));
      continue;
    }
    // One physical switch can cover multiple policy channels. Bind the links
    // to its definition rather than inventing independently disabled switches.
    if('linked' in t){
      requireProof('owned' in pin && pin.owned && (t.linked==='service'?t.label===job.id && t.definition===switchDefinition:
        t.channel==='shell' || frame.triggers.some(r=>r.channel==='keep' && r.label===t.label)));
      excluded.push(canonicalJson(t));continue;
    }
    requireProof('owned' in pin && pin.owned === true && t.queued === false && typeof t.active === 'boolean' &&
      (!t.active || t.channel === 'timer') && t.persistent === true && typeof t.enabled === 'boolean');
    if (t.channel === 'keep') {
      const target = terminals && Object.hasOwn(terminals, t.label) ? terminals[t.label] : t.label;
      requireProof(registryId(target) && registryId(t.label) && !targets.has(target) && isSessionId(t.session) && !sessions.has(t.session));
      sessions.add(t.session);
      targets.add(target); panes.add(t.label);
      const h = t.holder, original = t.original;
      requireProof(original.address === t.label && positive(original.createdAt) && positive(original.pid) && original.birth);
      if (terminals) requireProof(t.authorized === true);
      if (h && target === t.label && canonicalJson(h)!==canonicalJson(original)) throw Error('terminal-drift');
      if (h === null) requireProof(target === t.label && !t.enabled && t.finished === true);
      else requireProof(t.finished === false && h.address === target && positive(h.createdAt) && positive(h.pid) && typeof h.birth === 'string' && h.birth.length);
      entries.push(record(t.label, id(t), canonicalJson({ sha: t.definition, original }), t.enabled, 'terminal', t.session));
    } else {
      // Live dispatches, cron edits and service starts are never switch operations.
      if (['login', 'retry', 'target', 'recovery', 'cron'].includes(t.channel)) requireProof(!t.enabled);
      const definition=t.channel==='timer'?canonicalJson({sha:t.definition,target:t.target}):t.definition;
      entries.push(record(t.label, id(t), definition, t.enabled, t.channel === 'cron' ? 'cron' : 'timer', null, t.active));
    }
  }
  if (terminals) requireProof(Object.keys(terminals).every(key => panes.has(key)));
  const definition = canonicalJson({ baseline, original: service.original, sha: switchDefinition, path: job.path, excluded: createHash('sha256').update(canonicalJson(excluded.sort())).digest('hex') });
  // A10 orders by id. Close dormant triggers before stopping the service.
  entries.push(record(job.id, `z-service:${job.id}`, definition, job.active, 'service'));
  const inventory: RestarterInventory = { machine: frame.machine, boot: frame.boot, core: { id: route.coreId, socket: route.socket, epoch:frame.epoch }, owner: frame.owner, unknown: [], entries };
  // Manager queries may span a holder exit or a core restart.
  const again=await source.observe(site,run);
  if(again.core.coreId!==route.coreId || canonicalJson(again.epoch)!==canonicalJson(frame.epoch))throw Error('herdr-core-restarted');
  requireProof(canonicalJson(frame) === canonicalJson(again));
  return { inventory, frame, job };
}

export async function changeRestarter(source: LedgerSources, observation: Awaited<ReturnType<typeof observeRestarters>>, prior: RestarterRecord, restore: boolean): Promise<void> {
  const { frame } = observation;
  requireProof(prior.enabled || prior.kind === 'timer' && prior.active);
  requireProof(prior.kind!=='service'); // Service effects require the durable manager journal.
  const trigger = frame.triggers.find(t => id(t) === prior.id);
  requireProof(trigger && 'enabled' in trigger && (trigger.enabled !== (restore && prior.enabled) || trigger.active !== (restore && prior.active)));
  switch (trigger.channel) {
    case 'keep':
      requireProof(trigger.holder);
      return source.setKeep(frame, trigger, restore);
    case 'timer': case 'router': case 'watchdog': case 'shell': case 'resume': case 'side':
      return source.setTrigger(frame, trigger, restore && prior.enabled, restore && prior.active);
    default: throw Error('ledger-trigger-not-owned');
  }
}
