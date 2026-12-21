import {createHash} from 'node:crypto';
import {mkdirSync,writeFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {nativeClosureRelPaths} from '../deploy-v14-native-closure';
import type {NativePolicy} from '../deploy-native-policy';

export function nativeFixture(mac=false):NativePolicy{
  return pinned('/fixture/pkg',nativeClosureRelPaths(mac?'darwin':'linux',mac?'arm64':'x64'));
}
function pinned(tree:string,paths:string[]):NativePolicy{
  return {tree,files:paths.map(relPath=>({relPath,size:Buffer.byteLength(relPath),sha256:createHash('sha256').update(relPath).digest('hex')}))};
}
export function writeNativeFixture(tree:string,paths:string[]):NativePolicy{
  const native=pinned(tree,paths);
  for(const {relPath} of native.files){
    const file=join(tree,relPath);mkdirSync(dirname(file),{recursive:true,mode:0o700});writeFileSync(file,relPath,{mode:0o600});
  }
  return native;
}
