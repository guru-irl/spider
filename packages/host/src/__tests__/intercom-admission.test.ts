import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHostSessionFixture } from './fixtures/pi-events';
import { accentFixtureTheme } from './fixtures/accent-theme';
import { SessionManager, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { AdmissionGate } from '../roam/admission';
import { claimIdLock } from '@spider/herdr/sessions/id-lock';
import { paths } from '@spider/db-core';
import * as intercomApi from '@spider/intercom';
import type { IntercomBrokerPort } from '@spider/intercom';
import * as admission from '../roam/admission';
import spiderExtension from '../extension';
import { IntercomClient } from '../../../intercom/src/broker/client';
import * as brokerSpawn from '../../../intercom/src/broker/spawn';
import { startTestBroker, stopTestBroker, testTmpDir } from '../../../intercom/src/test-support';
import { deployEnrolled, setAdmission } from '@spider/roam/deploy-admission';

let root: string;
beforeEach(async () => {
  root = mkdtempSync(join(testTmpDir(), 'admission-'));
  const caseRoot = root, previousAgent = process.env.PI_CODING_AGENT_DIR, previousRoot = paths.globalRoot;
  process.env.PI_CODING_AGENT_DIR = root; paths.globalRoot = root;
  vi.stubEnv('SPIDER_GLOBAL_ROOT', root);
  let broker: ReturnType<typeof startTestBroker> | undefined;
  onTestFinished(async () => {
    if (broker) await stopTestBroker(broker);
    if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgent;
    paths.globalRoot = previousRoot;
    rmSync(caseRoot, { recursive: true, force: true });
  });
  execFileSync('git', ['init', '-q', root], { env: { ...process.env, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  // The test starts the real broker itself so its process is owned and reaped.
  vi.spyOn(brokerSpawn, 'spawnBrokerIfNeeded').mockResolvedValue(undefined);
  const child = startTestBroker(process.execPath, [resolve('dist/intercom/broker.mjs')], {
    env: { ...process.env, HOME: root, PI_CODING_AGENT_DIR: root }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  broker = child;
  await new Promise<void>((ready, reject) => {
    child.once('exit', code => reject(new Error(`Fixture broker exited ${code}`)));
    child.stdout.on('data', chunk => { if (String(chunk).includes('Intercom broker started')) ready(); });
  });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

function waitForReceipt(client: IntercomClient, id: string, status: string) {
  return new Promise<Parameters<Parameters<IntercomClient['onMessageReceipt']>[0]>[1]>(resolve => {
    const stop = client.onMessageReceipt((_from, receipt) => {
      if (receipt.messageId === id && receipt.status === status) { stop(); resolve(receipt); }
    });
  });
}

it('an admitted session never acknowledges a dropped inbound message as injected', async () => {
  vi.stubEnv('PI_SUBAGENT_CHILD', '0');
  const sessionManager = SessionManager.create(root, join(root, 'sessions'));
  sessionManager.appendMessage({ role: 'user', content: 'prior conversation', timestamp: 0 });
  const sessionId = sessionManager.getSessionId(), sessionFile = sessionManager.getSessionFile()!;
  vi.spyOn(admission, 'createAdmissionPorts').mockReturnValue({
    expectedEpoch: null,
    knownParticipant: () => false,
    warnOnce() {}, setContext() {},
    localMachine: async () => 'local.invalid',
    lock: async () => async () => {},
    load: async () => ({ home: null, states: [], origin: null, participating: false, captureSafe: true, unfinishedFreeze: false, initialConflict: false }),
  });
  const fixture = createHostSessionFixture({ cwd: root, sessionId, sessionName: 'admitted-target', sessionManager, hasUI: false });
  const { pi, ctx, hooks, sent } = fixture;
  ctx.mode = 'rpc';
  Object.assign(ctx.ui, { theme: accentFixtureTheme() });
  const sender = new IntercomClient();
  try {
    const now = Date.now();
    await sender.connect({ cwd: root, name: 'sender', model: 'fixture', pid: process.pid, startedAt: now, lastActivity: now }, 'sender');
    const joined = once(sender, 'session_joined');
    await spiderExtension(pi as never);
    for (const handler of hooks.get('session_start') ?? []) await handler({ reason: 'startup' }, ctx);
    const gateResults = await Promise.all((hooks.get('tool_call') ?? []).map(handler => handler({ toolName: 'intercom', input: { action: 'list' } }, ctx)));
    expect(gateResults).not.toContainEqual(expect.objectContaining({ block: true }));
    expect((await joined)[0]).toMatchObject({ id: sessionId });
    const droppedReceipts: string[] = [];
    sender.onMessageReceipt((_from, receipt) => { if (receipt.messageId === 'fixture-dropped') droppedReceipts.push(receipt.status); });
    const injected = waitForReceipt(sender, 'fixture-message', 'injected');
    expect((await sender.send(sessionId, { messageId: 'fixture-message', text: 'fixture message' })).delivered).toBe(true);
    const evidence = (await injected).evidence;
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ customType: 'intercom_message', details: { message: { id: 'fixture-message' } } });
    expect(existsSync(sessionFile)).toBe(true);
    const persistedEntries = SessionManager.open(sessionFile).getEntries();
    const persistedMessage = persistedEntries.find(entry => entry.type === 'custom_message' && entry.customType === 'intercom_message');
    expect(persistedMessage).toMatchObject({ details: { message: { id: 'fixture-message' } } });
    expect(evidence).toMatchObject({ kind: 'entry', entryId: persistedMessage?.id, sessionId });
    fixture.setPersistMessages(false);
    const delivered = new Promise<void>(resolve => pi.on('message_end', () => resolve()));
    const unknown = waitForReceipt(sender, 'fixture-dropped', 'unknown');
    expect((await sender.send(sessionId, { messageId: 'fixture-dropped', text: 'fixture message' })).delivered).toBe(true);
    await delivered;
    expect(sent).toHaveLength(2);
    for (const handler of hooks.get('agent_settled') ?? []) await handler({}, ctx);
    await unknown;
    expect(droppedReceipts).not.toContain('injected');
    expect(SessionManager.open(sessionFile).getEntries()).toEqual(persistedEntries);
  } finally {
    await sender.disconnect();
    for (const handler of hooks.get('session_shutdown') ?? []) await handler({ reason: 'quit' }, ctx);
  }
}, 5000);

it.each([
  ['duplicate', 'startup'], ['duplicate', 'broker'], ['duplicate', 'delivery'],
  ['frozen', 'startup'], ['frozen', 'broker'], ['frozen', 'delivery'],
  ['foreign', 'startup'], ['foreign', 'broker'], ['foreign', 'delivery'],
] as const)('blocks %s session intercom %s without deploy enrollment', async (refusal, operation) => {
  vi.stubEnv('PI_SUBAGENT_CHILD', '0');
  expect(deployEnrolled(root)).toBe(false);
  const sessionManager = SessionManager.create(root, join(root, 'sessions'));
  sessionManager.appendMessage({ role: 'user', content: 'owned transcript', timestamp: 0 });
  const sessionId = sessionManager.getSessionId(), sessionFile = sessionManager.getSessionFile()!;
  const baseline = readFileSync(sessionFile, 'utf8');
  const lockRoot = join(root, `id-lock-${sessionId}`);
  const probe = async () => ({ kind: 'live' as const, startIdentity: 'owner' });
  const ownerLock = refusal === 'duplicate'
    ? await claimIdLock(lockRoot, sessionId, { pid: 101, startIdentity: 'owner' }, probe, { bootId: async () => 'fixture-boot' }) : undefined;
  let released = false;
  const releaseOwner = async () => { if (ownerLock && !released) { released = true; await ownerLock.release(); } };
  onTestFinished(releaseOwner);
  const ports: ReturnType<typeof admission.createAdmissionPorts> = {
    expectedEpoch: null, knownParticipant: () => refusal !== 'duplicate', warnOnce() {}, setContext() {},
    localMachine: async () => 'origin.invalid', lock: async () => async () => {},
    ...(ownerLock ? { lockSessionId: async (id: string) => {
      const lock = await claimIdLock(lockRoot, id, { pid: 102, startIdentity: 'contender' }, probe, { bootId: async () => 'fixture-boot' });
      return () => lock.release();
    } } : {}),
    load: async () => refusal !== 'duplicate'
      ? { home: { sessionId, machineId: refusal === 'foreign' ? 'remote.invalid' : 'origin.invalid', epoch: 3, moveId: null, updatedAt: 1 },
        states: [{ sessionId, epoch: 3, state: refusal === 'foreign' ? 'active' : 'frozen', moveId: refusal === 'foreign' ? null : 'move-1', freezeSeq: refusal === 'foreign' ? null : 1 }],
        origin: 'origin.invalid', participating: true, captureSafe: true, unfinishedFreeze: refusal === 'frozen', initialConflict: false }
      : { home: null, states: [], origin: null, participating: false, captureSafe: true, unfinishedFreeze: false, initialConflict: false },
  };
  vi.spyOn(admission, 'createAdmissionPorts').mockReturnValue(ports);
  const realAdmission = admission.registerAdmission;
  let gate: AdmissionGate | undefined, mailbox: ExtensionAPI | undefined, connect: IntercomBrokerPort | undefined, starts = 0;
  vi.spyOn(admission, 'registerAdmission').mockImplementation((...args) => { gate = realAdmission(...args); return gate; });
  const realIntercom = intercomApi.registerIntercomOnce;
  vi.spyOn(intercomApi, 'registerIntercomOnce').mockImplementation((api, port, v0, warning, accent, history) => {
    mailbox = api; connect = port;
    const observed = new Proxy(api, { get(target, key, receiver) {
      if (key === 'on') return (name: string, handler: (...args: any[]) => unknown) => (target.on as any)(name, (...args: any[]) => {
        if (name === 'session_start') starts++;
        return handler(...args);
      });
      return Reflect.get(target, key, receiver);
    } });
    return realIntercom(observed, port, v0, warning, accent, history);
  });
  const fixture = createHostSessionFixture({ cwd: root, sessionId, sessionName: 'refused', sessionManager });
  Object.assign(fixture.ctx.ui, { theme: accentFixtureTheme() });
  const owner = new IntercomClient(), sender = new IntercomClient(), duplicate = new IntercomClient();
  try {
    await spiderExtension(fixture.pi as never);
    for (const handler of fixture.hooks.get('session_start') ?? []) await handler({ reason: 'startup' }, fixture.ctx);
    expect(gate?.inspect().kind).toBe(refusal === 'frozen' ? 'control-only' : 'blocked');
    expect(gate?.inspect().blockers[0]?.detail).toContain(refusal === 'duplicate' ? 'Cannot lock this session' : refusal === 'frozen' ? 'frozen for a move' : 'This session is at remote.invalid');
    expect(mailbox).toBeDefined(); expect(connect).toBeDefined();
    if (operation === 'startup') {
      expect(starts).toBe(0);
    } else if (operation === 'broker') {
      const now = Date.now(), info = { cwd: root, model: 'fixture', pid: process.pid, startedAt: now, lastActivity: now };
      await owner.connect({ ...info, name: 'owner' }, sessionId);
      await sender.connect({ ...info, name: 'sender' }, `sender-${sessionId}`);
      const denied = await connect!(async () => { await duplicate.connect({ ...info, name: 'refused' }, sessionId); }).then(() => false, () => true);
      expect(denied).toBe(true);
      expect((await sender.listSessions()).find(row => row.id === sessionId)?.name).toBe('owner');
      const delivered = once(owner, 'message');
      expect((await sender.send(sessionId, { messageId: 'owned-mail', text: 'for the owner' })).delivered).toBe(true);
      const [, message] = await delivered;
      expect(message.id).toBe('owned-mail');
    } else {
      expect(() => mailbox!.sendMessage({ customType: 'intercom_message', content: 'refused mail', display: true }, { triggerTurn: true }))
        .toThrow(admission.AdmissionClosedError);
      expect(fixture.sent).toEqual([]);
    }
    expect(readFileSync(sessionFile, 'utf8')).toBe(baseline);
  } finally {
    await Promise.all([owner.disconnect(), sender.disconnect(), duplicate.disconnect()]);
    for (const handler of fixture.hooks.get('session_shutdown') ?? []) await handler({ reason: 'quit' }, fixture.ctx);
    await releaseOwner();
  }
}, 5000);

it('delivers only the matching reply to an admitted ask during maintenance', async () => {
  vi.stubEnv('PI_SUBAGENT_CHILD','0');
  mkdirSync(join(root,'roam'),{mode:0o700});
  writeFileSync(join(root,'roam','config.json'),'{}',{mode:0o600});
  const manager=SessionManager.create(root,join(root,'sessions'));
  manager.appendMessage({role:'user',content:'question',timestamp:0});
  const sessionId=manager.getSessionId();
  vi.spyOn(admission,'createAdmissionPorts').mockReturnValue({expectedEpoch:null,knownParticipant:()=>false,warnOnce(){},setContext(){},
    localMachine:async()=> 'local.invalid',lock:async()=>async()=>{},
    load:async()=>({home:null,states:[],origin:null,participating:false,captureSafe:true,unfinishedFreeze:false,initialConflict:false})});
  const f=createHostSessionFixture({cwd:root,sessionId,sessionName:'asker',sessionManager:manager});
  f.ctx.mode='rpc';
  Object.assign(f.ctx.ui,{theme:accentFixtureTheme()});
  const peer=new IntercomClient(), intruder=new IntercomClient(), abort=new AbortController();
  let pending:Promise<any>|undefined;
  try {
    const now=Date.now(), info={cwd:root,model:'fixture',pid:process.pid,startedAt:now,lastActivity:now};
    await peer.connect({...info,name:'peer'},'peer');
    await intruder.connect({...info,name:'intruder'},'intruder');
    const joined=once(peer,'session_joined');
    await spiderExtension(f.pi as never);
    for(const handler of f.hooks.get('session_start')??[]) await handler({reason:'startup'},f.ctx);
    await joined;
    for(const handler of f.hooks.get('turn_start')??[]) await handler({},f.ctx);
    const tool=(f.pi as typeof f.pi & {getAllTools():Array<{name:string;execute:(...args:any[])=>Promise<any>}>}).getAllTools().find(t=>t.name==='intercom')!;
    const question=once(peer,'message');
    pending=tool.execute('ask',{action:'ask',to:'peer',message:'question'},abort.signal,undefined,f.ctx);
    const [,ask]=await question;
    await setAdmission(root,'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','closed');
    expect(await intruder.send(sessionId,{messageId:'spoof',text:'wrong sender',replyTo:ask.id})).toMatchObject({delivered:false});
    const refused=waitForReceipt(peer,'new-work','unknown');
    await peer.send(sessionId,{messageId:'new-work',text:'new work'});
    await refused;
    await peer.send(sessionId,{messageId:'answer',text:'the answer',replyTo:ask.id});
    const result=await Promise.race([pending,new Promise<never>((_,reject)=>setTimeout(()=>reject(Error('reply not delivered')),800))]);
    expect(result.content[0].text).toContain('the answer');
    expect(f.sent).toEqual([]);
  } finally {
    abort.abort(); await pending?.catch(()=>{});
    await Promise.all([peer.disconnect(),intruder.disconnect()]);
    for(const handler of f.hooks.get('session_shutdown')??[]) await handler({reason:'quit'},f.ctx);
  }
},5000);

it('does not receive or save broker mail after a running session freezes', async () => {
  vi.stubEnv('PI_SUBAGENT_CHILD', '0');
  expect(deployEnrolled(root)).toBe(false);
  const sessionManager = SessionManager.create(root, join(root, 'sessions'));
  sessionManager.appendMessage({ role: 'user', content: 'owned transcript', timestamp: 0 });
  const sessionId = sessionManager.getSessionId(), sessionFile = sessionManager.getSessionFile()!;
  vi.spyOn(admission, 'createAdmissionPorts').mockReturnValue({
    expectedEpoch: null, knownParticipant: () => true, warnOnce() {}, setContext() {},
    localMachine: async () => 'origin.invalid', lock: async () => async () => {},
    load: async () => ({ home: null,
      states: [{ sessionId, epoch: 1, state: 'active', moveId: null, freezeSeq: null }],
      origin: 'origin.invalid', participating: true, captureSafe: true, unfinishedFreeze: false, initialConflict: false }),
  });
  const realAdmission = admission.registerAdmission;
  let gate: AdmissionGate | undefined;
  vi.spyOn(admission, 'registerAdmission').mockImplementation((...args) => { gate = realAdmission(...args); return gate; });
  const fixture = createHostSessionFixture({ cwd: root, sessionId, sessionName: 'freezing-target', sessionManager, hasUI: false });
  fixture.ctx.mode = 'rpc';
  Object.assign(fixture.ctx.ui, { theme: accentFixtureTheme() });
  const sender = new IntercomClient(), receipts: Array<{ messageId: string; status: string }> = [];
  sender.onMessageReceipt((_from, receipt) => receipts.push(receipt));
  try {
    const now = Date.now();
    await sender.connect({ cwd: root, name: 'sender', model: 'fixture', pid: process.pid, startedAt: now, lastActivity: now }, `sender-${sessionId}`);
    const joined = once(sender, 'session_joined');
    await spiderExtension(fixture.pi as never);
    for (const handler of fixture.hooks.get('session_start') ?? []) await handler({ reason: 'startup' }, fixture.ctx);
    expect(gate?.inspect().kind).toBe('ordinary');
    expect((await joined)[0]).toMatchObject({ id: sessionId });
    const injected = waitForReceipt(sender, 'before-freeze', 'injected');
    const before = await sender.send(sessionId, { messageId: 'before-freeze', text: 'admitted mail' });
    expect(before).toMatchObject({ delivered: true });
    await injected;
    expect(fixture.sent).toHaveLength(1);
    await gate!.freeze('move-1', 1);
    const baseline = readFileSync(sessionFile, 'utf8');
    const unknown = waitForReceipt(sender, 'after-freeze', 'unknown');
    expect((await sender.send(sessionId, { messageId: 'after-freeze', text: 'refused mail' })).delivered).toBe(true);
    await unknown;
    expect(receipts.filter(row => row.messageId === 'after-freeze').map(row => row.status)).toEqual(['unknown']);
    expect(fixture.sent).toHaveLength(1);
    expect(readFileSync(sessionFile, 'utf8')).toBe(baseline);
  } finally {
    await sender.disconnect();
    for (const handler of fixture.hooks.get('session_shutdown') ?? []) await handler({ reason: 'quit' }, fixture.ctx);
  }
}, 5000);
