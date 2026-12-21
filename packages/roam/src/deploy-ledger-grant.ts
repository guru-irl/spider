import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { applyRestoreSettled, replayMigration, requireApplyUnlatched, trialView, type MigrationPorts, type MigrationSpec, type MigrationState } from './fleet-migration';
import type { FleetRun, FleetSpec } from './fleet-record';
import { canonicalJson, strictFleetJson, type Request } from './deploy-wire';

const active = new AsyncLocalStorage<MigrationState>();

/** The approved spec and verifier come from the run owner, never the job document. */
export function withMigrationRecord<T>(raw:unknown, approved:MigrationSpec, ports:MigrationPorts, work:(state:MigrationState)=>T):T {
  const state=replayMigration(raw,approved,ports);
  return active.run(state,()=>work(state));
}

export function withTrialRecord<T>(state:MigrationState, work:()=>T):T {
  trialView(state);
  return active.run(state,work);
}

export function withRestoreRecord<T>(state:MigrationState,work:()=>T):T {
  if (state.spec.cut.mode==='trial') trialView(state);
  else {
    requireApplyUnlatched(state);
    if (!applyRestoreSettled(state) || !state.events.some(e=>e.kind==='revoke-permits') ||
        !state.roots.some(r=>r.intent.step==='restore' && !r.result)) throw Error('restore-not-authorized');
  }
  return active.run(state,work);
}

export function parseActionSpec(bytes:Buffer,q:Pick<Request,'run'|'input'|'specSha256'>):FleetSpec {
  const spec = strictFleetJson(bytes) as FleetSpec;
  const record = active.getStore();
  if (spec?.version===2 && !record) return spec;
  if (spec?.version!==3 || !record || record.spec.run!==q.run || record.specSha256!==q.specSha256 ||
      q.input.name!=='spec.json' || q.input.bytes!==bytes.length || q.input.sha256!==q.specSha256 ||
      createHash('sha256').update(bytes).digest('hex')!==q.specSha256 || !bytes.equals(Buffer.from(canonicalJson(record.spec))))
    throw Error('invalid-input');
  return spec;
}

export function pendingChild(run:Pick<FleetRun,'spec'|'specSha256'|'revision'>,q:Request):MigrationState['children'][number] {
  const state=active.getStore();
  if (!state || run.spec.version!==3 || state.outcome!=='active' || state.revision!==run.revision ||
      state.specSha256!==run.specSha256 || canonicalJson(state.spec)!==canonicalJson(run.spec) || q.parent===q.run)
    throw Error('invalid-input');
  const matches=state.children.filter(c=>c.parent===q.parent && c.target===q.target && c.ordinal===q.ordinal);
  const c=matches[0];
  if (matches.length!==1 || !c || c.result || c.verb!==q.verb || c.step!==q.step || c.action!==q.action ||
      c.inputsSha256!==q.inputsSha256 || c.revision!==q.revision || c.intentAt!==q.intentAt || (q.role==='act'?c.nonce!==q.nonce:c.nonce===q.nonce) ||
      c.worker!==q.workerSha256 || q.session!==undefined) throw Error('invalid-input');
  return c;
}

export function requireChildIntent(q:Request):void {
  const state=active.getStore();
  if (!state || q.run!==state.spec.run || q.specSha256!==state.specSha256) throw Error('child-intent-missing');
  pendingChild(state,q);
}
