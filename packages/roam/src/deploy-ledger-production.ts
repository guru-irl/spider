import { productionApplyStopPolicy, productionTrialPolicy, type TrialPolicyIO } from './deploy-ledger-policy';
import { productionTrialRestore, type TrialRestoreIO } from './deploy-ledger-restore';
import { readMigrationRoster, trialWriterIO, type WriterEnrollment } from './deploy-ledger-site-evidence';
import type { MigrationState } from './fleet-migration';
import type { MigrationPorts } from './fleet-migration';
import type { DriverEffects } from './fleet-driver-journal';
import type { Site } from './deploy-wire';
import { bindApplyStopPolicy, bindTrialPolicy, bindTrialRestore } from './deploy-ledger-journal-bindings';
import { bindLedgerWriterExclusion, type SettlementBinding } from './deploy-ledger-prepare';

/** Install both locked checks together. Physical requests still travel on the enrolled site route. */
export function productionJournalBindings(base:Omit<MigrationPorts,'beforeIntent'>,policy:TrialPolicyIO,restore:TrialRestoreIO):{
  ports:MigrationPorts;restore:DriverEffects['restore'];
} {
  if (!policy || !restore) throw Error('trial-bindings-unavailable');
  return {ports:bindTrialPolicy(base,productionTrialPolicy(policy)),restore:bindTrialRestore(productionTrialRestore(restore))};
}

export function productionApplyStopBindings(base:MigrationPorts,policy:TrialPolicyIO,restore:TrialRestoreIO):{
  ports:MigrationPorts;restore:DriverEffects['restore'];
} {
  if (!policy || !restore) throw Error('apply-stop-bindings-unavailable');
  return {ports:bindApplyStopPolicy(base,productionApplyStopPolicy(policy)),restore:bindTrialRestore(productionTrialRestore(restore))};
}

export function productionWriterExclusion(current:(site:Site)=>Promise<MigrationState>,enrollment:WriterEnrollment,verb:"db:settle"|"catalog:retire"="db:settle"):SettlementBinding['exclusion'] {
  return async (site,inventory)=>{
    const state=await current(site), saved=readMigrationRoster(state,site);
    if (saved.stopped.length!==saved.roster.sessions.length || !saved.roster.sessions.every(s=>saved.stopped.includes(s.home.sessionId)) ||
        !state.children.some(c=>c.target===site.machine && c.verb===verb && !c.result)) throw Error('trial-settle-grant-missing');
    const exclusion=bindLedgerWriterExclusion({saved:async()=>saved.roster.sessions,io:async()=>trialWriterIO(state,site,enrollment,undefined,state.spec.cut.mode)});
    await exclusion(site,inventory);
    const after=await current(site);
    if (after.specSha256!==state.specSha256 || after.revision!==state.revision) throw Error('trial-journal-stale');
  };
}
