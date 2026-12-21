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
