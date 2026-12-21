import {expect,test} from 'vitest';
import {createHash} from 'node:crypto';
import {validHelpers,verifySyncHelpers,selectSyncHelpers,type SyncHelpers} from '../deploy-sync-helpers';

const ids=Array.from({length:8},(_,i)=>`00000000-0000-4000-8000-00000000000${i}`);
const outside='00000000-0000-4000-8000-000000000009';
const hash=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const js=Buffer.from('neutral helper'),sha256=hash(js);
const mac={platform:'darwin',arch:'arm64',nodePath:'/opt/mac/node',nativeFrom:'policy'} as const;
const linux={platform:'linux',arch:'x64',nodePath:'/opt/linux/node',nativeFrom:'policy'} as const;
const pins:SyncHelpers=Object.fromEntries(ids.map((id,i)=>[id,{...(i?linux:mac),sha256}]));
const source={revision:'d'.repeat(40),treeSha256:'e'.repeat(64)};
const rows=[{...mac,machine:ids[0]},linux];
const document={v:2,source,js:{file:'v14-sync.mjs',sha256,size:js.length},helpers:rows};
const bytes=(value:unknown)=>Buffer.from(JSON.stringify(value));
const doc=bytes(document),manifestSha=hash(doc);
const inventory={path:'helpers/v14-helpers.json',sha256:manifestSha,size:doc.length};
const manifest=bytes({entries:[{path:'helpers/v14-sync.mjs',sha256,size:js.length},inventory]});
const read=(path:string)=>path===inventory.path?doc:js;

test('selects one policy-qualified neutral helper for eight machines and binds both file digests',()=>{
  expect(selectSyncHelpers(doc,pins,ids)).toEqual({helper:pins,helperManifestSha256:manifestSha});
  expect(verifySyncHelpers(pins,ids,manifest,hash(manifest),manifestSha,read)).toEqual(pins);
  const perSite=ids.map((machine,i)=>({...(i?linux:mac),machine}));
  expect(selectSyncHelpers(bytes({...document,helpers:perSite}),pins,ids).helper).toEqual(pins);
});
test('rejects ambiguous, unapproved or mismatched targets and legacy native sources',()=>{
  for(const helpers of [[rows[0]],[...rows,linux],[...rows,{...linux,machine:ids[2]}],[{...mac,machine:ids[1]},linux],
    [...rows,{...linux,machine:outside}],[mac,{...linux,nodePath:'/other/node'}],
    [mac,{...linux,nativeFrom:'archive'}],[mac,{...linux,nodeSha256:sha256}]]){
    expect(()=>selectSyncHelpers(bytes({...document,helpers}),pins,ids)).toThrow('sync-helper');
  }
  expect(()=>selectSyncHelpers(bytes({...document,v:1}),pins,ids)).toThrow('sync-helper');
  expect(()=>selectSyncHelpers(bytes({...document,js:{...document.js,file:'../v14-sync.mjs'}}),pins,ids)).toThrow('sync-helper');
});
test('refuses a missing machine, divergent JavaScript pins, changed release, manifest or helper',()=>{
  expect(validHelpers(pins,ids.slice(1))).toBe(false);
  expect(validHelpers({...pins,[ids[0]]:{...mac,sha256:'b'.repeat(64)}},ids)).toBe(false);
  expect(()=>verifySyncHelpers(pins,ids,manifest,sha256,manifestSha,read)).toThrow('sync-helper');
  for(const changed of [inventory.path,'helpers/v14-sync.mjs'])
    expect(()=>verifySyncHelpers(pins,ids,manifest,hash(manifest),manifestSha,path=>path===changed?Buffer.from('changed'):read(path))).toThrow('sync-helper');
});
