import {createHash,randomUUID} from 'node:crypto';
import {mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {expect,it,onTestFinished} from 'vitest';
import {canonicalJson,type Site} from '../deploy-wire';
import {siteAuthority} from '../deploy-site-record';
import {readSiteDocument,verifyHandler,verifyServiceProcess} from '../deploy-site-physical';

const hash=(input:string)=>createHash('sha256').update(input).digest('hex');
function fixture(){
  const root=mkdtempSync(join(realpathSync(process.env.SPIDER_GLOBAL_ROOT!), 'site-'));
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const run=randomUUID(),runDir=join(root,'roam/deploy/runs');
  const site:Site={root,runDir,agentDir:root,machine:randomUUID(),role:'box'};
  const retained=join(runDir,run,'site');
  mkdirSync(retained,{recursive:true,mode:0o700});
  return {site,run,retained};
}
it.each(['approved','log','sessions','scope','roots','writer-authority','managers','barrier','launch','health','continuation','checkpoint','inhibition','readiness','settlement'])('holds without %s evidence',name=>{
  const {site,run}=fixture();
  expect(()=>readSiteDocument(site,run,name,hash('x'))).toThrow(`trial-${name}-missing`);
});
it('never substitutes the incoming spec for a missing or changed retained one',()=>{
  const {site,run,retained}=fixture(),bytes=canonicalJson({run});
  writeFileSync(join(retained,'approved.json'),bytes,{mode:0o600});
  expect(readSiteDocument(site,run,'approved',hash(bytes))).toEqual({run});
  expect(()=>readSiteDocument(site,run,'approved',hash('wrong'))).toThrow('trial-approved-mismatch');
});
it.each(['linux','darwin'] as const)('rechecks the manager PID and the executable on %s',async platform=>{
  const seen:string[]=[];
  const io={platform,async command(argv:readonly string[]){seen.push(argv.join(' '));return argv[0].endsWith('lsof')?'p23\0\nftxt\0n/bin/node\0\n':platform==='linux'?'23\n':'service = {\n\tpid = 23\n}\n';},
    async link(path:string){seen.push(path);return '/bin/node';},birth:()=> 'born',uid:501};
  const job={label:'test.service',pid:23,birth:'born',node:'/bin/node'};
  await verifyServiceProcess(job,io);
  expect(seen[0]).toContain(platform==='linux'?'systemctl --user':'launchctl print');
  expect(seen[1]).toContain(platform==='linux'?'/proc/23/exe':'lsof');
  await expect(verifyServiceProcess({...job,pid:24},io)).rejects.toThrow('trial-manager-mismatch');
  await expect(verifyServiceProcess({...job,node:'/other'},io)).rejects.toThrow('trial-process-mismatch');
});
it('requires the exact delivered head and refuses changed approvals, forks and rollback',()=>{
  const {site,run,retained}=fixture(),approved=canonicalJson({spec:{run},documents:{}});
  const body={seq:1,prev:'b'.repeat(64),approvedSha256:hash(approved),log:{revision:1},documents:{}};
  const digest=hash(canonicalJson(body)),head={...body,digest};
  const put=(name:string,data:string)=>writeFileSync(join(retained,name+'.json'),data,{mode:0o600});
  put('approved',approved);put('log',canonicalJson(head));
  expect(siteAuthority(site,run,digest).log).toEqual(body.log);
  expect(()=>siteAuthority(site,run,body.prev)).toThrow('trial-head-mismatch');
  put('log',canonicalJson({...head,prev:'c'.repeat(64)}));
  expect(()=>siteAuthority(site,run,digest)).toThrow('trial-head-mismatch');
  put('log',canonicalJson(head));put('approved',canonicalJson({spec:{run:randomUUID()}}));
  expect(()=>siteAuthority(site,run,digest)).toThrow('trial-approved-mismatch');
});
it('refuses a handler reached through another Node or entry',()=>{
  const {retained}=fixture(),node=join(retained,'node'),entry=join(retained,'cli.mjs');
  writeFileSync(node,'node',{mode:0o700});writeFileSync(entry,'entry',{mode:0o600});
  const pin={node,entry,nodeSha256:hash('node'),entrySha256:hash('entry')};
  expect(()=>verifyHandler(pin,{node,entry})).not.toThrow();
  expect(()=>verifyHandler(pin,{node:entry,entry})).toThrow('trial-node-mismatch');
  writeFileSync(entry,'other');
  expect(()=>verifyHandler(pin,{node,entry})).toThrow('trial-handler-mismatch');
});
