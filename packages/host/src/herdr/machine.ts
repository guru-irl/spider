// SPDX-License-Identifier: MIT
import type { HcCallOptions, HcClient, HerdrConfig, MachineName, MachineSummary } from '@spider/herdr';
import { HerdrError } from '@spider/herdr/client/parse';

type ConfiguredMachine = HerdrConfig['machines'][number];
const key = (name: string) => name.toLowerCase();

type DirectRoute = { kind: 'unique'; live: MachineSummary } | { kind: 'ambiguous' | 'unavailable' };
export async function resolveMachine(hc: Pick<HcClient, 'machines'>, configured: HerdrConfig['machines'], requested: string, options?: HcCallOptions): Promise<{ machine: ConfiguredMachine; on: MachineName; direct: DirectRoute }> {
  const inventory = await (options ? hc.machines(options) : hc.machines());
  const rows = configured.map(machine => {
    const exact = inventory.filter(item => key(item.name) === key(machine.name));
    const linked = exact.length ? exact : inventory.filter(item => [machine.name, ...machine.aliases].some(alias => [item.name, ...item.aliases].some(name => key(name) === key(alias))));
    const live: MachineSummary | undefined = linked.length === 1 ? linked[0] : undefined;
    const aliases = [...new Set([machine.name, ...machine.aliases, ...(live ? [live.name, ...live.aliases] : [])])];
    return { machine, live, aliases, ambiguous: linked.length > 1 };
  });
  const matches = rows.filter(row => row.aliases.some(alias => key(alias) === key(requested)));
  if (matches.length === 1 && !matches[0].ambiguous) {
    const { machine, live } = matches[0];
    // These checks only affect the direct route. Other callers still use the
    // configured machine and legacy name selected above.
    const direct: DirectRoute = !live ? { kind: 'unavailable' }
      : inventory.some(row => row !== live && [row.id, row.name, ...row.aliases].some(alias =>
        key(alias) === key(live.id) || key(row.id) !== key(live.id) && key(alias) === key(requested))) ? { kind: 'ambiguous' }
      : { kind: 'unique', live };
    return { machine, on: live?.name ?? machine.name, direct };
  }
  const listing = rows.map(row => `${row.machine.name}${row.aliases.length > 1 ? ` (aliases: ${row.aliases.filter(alias => key(alias) !== key(row.machine.name)).join(', ')})` : ''}`).join('; ') || 'none';
  const reason = matches.length > 1 || matches[0]?.ambiguous ? 'Destination is ambiguous' : 'Destination is not configured';
  throw new HerdrError(matches.length > 1 || matches[0]?.ambiguous ? 'machine-ambiguous' : 'machine-unconfigured', `${reason}: ${JSON.stringify(requested)}. Configured machines: ${listing}`);
}
