import {piSessionId} from '../../../roam/src/__tests__/deploy-session-fixture.js';
import {fixtureApproval} from '../../e2e/fixtures/roam-deploy-approval.js';
import {createHash,randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {copyFileSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect,it,onTestFinished} from 'vitest';

it('records an authenticated background action from the fixture run slot',()=>{
  const root=mkdtempSync(join(tmpdir(),'deploy-fixture-'));
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const hc=join(root,'hc.mjs'),run=randomUUID(),action='a'.repeat(64);
  copyFileSync(new URL('../../e2e/fixtures/roam-deploy-manager.mjs',import.meta.url),hc);
  writeFileSync(join(root,'ports.json'),JSON.stringify({core:'/usr/bin/true',target:'box',roots:{box:root},route:{}}));
  const dir=join(root,'roam/deploy/runs',run,action,'act'),data=JSON.stringify({run,role:'act',action,verb:'install'});
  mkdirSync(dir,{recursive:true});writeFileSync(join(dir,'request.json'),data);
  const sha=createHash('sha256').update(data).digest('hex');
  execFileSync(process.execPath,[hc,'run','--json','--bg','--on','box','--','/usr/bin/env','-i','/node','/entry','roam','deploy-job',
    '--role','act','--run',run,'--action',action,'--root',root,'--request',sha,'--slot','act']);
  const events=readdirSync(root).filter(name=>name.startsWith('act-'));
  expect(events).toHaveLength(1);
  expect(JSON.parse(readFileSync(join(root,events[0]),'utf8'))).toEqual({verb:'install',action});
});

it('requires an explicit fixture decision rather than a Linux approval terminal',()=>{
  const session=piSessionId(),args=['--approve','/candidate.tar'];
  // The timestamp group may also start with 7. Only the third group encodes the version.
  const v5 = session.slice(0,14) + '5' + session.slice(15);
  expect(()=>fixtureApproval(args,{session:v5,id:'D7'})).toThrow('decision');
  expect(()=>fixtureApproval(args,undefined)).toThrow('decision');
  expect(fixtureApproval(args,{session,id:'D7'})).toEqual({args:[...args,'--decision','D7'],session});
  expect(()=>fixtureApproval([...args,'--decision','D8'],{session,id:'D7'})).toThrow('decision');
});
