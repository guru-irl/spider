import {expect,test} from 'vitest';
import {createHash} from 'node:crypto';
import {validHelpers,verifySyncHelpers,syncHelperPath,selectSyncHelpers,type SyncHelpers} from '../deploy-sync-helpers';

const ids=Array.from({length:8},(_,i)=>`00000000-0000-4000-8000-00000000000${i}`);
const mac={platform:'darwin',arch:'arm64',nodePath:'/opt/mac/node',sha256:'a'.repeat(64)} as const;
const linux={platform:'linux',arch:'x64',nodePath:'/opt/linux/node',sha256:'b'.repeat(64)} as const;
const pins:SyncHelpers=Object.fromEntries(ids.map((id,i)=>[id,i?linux:mac]));
const entries=[mac,linux].flatMap(pin=>['','.closure/core.mjs'].map(suffix=>({path:syncHelperPath(pin)+suffix,sha256:pin.sha256,size:12})));
const source={revision:'d'.repeat(40),treeSha256:'e'.repeat(64)};
const rows=[mac,linux].map(pin=>({...pin,nodeSha256:'c'.repeat(64),file:syncHelperPath(pin),size:12}));
const doc=Buffer.from(JSON.stringify({v:1,source,helpers:rows}));
const manifestSha=createHash('sha256').update(doc).digest('hex');
const inventory={path:'v14-helpers.json',sha256:manifestSha,size:doc.length};
const manifest=Buffer.from(JSON.stringify({entries:[...entries,inventory]}));
const digest=createHash('sha256').update(manifest).digest('hex');

test('the eight sites share two release helpers, one per native Node tuple',()=>{
  expect(validHelpers(pins,ids)).toBe(true);
  expect(verifySyncHelpers(pins,ids,manifest,digest,manifestSha,()=>doc)).toEqual(pins);
});
test('rejects missing and extra machines, inconsistent shared pins and swapped helper bytes',()=>{
  const [, ...rest]=ids;
  expect(validHelpers(pins,rest)).toBe(false);
  expect(validHelpers(Object.fromEntries(rest.map(id=>[id,linux])),ids)).toBe(false);
  expect(validHelpers({...pins,[ids[3]]:{...linux,sha256:mac.sha256}},ids)).toBe(false);
  const swapped=Object.fromEntries(ids.map((id,i)=>[id,i?{...linux,sha256:mac.sha256}:{...mac,sha256:linux.sha256}]));
  expect(()=>verifySyncHelpers(swapped,ids,manifest,digest,manifestSha,()=>doc)).toThrow('sync-helper');
  expect(()=>verifySyncHelpers(pins,ids,manifest,mac.sha256,manifestSha,()=>doc)).toThrow('sync-helper');
});

test('selects exactly one attested helper tuple per policy site and binds the manifest bytes',()=>{
  expect(selectSyncHelpers(doc,pins,ids)).toEqual({helper:pins,helperManifestSha256:manifestSha});
  for(const helpers of [[rows[0]],[...rows,rows[1]],[rows[0],{...rows[1],nodePath:'/other/node'}]]){
    expect(()=>selectSyncHelpers(Buffer.from(JSON.stringify({v:1,source,helpers})),pins,ids)).toThrow('sync-helper');
  }
  expect(()=>verifySyncHelpers(pins,ids,manifest,digest,manifestSha,()=>Buffer.concat([doc,Buffer.from(' ')]))).toThrow('sync-helper');
});
