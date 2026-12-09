// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { RUNTIME_LOCATION_CHECK } from '../remote/runtime-location.js';
import type { HcClient, HcEventStream, TerminalAddress, TerminalSummary } from '../contracts.js';

/** Other calls keep their original client semantics; the location probe has a fixed safe reply. */
export function withRuntimeLocationProbe<T extends HcClient>(hc: T, _options: { runtimeRoot?: boolean } = {}): T {
  const probes = new Map<TerminalAddress, TerminalSummary>();
  let sequence = 0;
  return { ...hc,
    run: async request => {
      if (request.argv[1] !== '-e' || request.argv[2] !== RUNTIME_LOCATION_CHECK) return hc.run(request);
      const on = request.on;
      const machine = on ? (await hc.machines()).find(row => String(row.id) === on || [row.name, ...row.aliases].some(name => name.toLowerCase() === on.toLowerCase())) : { id: (await hc.identity()).coreId };
      if (!machine) throw new Error('Fake location probe has no destination');
      const address = `${request.on ? request.on + '/' : ''}fixture-location-${++sequence}` as TerminalAddress;
      probes.set(address, { address, parent: null, labels: request.labels, state: 'finished', status: null, exitCode: 0, reason: 'exited', signal: null, finishedAt: 0 });
      return { address, coreId: machine.id };
    },
    get: async (address, options) => probes.get(address) ?? hc.get(address, options),
    read: async (address, options) => probes.has(address) ? JSON.stringify({ ok: true }) : hc.read(address, options),
    kill: async (address, options) => { if (!probes.has(address)) await hc.kill(address, options); },
    rm: async (address, options) => { if (!probes.delete(address)) await hc.rm(address, options); },
    events: () => {
      let real: HcEventStream | undefined;
      const stream = () => real ??= hc.events();
      return {
        get ready() { return real?.ready ?? Promise.resolve(); },
        lookup: async address => probes.get(address) ?? await stream().lookup(address),
        subscribe: listener => stream().subscribe(listener),
        dispose: async () => { await real?.dispose(); },
      };
    },
  } as T;
}
