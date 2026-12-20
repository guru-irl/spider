import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { actionId, artifactPath, encodeReceipt, encodeRequest, jobArgv, jobExit, parseReceipt, parseRequest, parseSession, type Request, type WireReceipt } from "../deploy-wire";
import { deployFakes } from "./deploy-fakes";

const parent = "00000000-0000-4000-8000-000000000001", machine = "00000000-0000-4000-8000-000000000002";
const nonce = "00000000-0000-4000-8000-000000000003", zero = "0".repeat(64);
const action = "317f35a3014f9794de9fa720713c27e3c904fb26436924fd1ccb2f6898e9d316";
const input = {name:"a.json",sha256:zero,bytes:1};
const q:Request = {version:1,run:parent,parent,target:machine,action,ordinal:0,revision:1,intentAt:2,step:"stage",verb:"stage",role:"act",nonce,specSha256:zero,workerSha256:zero,input};
const r:WireReceipt = {version:1,run:parent,action,role:"act",nonce,machine,boot:"b",workerSha256:zero,outcome:"success",effectSha256:zero,artifacts:[input]};
const stdin = `{"action":"${action}","input":{"bytes":1,"name":"a.json","sha256":"${zero}"},"intentAt":2,"nonce":"${nonce}","ordinal":0,"parent":"${parent}","revision":1,"role":"act","run":"${parent}","specSha256":"${zero}","step":"stage","target":"${machine}","verb":"stage","version":1,"workerSha256":"${zero}"}`;
const stdout = `{"action":"${action}","artifacts":[{"bytes":1,"name":"a.json","sha256":"${zero}"}],"boot":"b","effectSha256":"${zero}","machine":"${machine}","nonce":"${nonce}","outcome":"success","role":"act","run":"${parent}","version":1,"workerSha256":"${zero}"}\n`;

test("pins both generations, arguments, streams and exits", () => {
  expect(actionId(parent,machine,"stage",zero,0)).toBe(action);
  expect(actionId(action,machine,"stage",zero,1)).toBe("9a0d26d38b5458f140b295b1ae6c6508101fed9e04d9cee1218b5e9a3609f319");
  for (const role of ["act","observe"] as const) {
    expect(jobArgv("/node","/entry",{...q,role})).toEqual(["/node","/entry","roam","deploy-job","--role",role,"--run",parent,"--action",action]);
  }
  expect(encodeRequest(q)).toEqual(Buffer.from(stdin)); expect(parseRequest(Buffer.from(stdin))).toEqual(q);
  expect(encodeReceipt(r)).toEqual(Buffer.from(stdout)); expect(parseReceipt(Buffer.from(stdout))).toEqual(r);
  expect(jobExit).toEqual({success:0,failed:10,unknown:11,invalid:12});
});

test("rejects ambiguous, oversized or misbound bytes in either direction", () => {
  for (const [body,parse] of [[stdin,parseRequest],[stdout,parseReceipt]] as const) {
    for (const bad of [body+"\n","\uFEFF"+body,body.replace('{','{"action":"x",'),body.replace('{','{"a":0,'),body.replace(':1,',':-0,'),body.replace(nonce,"bad"),body.replace('"bytes":1','"bytes":9007199254740992')]) expect(() => parse(Buffer.from(bad))).toThrow();
    expect(() => parse(Buffer.alloc(65537))).toThrow();
    expect(() => parse(Buffer.concat([Buffer.from([255]),Buffer.from(body)]))).toThrow();
  }
  expect(() => parseReceipt(Buffer.from(stdout.trim()))).toThrow();
  for (const patch of [{action:zero},{parent:machine},{ordinal:-0},{verb:"stop" as const},{input:{...input,name:"../x"}}]) expect(() => encodeRequest({...q,...patch})).toThrow();
  for (const patch of [{outcome:"unknown" as const},{effectSha256:undefined},{artifacts:[input,input]}]) expect(() => encodeReceipt({...r,...patch})).toThrow();
});

test("accepts only a pinned restart row", () => {
  const home = {sessionId:nonce,machine,epoch:0,role:"ordinary",owner:{pid:1,birth:"x"},build:"old"};
  const row = {home,kind:"managed",launcher:"herdr-pane",uid:1,createdAt:0,boot:"b",core:"a",terminal:"t",cwd:"/a",file:"/a/f",provider:"a",model:"m",thinking:"high"};
  expect(parseSession(row)).toEqual(row);
  expect(parseSession({...row,kind:"resident",home:{...home,epoch:null}}).home.epoch).toBeNull();
  for (const patch of [{home:{...home,epoch:null}},{home:{...home,owner:null}},{uid:-1},{boot:"x\n"},{core:"a "},{terminal:""},{provider:"x\n"},{file:"/a/../b"},{cwd:"."},{argv:[]},{thinking:"auto"},{model:undefined}]) expect(() => parseSession({...row,...patch})).toThrow();
});

test("the shared route exercises real wire bytes and distinguishes loss from failure", async () => {
  const f = deployFakes();
  expect(artifactPath(f.site,parent,action,"a.json")).toBe(`${f.site.runDir}/${parent}/${action}/a.json`);
  for (const bad of ["../a","a/b","x..json","a\n"]) expect(() => artifactPath(f.site,parent,action,bad)).toThrow();
  f.failure.drop = true;
  await expect(f.route.start(q)).rejects.toThrow();
  expect(f.effects).toEqual([action]);
  f.failure.drop = false;
  const read = await f.route.inspect({...q,role:"observe",nonce:"00000000-0000-4000-8000-000000000004"});
  expect(parseReceipt(read.stdout).outcome).toBe("success");
  expect(f.effects).toEqual([action]);
});

test("artifact paths refuse links, including through an absent run root", ({onTestFinished}) => {
  const root = mkdtempSync(join(tmpdir(),"deploy-artifacts-"));
  onTestFinished(() => rmSync(root,{recursive:true,force:true}));
  const site = {...deployFakes().site,runDir:root};
  const file = artifactPath(site,parent,action,"a.json");
  mkdirSync(join(root,parent,action),{recursive:true,mode:0o700});
  writeFileSync(file,"a",{flag:"wx",mode:0o600});
  expect(artifactPath(site,parent,action,"a.json")).toBe(file);
  linkSync(file,join(root,"copy"));
  expect(() => artifactPath(site,parent,action,"a.json")).toThrow();
  symlinkSync(root,join(root,"redirect"));
  expect(() => artifactPath({...site,runDir:join(root,"redirect","new")},parent,action,"a.json")).toThrow();
});
