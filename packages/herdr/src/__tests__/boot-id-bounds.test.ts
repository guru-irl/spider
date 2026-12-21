import { expect, test, vi } from 'vitest';
import { localBootId } from '../sessions/id-lock';

const command=vi.hoisted(()=>vi.fn());
vi.mock('node:child_process',async importOriginal=>{
  const actual=await importOriginal<typeof import('node:child_process')>();
  const execFile=Object.assign(vi.fn(),{[Symbol.for('nodejs.util.promisify.custom')]:command});
  return {...actual,execFile};
});

test('the system boot probe uses fixed argv and bounded output',async ({onTestFinished})=>{
  onTestFinished(()=>{command.mockReset();});
  command.mockResolvedValue({stdout:' boot-uuid\n',stderr:''});
  await expect(localBootId({platform:'darwin'})).resolves.toBe('boot-uuid');
  expect(command).toHaveBeenCalledWith('/usr/sbin/sysctl',['-n','kern.bootsessionuuid'],{
    encoding:'utf8',env:{LC_ALL:'C',TZ:'UTC'},timeout:15_000,maxBuffer:4096,killSignal:'SIGKILL',
  });
});

test('a hanging system boot command cannot hold the reader',async ({onTestFinished})=>{
  vi.useFakeTimers();
  onTestFinished(()=>{vi.useRealTimers();command.mockReset();});
  command.mockImplementation(()=>new Promise(()=>{}));
  const result=localBootId({platform:'darwin'}).then(value=>value,error=>error);
  await vi.advanceTimersByTimeAsync(15_000);
  const observed=await Promise.race([result,Promise.resolve(null)]);
  expect(observed).toMatchObject({name:'BootIdUnavailableError',message:'boot-id-unavailable'});
  expect(command).toHaveBeenCalledOnce();
});

test('a hanging macOS boot reader is bounded and fails closed',async ({onTestFinished})=>{
  vi.useFakeTimers();
  onTestFinished(()=>{vi.useRealTimers();});
  const readSysctl=vi.fn(()=>new Promise<string>(()=>{}));
  const result=localBootId({platform:'darwin',readSysctl}).then(value=>value,error=>error);
  await vi.advanceTimersByTimeAsync(15_000);
  const observed=await Promise.race([result,Promise.resolve(null)]);
  expect(observed).toMatchObject({name:'BootIdUnavailableError',message:'boot-id-unavailable'});
  expect(readSysctl).toHaveBeenCalledWith('kern.bootsessionuuid');
});

test('a failed macOS boot reader reports a named error',async()=>{
  const readSysctl=async()=>{throw Error('nonzero exit');};
  await expect(localBootId({platform:'darwin',readSysctl})).rejects.toMatchObject({name:'BootIdUnavailableError',message:'boot-id-unavailable'});
});

test('a successful injected boot reader preserves its UUID',async()=>{
  await expect(localBootId({platform:'darwin',readSysctl:async()=> ' abc-123\n'})).resolves.toBe('abc-123');
});
