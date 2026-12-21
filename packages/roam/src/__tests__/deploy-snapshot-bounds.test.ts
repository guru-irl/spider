import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { expect, test, vi, type TestContext } from 'vitest';
import { snapshotBirth } from '../deploy-snapshot';

function darwinRunner({onTestFinished}:TestContext) {
  const platform=Object.getOwnPropertyDescriptor(process,'platform')!;
  const original=childProcess.execFileSync;
  const runner=vi.spyOn(childProcess,'execFileSync');
  onTestFinished(()=>{runner.mockRestore();syncBuiltinESMExports();Object.defineProperty(process,'platform',platform);});
  Object.defineProperty(process,'platform',{...platform,value:'darwin'});
  return {runner,original};
}

test('a hanging process birth probe has bounded argv and fails closed',ctx=>{
  const {runner,original}=darwinRunner(ctx);
  let observed:unknown;
  runner.mockImplementation(((file:unknown,args:unknown,options:unknown)=>{
    observed={file,args,options};
    // The injected child never finishes; the shorter timeout keeps the case cheap.
    return original(process.execPath,['-e','setInterval(() => {}, 1000)'],
      {encoding:'utf8',env:{},timeout:30,maxBuffer:4096,killSignal:'SIGKILL'});
  }) as typeof childProcess.execFileSync);
  syncBuiltinESMExports();
  let failure:unknown;
  try {snapshotBirth(123);} catch(error) {failure=error;}
  expect(observed).toMatchObject({file:'/bin/ps',args:['-p','123','-o','lstart='],
    options:{timeout:15_000,maxBuffer:4096,killSignal:'SIGKILL',encoding:'utf8',env:{LC_ALL:'C',TZ:'UTC'}}});
  expect(failure).toMatchObject({name:'SnapshotBirthError',message:'owner-unavailable'});
});

test('a failed process birth probe reports a named error',ctx=>{
  const {runner}=darwinRunner(ctx);
  runner.mockImplementation((()=>{throw Object.assign(Error('nonzero exit'),{status:1});}) as typeof childProcess.execFileSync);
  syncBuiltinESMExports();
  expect(()=>snapshotBirth(123)).toThrowError(expect.objectContaining({name:'SnapshotBirthError',message:'owner-unavailable'}));
});
