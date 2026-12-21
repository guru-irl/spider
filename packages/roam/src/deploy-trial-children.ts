import {readFile} from 'node:fs/promises';
import {identifyPiChild,knownPiChildKinds,type KnownPiChild,type ObservedPiChild} from './deploy-ledger-pause';
import type {Site} from './deploy-wire';

export async function processArguments(pid:number):Promise<string[]>{
  if(process.platform!=='linux' || !Number.isSafeInteger(pid) || pid<2)throw Error('trial-child-argv-unavailable');
  const bytes=await readFile(`/proc/${pid}/cmdline`);
  if(!bytes.length || bytes.length>1048576 || bytes.at(-1)!==0)throw Error('trial-child-argv-unavailable');
  return new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes.subarray(0,-1)).split('\0');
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
    // A global MCP entry alone cannot establish effective project trust.
    if(pin.kind==='mcp')throw Error('trial-child-mcp-authority-unavailable');
    if(Object.keys(pin).sort().join(',')!=='argv0,argvPrefix,birth,kind,pid,session')throw Error('trial-child-pin-invalid');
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
