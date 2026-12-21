import {linkSync,mkdirSync,mkdtempSync,realpathSync,rmSync,statSync,symlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {expect,it,onTestFinished} from 'vitest';
import {checkNativePolicy} from '../deploy-native-policy';
import {hashNativeClosure,nativeClosureRelPaths} from '../deploy-v14-native-closure';
const machine='00000000-0000-4000-8000-000000000001';
import {writeNativeFixture} from './deploy-native-fixture';

function fixture(){
  const root=mkdtempSync(join(realpathSync(process.env.SPIDER_GLOBAL_ROOT!),'native-policy-'));
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const tree=join(root,'package');mkdirSync(tree,{mode:0o700});
  return {root,tree};
}
it.each(['darwin','linux'])('rehashes the complete %s closure without opening a store or changing files',platform=>{
  const {tree}=fixture(),paths=nativeClosureRelPaths(platform,'arm64');
  const approved=writeNativeFixture(tree,paths);
  const times=()=>paths.map(path=>statSync(join(tree,path),{bigint:true}).ctimeNs);
  const before=times();
  checkNativePolicy(approved,tree,platform,'arm64',machine);
  expect(times()).toEqual(before);
  expect(()=>checkNativePolicy({...approved,tree:join(tree,'other')},tree,platform,'arm64',machine)).toThrow('snapshot-native');
  expect(()=>checkNativePolicy({...approved,files:approved.files.slice(1)},tree,platform,'arm64',machine)).toThrow('snapshot-native');
  writeFileSync(join(tree,paths[0]),Buffer.alloc(approved.files[0].size));
  expect(()=>checkNativePolicy(approved,tree,platform,'arm64',machine)).toThrow('snapshot-native');
});
it('refuses directory and file links, hard links, non-files and paths outside the installed tree',()=>{
  const {root,tree}=fixture(),other=join(root,'other');
  writeFileSync(other,'unapproved',{mode:0o600});
  symlinkSync(other,join(tree,'link'));symlinkSync(root,join(tree,'escape'));
  linkSync(other,join(tree,'alias'));mkdirSync(join(tree,'dir'));
  for(const path of ['link','alias','escape/other','dir','../other',other])expect(()=>hashNativeClosure(tree,[path])).toThrow();
});
