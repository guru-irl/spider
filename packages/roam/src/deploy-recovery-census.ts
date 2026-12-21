import { artifactPath, encodeReceipt, parseReceipt, type Session, type Site } from './deploy-wire';
import { privateBytes } from './fleet-observe';
import { requireApplyUnlatched, requireMigrationMode, type MigrationState, type Pin } from './fleet-migration';
import { readRestartCensus, type RestartPin } from './deploy-supervisor';

export function stoppedCensus(state:MigrationState,site:Site,row:Session):{ref:Pin['ref'];pin:RestartPin} {
  requireMigrationMode(state,state.spec.cut.mode);
  if(state.spec.cut.mode==='apply')requireApplyUnlatched(state);
  const matches=state.targets.find(t=>t.target===site.machine)?.history.filter(e=>e.intent.step==='stop' &&
    e.intent.session===row.home.sessionId && e.result?.kind==='success')??[];
  if(matches.length!==1)throw Error(`stop-receipt-missing:${row.home.sessionId}`);
  const entry=matches[0],bytes=privateBytes(artifactPath(site,state.spec.run,entry.intent.action,'act','receipt.json'),65536);
  const receipt=parseReceipt(bytes),result=entry.result;
  if(result?.kind!=='success' || !encodeReceipt(receipt).equals(bytes) || receipt.outcome!=='success' || receipt.run!==state.spec.run ||
      receipt.machine!==site.machine || receipt.action!==entry.intent.action || receipt.role!=='act' || receipt.nonce!==entry.nonce ||
      receipt.workerSha256!==state.spec.workers[site.machine] || receipt.boot!==row.boot || receipt.effectSha256!==result.digest)
    throw Error(`stop-receipt-mismatch:${row.home.sessionId}`);
  const candidates=receipt.artifacts.filter(a=>/^census-[0-9a-f]{16}\.json$/.test(a.name));
  if(candidates.length!==1)throw Error(`stop-census-missing:${row.home.sessionId}`);
  const ref={from:{run:state.spec.run,action:entry.intent.action,slot:'act'},artifact:candidates[0]};
  const pins=readRestartCensus(site,ref,[row],'migration');
  if(pins.length!==1 || pins[0].session!==row.home.sessionId)throw Error(`stop-census-mismatch:${row.home.sessionId}`);
  return {ref,pin:pins[0]};
}
