// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan

export interface MachineStatusPorts {
  runHc(ms: number): Promise<string>;
  sshConfig(target: string, ms: number): Promise<string>;
  listeners(ms: number): Promise<((host: string, port: number, family: 'inet' | 'inet6' | 'any') => boolean) | null>;
  localHerdrVersion(ms: number): Promise<string | null>;
  readRoamConfig(): Promise<unknown>;
  readRecordedReleases(): Promise<Record<string, { commit: string; builtAt: string }> | null>;
  macBuild(): Promise<{ sha: string } | null>;
  localName(): string;
  now(): number;
  deadline?: number;
  dispose?(): void;
}

export class SshUnavailableError extends Error {}

type Release = { id: string; label: string; newest: boolean | null };
type Machine = { name: string; state: 'connected' | 'unreachable' | 'unknown'; reason?: string; herdrVersion?: string; sinceMs?: number; tunnel: 'up' | 'down' | 'direct' | 'via' | 'unknown'; release: Release | null; local?: true };
type Peer = { alias: string; cli: string };
const hex64 = /^[a-f0-9]{64}$/i;
const commitHex = /^[a-f0-9]{7,40}$/i;
const obj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
const nameOk = (x: unknown): x is string => typeof x === 'string' && x.length > 0 && x.length <= 200 && !/[\x00-\x20\x7f]/.test(x) && !x.startsWith('-');
const safe = (x: string) => x.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').slice(0, 200);

/** A bounded wait also covers defective or hanging injected ports. */
async function bounded<T>(fn: () => Promise<T>, ms: number): Promise<T> {
  if (ms <= 0) throw new Error('deadline');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([Promise.resolve().then(fn), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('deadline')), ms); })]);
  } finally { if (timer !== undefined) clearTimeout(timer); }
}

export async function collectMachineStatus(ports: MachineStatusPorts): Promise<{ version: 1; machines: Machine[]; releases: (Release & { count: number })[]; errors: string[] }> {
  const deadline = Math.min(ports.now() + 4000, ports.deadline ?? Infinity);
  const remaining = (max: number) => Math.max(0, Math.min(max, deadline - ports.now()));
  const errors: string[] = [];
  const error = (text: string) => { if (errors.length < 64) errors.push(safe(text)); };
  let raw: unknown;
  try {
    const text = await bounded(() => ports.runHc(remaining(3000)), remaining(3000));
    raw = JSON.parse(text);
    if (!obj(raw) || !Array.isArray(raw.machines)) throw new Error('invalid reply');
  } catch (cause) { return { version: 1, machines: [], releases: [], errors: [cause instanceof Error && cause.message === 'Herdr core is not running' ? cause.message : 'Herdr machine list unavailable'] }; }
  const data = raw as { machines: unknown[] };
  const configPromise = bounded(() => ports.readRoamConfig(), remaining(4000)).catch(() => { error('Roaming configuration unavailable'); return null; });
  const recordedPromise = bounded(() => ports.readRecordedReleases(), remaining(4000)).catch(() => null);
  const listenersPromise = bounded(() => ports.listeners(remaining(1000)), remaining(1000)).catch(() => null);
  const localVersionPromise = bounded(() => ports.localHerdrVersion(remaining(1000)), remaining(1000)).catch(() => null);
  const buildPromise = bounded(() => ports.macBuild(), remaining(4000)).catch(() => null);
  const entries: { name: string; target: string; state: Machine['state']; why?: string; version?: string; since?: number; via: boolean }[] = [];
  const names = new Set<string>();
  for (const item of data.machines.slice(0, 64)) {
    if (obj(item) && item.temporary === true) continue;
    if (!obj(item) || !nameOk(item.name) || !(item.via === true ? typeof item.target === 'string' && item.target.length > 0 && item.target.length <= 200 : nameOk(item.target)) || typeof item.state !== 'string' || (item.via !== undefined && typeof item.via !== 'boolean') || names.has(item.name)) { error('Malformed Herdr machine entry'); continue; }
    names.add(item.name);
    entries.push({ name: item.name, target: item.target as string, state: item.state === 'connected' ? 'connected' : 'unreachable',
      ...(typeof item.why === 'string' && item.why ? { why: item.why } : item.state !== 'connected' ? { why: item.state } : {}), ...(typeof item.version === 'string' ? { version: safe(item.version) } : {}),
      ...(typeof item.since_ms === 'number' && Number.isFinite(item.since_ms) && item.since_ms >= 0 ? { since: item.since_ms } : {}), via: item.via === true });
  }
  if (data.machines.length > 63) error('Herdr machine list truncated');
  const tunnels = entries.map(async (entry): Promise<Machine['tunnel']> => {
    if (entry.via) return 'via';
    try {
      const config = await bounded(() => ports.sshConfig(entry.target, remaining(2000)), remaining(2000));
      const host = /^hostname\s+(\S+)\s*$/im.exec(config)?.[1]?.toLowerCase();
      const portText = /^port\s+(\d+)\s*$/im.exec(config)?.[1];
      if (!host) return 'unknown';
      if (!['localhost', '127.0.0.1', '::1'].includes(host)) return 'direct';
      const port = Number(portText);
      if (!portText || !Number.isInteger(port) || port < 1 || port > 65535) return 'unknown';
      const family = /^addressfamily\s+(\S+)\s*$/im.exec(config)?.[1]?.toLowerCase() ?? 'any';
      if (family !== 'any' && family !== 'inet' && family !== 'inet6') return 'unknown';
      const listening = await listenersPromise;
      if (listening !== null) return listening(host, port, family) ? 'up' : 'down';
      if (entry.state === 'connected') return 'up';
      const refusals = (entry.why ?? '').matchAll(/connect to host (\S+) port (\d+): Connection refused/g);
      return [...refusals].some(match => match[1]?.toLowerCase() === host && Number(match[2]) === port) ? 'down' : 'unknown';
    } catch (cause) {
      if (cause instanceof SshUnavailableError && !errors.includes('SSH executable unavailable')) error('SSH executable unavailable');
      return 'unknown';
    }
  });
  const [config, recorded, build, tunnelValues, localVersion] = await Promise.all([configPromise, recordedPromise, buildPromise, Promise.all(tunnels), localVersionPromise]);
  const peers: Peer[] = [];
  if (config !== null) {
    if (!obj(config) || !Array.isArray(config.peers)) error('Malformed roaming configuration');
    else {
      for (const peer of config.peers.slice(0, 64)) {
        if (!obj(peer) || !nameOk(peer.alias) || typeof peer.cli !== 'string' || peer.cli.length > 8192 || peers.some(p => p.alias === peer.alias)) { error('Malformed roaming peer entry'); continue; }
        peers.push({ alias: peer.alias, cli: peer.cli });
      }
      if (config.peers.length > 64) error('Roaming peer list truncated');
    }
  }
  const releaseDigest = (path: string) => /(?:^|\/)spider-releases\/([a-f0-9]{64})\//i.exec(path)?.[1]?.toLowerCase() ?? null;
  const releaseFor = (digest: string | null): Release | null => {
    if (!digest) return null;
    const commit = recorded?.[digest]?.commit;
    return { id: digest.slice(0, 7), label: typeof commit === 'string' && commitHex.test(commit) ? commit.slice(0, 9) : digest.slice(0, 7), newest: null };
  };
  const sha = build && typeof build.sha === 'string' && /^[a-f0-9]{7,40}$/i.test(build.sha) ? build.sha.toLowerCase() : null;
  const matches = sha ? Object.entries(recorded ?? {}).filter(([digest, record]) => hex64.test(digest) && typeof record.commit === 'string' && commitHex.test(record.commit) && (record.commit.toLowerCase().startsWith(sha) || sha.startsWith(record.commit.toLowerCase()))) : [];
  const linked = matches.length === 1 ? matches[0] : undefined;
  const localRelease: Release | null = sha ? linked ? releaseFor(linked[0].toLowerCase()) : { id: sha.slice(0, 7), label: sha.slice(0, 9), newest: null } : null;
  const running = new Map<Release, string>();
  if (localRelease && linked) running.set(localRelease, linked[0].toLowerCase());
  const peerRelease = (peer: Peer): Release | null => {
    const digest = releaseDigest(peer.cli), release = releaseFor(digest);
    if (release && digest) running.set(release, digest);
    return release;
  };
  const machines: Machine[] = [{ name: safe(ports.localName()), state: 'connected', tunnel: 'direct', release: localRelease, local: true, ...(typeof localVersion === 'string' && localVersion ? { herdrVersion: safe(localVersion) } : {}) }];
  for (const [index, entry] of entries.entries()) {
    if (machines.length >= 64) break;
    const peer = peers.find(p => p.alias === entry.name);
    machines.push({ name: entry.name, state: entry.state, ...(entry.why !== undefined ? { reason: safe(entry.why) } : {}),
      ...(entry.version !== undefined ? { herdrVersion: entry.version } : {}), ...(entry.since !== undefined ? { sinceMs: Math.max(0, ports.now() - entry.since) } : {}),
      tunnel: tunnelValues[index]!, release: peer ? peerRelease(peer) : null });
  }
  for (const peer of peers) {
    if (machines.length >= 64) break;
    if (!names.has(peer.alias)) machines.push({ name: peer.alias, state: 'unknown', reason: 'not added to Herdr', tunnel: 'unknown', release: peerRelease(peer) });
  }
  const times = [...running.values()].flatMap(digest => {
    const time = Date.parse(recorded?.[digest]?.builtAt ?? '');
    return Number.isFinite(time) ? [time] : [];
  });
  if (times.length) {
    const newest = Math.max(...times);
    for (const [release, digest] of running) release.newest = Date.parse(recorded?.[digest]?.builtAt ?? '') === newest;
  }
  const releases: (Release & { count: number })[] = [];
  for (const machine of machines.slice(1)) if (machine.release) {
    const existing = releases.find(r => r.id === machine.release!.id && r.label === machine.release!.label);
    if (existing) existing.count++; else releases.push({ ...machine.release, count: 1 });
  }
  // Counts remain peer counts, except a linked local-only release counts this machine.
  if (linked && localRelease && !releases.some(release => release.id === localRelease.id)) releases.push({ ...localRelease, count: 1 });
  return { version: 1, machines, releases, errors };
}
