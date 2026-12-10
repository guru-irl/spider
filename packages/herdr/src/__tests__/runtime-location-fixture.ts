// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { dirname, join } from 'node:path';
import { RUNTIME_LOCATION_CHECK } from '../remote/runtime-location.js';
import { HERDR_KINDS, HERDR_LABELS, type HcClient, type HcEventStream, type TerminalAddress, type TerminalSummary } from '../contracts.js';

/** Other calls keep their original client semantics; opted-in probes have fixed safe replies. */
export function withRuntimeLocationProbe<T extends HcClient>(hc: T, options: { runtimeRoot?: boolean; identity?: () => string } = {}): T {
  const probes = new Map<TerminalAddress, { terminal: TerminalSummary; output: string }>();
  let sequence = 0;
  return { ...hc,
    run: async request => {
      const location = request.argv[1] === '-e' && request.argv[2] === RUNTIME_LOCATION_CHECK;
      const runtimeRoot = options.runtimeRoot && request.labels[HERDR_LABELS.kind] === HERDR_KINDS.setupProbe && request.argv.length === 4 &&
        /\/spider-remote-runtime-[a-f0-9]{16}\.mjs$/.test(request.argv[1]) && (request.argv[2] === '--install' || request.argv[2] === '--probe');
      if (!location && !runtimeRoot) return hc.run(request);
      const on = request.on;
      const machine = on ? (await hc.machines()).find(row => String(row.id) === on || [row.name, ...row.aliases].some(name => name.toLowerCase() === on.toLowerCase())) : { id: (await hc.identity()).coreId };
      if (!machine) throw new Error('Fake location probe has no destination');
      const address = `${request.on ? request.on + '/' : ''}fixture-location-${++sequence}` as TerminalAddress;
      const terminal: TerminalSummary = { address, parent: null, labels: request.labels, state: 'finished', status: null, exitCode: 0, reason: 'exited', signal: null, finishedAt: 0 };
      if (location && request.argv[5] === 'publish' && on) {
        const file = request.argv[3], stage = join(dirname(file), '.runtime-stage-' + request.argv[6], 'artifact');
        await hc.fileWrite(on, file, await hc.fileRead(on, stage));
      }
      const output = location ? JSON.stringify({ ok: true, identity: options.identity?.() }) : JSON.stringify({ directory: request.argv[3], uid: 1000, mode: 0o700, nodeVersion: 'v22.19.0', nodePath: '/usr/bin/node' });
      probes.set(address, { terminal, output });
      return { address, coreId: machine.id };
    },
    get: async (address, options) => probes.get(address)?.terminal ?? hc.get(address, options),
    read: async (address, options) => probes.get(address)?.output ?? hc.read(address, options),
    kill: async (address, options) => { if (!probes.has(address)) await hc.kill(address, options); },
    rm: async (address, options) => { if (!probes.delete(address)) await hc.rm(address, options); },
    events: () => {
      let real: HcEventStream | undefined;
      const stream = () => real ??= hc.events();
      return {
        get ready() { return real?.ready ?? Promise.resolve(); },
        lookup: async address => probes.get(address)?.terminal ?? await stream().lookup(address),
        subscribe: listener => stream().subscribe(listener),
        dispose: async () => { await real?.dispose(); },
      };
    },
  } as T;
}
