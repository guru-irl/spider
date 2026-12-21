import {nativeFixture} from './deploy-native-fixture';
import {idleRestarters} from './deploy-restarter-fixture';
import { expect, test } from 'vitest';
import { createHash } from 'node:crypto';
import * as maps from '../deploy-snapshot-map';
import * as snapshot from '../deploy-snapshot';
import { canonicalJson } from '../deploy-wire';
import type { MachineId } from '@spider/db-core/roam/types';
const id=(n:number)=>`11111111-1111-4111-8111-${String(n).padStart(12,'0')}` as MachineId;
const [run,a,b]=[id(1),id(2),id(3)];
const ref=(n:number)=>({artifact:{name:'stage.json',bytes:12,sha256:'a'.repeat(64)},receipt:{name:'receipt.json',bytes:20,sha256:'b'.repeat(64)},from:{run,action:'stage',slot:`observe-${id(n).replaceAll('-','')}`}});
test('stage evidence covers exactly the approved machines with distinct slots and a receipt',()=>{
  expect(maps.validStages).toBeTypeOf('function');
  const both={[a]:ref(4),[b]:ref(5)};
  expect(maps.validStages(both,run,[a,b])).toBe(true);
  for(const bad of [undefined,{[a]:ref(4)},{...both,[b]:ref(4)},{...both,[a]:{...ref(4),receipt:undefined}},{...both,[a]:{...ref(4),from:{...ref(4).from,action:'unknown'}}}]) expect(maps.validStages(bad,run,[a,b])).toBe(false);
});
test('reserve policy is canonical, digest-bound and has no fallback',()=>{
  expect(snapshot.reservePolicy).toBeTypeOf('function');
  const section=(reserveBytes:number)=>({platform:'linux' as const,arch:'x64' as const,native:nativeFixture(),nodePath:'/node',restarters:idleRestarters(),reserveBytes,roots:{approved:['/fixture'],transcripts:[],formerWriters:[],state:[]},
    managers:[{kind:'systemd',id:'spider-roam-supervisor.service',owner:501,route:{coreId:'core',socket:'/fixture/core.sock'}}]});
  const bytes=Buffer.from(canonicalJson({v:2,machines:{[a]:section(10),[b]:section(20)}}));
  const sha=createHash('sha256').update(bytes).digest('hex');
  expect(snapshot.reservePolicy(bytes,sha,[a,b])[b]).toBe(20);
  expect(()=>snapshot.reservePolicy(bytes,sha,[a,b,id(6)])).toThrow('reserve');
  expect(()=>snapshot.reservePolicy(bytes,'0'.repeat(64),[a,b])).toThrow('reserve');
  expect(()=>snapshot.reservePolicy(Buffer.concat([bytes,Buffer.from(' ')]),sha,[a,b])).toThrow('reserve');
});
const fields={freeBytes:100,safetyBytes:10,detachedPath:'/opt/node:/bin',priorGeneration:0};
test.each(Object.keys(fields))('snapshot refuses missing %s',key=>{
  expect(snapshot.checkSnapshotFields).toBeTypeOf('function');
  expect(()=>snapshot.checkSnapshotFields({...fields,[key]:undefined},10,'/opt/node/node')).toThrow(key);
});
test('site cannot lower its reserve or consume reserved bytes',()=>{
  expect(snapshot.checkSnapshotFields).toBeTypeOf('function');
  expect(()=>snapshot.checkSnapshotFields(fields,10,'/opt/node/node')).not.toThrow();
  expect(()=>snapshot.checkSnapshotFields(fields,20,'/opt/node/node')).toThrow('safetyBytes');
  expect(()=>snapshot.checkSnapshotFields({...fields,freeBytes:9},10,'/opt/node/node')).toThrow('space-unavailable');
});
