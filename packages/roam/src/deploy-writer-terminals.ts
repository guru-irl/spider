import { join } from 'node:path';
import { PRIVATE_LAUNCH_DIRECTORY } from '@spider/herdr/sessions/launch-path';
import type { PresenceRecord } from '@spider/herdr/sessions/presence';
import { createTerminalRegistry, hash, readPrivateJson, readRecordedLaunch, terminalIdentityKey,
  type TerminalAssociation } from '@spider/herdr/sessions/registry';
import { readInputs } from './deploy-action';
import { recoveryJournal } from './deploy-recovery-journal';
import { parseRestartInputs } from './deploy-supervisor';
import { artifactPath, canonicalJson, parseRequest, type Session, type Site } from './deploy-wire';
import { privateBytes } from './fleet-observe';

// Pin names and the registry association, never the launch environment.
export type TerminalPin = { session: string; key: string; activity: string; launch: string; epoch: number; mappingSha256: string };
type Identity = { pid: number; birth: string };
function check(ok: unknown): asserts ok { if (!ok) throw Error('trial-former-writers-unbound'); }

function paths(site: Site, pin: TerminalPin, pid: number) {
  check(/^[a-f0-9]{64}$/.test(pin.key) && /^[a-f0-9]{32}$/.test(pin.activity) && /^[a-f0-9]{32}$/.test(pin.launch));
  const root = join(site.root, 'herdr');
  return {
    mapping: join(root, 'terminals', `${pin.key}.json`),
    marker: join(root, 'resume-starts', pin.key, `live-${pin.activity}-${pid}`),
    launch: join(site.agentDir, ...PRIVATE_LAUNCH_DIRECTORY, `${pin.key}-${pin.launch}.json`),
  };
}

async function verifiedPin(site: Site, session: Session, identity: Identity, mapping: TerminalAssociation): Promise<TerminalPin> {
  const { owner, activityId, launchRecordId, coreStartedAt } = mapping, { terminal } = owner;
  check(activityId && launchRecordId && mapping.launchRecorded && mapping.environment.agentDirectory === site.agentDir &&
    owner.sessionId === session.home.sessionId && owner.sessionFile === session.file && owner.cwd === session.cwd &&
    terminal.coreId === session.core && String(terminal.terminalId) === String(terminal.address));
  const pin = { session: owner.sessionId, key: terminalIdentityKey(terminal), activity: activityId, launch: launchRecordId,
    epoch: coreStartedAt, mappingSha256: hash(canonicalJson(mapping)) };
  const files = paths(site, pin, identity.pid);
  const live = await readPrivateJson(files.marker) as {version?:number;pid?:number;startIdentity?:string} | null;
  check(live?.version === 1 && live.pid === identity.pid && live.startIdentity === identity.birth);
  const named = await createTerminalRegistry(join(site.root, 'herdr')).get(terminal);
  check(named && canonicalJson(named) === canonicalJson(mapping) && await readRecordedLaunch(named));
  return pin;
}

export async function captureTerminalPins(site: Site, sessions: readonly Session[], state: readonly string[]): Promise<TerminalPin[]> {
  const root = join(site.root, 'herdr');
  if (!state.some(path => path.startsWith(join(root, 'terminals') + '/'))) return [];
  const mappings = await createTerminalRegistry(root).list(), pins: TerminalPin[] = [];
  for (const row of sessions) {
    const matches = mappings.filter(m => m.owner.sessionId === row.home.sessionId && m.owner.terminal.terminalId === row.terminal);
    if (!matches.length || !matches[0].activityId || !matches[0].launchRecordId) continue;
    check(matches.length === 1 && row.home.owner);
    const pin = await verifiedPin(site, row, row.home.owner, matches[0]);
    const files = paths(site, pin, row.home.owner.pid);
    check(state.includes(files.marker) && state.includes(files.mapping));
    pins.push(pin);
  }
  return pins;
}

export type TerminalRestart = Identity & { action: string; run: string; inputsSha256: string; specSha256: string; generation: number; workerSha256: string };
/** Only the reply to this exact launch can explain another terminal address.
 * The old mapping can persist. Keep watching it and its process marker. */
export async function terminalReplacement(site: Site, row: Session, prior: TerminalPin, bound: TerminalRestart,
    mappings: readonly TerminalAssociation[], presence: readonly PresenceRecord[]): Promise<{ added: string[]; replaced: string[]; retained?: string }> {
  const { run, action } = bound;
  const q = parseRequest(privateBytes(artifactPath(site, run, action, 'act', 'request.json'), 65536));
  check(row.home.owner && q.run === run && q.parent === run && q.action === action && q.session === row.home.sessionId &&
    q.inputsSha256 === bound.inputsSha256 && q.workerSha256 === bound.workerSha256 && q.specSha256 === bound.specSha256 && q.target === site.machine);
  const inputs = readInputs(site, q, parseRestartInputs);
  check(inputs.generation === bound.generation && inputs.sessions.some(s => canonicalJson(s) === canonicalJson(row)));
  const replies = recoveryJournal(site, q, inputs).read(action);
  check(replies.length === 3);
  const address = replies[2].result.terminalId;
  const current = mappings.filter(m => m.owner.sessionId === prior.session && m.owner.terminal.address === address);
  check(current.length === 1);
  const [mapping] = current, { terminal } = mapping.owner;
  check(terminal.socket === inputs.core.socket && terminal.coreId === inputs.core.coreId && mapping.coreStartedAt === prior.epoch &&
    terminalIdentityKey({ ...terminal, terminalId: row.terminal as typeof terminal.terminalId }) === prior.key);
  const live = presence.filter(p => p.sessionId === prior.session);
  check(live.length === 1 && live[0].pid === bound.pid && live[0].startIdentity === bound.birth && live[0].kind === 'top-level' &&
    live[0].sessionFile === row.file && live[0].hcAddress === address);
  const next = await verifiedPin(site, row, bound, mapping);
  check(next.activity !== prior.activity && next.launch !== prior.launch);
  const old = paths(site, prior, row.home.owner.pid), fresh = paths(site, next, bound.pid);
  // Outside the enrolled Herdr tree the launch record is still authenticated
  // by readRecordedLaunch, but is not a member of the writer path set.
  const files = (paths: typeof old) => [paths.marker, ...(site.root === join(site.agentDir, 'spider') ? [paths.launch] : [])];
  if (prior.key === next.key) return { added: files(fresh), replaced: files(old) };
  const former = mappings.filter(m => terminalIdentityKey(m.owner.terminal) === prior.key);
  check(former.length === 1 && canonicalJson(await verifiedPin(site, row, row.home.owner, former[0])) === canonicalJson(prior));
  return { added: [fresh.mapping, ...files(fresh)], replaced: [], retained: prior.key };
}
