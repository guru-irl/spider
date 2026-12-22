import {createHash} from 'node:crypto';
import {canonicalJson,type Session} from './deploy-wire';
import type {TrialSuccessor} from './deploy-ledger-trial';
import {restarterChannels,type RestarterPolicy} from './deploy-ledger-policy';

/** Authorization comes from policy. Observation supplies identities, never grants. */
export function checkRestarters(expected:RestarterPolicy,observed:RestarterPolicy):void {
  for(const channel of restarterChannels){
    const rows=observed?.channels?.[channel],pins=expected?.channels?.[channel];
    if(!Array.isArray(rows) || !Array.isArray(pins) || rows.length!==pins.length)throw Error('snapshot-restarters');
    const byId=new Map(pins.map(pin=>[pin.id,pin]));
    for(const row of rows){
      const pin=byId.get(row.id);
      if(!pin || pin.owner!==row.owner || pin.definitionSha256!==row.definitionSha256 || !byId.delete(row.id))throw Error('snapshot-restarters');
    }
  }
}

function pin(row:Session,channel:'keep'|'recovery') {
  const {terminal:address,createdAt,home:{sessionId:session,owner}}=row;
  if(!owner || row.launcher!=='herdr-pane')throw Error('snapshot-restarters');
  const holder={address,session,createdAt,pid:owner.pid,birth:owner.birth};
  return createHash('sha256').update(canonicalJson(channel==='keep'?holder:{holder,keep:true})).digest('hex');
}

/** Rebind only the two holder-dependent grants. Do not infer actions from live observations. */
export function successorRestarters(policy:RestarterPolicy,rows:readonly TrialSuccessor[]):RestarterPolicy {
  const {channels}=structuredClone(policy);
  const prior=new Map(rows.map(row=>[row.saved.terminal,row]));
  if(prior.size!==rows.length || new Set(rows.map(row=>row.owner.terminal)).size!==rows.length ||
      channels.keep.length!==rows.length)throw Error('snapshot-restarters');
  for(const channel of ['keep','recovery'] as const){
    for(const grant of channels[channel]){
      const row=prior.get(grant.id);
      if(!row || grant.definitionSha256!==pin(row.saved,channel))throw Error('snapshot-restarters');
      grant.id=row.owner.terminal;
      grant.definitionSha256=pin(row.owner,channel);
    }
    channels[channel].sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
  }
  return {channels};
}
