import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { hubServiceLabel } from './launchd';
import { legacyMacRoot } from './deploy-mac-pointer';
import { canonicalJson, type Site } from './deploy-wire';

export type MacSwitch = {kind:'cli'|'unit'|'shim';path:string;sha256:string}[];
type Target=Pick<Site,'root'|'agentDir'>;
const hash=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
export class MacSwitchHold extends Error {
  constructor(file:string){super(`mac-switch-unverified: ${JSON.stringify(file)}`);}
}
export function macPaths(site:Target):Record<MacSwitch[number]['kind'],string> {
  return {cli:join(homedir(),'.local/bin/spider'),shim:join(site.agentDir,'extensions/spider.ts'),
    unit:join(homedir(),'Library/LaunchAgents',`${hubServiceLabel(site.root,'v0')}.plist`)};
}

/** Only paths and hashes cross the policy boundary. Never rewrite a running core's registry. */
export function inspectMacSwitch(site:Target,installed?:MacSwitch):MacSwitch {
  const home=homedir(),root=legacyMacRoot(),paths=macPaths(site),result:MacSwitch=[];
  const holds=new Set<string>();
  // Stop at the stable name, even during the rename gap. Resolve aliases component
  // by component so a dangling alias into the future backup is caught as well.
  const legacy=/^spider\.legacy-[0-9a-f]{12}$/i;
  function bypass(path:string){
    const pending=path.split('/');let here='/',hops=0;
    while(pending.length){
      const part=pending.shift()!;
      if(!part || part==='.')continue;
      here=resolve(here,part);
      if(here===root)return false;
      if(dirname(here)===dirname(root) && legacy.test(part))return true;
      if(!lstatSync(here,{throwIfNoEntry:false})?.isSymbolicLink())continue;
      if(++hops>40)throw Error();
      const target=readlinkSync(here);
      here=target.startsWith('/')?'/':dirname(here);
      pending.unshift(...target.split('/'));
    }
    return false;
  }
  function contains(text:string){
    const expanded=text.replaceAll('\\/','/').replaceAll('\\u002f','/').replaceAll('\\u002F','/')
      .replaceAll('${HOME}',home).replaceAll('$HOME',home).replaceAll('~/',home+'/');
    if(expanded.includes(root+'.legacy-'))return true;
    for(const match of expanded.matchAll(/\/[^\s"'<>;|(){}\[\]`,\\]+/g)){
      if(match[0].startsWith(home+'/') && bypass(match[0]))return true;
    }
    return false;
  }
  let count=0,total=0;
  function inspect(file:string,required=false){
    try {
      const stat=lstatSync(file,{bigint:true,throwIfNoEntry:false});
      if(!stat && !required)return;
      if(!stat || stat.uid!==BigInt(process.getuid!()) || stat.nlink!==1n || realpathSync(dirname(file))!==dirname(file) ||
        stat.size>8n*1024n*1024n || (total+=Number(stat.size))>64*1024*1024 || ++count>4096)throw Error();
      const kind=file===paths.cli?'cli':file===paths.shim?'shim':file===paths.unit?'unit':undefined;
      if(installed && kind){
        const pin=installed.find(p=>p.kind===kind && p.path===file);
        if(!pin)throw Error();
        result.push(pin);return;
      }
      let bytes:Buffer;
      if(stat.isSymbolicLink()){
        if(dirname(file)!==dirname(paths.cli))throw Error();
        bytes=readlinkSync(file,{encoding:'buffer'});
        const value=new TextDecoder('utf8',{fatal:true}).decode(bytes);
        const target=resolve(dirname(file),value);
        if(bypass(target))throw Error();
        if(!kind)return;
        if(kind!=='cli' || target!==join(root,'dist/roam/cli.mjs'))throw Error();
      }else{
        if(!stat.isFile() || kind==='cli' || (stat.mode&0o022n)!==0n)throw Error();
        const fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
        try {
          const opened=fstatSync(fd,{bigint:true});
          if(opened.ino!==stat.ino || opened.dev!==stat.dev || opened.ctimeNs!==stat.ctimeNs)throw Error();
          bytes=readFileSync(fd);
        }finally{closeSync(fd);}
        const text=new TextDecoder('utf8',{fatal:true}).decode(bytes);
        if(text.includes('\0'))throw Error();
        if(kind){
          const expected=kind==='unit'?`<string>${root}/dist/roam/cli.mjs</string>`:`  const bundle = ${JSON.stringify(join(root,'dist/extension.js'))};`;
          if(!text.includes(expected) || contains(text.replace(expected,'')))throw Error();
        }else{
          if(contains(text))throw Error();
          if(file.endsWith('.json')){
            const value=JSON.parse(text);
            if(contains(JSON.stringify(value)))throw Error();
            if(file===join(site.root,'config.json') && value?.['herdr.config']!==undefined){
              const configured=resolve(site.root,value['herdr.config']);
              if(configured!==file && configured!==join(site.root,'herdr/config.json'))inspect(configured,true);
            }
          }
          return;
        }
      }
      const after=lstatSync(file,{bigint:true});
      if(stat.ino!==after.ino || stat.dev!==after.dev || stat.ctimeNs!==after.ctimeNs || BigInt(bytes.length)!==stat.size)throw Error();
      result.push({kind,path:file,sha256:hash(bytes)});
    }catch{holds.add(file);}
  }
  function scan(dir:string,select:(name:string)=>boolean,deep=false,depth=0){
    try {
      const stat=lstatSync(dir,{throwIfNoEntry:false});if(!stat)return;
      if(!stat.isDirectory() || realpathSync(dir)!==dir || stat.uid!==process.getuid?.() || depth>12)throw Error();
      for(const entry of readdirSync(dir,{withFileTypes:true})){
        const file=join(dir,entry.name);
        if(entry.isDirectory() && deep)scan(file,select,true,depth+1);
        else if(!Object.values(paths).includes(file) && select(entry.name) && !entry.isDirectory())inspect(file,true);
      }
    }catch{holds.add(dir);}
  }
  for(const file of Object.values(paths))inspect(file,true);
  const settings=join(home,'.pi/agent/settings.json');
  if(join(site.agentDir,'settings.json')!==settings)inspect(settings);
  for(const file of [join(site.agentDir,'settings.json'),join(site.root,'config.json'),join(home,'.zshrc'),join(site.root,'herdr/config.json'),
    join(site.root,'herdr/resume.sh'),join(site.root,'herdr/installation.json')])inspect(file);
  scan(dirname(paths.shim),()=>true,true);
  scan(dirname(paths.cli),()=>true);
  scan(dirname(paths.unit),name=>/^com\.spider\..*\.plist$/.test(name));
  for(const dir of ['herdr-app','herdr-core'])scan(join(home,'.config',dir),name=>/\.(?:json|toml|sh|[cm]?[jt]s)$/.test(name),true);
  scan(join(home,'.local/state/herdr-core'),name=>name==='terminals.json',true);
  if(holds.size)throw new MacSwitchHold([...holds].sort().join(', '));
  return result;
}
export function checkMacSwitch(site:Target,expected:MacSwitch|undefined,installing=false):void {
  const actual=inspectMacSwitch(site,installing?expected:undefined);
  if(!expected || canonicalJson(expected)!==canonicalJson(actual)){
    const changed=actual.find(row=>!expected?.some(p=>p.kind===row.kind && p.path===row.path && p.sha256===row.sha256));
    throw new MacSwitchHold(changed?.path??'switch manifest');
  }
}
