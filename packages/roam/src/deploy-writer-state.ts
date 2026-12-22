import { hash } from '@spider/herdr/sessions/registry';
import { join } from 'node:path';
import type { MigrationState } from './fleet-migration';
import type { Session, Site } from './deploy-wire';

/** A pending stop must observe the exit before it can publish a receipt.
 * This permits only an absence check, never an inference of process death. */
export function stoppingOwner(state: MigrationState, machine: string, session: string): boolean {
  const history = state.targets.find(t => t.target === machine)?.history;
  return !!history?.some(e => e.intent.step === 'stop' && e.intent.target === machine && e.intent.session === session &&
    (e.result?.kind === 'success' || e === history.at(-1) && (!e.result || e.result.kind === 'observe')));
}

export function ownerFiles(site: Site, row: Session): string[] {
  const { sessionId, owner } = row.home, root = join(site.root, 'herdr');
  if (!owner || !row.file) return [];
  return [join(root, 'id-locks', `${hash(sessionId)}.json`), join(root, 'leases', `${hash(row.file)}.json`),
    join(root, 'processes', `${owner.pid}-${hash(owner.birth)}.json`), join(root, 'feed-writers', `${sessionId}.json`)];
}
