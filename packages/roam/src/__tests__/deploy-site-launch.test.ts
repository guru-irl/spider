import {recoveryBroker,recoveryGrant} from '../deploy-recovery-grants';
import type {RetainedSite} from '../deploy-site-record';
import {randomUUID} from 'node:crypto';
import {mkdirSync,mkdtempSync,realpathSync,rmSync,lstatSync} from 'node:fs';
import {join} from 'node:path';
import {expect,it,onTestFinished} from 'vitest';
import {actionId,artifactPath,canonicalJson,encodeRequest,type Request,type Site} from '../deploy-wire';
import {privateBytes} from '../fleet-observe';
import {reserveLaunch} from '../deploy-site-launch';
import {sha} from '../deploy-site-physical';

function fixture(){
  const root=mkdtempSync(join(realpathSync(process.env.SPIDER_GLOBAL_ROOT!), 'launch-'));
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const run=randomUUID(),site:Site={root,runDir:join(root,'roam/deploy/runs'),agentDir:root,machine:randomUUID(),role:'box'};
  mkdirSync(join(site.runDir,run),{recursive:true,mode:0o700});
  const spec=Buffer.from(canonicalJson({run})),inputs=Buffer.from(canonicalJson({run,step:'resume'}));
  const q:Request={version:1,role:'act',run,parent:run,target:site.machine,step:'resume',verb:'resume',ordinal:1,revision:2,nonce:randomUUID(),
    intentAt:Date.now(),specSha256:sha(spec),workerSha256:'a'.repeat(64),inputsSha256:sha(inputs),input:{name:'spec.json',bytes:spec.length,sha256:sha(spec)},
    action:actionId(run,site.machine,'resume',sha(spec),1)};
  return {site,q,spec,inputs};
}
it('creates an exclusive slot with the exact retained instruction and a durable writer identity',()=>{
  const {site,q,spec,inputs}=fixture();
  reserveLaunch(site,q,spec,inputs);
  const file=(slot:string,name:string)=>privateBytes(artifactPath(site,q.run,q.action,slot,name),16384);
  expect(file('in','spec.json')).toEqual(spec);
  expect(file('inputs','inputs.json')).toEqual(inputs);
  expect(file('act','request.json')).toEqual(encodeRequest(q));
  expect(JSON.parse(file('act','started.json').toString())).toMatchObject({pid:process.pid});
  expect(()=>reserveLaunch(site,q,spec,inputs)).toThrow('trial-launch-replayed');
});
it('does not reserve a launch for altered inputs',()=>{
  const {site,q,spec,inputs}=fixture();
  expect(()=>reserveLaunch(site,q,spec,Buffer.from('{}'))).toThrow('trial-launch-mismatch');
  expect(()=>reserveLaunch(site,q,spec,inputs)).not.toThrow();
});

it.each(['trial','apply'])('selects the broker check from the restored tree and the local resume start in %s',mode=>{
  const {site,q}=fixture(),machine=site.machine,run=q.run,treeSha256='b'.repeat(64);
  const install={packageDir:site.root,treeSha256,legacy:{nativeRoot:site.root,nativeSha256:'a'.repeat(64)}};
  const approved={run,cut:{mode,old:{[machine]:treeSha256}},workers:{[machine]:q.workerSha256}};
  const spec=Buffer.from(canonicalJson(approved));
  const root={intent:{step:'restore',target:machine,action:'d'.repeat(64)},intentAt:10,worker:q.workerSha256,nonce:q.nonce,ordinal:5,revision:7,result:null};
  const state={spec:approved,specSha256:sha(spec),roots:[root],revision:8,progress:{converted:false},firstApply:null,applyIntent:null};
  const record={site,run,approved,state,install,snapshot:{installed:structuredClone(install)},document(){throw Error('unexpected broker document');}} as unknown as RetainedSite;
  const {request}=recoveryGrant(record,record.state.roots[0],'resume');
  reserveLaunch(site,request,spec,Buffer.from('{}'));
  const after=lstatSync(artifactPath(site,run,request.action,'act','started.json')).ctimeMs;
  expect(recoveryBroker(record)).toEqual({legacyBroker:{treeSha256,packageDir:site.root,after}});
  Object.assign(state,{firstApply:{}});
  expect(()=>recoveryBroker(record)).toThrow('trial-launch-grant');
  Object.assign(state,{firstApply:null});
  delete (install as {legacy?:unknown}).legacy;
  expect(()=>recoveryBroker(record)).toThrow('trial-tree-mismatch');
});
