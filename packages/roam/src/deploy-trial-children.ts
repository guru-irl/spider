import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {readFile} from 'node:fs/promises';
import {identifyPiChild,knownPiChildKinds,type KnownPiChild,type ObservedPiChild} from './deploy-ledger-pause';
import type {Site} from './deploy-wire';

const limit=1048576;
export function decodeProcessArguments(platform:'linux'|'darwin',bytes:Buffer):string[]{
  if(!bytes.length || bytes.length>limit || bytes.at(-1)!==(platform==='linux'?0:10))throw Error('trial-child-argv-unavailable');
  const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes.subarray(0,-1));
  if(platform==='linux')return text.split('\0');
  // ps joins arguments. Only a canonical single-space rendering can match a configured vector.
  const args=text.split(' ');
  if(args.some(arg=>!arg || /[\s"'\0]/.test(arg)))throw Error('argv-ambiguous');
  return args;
}

export async function processArguments(pid:number):Promise<string[]>{
  if(!Number.isSafeInteger(pid) || pid<2)throw Error('trial-child-argv-unavailable');
  if(process.platform==='linux')return decodeProcessArguments('linux',await readFile(`/proc/${pid}/cmdline`));
  if(process.platform!=='darwin')throw Error('trial-child-argv-unavailable');
  const {stdout,stderr}=await promisify(execFile)('/bin/ps',['-ww','-p',String(pid),'-o','args='],
    {encoding:'buffer',timeout:5000,maxBuffer:limit,env:{LC_ALL:'C'}});
  if(stderr.length)throw Error('trial-child-argv-unavailable');
  return decodeProcessArguments('darwin',stdout);
}

export async function identifyDescendants(site:Site,owners:ReadonlyMap<number,string>,table:ReadonlyMap<number,{pid:number;parent:number}>,
    pins:readonly KnownPiChild[],argv:(pid:number)=>Promise<readonly string[]>,probe:(pid:number)=>Promise<{birth:string}|null>):Promise<{saved:KnownPiChild[];observed:ObservedPiChild[]}>{
  const expected=new Map(pins.map(pin=>[pin.pid,pin]));
  if(expected.size!==pins.length)throw Error('trial-child-pin-duplicate');
  const observed:ObservedPiChild[]=[],saved:KnownPiChild[]=[];
  for(const row of table.values()){
    let parent=row.parent;
    const seen=new Set([row.pid]);
    while(!owners.has(parent) && table.has(parent)){
      if(seen.has(parent))throw Error('trial-child-ancestry');
      seen.add(parent);parent=table.get(parent)!.parent;
    }
    const session=owners.get(parent),pin=expected.get(row.pid);
    if(!session){if(pin)throw Error('trial-child-ancestry');continue;}
    if(!pin || !knownPiChildKinds.includes(pin.kind))throw Error('trial-child-pin-missing');
    if(pin.kind==='herdr-events' && row.parent!==parent)throw Error('trial-child-ancestry');
    const fields=pin.kind==='mcp'?'argv0,argvSha256,birth,kind,pid,session':pin.kind==='herdr-events'?
      'argv0,argvPrefix,birth,clientSha256,kind,pid,session':'argv0,argvPrefix,birth,kind,pid,session';
    if(Object.keys(pin).sort().join(',')!==fields)throw Error('trial-child-pin-invalid');
    const live=await probe(row.pid);
    if(!live)throw Error('trial-child-identity');
    const child={session,pid:row.pid,birth:live.birth,argv:await argv(row.pid)};
    const identity=identifyPiChild(child,pin,site.agentDir);
    if(!identity)throw Error('trial-child-identity');
    observed.push(child);saved.push(identity);
  }
  if(saved.length!==pins.length)throw Error('trial-child-ancestry');
  return {observed,saved};
}
