import {chmodSync,mkdirSync,mkdtempSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {it,expect,onTestFinished} from 'vitest';
import {deployFakes} from './deploy-fakes';
import {reserveSiteSpace,spaceBudget} from '../deploy-site-space';
import {calculateLegacySpace} from '../deploy-ledger-bootstrap';

const run='00000000-0000-4000-8000-000000000001';
function fixture(){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'site-space-')));
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const site={...deployFakes().site,root,runDir:join(root,'runs')},directory=join(site.runDir,run,'site');
  const store=join(root,'spider.db'),journal=join(root,'journal.db'),stage=join(root,'stage'),state=join(root,'owner.json');
  for(const path of [directory,stage])mkdirSync(path,{mode:0o700,recursive:true});
  for(const path of [store,journal,state])writeFileSync(path,Buffer.alloc(4096),{mode:0o600});
  const former={machine:site.machine,stores:[store],state:[state,journal],transcripts:[]};
  return {store,state,directory,input:{site,run,former,stage,revision:1,specSha256:'1'.repeat(64),safety:8192,packageBytes:4096}};
}

it('combines six demands on one device and reopens the reservation before reporting readiness',()=>{
  const {input,directory}=fixture();
  const first=reserveSiteSpace(input),next=reserveSiteSpace(input);
  expect(first.space).toHaveLength(1);
  expect(Object.values(first.space[0].reserve).every(bytes=>bytes>0)).toBe(true);
  expect(first.reservations).toEqual(calculateLegacySpace(first.space).map(row=>({...row,verified:true})));
  expect(next.reservations).toEqual(first.reservations);
  expect(()=>reserveSiteSpace({...input,specSha256:'2'.repeat(64)})).toThrow('legacy-reservation');
  writeFileSync(join(directory,'space-reservation-1.json'),'{}');
  expect(()=>reserveSiteSpace(input)).toThrow('legacy-reservation');
});

it('charges migration to the store device, not to a larger stage filesystem',()=>{
  const {store,input}=fixture();
  const space=spaceBudget(input,path=>({device:path===store?'store':'run',free:2**40}));
  expect(space).toHaveLength(2);
  const db=space.find(row=>row.device==='store')!;
  expect(db.reserve.migration).toBeGreaterThanOrEqual(4096);
  expect(db.reserve.backupA).toBe(0);
  db.free=db.safety+db.reserve.migration-1;
  expect(()=>calculateLegacySpace(space)).toThrow('legacy-space-unverified');
});

it('includes a live WAL, rejects aliases and never accepts an exhausted safety floor',()=>{
  const {input,store,state}=fixture(),before=spaceBudget(input)[0];
  writeFileSync(`${store}-wal`,Buffer.alloc(65536),{mode:0o600});
  expect(spaceBudget(input)[0].reserve.backupA).toBeGreaterThan(before.reserve.backupA);
  expect(()=>reserveSiteSpace({...input,safety:Number.MAX_SAFE_INTEGER})).toThrow('legacy-space-unverified');
  const link=join(input.site.root,'alias');symlinkSync(state,link);
  expect(()=>reserveSiteSpace({...input,former:{...input.former,state:[link]}})).toThrow('legacy-space-unverified');
});

it('refuses an unsafe source directory even if the store is still read-only to others',()=>{
  const {input,store}=fixture();
  chmodSync(store,0o644);chmodSync(input.site.root,0o755);
  expect(spaceBudget(input)).toHaveLength(1);
  chmodSync(input.site.root,0o775);
  expect(()=>spaceBudget(input)).toThrow('legacy-space-unverified');
});
