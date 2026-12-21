import type {Digest} from './fleet-record';
import type {Site,Session} from './deploy-wire';
export const trialVerbs=['refresh','revoke','roster','settle','dispatch','attest','deliver'] as const;
export type TrialVerb=typeof trialVerbs[number];
export type TrialRequest={run:string;action:Digest;slot:'act';verb:TrialVerb;inputsSha256:Digest};
export type TrialHead={seq:number;prev:Digest|null;digest:Digest};
type TrialPin=import('./fleet-migration').Pin;
type TrialRef=TrialPin['ref'];
export type TrialInputs={
  deliver:{head:TrialHead;approved:string;log:string};
  refresh:{head:Digest} & ({kind:'permit';pin:TrialPin}|{kind:'cold';action:Digest;nonce:string}|{kind:'readiness';nonce:string}|{kind:'backup';source:TrialPin;nonce:string});
  revoke:{head:Digest;unchanged?:Digest};
  roster:{head:Digest};
  settle:{head:Digest;root:Digest};
  dispatch:{head:Digest;root:Digest;operation:import('./deploy-ledger-restore').RestoreOperation};
  attest:{head:Digest;root:Digest;receipt:TrialRef;data:string};
};
export type TrialOutputs={
  deliver:{head:Digest};
  refresh:{kind:'permit'|'readiness'|'backup';pin:TrialPin}|{kind:'cold';pin:TrialPin;observation:TrialRef;expiresAt:number};
  revoke:{revoked:true};
  roster:{sessions:readonly Session[]};
  settle:{pending:number;syncRevoked:boolean;launchesRevoked:boolean};
  dispatch:TrialPin;
  attest:{kind:'proof';role:'restored';pin:TrialPin;observation:TrialRef;expiresAt:number};
};
export type TrialHandlers={ [V in TrialVerb]:(site:Site,q:TrialRequest,input:TrialInputs[V])=>Promise<TrialOutputs[V]> };
