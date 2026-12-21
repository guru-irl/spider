import {createHash} from 'node:crypto';
import {lstatSync,realpathSync} from 'node:fs';
import {isAbsolute,join,resolve} from 'node:path';
import {observedFile} from './deploy-site-producers';

export type NativeClosureFile={relPath:string;sha256:string;size:number};
export type NativePolicy={tree:string;files:NativeClosureFile[]};
function check(ok:unknown):asserts ok {if(!ok)throw Error('snapshot-native');}

// TODO(join): replace this list and hashNativeClosure with the v14 helper producer's exports.
export function nativeClosureRelPaths(platform:string,arch:string):string[]{
  check((platform==='darwin'||platform==='linux') && (arch==='arm64'||arch==='x64'));
  const vec=`sqlite-vec-${platform}-${arch}`;
  return [
    'better-sqlite3/build/Release/better_sqlite3.node','better-sqlite3/package.json',
    ...['database','index','sqlite-error','util'].map(name=>`better-sqlite3/lib/${name}.js`),
    ...['aggregate','backup','function','inspect','pragma','serialize','table','transaction','wrappers']
      .map(name=>`better-sqlite3/lib/methods/${name}.js`),
    'bindings/bindings.js','bindings/package.json','file-uri-to-path/index.js','file-uri-to-path/package.json',
    'sqlite-vec/index.cjs','sqlite-vec/package.json',`${vec}/package.json`,
    `${vec}/vec0.${platform==='darwin'?'dylib':'so'}`,
  ].map(file=>`node_modules/${file}`).sort();
}
export function hashNativeClosure(treeRoot:string,relPaths:readonly string[]):NativeClosureFile[]{
  check(isAbsolute(treeRoot) && treeRoot!=='/' && resolve(treeRoot)===treeRoot && realpathSync(treeRoot)===treeRoot &&
    Array.isArray(relPaths) && relPaths.length>0 && relPaths.length<=1024);
  const dirs=new Map<string,string>();
  function directory(path:string){
    const st=lstatSync(path,{bigint:true});
    check(st.isDirectory() && (st.uid===0n || st.uid===BigInt(process.getuid!())) && !(st.mode&0o7022n) && realpathSync(path)===path);
    return `${st.dev}:${st.ino}:${st.ctimeNs}`;
  }
  dirs.set(treeRoot,directory(treeRoot));
  const files=relPaths.map((relPath,i)=>{
    check(typeof relPath==='string' && (i===0 || relPaths[i-1]<relPath) && !/[\\\x00-\x1f\x7f]/.test(relPath));
    const parts=relPath.split('/');check(parts.every(part=>part && part!=='.' && part!=='..'));
    let dir=treeRoot;
    for(const part of parts.slice(0,-1)){
      dir=join(dir,part);if(!dirs.has(dir))dirs.set(dir,directory(dir));
    }
    const path=join(treeRoot,relPath),before=lstatSync(path,{bigint:true});
    check(before.isFile() && before.nlink===1n && realpathSync(path)===path);
    const data=observedFile(path,256*1024*1024),after=lstatSync(path,{bigint:true});
    check(before.dev===after.dev && before.ino===after.ino && before.ctimeNs===after.ctimeNs && after.nlink===1n);
    return {relPath,sha256:createHash('sha256').update(data).digest('hex'),size:data.length};
  });
  for(const [path,before] of dirs)check(directory(path)===before);
  return files;
}

export function checkNativePolicy(native:NativePolicy,tree:string,platform:string,arch:string):void {
  try {
    check(native.tree===tree);
    const actual=hashNativeClosure(tree,nativeClosureRelPaths(platform,arch));
    check(actual.length===native.files.length && actual.every(({relPath,sha256,size},i)=>{
      const expected=native.files[i];return relPath===expected.relPath && sha256===expected.sha256 && size===expected.size;
    }));
  }catch{throw Error('snapshot-native');}
}
