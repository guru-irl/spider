import { piSessionId } from "./deploy-session-fixture";
import {checkInstalledBinding} from '../deploy-physical-install';
import {inertNotice} from '../deploy-legacy-shim';
import {mkdtempSync,rmSync,mkdirSync,writeFileSync,symlinkSync,readFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {test,expect,vi} from 'vitest';
import {hubServiceLabel} from '../launchd';
import {renderSupervisorUnit} from '../systemd';
import {sha} from '../deploy-site-physical';
import {canonicalJson,type Job,type Site,type Stage} from '../deploy-wire';
import {publishedMarkerPath,publicationRecordBytes,publicationMarkerBytes} from '../deploy-publication-record';
// @ts-expect-error The shim is an executable JavaScript build helper.
import {extensionShim} from '../../../../scripts/extension-shim.mjs';
import {retainSuccessor,readSuccessor,observePublicationFiles,publicationPins} from '../deploy-publication-pins';

const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const enc=(v:unknown)=>Buffer.from(canonicalJson(v));
const run=id(10),archiveSha256=sha('new'),workerSha256=sha('worker');
for(const role of ['box','hub'] as const)test(`the ${role} plan derives publication pins before the old tree moves`,async({onTestFinished})=>{
  const home=mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!,'publication-'));
  vi.stubEnv('HOME',home);
  onTestFinished(()=>{vi.unstubAllEnvs();rmSync(home,{recursive:true,force:true});});
  const root=join(home,'state'),agentDir=join(home,'agent'),machine=role==='hub'?id(1):id(2);
  const site:Site={root,agentDir,machine,role,runDir:join(root,'roam/deploy/runs')};
  const box=role==='box',prefix=join(home,'npm'),directory=join(home,box?'.config/systemd/user':'Library/LaunchAgents');
  const pkg=(hash:string)=>join(prefix,'spider-releases',hash,'node_modules/@guru-irl/spider');
  const prior=box?pkg(sha('old')):join(home,'.local/share/spider'),next=box?pkg(archiveSha256):join(home,'.local/share',`.spider-${archiveSha256}`);
  const file=(p:string,data:Buffer|string,mode=0o600)=>{mkdirSync(dirname(p),{recursive:true,mode:0o700});writeFileSync(p,data,{mode});};
  const node='/node/bin/node',label=box?'spider-roam-supervisor-v0.service':hubServiceLabel(root,'v0');
  const entry=join(prior,'dist/roam/cli.mjs'),unitPath=join(directory,box?label:`${label}.plist`);
  const definition=box?renderSupervisorUnit({node,supervisor:join(prior,'dist/roam/supervisor.mjs'),coreUnit:'spider-core.service',globalRoot:root,mode:'v0'}):
    `<plist><dict><key>ProgramArguments</key><array><string>${node}</string><string>${entry}</string><string>roam</string><string>hub-v0</string></array></dict></plist>`;
  const job:Job={mode:box?'supervisor-v0':'hub-v0',label,node,path:'/bin',definitionSha256:sha(definition),active:false,birth:null,pid:null};
  const stage:Stage={archiveSha256,workerSha256,node:{path:node,sha256:sha(node)},manifest:{artifact:{name:'tree.json',bytes:42,sha256:workerSha256},from:{run,action:sha('bootstrap'),slot:'in'}}};
  file(unitPath,definition);file(entry,'old');mkdirSync(join(root,'roam/deploy'),{recursive:true,mode:0o700});
  const link=join(box?prefix:join(home,'.local'),'bin/spider');mkdirSync(dirname(link),{recursive:true,mode:0o700});
  if(box){file(join(root,'roam/active-release.json'),enc(prior));file(join(home,'bin/pi'),'old launcher',0o700);}
  else symlinkSync(entry,link);
  const pi={path:join(home,'pi.js'),sha256:sha('pi')};
  const publication=await observePublicationFiles(site,stage,prior,[job],directory,pi,'1.6.0');
  const manifest=enc({version:1,archiveSha256,entries:[{path:'dist/roam/cli.mjs',sha256:sha('new cli')},{path:'dist/intercom/broker.mjs',sha256:sha('new broker')}]});
  const platforms=enc({version:1,archiveSha256,manifestSha256:sha(manifest)});
  const approval={version:1 as const,attempt:run,archiveSha256,manifestSha256:sha(manifest),platformsSha256:sha(platforms),hub:id(1),controller:piSessionId(1),peers:[{uuid:id(2),core:'test'}]};
  const facts={publication,priorGeneration:5,loaderSha256:sha('shim'),jobs:[job],installed:{packageDir:prior,treeSha256:sha('old tree')}};
  const pins=publicationPins(site,stage,approval,manifest,platforms,facts,'1.6.0');
  expect(pins.before).toEqual({tree:sha('old tree'),shim:sha('shim'),unit:sha(definition),launcher:box?sha('old launcher'):null,
    pointer:box?sha(enc(prior)):null,link:box?null:sha(entry)});
  expect(pins.node).toEqual({from:{...stage.manifest.from,slot:'act'},artifact:{name:'node.json',bytes:enc(stage.node).length,sha256:sha(enc(stage.node))}});
  const marker=publicationRecordBytes(run,archiveSha256,enc(approval),manifest,platforms);
  expect(pins.installed.pointer).toEqual(box?{path:join(root,'roam/active-release.json'),sha256:sha(enc(next))}:
    {path:publishedMarkerPath(site),sha256:sha(publicationMarkerBytes(site,next,marker))});
  expect(pins.installed.installedRoot).toBe(next);
  expect(pins.installed.shim.sha256).toBe(sha(extensionShim(join(box?next:prior,'dist/extension.js'))));
  const bundle=join(box?next:prior,'dist/extension.js');
  mkdirSync(join(site.runDir,run),{recursive:true,mode:0o700});
  const successor=Buffer.from(extensionShim(bundle));
  const inputs={site,stage,approval,facts,manifest,platforms};
  const expected={...pins.installed,shim:{path:pins.installed.shim.path,sha256:sha(inertNotice(run))},manifest:stage.manifest,
    node:stage.node,workerSha256,archiveSha256,generation:7,releaseManifest:pins.manifest};
  expect(checkInstalledBinding(inputs,expected)).toBe(true);
  for(const field of ['shim','pointer','service','launcher','node','manifest','releaseManifest'] as const){
    expect(checkInstalledBinding(inputs,{...expected,[field]:{...expected[field],sha256:sha('foreign')}})).toBe(false);
  }
  expect(checkInstalledBinding(inputs,{...expected,shim:pins.installed.shim})).toBe(false);
  expect(checkInstalledBinding(inputs,{...expected,generation:8})).toBe(false);
  const generate=vi.fn(async()=>successor);
  expect(()=>readSuccessor(inputs)).toThrow();
  await expect(retainSuccessor(inputs,async()=>Buffer.from('different'))).rejects.toThrow('publication-shim');
  const saved=await retainSuccessor(inputs,generate);
  expect(generate).toHaveBeenCalledWith(site,stage,bundle,pins.installed.shim.sha256);
  expect(readSuccessor(inputs)).toEqual(saved);
  expect(saved.artifact.sha256).toBe(pins.installed.shim.sha256);
  const dest=join(site.runDir,run,saved.from.action,saved.from.slot,saved.artifact.name);
  expect(readFileSync(dest)).toEqual(successor);
  expect(await retainSuccessor(inputs,generate)).toEqual(saved);
  writeFileSync(dest,'different');
  expect(()=>readSuccessor(inputs)).toThrow('publication-shim');
  await expect(retainSuccessor(inputs,generate)).rejects.toThrow('publication-shim');
  expect(readFileSync(dest,'utf8')).toBe('different');
  expect(pins.installed.cli.path).toBe(box?join(next,'dist/roam/cli.mjs'):link);
  expect(pins.installed.service.path).toBe(unitPath);
  expect(pins.brokerSha256).toBe(sha('new broker'));
  expect([pins.servicesGeneration,pins.rosterGeneration,pins.normalGeneration]).toEqual([7,7,7]);
  expect(()=>publicationPins(site,stage,approval,manifest,platforms,{...facts,publication:undefined},'1.6.0')).toThrow('publication');
  expect(()=>publicationPins(site,stage,approval,manifest,platforms,facts,'2.0.0')).toThrow('publication');
  expect(()=>publicationPins(site,stage,approval,manifest,platforms,{...facts,installed:{...facts.installed,packageDir:next}},'1.6.0')).toThrow('publication');
  expect(readFileSync(unitPath,'utf8')).toBe(definition);
  file(unitPath,'changed');
  await expect(observePublicationFiles(site,stage,prior,[job],directory,pi,'1.6.0')).rejects.toThrow();
});
