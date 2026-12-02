import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, realpathSync, chmodSync } from "node:fs";
import { ensurePrivateStoreLink, mapWorkspace } from "@spider/db-core/roam/repo-map";
import { openDbAt } from "@spider/db-core";
import { contextRelocateFixture, mac as origin, destination as receiver, id as movingSession, source as otherPeer } from "./fixtures/stopped-relocate";
import type { MachineId, StoreKey } from "@spider/db-core/roam/types";
import { replicaPath } from "@spider/db-core/roam/catalog";
import { createSync } from "../sync";
import { captureLocalSession } from "../relocate/transfer";
import { execFileSync } from "node:child_process";
import { afterEach } from "vitest";
import * as spawn from "@spider/intercom/broker/spawn";
import * as broker from "@spider/intercom/broker/roam-link-client";
import { main } from "../cli";
import * as runtime from "../runtime";
import * as hostConfig from "../host-config";
import { createReplica } from "@spider/db-core/testutil";
import { readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { createHomeStore } from "../relocate/home";
import { recordLocation } from "@spider/db-core/roam/catalog";
import { createStorePort } from "../stores";
import { DEFAULT_LIMITS, disabledIntercom } from "../contracts";
import { inspectLocalSource, inspectLocalDestination, seedLocalPlacement } from "../relocate/local";
import type { RelocateAdapterOptions } from "../relocate/types";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import { openJournal } from "../journal";
import { createRelocateJournal } from "../relocate/journal";
import { relocate } from "../relocate/relocate";
import { createV0SyncTransport, handleRelocateAgent } from "../relocate/remote";
import { createRelocateAdapters } from "../relocate/adapters";
import { assignInitialHome, casHome } from "../homes";
import type { Peer, Transport } from "../contracts";
import type { CapturedSession, RelocateCheckpoint, RelocateHome, RelocateId, RelocatePorts, SessionId } from "../relocate/types";
import { assertSafeHistories, deferred, destination as fakeDestination, ports as fakePorts, request as fakeRequest, state as fakeState } from "./relocate-fakes";
it("does not commit or start while the linked store lacks the session row", async () => {
  const f = await contextRelocateFixture();
  const required = deferred(), release = deferred();
  f.hooks(async (input, run) => {
    if (input.kind === "data" && input.operation.kind === "import" && String(input.operation.args.storeKey).startsWith("worktree:")) {
      required.resolve();
      await release.promise;
    }
    return run();
  });
  const call = f.relocate();
  try {
    expect(await Promise.race([required.promise.then(() => "held"), call]), "the public move never reached its required batch").toBe("held");
    const home = await f.runtime.homes.read(movingSession);
    expect(home).toMatchObject({ state: "moving", machineId: origin, epoch: 2 });
    expect(f.launches).toHaveLength(0);
    expect(f.artifactKinds()).toEqual(["session"]);
  } finally { release.resolve(); await call; }
  expect(await call).toMatchObject({ ok: true, value: { home: { state: "running", machineId: receiver, epoch: 3 } } });
  expect(f.launches).toEqual([receiver]);
  f.withPiStores(true, (project, repo) => {
    expect(project.prepare("SELECT origin_machine FROM sessions WHERE id=?").pluck().get(movingSession)).toBe(origin);
    expect(repo.prepare("SELECT content FROM memory WHERE uuid='hub-memory'").pluck().get()).toBe("hub memory");
  });
});

it.each(["decoy", "wrong origin"] as const)("keeps the home moving with a covering cursor and a %s row", async fault => {
  const f = await contextRelocateFixture();
  if (fault === "decoy") {
    const decoy = openDbAt(join(f.box.root, "decoy.db"), "worktree");
    try { decoy.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(movingSession, origin); }
    finally { decoy.close(); }
    f.box.db.prepare("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,1,1)")
      .run(f.arrival, f.arrival, join(f.box.root, "decoy.db"));
  }
  let edited = false;
  f.hooks(async (input, run) => {
    const reply = await run();
    if (input.kind === "data" && input.operation.kind === "import") {
      const args = input.operation.args;
      if (String(args.storeKey).startsWith("worktree:")) {
        f.boxStore(args.storeKey as StoreKey, db => {
          const { senderStream, through } = args.header as { senderStream: string; through: number };
          expect(db.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=? AND peer_stream=?").pluck().get(origin, senderStream)).toBe(through);
          const statement = fault === "decoy" ? "DELETE FROM sessions WHERE id=?" : "UPDATE sessions SET origin_machine=? WHERE id=?";
          const result = db.prepare(statement).run(...(fault === "decoy" ? [movingSession] : [otherPeer, movingSession]));
          expect(result.changes).toBe(1);
          edited = true;
        });
      }
    }
    return reply;
  });
  expect(await f.relocate()).toMatchObject({ ok: false, home: { state: "moving", epoch: 2 }, refusal: { code: "install-failed" } });
  expect(edited).toBe(true);
  expect(f.launches).toEqual([]);
});

it("rejects an unrelated repo key, wrong moving epoch, and wrong hub for a keyed batch", async () => {
  const f = await contextRelocateFixture();
  const rogue = "repo:unrelated";
  ensurePrivateStoreLink(f.box.db, rogue, receiver);
  const refusals: unknown[] = [];
  f.hooks(async (input, run) => {
    const move = (input as unknown as { move?: { hubMachineId: string; moveId: string; movingEpoch: number } }).move;
    if (input.kind === "data" && input.operation.kind === "cursor" && move && !refusals.length) {
      for (const [args, context] of [
        [{ ...input.operation.args, storeKey: rogue }, move],
        [input.operation.args, { ...move, movingEpoch: move.movingEpoch + 1 }],
        [input.operation.args, { ...move, hubMachineId: otherPeer }],
      ] as const) {
        refusals.push(await f.boxCall({ ...input, move: context, operation: { ...input.operation, args } }));
      }
    }
    return run();
  });
  expect(await f.relocate()).toMatchObject({ ok: true });
  expect(refusals).toHaveLength(3);
  for (const reply of refusals) expect(reply).toMatchObject({ ok: false, refusal: { code: "home-conflict" } });
});

const hub = "11111111-1111-4111-8111-111111111111" as MachineId;
const box = "22222222-2222-4222-8222-222222222222" as MachineId;
const id = "33333333-3333-4333-8333-333333333333" as SessionId;
function checkpoint(): RelocateCheckpoint {
  const source = {sessionId:id,machineId:hub,epoch:1,moveId:null,updatedAt:1,state:"running" as const,destination:null};
  const placement = {sessionId:id,machineId:hub,repoKey:"repo",workspaceId:"workspace",repository:"/source",cwd:"/source/sub",file:"/sessions/source.jsonl",stores:["global" as const],historyMachine:hub};
  return {plan:{moveId:"v0-journal" as RelocateId,source,sourcePlacement:placement,destinationPlacement:{...placement,machineId:box,repository:"/destination",cwd:"/destination/sub",file:"/sessions/destination.jsonl"},destinationPrerequisites:[],startedAt:1},completed:["check"],captured:null,installed:null,terminal:null,result:null};
}
const fixtures: {close():void}[] = [];
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllEnvs();for(const f of fixtures.splice(0).reverse())f.close();});
function adapterFixture() {
 const global=createReplica("global",hub),repo=createReplica("repo",hub),worktree=createReplica("worktree",hub);fixtures.push(global,repo,worktree);
 const root=join(global.root,"checkout");mkdirSync(root);
 const run:RelocateAdapterOptions["git"]["run"]=async(cwd,argv,opts)=>execFileSync(argv[0],[...argv.slice(1)],{cwd,input:opts?.stdin,env:{...process.env,GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:"/dev/null",GIT_AUTHOR_NAME:"Fixture",GIT_AUTHOR_EMAIL:"fixture@example.invalid",GIT_COMMITTER_NAME:"Fixture",GIT_COMMITTER_EMAIL:"fixture@example.invalid",...opts?.env}});
 execFileSync("git",["init","-b","main",root]);writeFileSync(join(root,"file.txt"),"base\n");execFileSync("git",["-C",root,"add","."]);execFileSync("git",["-C",root,"-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-m","base"]);
 mkdirSync(join(root,"sub"));const file=join(global.root,"session.jsonl");writeFileSync(file,JSON.stringify({type:"session",version:3,id,cwd:join(root,"sub"),timestamp:"2020-01-01T00:00:00Z"})+"\n"+JSON.stringify({type:"message",id:"entry-1",parentId:null,timestamp:"2020-01-01T00:00:00Z",message:{role:"user",content:[{type:"text",text:"synthetic"}]}})+"\n");
 global.db.prepare("INSERT INTO roam_repo_maps(repo_key,path,worktree_command_json) VALUES ('fixture-repo',?,NULL)").run(root);
 global.db.prepare("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES ('fixture-repo','fixture-workspace',?)").run(root);
 writeLocal(global.db,"mapping-redirect",repo.storeKey,repo.db.raw.name);writeLocal(global.db,"mapping-redirect",worktree.storeKey,worktree.db.raw.name);
 worktree.db.prepare("INSERT INTO sessions(id,name,started_at) VALUES (?, 'synthetic',1)").run(id);worktree.db.prepare("INSERT INTO roam_sessions(session_id,epoch,state) VALUES (?,1,'active')").run(id);
 recordLocation(global.db,{sessionId:id,stores:["global",repo.storeKey,worktree.storeKey],home:{sessionId:id,machineId:hub,epoch:1,moveId:null,updatedAt:1},file,cwd:join(root,"sub")});
 const config={enabled:true,role:"hub" as const,machineId:hub,hubMachineId:hub,peers:[],discoveryRoots:[],coreUnit:"core",syncMs:10000,limits:DEFAULT_LIMITS,intercom:disabledIntercom()};
 const journal=openJournal(join(global.root,"journal.db")),git={run,journal,limits:DEFAULT_LIMITS,scratch:join(global.root,"git"),worktreeCommand:null};
 const options:RelocateAdapterOptions={root:global.root,config,globalDb:global.db,homes:{read:async()=>null,list:async()=>[],initialize:async()=>({...checkpoint().plan.source,state:"running" as const}),compareAndSwap:async()=>({kind:"conflict",home:null})},journal,sync:{start(){},stop(){},sync:async()=>[],barriers:async()=>true},transport:{resolve:async p=>p,bootstrapProbe:async()=>{throw new Error("unused");},exec:async()=>{throw new Error("unexpected remote");},run:async()=>({terminal:"t"}),read:async()=>Buffer.alloc(0),write:async()=>{}},clock:{now:()=>1,later:()=>()=>{}},git,workspaceImport:{...git,resolveCommonRepository:async()=>root,lastExportedSnapshot:async()=>null,verifiedArtifactPath:async()=>null},limits:DEFAULT_LIMITS};
 return {options,global,repo,worktree,root,file};
}
const fenceId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const fenceInput = { kind: "fenceResident", sourceMachineId: box, hubMachineId: hub, sessionId: id, fenceId } as const;
const fenceAck = { ...fenceInput, ok: true };
function fenceAgent(root: string) {
  const dir = join(realpathSync(root), "agent");
  mkdirSync(dir, { mode: 0o700 });
  vi.spyOn(hostConfig, "loadHerdrConfig").mockReturnValue({ agentDirectory: dir, core: { binary: "/fixture/hc" } } as ReturnType<typeof hostConfig.loadHerdrConfig>);
  vi.stubEnv("PI_CODING_AGENT_DIR", dir);
  return dir;
}

it.each(["exact", "wrong-token", "revoked"])("requires a pinned box fence acknowledgement (%s)", async reply => {
  const f = adapterFixture();
  const peer: Peer = { machineId: box, alias: "peer.invalid", node: "/node", pi: "/pi", cli: "/cli", core: "/core", globalRoot: "/remote" };
  f.options.config = { ...f.options.config, peers: [peer] };
  const handle = { ...peer };
  f.options.transport.resolve = async () => handle;
  const exec = vi.spyOn(f.options.transport, "exec").mockImplementation(async () => {
    if (reply === "revoked") f.options.config = { ...f.options.config, peers: [] };
    return Buffer.from(JSON.stringify(reply === "wrong-token" ? { ...fenceAck, fenceId: "another" } : fenceAck));
  });
  expect(await createRelocateAdapters(f.options).ports.fenceResident(box, id, fenceId)).toMatchObject({ ok: reply === "exact" });
  expect(exec).toHaveBeenCalledOnce();
  expect(exec.mock.calls[0][0]).toBe(handle);
  expect(exec.mock.calls[0][1]).toEqual(["roam", "agent", "--v0", "resident-fence"]);
  expect(JSON.parse(exec.mock.calls[0][2]!.stdin!.toString())).toEqual(fenceInput);
});

it("tells the operator which release is needed when the source cannot fence", async () => {
  const f = adapterFixture();
  f.options.config = { ...f.options.config, peers: [{ machineId: box, alias: "peer.invalid", node: "/node", pi: "/pi", cli: "/cli", core: "/core", globalRoot: "/remote" }] };
  f.options.transport.exec = async () => { throw new Error("unsupported private command"); };
  expect(await createRelocateAdapters(f.options).ports.fenceResident(box, id, fenceId)).toMatchObject({
    ok: false, refusal: { code: "source-unreachable", nextStep: expect.stringContaining("current roaming release") },
  });
});

it("surfaces a correlated startup failure from the box", async () => {
  const f = adapterFixture();
  f.options.config = { ...f.options.config, peers: [{ machineId: box, alias: "peer.invalid", node: "/node", pi: "/pi", cli: "/cli", core: "/core", globalRoot: "/remote" }] };
  f.options.transport.exec = async () => Buffer.from(JSON.stringify({ ...fenceInput, ok: false, reason: "broker-start-failed" }));
  expect(await createRelocateAdapters(f.options).ports.fenceResident(box, id, fenceId)).toMatchObject({
    ok: false, refusal: { message: expect.stringMatching(/could not start/), nextStep: expect.stringContaining("doctor") },
  });
});

it.each(["exact", "unfence", "not-box", "wrong-hub", "wrong-destination", "agent-dir-mismatch", "non-private", "unsafe-directory", "start-failed", "not-acknowledged"])("validates private resident fence ingress (%s)", async test => {
  const f = adapterFixture();
  const { root, config } = f.options;
  vi.spyOn(runtime, "readLocalIdentity").mockReturnValue({ ...config, machineId: box, role: test === "not-box" ? "hub" : "box" });
  const agentDirectory = fenceAgent(f.options.root);
  if (test === "unsafe-directory") chmodSync(agentDirectory, 0o777);
  vi.spyOn(spawn, "spawnBrokerIfNeeded").mockImplementation(async () => {
    if (test === "start-failed") throw new Error("failed to start");
  });
  vi.stubEnv("PI_CODING_AGENT_DIR", test === "agent-dir-mismatch" ? "/other/agent" : agentDirectory);
  const brokerCall = vi.spyOn(broker, "requestLinkBroker").mockImplementation(async (_dir, request) => request.kind === "ready"
    ? { kind: "ready", brokerInstanceId: "broker-instance" }
    : { kind: "residentFence", sessionId: id, fenceId, ok: test !== "not-acknowledged" });
  const out = vi.fn(), err = vi.fn();
  const input = { ...fenceInput, kind: test === "unfence" ? "unfenceResident" : fenceInput.kind,
    hubMachineId: test === "wrong-hub" ? box : hub, sourceMachineId: test === "wrong-destination" ? hub : box };
  const code = await main([...(test === "non-private" ? [] : ["--global-root", root]), "roam", "agent", "--v0", "resident-fence"],
    { out, err }, { stdin: Buffer.from(JSON.stringify(input)) });
  const allowed = test === "exact" || test === "unfence";
  const startupFailure = test === "start-failed" || test === "unsafe-directory";
  expect(code).toBe(allowed || startupFailure ? 0 : 2);
  if (allowed) {
    expect(JSON.parse(out.mock.calls[0][0])).toEqual({ ...input, ok: true });
    expect(brokerCall.mock.calls[1]).toEqual([agentDirectory, {
      kind: input.kind, sessionId: id, fenceId, expectedBrokerInstanceId: "broker-instance",
    }, expect.any(AbortSignal)]);
  } else if (startupFailure) {
    expect(JSON.parse(out.mock.calls[0][0])).toEqual({ ...input, ok: false, reason: "broker-start-failed" });
    expect(brokerCall).not.toHaveBeenCalled();
    if (test === "unsafe-directory") expect(spawn.spawnBrokerIfNeeded).not.toHaveBeenCalled();
  } else {
    expect(out).not.toHaveBeenCalled();
    if (test !== "not-acknowledged") expect(brokerCall).not.toHaveBeenCalled();
  }
});

it("uses the hub's local broker and never a remote helper for a local fence", async () => {
  const f = adapterFixture();
  const agentDirectory = fenceAgent(f.options.root);
  vi.spyOn(spawn, "spawnBrokerIfNeeded").mockResolvedValue();
  const call = vi.spyOn(broker, "requestLinkBroker").mockImplementation(async (_dir, request) => request.kind === "ready"
    ? { kind: "ready", brokerInstanceId: "broker-instance" }
    : { kind: "residentFence", sessionId: id, fenceId, ok: true });
  const exec = vi.spyOn(f.options.transport, "exec");
  expect(await createRelocateAdapters(f.options).ports.fenceResident(hub, id, fenceId)).toEqual({ ok: true, value: undefined });
  expect(call.mock.calls[1]).toEqual([agentDirectory, { kind: "fenceResident", sessionId: id, fenceId,
    expectedBrokerInstanceId: "broker-instance" }, expect.any(AbortSignal)]);
  expect(exec).not.toHaveBeenCalled();
  call.mockClear();
  f.options.config = { ...f.options.config, role: "box" };
  expect(await createRelocateAdapters(f.options).ports.fenceResident(hub, id, fenceId)).toMatchObject({ ok: false });
  expect(call).not.toHaveBeenCalled();
});

it("starts an idle source broker and records the resident fence before initializing a home", async () => {
  const f = adapterFixture(), dir = fenceAgent(f.options.root);
  const marker = join(dir, "resident-fence");
  let ready = false;
  vi.spyOn(spawn, "spawnBrokerIfNeeded").mockImplementation(async (_command, _args, options) => {
    ready = options?.agentDir === dir;
  });
  vi.spyOn(broker, "requestLinkBroker").mockImplementation(async (_dir, request) => {
    if (!ready) return { kind: "refused", code: "unreachable" };
    if (request.kind === "ready") return { kind: "ready", brokerInstanceId: "instance" };
    if (request.kind !== "fenceResident") throw new Error("unexpected request");
    writeFileSync(marker, request.fenceId);
    return { kind: "residentFence", sessionId: request.sessionId, fenceId: request.fenceId, ok: true };
  });
  const homes = createHomeStore({ db: f.global.db, hubMachineId: hub, localMachineId: hub });
  f.options.homes = { ...homes, async initialize(...args) {
    expect(readFileSync(marker, "utf8")).toMatch(/^[a-f0-9-]{36}$/);
    return homes.initialize(...args);
  } };
  const { ports } = createRelocateAdapters(f.options);
  expect(await relocate({ sessionId: id, destinationMachine: hub }, { ...ports, unlabelledLocalRunner: async () => 12345 }))
    .toMatchObject({ ok: true, value: { disposition: "already-home" } });
  expect(await homes.read(id)).toMatchObject({ machineId: hub, epoch: 1 });
});

it("moves a first-home session from an idle box through the private fence helper", async () => {
  const f = adapterFixture(), root = f.options.root, dir = fenceAgent(root);
  vi.stubEnv("SPIDER_GLOBAL_ROOT", undefined);
  const peer: Peer = { machineId: box, alias: "peer.invalid", node: "/node", pi: "/pi", cli: "/cli", core: "/core", globalRoot: root };
  f.options.config = { ...f.options.config, peers: [peer] };
  vi.spyOn(runtime, "readLocalIdentity").mockReturnValue({ ...f.options.config, machineId: box, role: "box", peers: [] });
  f.options.transport.exec = async (target, argv, options) => {
    const out: string[] = [];
    const exit = await main(["--global-root", target.globalRoot, ...argv], { out: chunk => out.push(chunk), err() {} }, { stdin: options.stdin });
    if (exit !== 0) throw new Error("fence helper refused");
    return Buffer.from(out.join(""));
  };
  const marker = join(dir, "resident-fence");
  let ready = false;
  vi.spyOn(spawn, "spawnBrokerIfNeeded").mockImplementation(async (_command, _args, options) => {
    ready = options?.agentDir === dir && options?.env?.SPIDER_GLOBAL_ROOT === root;
  });
  vi.spyOn(broker, "requestLinkBroker").mockImplementation(async (_dir, request) => {
    if (!ready) return { kind: "refused", code: "unreachable" };
    if (request.kind === "ready") return { kind: "ready", brokerInstanceId: "instance" };
    if (request.kind !== "fenceResident") throw new Error("unexpected request");
    writeFileSync(marker, request.fenceId);
    return { kind: "residentFence", sessionId: request.sessionId, fenceId: request.fenceId, ok: true };
  });
  const { fenceResident } = createRelocateAdapters(f.options).ports;
  const state = fakeState(); state.home = null; state.processes.clear();
  const ports = fakePorts(state), initialize = ports.homes.initialize;
  ports.fenceResident = (_source, sessionId, token) => fenceResident(box, sessionId, token);
  ports.homes.initialize = async (...args) => {
    expect(readFileSync(marker, "utf8")).toMatch(/^[a-f0-9-]{36}$/);
    return initialize(...args);
  };
  try {
    expect(await relocate(fakeRequest, ports)).toMatchObject({ ok: true, value: {
      disposition: "relocated", home: { machineId: fakeDestination, state: "running" },
    } });
    expect(existsSync(marker)).toBe(true);
  } finally { assertSafeHistories(); }
});

it("reports a failed local broker start without calling it an upgrade", async () => {
  const f = adapterFixture();
  fenceAgent(f.options.root);
  vi.spyOn(spawn, "spawnBrokerIfNeeded").mockRejectedValue(new Error("failed to start"));
  vi.spyOn(broker, "requestLinkBroker").mockResolvedValue({ kind: "refused", code: "unreachable" });
  expect(await createRelocateAdapters(f.options).ports.fenceResident(hub, id, fenceId)).toMatchObject({
    ok: false, refusal: { message: expect.stringMatching(/could not start/), nextStep: expect.stringContaining("doctor") },
  });
});

it("a same-machine relocate retry recovers an interrupted first home for the next registration", async () => {
  const f = adapterFixture(), root = f.options.root;
  const homes = createHomeStore({ db: f.global.db, hubMachineId: hub, localMachineId: hub });
  f.options.homes = { ...homes, async initialize(...args) {
    await homes.initialize(...args);
    throw new Error("the first home was committed but its acknowledgement was lost");
  } };
  fenceAgent(f.options.root);
  vi.spyOn(spawn, "spawnBrokerIfNeeded").mockResolvedValue();
  const brokerCall = vi.spyOn(broker, "requestLinkBroker").mockImplementation(async (_dir, request) => {
    if (request.kind === "ready") return { kind: "ready", brokerInstanceId: "broker-instance" };
    if (request.kind !== "fenceResident") throw new Error("the committed home must keep the fence");
    return { kind: "residentFence", sessionId: request.sessionId, fenceId: request.fenceId, ok: true };
  });
  const request = { sessionId: id, destinationMachine: hub };
  const first = createRelocateAdapters(f.options);
  expect(await relocate(request, first.ports)).toMatchObject({ ok: false });
  const home = await homes.read(id);
  expect(home).toMatchObject({ machineId: hub, epoch: 1, state: "running", moveId: null });
  expect(readLocal(f.global.db, "relocate-managed", id)).toBeUndefined();
  expect(brokerCall.mock.calls.map(([, request]) => request.kind)).toEqual(["ready", "fenceResident"]);
  const retry = createRelocateAdapters({ ...f.options, root, homes });
  expect(await relocate(request, { ...retry.ports, unlabelledLocalRunner: async () => 12345 })).toMatchObject({
    ok: true, value: { home, disposition: "already-home", localPid: 12345 },
  });
  expect(readLocal(f.global.db, "relocate-managed", id)).toMatchObject({ sessionId: id, machineId: hub, file: f.file });
  expect(brokerCall).toHaveBeenCalledTimes(2);
});

describe("relocate adapters", () => {
  it.each([false,true])("requires an exact confirmation acknowledgment from the peer (ack=%s)", async acknowledged => {
    const f=adapterFixture(), placement=checkpoint().plan.destinationPlacement;
    const home={...checkpoint().plan.source,state:"running" as const,machineId:box,epoch:3,moveId:"v0-journal" as RelocateId};
    const peer:Peer={machineId:box,alias:"peer",node:"node",pi:"pi",cli:"cli",core:"core",globalRoot:"/remote"};
    f.options.config={...f.options.config,peers:[peer]};
    let received:unknown;
    f.options.transport={...f.options.transport,exec:async(_peer,_argv,input)=>{
      received=JSON.parse(input.stdin!.toString());
      return Buffer.from(JSON.stringify({ok:true,value:{version:1,terminal:"core:t",...(acknowledged ? {exact:true} : {})}}));
    }};
    const adapters=createRelocateAdapters(f.options);
    const expected=acknowledged ? {ok:true,value:{terminal:"core:t"}} : {ok:false,refusal:{code:"start-pending"}};
    expect(await adapters.ports.confirm(home,placement,true)).toMatchObject(expected);
    expect(received).toMatchObject({version:1,kind:"confirm",exact:true,home,placement});
    expect(await adapters.ports.confirmPending(home,placement)).toMatchObject(expected);
  });
  it("authorizes a revisit past a stale moving replica but rejects newer homes",async()=>{
    const f=adapterFixture(),source=await inspectLocalSource(id,f.options);if(!source.ok)throw new Error("source missing");
    const target=createReplica("global",box);fixtures.push(target);
    target.db.prepare("INSERT INTO roam_repo_maps(repo_key,path,worktree_command_json) VALUES ('fixture-repo',?,NULL)").run(f.root);
    f.options={...f.options,root:target.root,globalDb:target.db,journal:openJournal(join(target.root,"journal.db")),config:{...f.options.config,machineId:box,role:"box"}};
    const plan={...checkpoint().plan,source:{...checkpoint().plan.source,epoch:9},sourcePlacement:source.value.placement,destinationPlacement:{...source.value.placement,machineId:box}};
    const stale={...plan.source,machineId:box,epoch:8,state:"moving" as const,destination:hub,moveId:"v0-prior" as RelocateId};
    f.options.homes.read=async()=>stale;
    expect(await handleRelocateAgent({version:1,kind:"authorize",plan},f.options)).toEqual({ok:true,value:{version:1}});
    expect(await f.options.homes.read(id)).toEqual(stale);
    expect(await handleRelocateAgent({version:1,kind:"data",operation:{id:"stale-home-inventory",machineId:box,expectedEpoch:null,kind:"inventory",args:{storeKey:"worktree:fixture-repo:fixture-workspace"}}},f.options)).toMatchObject({ok:true});
    f.options.homes.read=async()=>({...stale,epoch:9});
    expect(await handleRelocateAgent({version:1,kind:"authorize",plan},f.options)).toMatchObject({ok:false,refusal:{code:"home-conflict"}});
    f.options.homes.read=async()=>({...stale,epoch:11});
    expect(await handleRelocateAgent({version:1,kind:"authorize",plan},f.options)).toMatchObject({ok:false,refusal:{code:"home-conflict"}});
  });
  it("remote forced activation first delivers the authoritative home",async()=>{
    const f=adapterFixture(),global=createReplica("global",box),repo=createReplica("repo",box),worktree=createReplica("worktree",box);fixtures.push(global,repo,worktree);
    global.db.prepare("INSERT INTO roam_repo_maps(repo_key,path,worktree_command_json) VALUES ('fixture-repo',?,NULL)").run(f.root);
    global.db.prepare("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES ('fixture-repo','fixture-workspace',?)").run(f.root);
    writeLocal(global.db,"mapping-redirect",repo.storeKey,repo.db.raw.name);writeLocal(global.db,"mapping-redirect",worktree.storeKey,worktree.db.raw.name);
    const source=await inspectLocalSource(id,f.options);if(!source.ok)throw new Error("source missing");
    const home={...checkpoint().plan.source,state:"running" as const,machineId:box,epoch:16,moveId:"v0-forced" as RelocateId};
    let targetHome:Awaited<ReturnType<RelocateAdapterOptions["homes"]["read"]>>={...home,epoch:14,state:"moving",destination:hub,moveId:"v0-old" as RelocateId};
    const destination:RelocateAdapterOptions={...f.options,root:global.root,globalDb:global.db,journal:openJournal(join(global.root,"journal.db")),config:{...f.options.config,machineId:box,role:"box"},homes:{...f.options.homes,read:async()=>targetHome}};
    const peer:Peer={machineId:box,alias:"peer",node:"node",pi:"pi",cli:"cli",core:"core",globalRoot:global.root};f.options.config={...f.options.config,peers:[peer]};
    let activated=0;
    f.options.transport={...f.options.transport,exec:async(_peer,_argv,input)=>{activated++;return Buffer.from(JSON.stringify(await handleRelocateAgent(JSON.parse(input.stdin!.toString()),destination)));}};
    f.options.sync.sync=async machine=>{if(machine!==box)throw new Error("wrong destination");targetHome=home;return [];};
    const adapters=createRelocateAdapters(f.options),placement={...source.value.placement,machineId:box};
    expect(await adapters.setHome.activate(home,placement)).toEqual({ok:true,value:undefined});
    expect(worktree.db.prepare("SELECT epoch,state FROM roam_sessions WHERE session_id=?").get(id)).toEqual({epoch:16,state:"active"});
    const previous=activated;f.options.sync.sync=async()=>{throw new Error("offline");};
    expect(await adapters.setHome.activate(home,placement)).toMatchObject({ok:false,refusal:{code:"sync-failed"}});
    expect(activated).toBe(previous);
  });
  it("refuses legacy source adoption after a recorded move without calling it unfinished",async()=>{
    const f=adapterFixture();
    const original=assignInitialHome(f.global.db,id,hub,hub);
    if(original==="conflict")throw new Error("fixture has no initial home");
    const completed=casHome(f.global.db,original,box,"fixture-completed-move",hub);
    expect(completed).toMatchObject({machineId:box,epoch:2});
    const { ports } = createRelocateAdapters(f.options);
    expect(await ports.readExactHome(id)).toEqual({ kind: "present", home: null });
    expect(await ports.initialSource(id)).toMatchObject({ok:false,refusal:{
      code:"home-conflict",message:expect.stringMatching(/recorded move or claim/i),nextStep:expect.stringContaining("spider roam doctor"),
    }});
    expect(f.global.db.prepare("SELECT machine_id,epoch,state FROM session_homes WHERE session_id=?").get(id))
      .toEqual({machine_id:box,epoch:2,state:null});
  });
  it("source readiness precedes home initialization",async()=>{
    const f=adapterFixture();
    expect(await inspectLocalSource(id,f.options)).toMatchObject({ok:true,value:{epoch:1,state:"active",placement:{cwd:join(f.root,"sub"),repository:f.root},root:f.root,relativeCwd:"sub"}});
    f.worktree.db.prepare("UPDATE roam_sessions SET state='frozen' WHERE session_id=?").run(id);
    expect(await inspectLocalSource(id,f.options)).toMatchObject({ok:false});
    f.worktree.db.prepare("DELETE FROM roam_sessions").run();expect((await inspectLocalSource(id,f.options)).ok).toBe(false);
    f.global.db.prepare("DELETE FROM roam_locations").run();expect(await inspectLocalSource(id,f.options)).toMatchObject({ok:false,refusal:{code:"session-not-found"}});
  });
  it.each(["check", "private seed"])("reports retryable capture contention through %s", async route => {
    const f=adapterFixture(), source=await inspectLocalSource(id,f.options);
    if(!source.ok)throw new Error(JSON.stringify(source));
    vi.stubEnv("SPIDER_ROAM_PI", process.execPath);
    f.worktree.db.prepare("INSERT INTO runs (id,session_id,agent,status,task) VALUES ('busy-run',?,'worker','running',?)")
      .run(id,"x".repeat(16*1024*1024+1));
    const result=route === "check"
      ? await createRelocateAdapters(f.options).ports.check({sessionId:id,destinationMachine:hub},checkpoint().plan.source,"v0-busy" as RelocateId)
      : await handleRelocateAgent({version:1,kind:"seed",placement:source.value.placement,epoch:1},f.options);
    expect(result).toMatchObject({ok:false,refusal:{code:"session-busy",nextStep:"Close running subagents, then rerun relocate."}});
    expect(f.worktree.db.prepare("SELECT * FROM roam_seed_progress").all()).toEqual([]);
  });
  it("source is seeded while active and not during final pull",async()=>{
    const f=adapterFixture(),result=await inspectLocalSource(id,f.options);
    if(!result.ok)throw new Error("source missing");
    await seedLocalPlacement(result.value.placement,1,f.options);
    expect(f.global.db.prepare("SELECT capture_enabled FROM roam_meta").get()).toEqual({capture_enabled:1});
    expect(f.repo.db.prepare("SELECT capture_enabled FROM roam_meta").get()).toEqual({capture_enabled:1});
    expect(f.worktree.db.prepare("SELECT entity FROM roam_changes WHERE writer_session=?").all(id)).toEqual([{entity:"sessions"}]);
    f.worktree.db.prepare("UPDATE roam_sessions SET state='frozen'").run();
    await expect(seedLocalPlacement(result.value.placement,1,f.options)).rejects.toThrow();
  });
  it("check requires reachable v0 peers and a mapped normal repo",async()=>{
    const f=adapterFixture(),source=await inspectLocalSource(id,f.options);if(!source.ok)throw new Error("source missing");
    f.options.config={...f.options.config,machineId:box,role:"box"};
    const mapped=await inspectLocalDestination(source.value.placement,"sub",f.options);
    expect(mapped).toMatchObject({ok:true,value:{placement:{machineId:box,repository:f.root,cwd:join(f.root,"sub")}}});
    f.global.db.prepare("UPDATE roam_repo_maps SET worktree_command_json='[\"tool\"]'").run();expect(await inspectLocalDestination(source.value.placement,"sub",f.options)).toMatchObject({ok:false,refusal:{code:"unsupported-workspace"}});
    f.global.db.prepare("UPDATE roam_repo_maps SET worktree_command_json=NULL").run();await f.options.git.run(f.root,["git","config","core.sparseCheckout","true"]);expect(await inspectLocalDestination(source.value.placement,"sub",f.options)).toMatchObject({ok:false,refusal:{code:"unsupported-workspace"}});
    await f.options.git.run(f.root,["git","config","core.sparseCheckout","false"]);f.global.db.prepare("DELETE FROM roam_repo_maps").run();expect(await inspectLocalDestination(source.value.placement,"sub",f.options)).toMatchObject({ok:false,refusal:{code:"repo-unmapped"}});
  });
  it("incoming worktree rows arrive before checkout install",async()=>{
    const f=adapterFixture(),global=createReplica("global",box),repo=createReplica("repo",box);fixtures.push(global,repo);
    const repository=join(global.root,"repo");execFileSync("git",["clone",f.root,repository],{stdio:"pipe"});
    global.db.prepare("INSERT INTO roam_repo_maps(repo_key,path,worktree_command_json) VALUES ('fixture-repo',?,NULL)").run(repository);writeLocal(global.db,"mapping-redirect",repo.storeKey,repo.db.raw.name);
    const peer:Peer={machineId:box,alias:"peer",node:"node",pi:"pi",cli:"cli",core:"core",globalRoot:global.root};f.options.config={...f.options.config,peers:[peer]};
    const localSource=await inspectLocalSource(id,f.options);if(!localSource.ok)throw new Error(JSON.stringify(localSource));
    const destination:RelocateAdapterOptions={...f.options,root:global.root,globalDb:global.db,config:{...f.options.config,role:"box",machineId:box,peers:[{...peer,machineId:hub,globalRoot:f.options.root}]},journal:openJournal(join(global.root,"journal.db"))};
    const localDestination=await inspectLocalDestination(localSource.value.placement,"sub",destination);if(!localDestination.ok)throw new Error(JSON.stringify(localDestination));
    const plan={moveId:"v0-incoming" as RelocateId,source:checkpoint().plan.source,sourcePlacement:localSource.value.placement,destinationPlacement:localDestination.value.placement,destinationPrerequisites:[localDestination.value.head],startedAt:1};
    const moving={...plan.source,state:"moving" as const,epoch:2,moveId:plan.moveId,destination:box};f.options.homes.read=destination.homes.read=async()=>moving;f.options.homes.list=destination.homes.list=async()=>[moving];
    await seedLocalPlacement(localSource.value.placement,1,f.options);f.global.db.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,move_id,updated_at) VALUES (?,?,2,?,1)").run(id,hub,plan.moveId);
    f.worktree.db.prepare("UPDATE roam_sessions SET state='frozen'").run();
    const raw:Transport={...f.options.transport,exec:async(_peer,argv,options)=>{
      if(argv[1]==="agent")return Buffer.from(JSON.stringify(await handleRelocateAgent(JSON.parse(options.stdin!.toString()),destination)));
      if(argv[1]==="artifact"){const result=await handleRelocateAgent({version:1,kind:"artifact",sourceMachine:hub,input:JSON.parse(argv[3]),bytes:options.stdin?.toString("base64")??null},destination);if(!result.ok)throw new Error(JSON.stringify(result));return Buffer.from(JSON.stringify((result.value as {wire:unknown}).wire));}
      throw new Error("unexpected private command");
    },read:async(_peer,file)=>readFileSync(file)};
    f.options.transport=raw;
    const stores=createStorePort(f.options.config,f.global.db);fixtures.push(stores);
    const sync=createSync({config:f.options.config,globalDb:f.global.db,transport:createV0SyncTransport(raw),journal:f.options.journal,clock:f.options.clock,stores});f.options.sync=sync;
    const adapters=createRelocateAdapters(f.options),captured=await captureLocalSession(plan,f.options,async()=>({kind:"free"}));if(!captured.ok)throw new Error(JSON.stringify(captured));
    const sourceBytes=readFileSync(join(f.root,"file.txt")),targetBytes=readFileSync(join(repository,"file.txt"));
    expect(await adapters.ports.pushDestination(plan,captured.value)).toEqual({ok:true,value:undefined});
    const key="worktree:fixture-repo:fixture-workspace" as const;
    expect(existsSync(replicaPath(global.db,key))).toBe(true);expect(existsSync(join(localDestination.value.placement.cwd,".."))).toBe(false);
    const incoming=createStorePort(destination.config,global.db,{unmappedWorktree:key});
    try{expect(incoming.openStore(key).db.prepare("SELECT id FROM sessions WHERE id=?").all(id)).toEqual([{id}]);}finally{incoming.close();}
    expect(await handleRelocateAgent({version:1,kind:"data",operation:{id:"unrelated",machineId:box,expectedEpoch:null,kind:"inventory",args:{storeKey:"worktree:unrelated:other"}}},destination)).toMatchObject({ok:false,refusal:{code:"repo-unmapped"}});
    expect(readFileSync(join(f.root,"file.txt"))).toEqual(sourceBytes);expect(readFileSync(join(repository,"file.txt"))).toEqual(targetBytes);
    const checkout=join(localDestination.value.placement.cwd,"..");execFileSync("git",["-C",repository,"worktree","add","--detach",checkout],{stdio:"pipe"});
    await mapWorkspace(global.db,{repoKey:"fixture-repo",workspaceId:"fixture-workspace",path:checkout});
    const attached=createStorePort(destination.config,global.db);try{expect(attached.openStore(key).db.prepare("SELECT id FROM sessions WHERE id=?").all(id)).toEqual([{id}]);}finally{attached.close();}
    await adapters.dispose();sync.stop();await sync.drain();
  });
  it("remote prerequisites are advertised only when source objects exist",async()=>{
    const f=adapterFixture(),head=(await f.options.git.run(f.root,["git","rev-parse","HEAD"])).toString().trim();
    expect(await handleRelocateAgent({version:1,kind:"prerequisite",sessionId:id,candidate:head},f.options)).toMatchObject({ok:true,value:{version:1,available:true}});
    expect(await handleRelocateAgent({version:1,kind:"prerequisite",sessionId:id,candidate:"0".repeat(40)},f.options)).toMatchObject({ok:true,value:{version:1,available:false}});
  });
  it("refuses stopped-source seeding without reactivating frozen membership",async()=>{
    const f=adapterFixture(),source=await inspectLocalSource(id,f.options);if(!source.ok)throw new Error("source missing");
    f.worktree.db.prepare("UPDATE roam_sessions SET state='frozen'").run();f.options.homes.read=async()=>({...checkpoint().plan.source,state:"stopped"});
    expect(await handleRelocateAgent({version:1,kind:"seed",placement:source.value.placement,epoch:1,allowStopped:true},f.options)).toEqual({ok:false,refusal:{
      code:"home-conflict",message:"A stopped source cannot be seeded.",nextStep:"Retry spider roam relocate with the same session and target.",
    }});
    expect(f.worktree.db.prepare("SELECT epoch,state FROM roam_sessions").get()).toEqual({epoch:1,state:"frozen"});
  });
  it("private data handler excludes legacy move and recovery",async()=>{
    const f=adapterFixture();
    const operation={id:"data-stores",machineId:hub,expectedEpoch:null,kind:"stores",args:{}};
    expect(await handleRelocateAgent({version:1,kind:"data",operation},f.options)).toMatchObject({ok:true,value:{version:1,outcome:{code:0,operationId:"data-stores",value:{protocol:1,schema:14}}}});
    for(const kind of ["move","retire","mirror-export","sync-handshake","session-freeze","session-retire"])
      expect(await handleRelocateAgent({version:1,kind:"data",operation:{...operation,kind}},f.options)).toMatchObject({ok:false,refusal:{code:"invalid-arguments"}});
  });
  it("publication requires the exact replicated home",async()=>{
    const f=adapterFixture(),peer:Peer={machineId:box,alias:"peer",node:"node",pi:"pi",cli:"cli",core:"core",globalRoot:"/peer"};
    f.options.config={...f.options.config,peers:[peer]};
    const wanted={...checkpoint().plan.source,state:"moving" as const,epoch:2,moveId:"v0-publish" as RelocateId,destination:box};
    let observed:unknown=wanted;
    f.options.transport.exec=async(_peer,_argv,options)=>{const input=JSON.parse(options.stdin!.toString());expect(input.kind).toBe("home");return Buffer.from(JSON.stringify({ok:true,value:{version:1,home:observed}}));};
    f.options.homes.read=async()=>wanted;
    const adapters=createRelocateAdapters(f.options);
    expect(await adapters.ports.publishHome(wanted,hub)).toEqual({ok:true,value:undefined});
    for(const delta of [{epoch:1},{state:"running",destination:null},{destination:hub},{moveId:"v0-other"},{machineId:box},{sessionId:"other"}]){
      observed={...wanted,...delta};expect(await adapters.ports.publishHome(wanted,box)).toMatchObject({ok:false,refusal:{code:"sync-failed"}});
    }
    observed=wanted;expect(await adapters.ports.publishHome(wanted,box)).toEqual({ok:true,value:undefined});await adapters.dispose();
  });
  it("factory preflight refuses unreachable or unprovisioned destinations without effects",async()=>{
    const f=adapterFixture(),peer:Peer={machineId:box,alias:"peer",node:"node",pi:"pi",cli:"cli",core:"core",globalRoot:"/peer"};f.options.config={...f.options.config,peers:[peer]};
    const adapters=createRelocateAdapters(f.options);
    expect(await adapters.ports.initialSource(id)).toEqual({ok:true,value:hub});
    f.options.transport.resolve=async()=>{throw new Error("unreachable");};
    expect(await adapters.ports.check({sessionId:id,destinationMachine:box},checkpoint().plan.source,"v0-check" as RelocateId)).toMatchObject({ok:false,refusal:{code:"destination-unreachable"}});
    f.options.transport.resolve=async p=>p;f.options.transport.exec=async()=>Buffer.from(JSON.stringify({ok:true,value:{version:1,machineId:box,pi:false,spider:true}}));
    expect(await adapters.ports.check({sessionId:id,destinationMachine:box},checkpoint().plan.source,"v0-check" as RelocateId)).toMatchObject({ok:false,refusal:{code:"destination-not-provisioned"}});
    const calls: string[] = [];
    f.options.transport.exec = async (_peer, _argv, options) => {
      calls.push(JSON.parse(options.stdin!.toString()).kind);
      return Buffer.from(JSON.stringify({ok:true,value:{version:1,machineId:box,pi:true,spider:true}}));
    };
    expect(await adapters.ports.check({sessionId:id,destinationMachine:box},checkpoint().plan.source,"v0-check" as RelocateId))
      .toMatchObject({ok:false,refusal:{code:"destination-not-provisioned",nextStep:expect.stringContaining("Update roaming on the destination")}});
    expect(calls).toEqual(["hello"]);
    expect(f.options.journal.read("v0-check")).toEqual([]);await adapters.dispose();
  });
  it("v0 sync uses data-only private dispatch", async () => {
    const calls: {argv:readonly string[];options:unknown}[] = [];
    const outcome = {code:0,reason:"complete",operationId:"batch-1",home:null,epoch:null,repairCommand:null,value:{through:2}};
    const peer: Peer = {machineId:box,alias:"peer",node:"node",pi:"pi",cli:"cli",core:"core",globalRoot:"/peer"};
    const base: Transport = {resolve:async p=>p,bootstrapProbe:async()=>{throw new Error("not used");},exec:async(_p,argv,options)=>{calls.push({argv,options});return Buffer.from(JSON.stringify({ok:true,value:{version:1,outcome}}));},run:async()=>({terminal:"t"}),read:async()=>Buffer.alloc(0),write:async()=>{}};
    const transport = createV0SyncTransport(base);
    const operation = {id:"batch-1",machineId:box,expectedEpoch:null,kind:"inventory",args:{key:"global"}};
    const options = {timeoutMs:400,maxBytes:5000};
    expect(JSON.parse((await transport.exec(peer,["roam","agent",JSON.stringify(operation)],options)).toString())).toEqual(outcome);
    expect(calls[0].argv).toEqual(["roam","agent","--v0"]);
    expect(calls[0].options).toMatchObject(options);
    expect(JSON.parse((calls[0].options as {stdin:Buffer}).stdin.toString())).toEqual({version:1,kind:"data",operation});
    await expect(transport.exec(peer,["roam","agent",JSON.stringify({...operation,kind:"move"})],options)).rejects.toThrow();
    expect(calls).toHaveLength(1);
    await transport.exec(peer,["other","command"],options);
    expect(calls[1]).toEqual({argv:["other","command"],options});
  });
  it.each([false, true])("writes timed actions through the real journal (resume legacy=%s)", async resume => {
    const file = join(mkdtempSync(join(tmpdir(), "v0-step-timing-")), "journal.db");
    const journal = openJournal(file), adapter = createRelocateJournal(journal, hub), first = checkpoint(), plan = first.plan;
    if (resume) await adapter.save(first);
    let home: RelocateHome = resume
      ? { ...plan.source, state: "moving", epoch: 2, destination: box, moveId: plan.moveId, updatedAt: plan.startedAt }
      : plan.source;
    const artifact = (kind: "session" | "workspace", byteLength: number) => ({
      id: `${plan.moveId}-${kind}`, kind, byteLength, sha256: "a".repeat(64),
      chunks: [{ index: 0, rawLength: byteLength, sha256: "a".repeat(64) }],
    });
    const captured: CapturedSession = {
      session: { file: "/sessions/source.jsonl", sessionId: id, cwd: "/source/sub", leaf: "leaf", size: 12,
        sha256: "a".repeat(64), historySha256: "b".repeat(64), artifactId: `${plan.moveId}-session` },
      workspace: { root: "/source", repoKey: "repo", workspaceId: "workspace", moveId: plan.moveId,
        stage: "final", head: "1".repeat(40), branch: "refs/heads/main", objectFormat: "sha1",
        indexTree: "2".repeat(40), workingTree: "3".repeat(40), relativeCwd: "sub", sparsePatterns: null,
        worktreeConfig: null, droppedConfigKeys: [], normalization: { autocrlf: null, eol: null },
        sparse: { enabled: false, cone: null }, refs: [], prerequisites: [],
        bundle: { kind: "ready", artifactId: `${plan.moveId}-workspace`, byteLength: 7 } },
      transcriptArtifact: artifact("session", 12), bundleArtifact: artifact("workspace", 7),
    };
    let wall = 1_000, monotonic = 100;
    const work = <T>(value: T) => { wall += 10; monotonic += 1; return Promise.resolve({ ok: true as const, value }); };
    const unexpectedFirstHome = async () => { throw new Error("unexpected first-home operation"); };
    const p: RelocatePorts = {
      readExactHome: unexpectedFirstHome, fenceResident: unexpectedFirstHome, unfenceResident: unexpectedFirstHome,
      homes: {
        read: async () => { wall += 10; monotonic++; return home; },
        initialize: async () => { throw new Error("unexpected initialization"); },
        compareAndSwap: async (_expected, next) => { home = next; wall += 10; monotonic++; return { kind: "applied", home: next }; },
        list: async () => [home],
      },
      journal: adapter, newMoveId: () => plan.moveId, withSession: async (_id, run) => run(),
      initialSource: async () => work(hub), check: async () => work(plan),
      locate: async () => work(plan.destinationPlacement), publishHome: async () => work(undefined),
      activate: async () => work(undefined), stopSource: async () => work(undefined), pullSource: async () => work(captured),
      pushDestination: async () => work(undefined), installDestination: async () => work({ placement: plan.destinationPlacement, session: captured.session }),
      start: async () => work({ terminal: "terminal" }), confirm: async () => work({ terminal: "terminal" }),
    };
    const clock = { now: () => wall, later: () => () => {} };
    expect(await relocate({ sessionId: id, destinationMachine: box }, p, { clock, timeoutMs: 1_000, monotonicNow: () => monotonic }))
      .toMatchObject({ ok: true, value: { home: { machineId: box } } });
    const actions = journal.read(plan.moveId).filter(row => row.action === "relocate-checkpoint");
    expect(actions.map(row => (row.result.timing as { step: string } | undefined)?.step)).toEqual(
      resume ? [undefined, "mark-moving", "stop-source", "pull-source", "push-destination", "install-destination", "commit-home", "start-destination", "confirm"]
        : ["check", "mark-moving", "stop-source", "pull-source", "push-destination", "install-destination", "commit-home", "start-destination", "confirm"]);
    if (resume) expect(actions[0].result).toEqual({ checkpoint: first });
    expect(actions.at(-1)?.result.timing).toEqual({ step: "confirm", startedAt: wall - 10, endedAt: wall, elapsedMs: 1 });
    expect(await adapter.load(plan.moveId)).toMatchObject({ result: { home: { machineId: box } } });
  });

  it("records timing beside a checkpoint and replays older checkpoints without it", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "v0-timing-")), "journal.db");
    const journal = openJournal(file), adapter = createRelocateJournal(journal, hub), first = checkpoint();
    await adapter.save(first);
    expect(await createRelocateJournal(openJournal(file), hub).load(first.plan.moveId)).toEqual(first);
    const second: RelocateCheckpoint = { ...first, completed: ["check", "mark-moving"] };
    const timing = { step: "mark-moving" as const, startedAt: 1234, endedAt: 1249, elapsedMs: 7.5 };
    await adapter.save(second, timing);
    expect(journal.read(first.plan.moveId).filter(row => row.action === "relocate-checkpoint").map(row => row.result)).toEqual([
      { checkpoint: first }, { checkpoint: second, timing },
    ]);
    expect(await createRelocateJournal(openJournal(file), hub).load(first.plan.moveId)).toEqual(second);
  });

  it("journal survives reopen and rejects another plan", async () => {
    const file = join(mkdtempSync(join(tmpdir(),"v0-journal-")),"journal.db");
    const journal = openJournal(file), adapter = createRelocateJournal(journal,hub), value = checkpoint();
    await adapter.save(value);
    await adapter.save(value);
    expect(journal.read(value.plan.moveId).filter(r=>r.action==="relocate-checkpoint")).toHaveLength(1);
    const reopened = createRelocateJournal(openJournal(file),hub);
    expect(await reopened.load(value.plan.moveId)).toEqual(value);
    await expect(reopened.save({...value,plan:{...value.plan,destinationPlacement:{...value.plan.destinationPlacement,machineId:hub}}})).rejects.toThrow();
    await expect(reopened.save({...value,plan:{...value.plan,source:{...value.plan.source,epoch:2}}})).rejects.toThrow();
    journal.record(value.plan.moveId,"relocate-checkpoint",{checkpoint:{plan:{moveId:value.plan.moveId}}});
    await expect(reopened.load(value.plan.moveId)).rejects.toThrow();
  });
});
