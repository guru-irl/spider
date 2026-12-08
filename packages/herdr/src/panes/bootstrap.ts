// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { PANE_PACKAGE_FILES, PANE_ROAM_RELEASE_LAYOUT } from './package-layout.js';
export const PANE_SETUP_REPAIR = 'Rerun spider herdr setup on the source machine.';
const setupRepairCodes: readonly string[] = ['pane-installation-missing', 'pane-endpoint-build-mismatch'];
export const paneEndpointNeedsSetup = (code: string): boolean => setupRepairCodes.includes(code);

/** Only built-ins: verify the staged endpoint before importing it. */
export const PANE_ENDPOINT_BOOTSTRAP: string = String.raw`
(async()=>{
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto'),url=require('node:url'),module=require('node:module');
const fail=code=>{throw Object.assign(new Error(code),{paneCode:code})};
const [digest,protocolText,requestText]=process.argv.slice(1),protocol=Number(protocolText);
if(!/^[a-f0-9]{64}$/.test(digest)||!Number.isSafeInteger(protocol)||protocol<1||Buffer.byteLength(requestText||'')>1048576)fail('pane-endpoint-protocol-mismatch');
const uid=process.getuid?.(),safe=(p,directory,mode,optional=false)=>{
 let s;try{s=fs.lstatSync(p)}catch(e){if(e.code==='ENOENT'){if(optional)return;fail('pane-installation-missing')}throw e}
 if(s.isSymbolicLink()||(directory?!s.isDirectory():!s.isFile())||fs.realpathSync(p)!==p||uid!==undefined&&(s.uid!==uid||(mode===undefined?(s.mode&0o022)!==0:(s.mode&0o777)!==mode)))fail('pane-installation-unsafe');
};
const root=process.env.SPIDER_GLOBAL_ROOT||path.join(os.homedir(),'.pi','agent','spider');
if(!path.isAbsolute(root))fail('pane-installation-unsafe');
const dir=path.join(root,'herdr'),registry=path.join(dir,'installation.json');safe(dir,true);safe(registry,false,0o600);
let entry;try{const fd=fs.openSync(registry,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0));try{const s=fs.fstatSync(fd);if(!s.isFile()||s.nlink!==1||s.size>16384||uid!==undefined&&(s.uid!==uid||(s.mode&0o777)!==0o600))fail('pane-installation-unsafe');entry=JSON.parse(fs.readFileSync(fd,'utf8'))}finally{fs.closeSync(fd)}}catch(e){if(e.paneCode)throw e;if(e.code==='ENOENT')fail('pane-installation-missing');fail('pane-installation-unsafe')}
if(!entry||entry.version!==1||typeof entry.packageRoot!=='string'||!path.isAbsolute(entry.packageRoot))fail('pane-installation-unsafe');
if(!entry.endpoint){if(Object.hasOwn(entry,'endpoint')||Object.hasOwn(entry,'previousEndpoint'))fail('pane-installation-unsafe');fail('pane-installation-missing')}
const managed=typeof entry.endpoint==='object'&&Object.hasOwn(entry.endpoint,'package');
if(!managed&&Object.hasOwn(entry,'previousEndpoint'))fail('pane-installation-unsafe');
let packageRoot=entry.packageRoot,endpoint;
const owned=(p,max)=>{
 try{
  safe(p,false,0o600);
  const fd=fs.openSync(p,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try{const s=fs.fstatSync(fd);if(!s.isFile()||s.nlink!==1||s.size>max||uid!==undefined&&(s.uid!==uid||(s.mode&0o7777)!==0o600))fail('pane-installation-unsafe');const bytes=Buffer.alloc(s.size+1);let n=0,r;while(n<bytes.length&&(r=fs.readSync(fd,bytes,n,bytes.length-n,null)))n+=r;if(n!==s.size)fail('pane-installation-unsafe');return bytes.subarray(0,n)}finally{fs.closeSync(fd)}
 }catch(e){if(e.paneCode&&e.paneCode!=='pane-installation-missing')throw e;fail('pane-installation-unsafe')}
};
if(managed){
 const valid=r=>r&&typeof r==='object'&&!Array.isArray(r)&&['package','file','digest','protocol'].every(k=>Object.hasOwn(r,k))&&typeof r.package==='string'&&r.package.length===73&&/^packages\/[a-f0-9]{64}$/.test(r.package)&&r.file==='dist/herdr/pane-endpoint.mjs'&&typeof r.digest==='string'&&r.digest.length===64&&/^[a-f0-9]{64}$/.test(r.digest)&&r.protocol===1;
 if(!valid(entry.endpoint)||Object.hasOwn(entry,'previousEndpoint')&&(!valid(entry.previousEndpoint)||entry.previousEndpoint.package===entry.endpoint.package))fail('pane-installation-unsafe');
 if(entry.endpoint.protocol!==protocol)fail('pane-endpoint-protocol-mismatch');if(entry.endpoint.digest!==digest)fail('pane-endpoint-build-mismatch');
 if(uid===undefined||!fs.constants.O_NOFOLLOW)fail('pane-installation-unsafe');
 const store=path.join(dir,'packages');packageRoot=path.join(dir,entry.endpoint.package);
 try{for(const p of [store,packageRoot,path.join(packageRoot,'dist'),path.join(packageRoot,'dist/herdr')]){safe(p,true,0o700);if((fs.lstatSync(p).mode&0o7777)!==0o700)fail('pane-installation-unsafe')}}catch(e){if(e.paneCode==='pane-installation-missing')fail('pane-installation-unsafe');throw e}
 owned(path.join(packageRoot,'.complete.json'),4096);
 let total=0;for(const f of ${JSON.stringify(PANE_PACKAGE_FILES)}){const bytes=owned(path.join(packageRoot,f),6*1024*1024);total+=bytes.length;if(total>6*1024*1024)fail('pane-installation-unsafe')}
 endpoint=path.join(packageRoot,entry.endpoint.file);
}else{
 safe(entry.packageRoot,true);safe(path.join(entry.packageRoot,'dist'),true,undefined,true);safe(path.join(entry.packageRoot,'dist','herdr'),true,undefined,true);
 if(entry.endpoint.protocol!==protocol)fail('pane-endpoint-protocol-mismatch');if(entry.endpoint.digest!==digest||entry.endpoint.file!=='endpoints/pane-endpoint-'+digest+'.mjs')fail('pane-endpoint-build-mismatch');
 safe(path.join(dir,'endpoints'),true,0o700);endpoint=path.join(dir,entry.endpoint.file);
}
const endpointURL=url.pathToFileURL(endpoint).href;
const checkDigest=()=>{
 let bytes;if(managed)bytes=owned(endpoint,6*1024*1024);else{safe(endpoint,false,0o600);try{bytes=fs.readFileSync(endpoint)}catch(e){if(e.code==='ENOENT')fail('pane-installation-missing');throw e}}
 if(crypto.createHash('sha256').update(bytes).digest('hex')!==digest)fail('pane-endpoint-build-mismatch');
};
checkDigest();
// The bundle's lazy SQLite requires belong to the admitted package, not the state directory.
const requireFromPackage=module.createRequire(path.join(entry.packageRoot,'package.json'));
const natives=['better-sqlite3','better-sqlite3/package.json','sqlite-vec'];
const nativeResolve=specifier=>{
 if(!managed)return requireFromPackage.resolve(specifier);
 try{
  const root=entry.packageRoot,match=new RegExp(${JSON.stringify(PANE_ROAM_RELEASE_LAYOUT.source)}).exec(root),allowed=path.join(match?match[1]:root,'node_modules');
  if(fs.realpathSync(root)!==root||!fs.statSync(root).isDirectory()||fs.realpathSync(allowed)!==allowed||!fs.statSync(allowed).isDirectory())throw 0;
  const resolved=fs.realpathSync(requireFromPackage.resolve(specifier));if(!resolved.startsWith(allowed+path.sep))throw 0;return resolved;
 }catch{fail('pane-endpoint-stale')}
};
if(managed&&JSON.parse(requestText).op!=='handshake')for(const name of natives)nativeResolve(name);
module.registerHooks({resolve(specifier,context,next){
 if(context.parentURL===endpointURL&&natives.includes(specifier))return {url:url.pathToFileURL(nativeResolve(specifier)).href,shortCircuit:true};
 return next(specifier,context);
}});
const installed=await import(endpointURL).catch(error=>{if(error.url===endpointURL&&error.code==='ERR_MODULE_NOT_FOUND')fail('pane-installation-missing');throw error});
checkDigest();
const create=async()=>managed?installed.createProductionPaneEndpointPorts(digest,{...process.env,SPIDER_GLOBAL_ROOT:root},packageRoot,undefined,{roamPackageRoot:entry.packageRoot}):installed.createProductionPaneEndpointPorts(digest,{...process.env,SPIDER_GLOBAL_ROOT:root},entry.packageRoot);
const admitted=await create();if(admitted.protocol!==protocol)fail('pane-endpoint-protocol-mismatch');if(admitted.buildDigest!==digest)fail('pane-endpoint-build-mismatch');
const handshake=JSON.parse(await installed.runPaneEndpointCli(['--json',JSON.stringify({version:1,op:'handshake',protocol,buildDigest:digest})],create));
if(handshake.protocol!==protocol)fail('pane-endpoint-protocol-mismatch');if(handshake.buildDigest!==digest)fail('pane-endpoint-build-mismatch');
process.stdout.write(await installed.runPaneEndpointCli(['--json',requestText],create)+'\n');
})().catch(error=>{
 const code=error.paneCode||'pane-endpoint-failed';
 const message=${JSON.stringify(setupRepairCodes)}.includes(code)?${JSON.stringify(PANE_SETUP_REPAIR)}:undefined;
 process.stderr.write(JSON.stringify({code,message})+'\n');process.exitCode=1;
});
`;
