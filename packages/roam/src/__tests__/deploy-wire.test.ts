import { piSessionId } from "./deploy-session-fixture";
import { createHash } from "node:crypto";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { parseTrialInput, parseTrialResponse, canonicalJson, actionId, artifactPath, encodeReceipt, encodeRequest, jobArgv, jobExit, parseReceipt, parseRequest, parseSession, type Request, type WireReceipt } from "../deploy-wire";
import { deployFakes } from "./deploy-fakes";

const parent = "00000000-0000-4000-8000-000000000001", machine = "00000000-0000-4000-8000-000000000002";
const nonce = "00000000-0000-4000-8000-000000000003", zero = "0".repeat(64);
const action = "317f35a3014f9794de9fa720713c27e3c904fb26436924fd1ccb2f6898e9d316";
const input = {name:"a.json",sha256:zero,bytes:1};
const q:Request = {version:1,run:parent,parent,target:machine,action,ordinal:0,revision:1,intentAt:2,step:"stage",verb:"stage",role:"act",nonce,specSha256:zero,inputsSha256:null, workerSha256:zero,input};
const stage = {archiveSha256:zero,workerSha256:zero,node:{path:"/node",sha256:zero},manifest:{artifact:input,from:{run:parent,action,slot:"in"}}};
const verify = async () => ({ok:true as const});
const r:WireReceipt = {version:1,run:parent,action,role:"act",nonce,machine,boot:"b",workerSha256:zero,outcome:"success",effectSha256:zero,artifacts:[input]};
const requestFile = `{"action":"${action}","input":{"bytes":1,"name":"a.json","sha256":"${zero}"},"inputsSha256":null,"intentAt":2,"nonce":"${nonce}","ordinal":0,"parent":"${parent}","revision":1,"role":"act","run":"${parent}","specSha256":"${zero}","step":"stage","target":"${machine}","verb":"stage","version":1,"workerSha256":"${zero}"}`;
const stdout = `{"action":"${action}","artifacts":[{"bytes":1,"name":"a.json","sha256":"${zero}"}],"boot":"b","effectSha256":"${zero}","machine":"${machine}","nonce":"${nonce}","outcome":"success","role":"act","run":"${parent}","version":1,"workerSha256":"${zero}"}\n`;

test("pins both generations, arguments, streams and exits", () => {
  expect(actionId(parent,machine,"stage",zero,0)).toBe(action);
  expect(actionId(action,machine,"stage",zero,1)).toBe("9a0d26d38b5458f140b295b1ae6c6508101fed9e04d9cee1218b5e9a3609f319");
  const requestDigests = {act:"2c01b8dc45a0fd1025beac985523fd8527726c15d12a8142ef1c18e9a0439bda",observe:"71a7edd146e0580033c71908218654432077caef38bcc8e2c6552c74cb6ab315"};
  for (const role of ["act","observe"] as const) {
    const slot = role === "act" ? "act" : `observe-${nonce.replaceAll("-","")}`;
    expect(jobArgv("/node","/entry",{...q,role},"/box/root",slot)).toEqual(["/node","/entry","roam","deploy-job","--role",role,"--run",parent,"--action",action,"--root","/box/root","--request",requestDigests[role],"--slot",slot]);
  }
  expect(() => jobArgv("/node","/entry",q,"/box/../root","act")).toThrow();
  expect(() => jobArgv("/node","/entry",q,"/box/root","in")).toThrow();
  expect(() => jobArgv("/node","/entry",{...q,role:"observe"},"/box/root",`observe-${"f".repeat(32)}`)).toThrow();
  expect(encodeRequest(q)).toEqual(Buffer.from(requestFile)); expect(parseRequest(Buffer.from(requestFile))).toEqual(q);
  expect(encodeReceipt(r)).toEqual(Buffer.from(stdout)); expect(parseReceipt(Buffer.from(stdout))).toEqual(r);
  expect(jobExit).toEqual({success:0,failed:10,unknown:11,invalid:12});
});

test("rejects ambiguous, oversized or misbound bytes in either direction", () => {
  for (const [body,parse] of [[requestFile,parseRequest],[stdout,parseReceipt]] as const) {
    for (const bad of [body+"\n","\uFEFF"+body,body.replace('{','{"action":"x",'),body.replace('{','{"a":0,'),body.replace(':1,',':-0,'),body.replace(nonce,"bad"),body.replace('"bytes":1','"bytes":9007199254740992')]) expect(() => parse(Buffer.from(bad))).toThrow();
    expect(() => parse(Buffer.concat([Buffer.from([255]),Buffer.from(body)]))).toThrow();
  }
  expect(() => parseReceipt(Buffer.from(stdout.trim()))).toThrow();
  expect(() => encodeRequest({...q,session:"invalid"})).toThrow();
  for (const patch of [{inputsSha256:"bad"},{action:zero},{parent:machine},{ordinal:-0},{verb:"stop" as const},{input:{...input,name:"../x"}}]) expect(() => encodeRequest({...q,...patch})).toThrow();
  for (const patch of [{outcome:"unknown" as const},{effectSha256:undefined},{artifacts:[input,input]}]) expect(() => encodeReceipt({...r,...patch})).toThrow();
});

test("pins migration child verbs to their parent phase", () => {
  const child = "46bf60e0dafd6191955049200b93af7d2a3d8135c1ef481beb9e2757623bec6f";
  const request = {...q,parent:action,action:child,ordinal:1,step:"convert",verb:"db:apply"} as unknown as Request;
  expect(actionId(action,machine,"db:apply" as never,zero,1)).toBe(child);
  expect(parseRequest(encodeRequest(request))).toEqual(request);
  for (const [step,verb] of [["prepare","db:apply"],["convert","db:backup-a"],["stage","db:apply"],["convert","db:invented"]]) {
    const bad = {...request,step,verb} as unknown as Request;
    expect(() => encodeRequest(bad)).toThrow("invalid-input");
  }
});

test("accepts only a pinned restart row", () => {
  const home = {sessionId:piSessionId(),machine,epoch:0,role:"ordinary",owner:{pid:1,birth:"x"},build:"old"};
  const row = {home,kind:"managed",launcher:"herdr-pane",uid:1,createdAt:0,boot:"b",core:"a",terminal:"t",cwd:"/a",file:"/a/f",provider:"a",model:"m",thinking:"high"};
  expect(parseSession(row)).toEqual(row);
  expect(parseSession({...row,home:{...home,sessionId:nonce}}).home.sessionId).toBe(nonce); // Older Pi sessions use v4.
  expect(() => parseSession({...row,home:{...home,machine:home.sessionId}})).toThrow();
  const id = "019f9857-13b4-7729-8aca-f113e62a5c53";
  for (const sessionId of [...[1, 3, 5, 6].map(version => id.replace("-7", `-${version}`)),
    id.toUpperCase(), id.slice(1), id.replace("-8", "-c"), id + "\n", [id], null]) {
    expect(() => parseSession({...row,home:{...home,sessionId}})).toThrow();
    expect(() => encodeRequest({...q,session:sessionId} as Request)).toThrow();
  }
  expect(parseSession({...row,kind:"resident",home:{...home,epoch:null}}).home.epoch).toBeNull();
  expect(() => parseSession({...row,kind:"resident"})).toThrow();
  expect(() => parseSession({...row,home:{...home,owner:{pid:0,birth:"x"}}})).toThrow();
  for (const patch of [{home:{...home,epoch:null}},{home:{...home,owner:null}},{uid:-1},{boot:"x\n"},{core:"a "},{terminal:""},{provider:"x\n"},{file:"/a/../b"},{cwd:"."},{argv:[]},{thinking:"auto"},{model:undefined}]) expect(() => parseSession({...row,...patch})).toThrow();
});

test("the shared route exercises real wire bytes and distinguishes loss from failure", async () => {
  const f = deployFakes();
  expect(artifactPath(f.site,parent,action,"act","a.json")).toBe(`${f.site.runDir}/${parent}/${action}/act/a.json`);
  for (const bad of ["../a","a/b","x..json","a\n"]) expect(() => artifactPath(f.site,parent,action,"act",bad)).toThrow();
  const observation = `observe-${nonce.replaceAll("-","")}`;
  expect(()=>artifactPath(f.site,parent,action,"inputs","a.json")).toThrow();
  expect(artifactPath(f.site,parent,action,"inputs","inputs.json")).toContain("/inputs/inputs.json");
  expect(artifactPath(f.site,parent,action,"in","a.json")).not.toBe(artifactPath(f.site,parent,action,observation,"a.json"));
  for (const bad of ["", "../act", "observe-", "observe-"+"f".repeat(31), "observe-"+"F".repeat(32)])
    expect(() => artifactPath(f.site,parent,action,bad,"a.json")).toThrow();
  expect(await f.route.readReceipt(f.site,q,"act")).toEqual({state:"absent"});
  f.failure.drop = true;
  expect(await f.route.startJob(f.site,q,stage,verify)).toMatchObject({state:"unknown"});
  expect(f.effects).toEqual([action]);
  f.failure.drop = false;
  expect(await f.route.readReceipt(f.site,q,"act")).toEqual({state:"unknown",reason:"pending"});
  const read = {...q,role:"observe" as const,nonce:"00000000-0000-4000-8000-000000000004"};
  expect(await f.route.startJob(f.site,read,stage,verify)).toEqual({state:"unknown",reason:"pending"});
  expect(await f.route.readReceipt(f.site,read,`observe-${read.nonce.replaceAll("-","")}`)).toMatchObject({state:"receipt",receipt:{outcome:"success",nonce:read.nonce}});
  expect(f.effects).toEqual([action]);
});

test("the shared transfer fake keeps input and action slots distinct", async () => {
  const f = deployFakes(), bytes = Buffer.from("fixture");
  const ref = {name:"a.json",bytes:bytes.length,sha256:createHash("sha256").update(bytes).digest("hex")};
  f.local.set("local",bytes);
  await f.route.transfer("put",parent,action,"in",ref,"local",bytes.length);
  await expect(f.route.transfer("put",parent,action,"in",{...ref,name:"b.json"},"local",bytes.length)).rejects.toThrow("slot-exists");
  await expect(f.route.transfer("put",parent,action,"act",ref,"local",bytes.length)).rejects.toThrow("invalid-input");
  expect(f.remote.get(artifactPath(f.site,parent,action,"in",ref.name))).toEqual(bytes);
  expect(f.remote.has(artifactPath(f.site,parent,action,"act",ref.name))).toBe(false);
});

test("artifact paths refuse links, including through an absent run root", ({onTestFinished}) => {
  const root = mkdtempSync(join(tmpdir(),"deploy-artifacts-"));
  onTestFinished(() => rmSync(root,{recursive:true,force:true}));
  const site = {...deployFakes().site,runDir:root};
  const file = artifactPath(site,parent,action,"act","a.json");
  mkdirSync(join(root,parent,action,"act"),{recursive:true,mode:0o700});
  writeFileSync(file,"a",{flag:"wx",mode:0o600});
  expect(artifactPath(site,parent,action,"act","a.json")).toBe(file);
  linkSync(file,join(root,"copy"));
  expect(() => artifactPath(site,parent,action,"act","a.json")).toThrow();
  symlinkSync(root,join(root,parent,action,"in"));
  expect(() => artifactPath(site,parent,action,"in","a.json")).toThrow();
  symlinkSync(root,join(root,"redirect"));
  expect(() => artifactPath({...site,runDir:join(root,"redirect","new")},parent,action,"act","a.json")).toThrow();
});

test("allows an artifact file with the same name as its slot", ({onTestFinished}) => {
  const root = mkdtempSync(join(tmpdir(),"deploy-slot-"));
  onTestFinished(() => rmSync(root,{recursive:true,force:true}));
  const site = {...deployFakes().site,runDir:root};
  mkdirSync(join(root,parent,action,"act"),{recursive:true,mode:0o700});
  const file = join(root,parent,action,"act","act");
  writeFileSync(file,"a",{flag:"wx",mode:0o600});
  expect(artifactPath(site,parent,action,"act","act")).toBe(file);
});

test("pins the complete child request with a digest parent", () => {
  const child = "9a0d26d38b5458f140b295b1ae6c6508101fed9e04d9cee1218b5e9a3609f319";
  const request = {...q,action:child,parent:action,ordinal:1};
  const bytes = Buffer.from(`{"action":"${child}","input":{"bytes":1,"name":"a.json","sha256":"${zero}"},"inputsSha256":null,"intentAt":2,"nonce":"${nonce}","ordinal":1,"parent":"${action}","revision":1,"role":"act","run":"${parent}","specSha256":"${zero}","step":"stage","target":"${machine}","verb":"stage","version":1,"workerSha256":"${zero}"}`);
  expect(encodeRequest(request)).toEqual(bytes);
  expect(parseRequest(bytes)).toEqual(request);
});

test("counts the receipt LF in the 65536 byte limit in both directions", () => {
  const artifacts = Array.from({length:512},(_,i) => ({...input,name:String(i).padStart(29,"a")}));
  const body = {...r,artifacts,boot:""};
  const boot = "b".repeat(65535-Buffer.byteLength(canonicalJson(body)));
  const exact = {...body,boot}, over = {...body,boot:boot+"b"};
  const bytes = encodeReceipt(exact);
  expect(bytes.length).toBe(65536);
  expect(parseReceipt(bytes)).toEqual(exact);
  const excess = Buffer.from(canonicalJson(over)+"\n");
  expect(excess.length).toBe(65537);
  expect(() => encodeReceipt(over)).toThrow("invalid-input");
  // Reject before parsing. Re-encoding also rejects excess bytes, but only after allocating the entire object.
  const parse = vi.spyOn(JSON,"parse");
  try {
    expect(() => parseReceipt(excess)).toThrow("invalid-input");
    expect(parse).not.toHaveBeenCalled();
  } finally { parse.mockRestore(); }
});

test("rejects 513 distinct artifacts even below the byte limit", () => {
  const artifacts = Array.from({length:513},(_,i) => ({...input,name:String(i)}));
  expect(Buffer.byteLength(canonicalJson({...r,artifacts}))+1).toBeLessThan(65536);
  expect(() => encodeReceipt({...r,artifacts})).toThrow();
});

test("requires private artifact files and directories owned by the caller", ({onTestFinished}) => {
  const root = mkdtempSync(join(tmpdir(),"deploy-modes-"));
  onTestFinished(() => rmSync(root,{recursive:true,force:true}));
  const site = {...deployFakes().site,runDir:root};
  const resolve = () => artifactPath(site,parent,action,"act","a.json");
  const dir = join(root,parent,action,"act");
  mkdirSync(dir,{recursive:true,mode:0o700});
  const file = resolve();
  writeFileSync(file,"a",{flag:"wx",mode:0o600});
  chmodSync(file,0o644);
  expect(resolve).toThrow();
  chmodSync(file,0o600);
  chmodSync(dir,0o755);
  expect(resolve).toThrow();
  chmodSync(dir,0o700);
  expect(resolve()).toBe(file);
  const uid = process.getuid!();
  onTestFinished(() => { vi.restoreAllMocks(); });
  vi.spyOn(process,"getuid").mockReturnValue(uid+1);
  expect(resolve).toThrow();
});

test("canonical integers may be signed but lengths and times may not", () => {
  expect(canonicalJson({delta:-3})).toBe('{"delta":-3}');
  for (const number of [-0,1.5,Number.MIN_SAFE_INTEGER-1]) expect(() => canonicalJson(number)).toThrow();
  expect(() => encodeRequest({...q,intentAt:-1})).toThrow();
  expect(() => encodeReceipt({...r,artifacts:[{...input,bytes:-1}]})).toThrow();
});

test("rejects direction overrides in receipt text", () => {
  expect(() => encodeReceipt({...r,boot:"boot\u202e1"})).toThrow();
});

test("the fake requires a fresh read nonce even after a lost act reply", async () => {
  const f = deployFakes();
  f.failure.drop = true;
  expect(await f.route.startJob(f.site,q,stage,verify)).toMatchObject({state:"unknown"});
  f.failure.drop = false;
  expect(await f.route.startJob(f.site,{...q,role:"observe"},stage,verify)).toEqual({state:"unknown",reason:"unavailable"});
  const read = {...q,role:"observe" as const,nonce:"00000000-0000-4000-8000-000000000004"};
  expect(await f.route.startJob(f.site,read,stage,verify)).toEqual({state:"unknown",reason:"pending"});
  expect(await f.route.startJob(f.site,read,stage,verify)).toEqual({state:"unknown",reason:"unavailable"});
});

test("a shared route launch stays in flight until the provider finishes", async () => {
  const f = deployFakes();
  let release!:()=>void, entered!:()=>void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const act = f.provider.act;
  f.provider.act = async (...args) => { entered(); await gate; return act(...args); };
  const launch = f.route.startJob(f.site,q,stage,verify);
  await started;
  try {
    expect(await f.route.readReceipt(f.site,q,"act")).toMatchObject({state:"in-flight"});
  } finally { release(); await launch; }
  expect(await f.route.readReceipt(f.site,q,"act")).toMatchObject({state:"receipt",receipt:{outcome:"success"}});
});

test.each([["/a=b","/entry"],["/node","/a=b"]])("rejects assignment operands %s and %s", (node,entry) => {
  expect(() => jobArgv(node,entry,q,"/root","act")).toThrow();
});

test('conversion containment binds an independent nonce to the current journal and conversion root',()=>{
  const encode=(v:unknown)=>Buffer.from(canonicalJson(v));
  const request={head:zero,root:action,nonce},response={...request,run:parent,machine,generation:7};
  expect(parseTrialInput('contain',encode(request))).toEqual(request);
  expect(parseTrialResponse('contain',encode(response))).toEqual(response);
  for(const bad of [{...request,root:parent},{head:zero,root:action},{...request,mode:'normal'}])
    expect(()=>parseTrialInput('contain',encode(bad))).toThrow();
  for(const bad of [{...response,generation:-1},{...response,head:parent},{...response,machine:zero}])
    expect(()=>parseTrialResponse('contain',encode(bad))).toThrow();
});


test('restricted services bind a fresh probe to one ready root and reject a partial process identity',()=>{
  const encode=(v:unknown)=>Buffer.from(canonicalJson(v));
  const request={head:zero,root:action,nonce,operation:'start'};
  const response={...request,run:parent,machine,generation:7,start:{version:1,pid:301,birth:'linux:23',grantSha256:zero}};
  expect(parseTrialInput('services',encode(request))).toEqual(request);
  expect(parseTrialInput('services',encode({...request,operation:'verify'}))).toMatchObject({operation:'verify'});
  expect(parseTrialResponse('services',encode(response))).toEqual(response);
  for(const bad of [{...request,root:parent},{...request,operation:'restart'},{...request,pid:42}])
    expect(()=>parseTrialInput('services',encode(bad))).toThrow();
  for(const bad of [{...response.start,birth:''},{...response.start,pid:0},{...response.start,grantSha256:parent}])
    expect(()=>parseTrialResponse('services',encode({...response,start:bad}))).toThrow();
  const hold={kind:'service-hold',reason:'restricted-service-exited'};
  expect(parseTrialResponse('services',encode(hold))).toEqual(hold);
  expect(()=>parseTrialResponse('services',encode({...hold,reason:'opaque'}))).toThrow();
  expect(()=>parseTrialResponse('activate',encode(hold))).toThrow();
});

test('a ledger readback asks for an independent sample, never a supplied schema or holder list',()=>{
  const nonce='00000000-0000-4000-8000-000000000009',head='1'.repeat(64),kind='ledger';
  const data={kind,nonce,head};
  const bytes=(v:unknown)=>Buffer.from(canonicalJson(v));
  expect(parseTrialInput('refresh',bytes(data))).toEqual(data);
  for(const bad of [{...data,schema:15},{...data,holders:[]},{...data,nonce:head}])
    expect(()=>parseTrialInput('refresh',bytes(bad))).toThrow('invalid-input');
  const pin={machine:nonce,ref:{from:{run:nonce,action:head,slot:`observe-${nonce.replaceAll('-','')}`},
    artifact:{name:'ledger.json',sha256:head,bytes:1}}};
  expect(parseTrialResponse('refresh',bytes({kind,pin}))).toEqual({kind,pin});
  expect(()=>parseTrialResponse('refresh',bytes({kind,pin,healthy:true}))).toThrow('invalid-input');
});
