import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { deployFakes } from "./deploy-fakes";
import { writeJobReplacements } from "../deploy-box";
import { canonicalJson, type Job, type Request } from "../deploy-wire";
import { parseReplacements } from "../deploy-replacements";

const run = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", action = "b".repeat(64), oldSha = "c".repeat(64), newSha = "d".repeat(64);
const row = {kind:"systemd-service",id:"spider-roam-supervisor-v0.service",priorSha256:oldSha,newSha256:newSha};
const document = {version:1,run,action,replacements:[row]};
const bytes = (value:unknown) => Buffer.from(canonicalJson(value));

it("reads the run-bound canonical replacement list including an empty list",()=>{
  expect(parseReplacements(bytes(document),run,action)).toEqual(document);
  expect(parseReplacements(bytes({...document,replacements:[]}),run,action).replacements).toEqual([]);
});

it.each([
  ["array prior digest", {...row,priorSha256:[oldSha]}],
  ["array new digest", {...row,newSha256:[newSha]}],
  ["uppercase digest", {...row,newSha256:"A".repeat(64)}],
  ["unknown kind", {...row,kind:"service"}],
  ["invalid id", {...row,id:"../other"}],
  ["extra row key", {...row,extra:1}],
  ["missing row key", {kind:row.kind,id:row.id,priorSha256:oldSha}],
])("rejects %s",(_name, invalid)=>{
  expect(()=>parseReplacements(bytes({...document,replacements:[invalid]}),run,action)).toThrow();
});

it("accepts actual A15 replacement and empty artifacts",async()=>{
  const site={...deployFakes().site,role:"box" as const};
  const q:Request={version:1,run,target:site.machine,action,parent:run,ordinal:0,revision:1,intentAt:1,step:"install",verb:"install",role:"act",
    nonce:"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab",specSha256:oldSha,workerSha256:newSha,inputsSha256:null,input:{name:"spec.json",bytes:1,sha256:oldSha}};
  const before:Job={mode:"supervisor-v0",label:row.id,definitionSha256:oldSha,node:"/node",path:"/old",active:false,pid:null,birth:null};
  const after={...before,definitionSha256:newSha,path:"/new"};
  let captured=Buffer.alloc(0);
  const save=async (_request:Request,name:string,data:Buffer)=>{
    captured=Buffer.from(data);
    return {artifact:{name,bytes:data.length,sha256:createHash("sha256").update(data).digest("hex")},from:{run,action,slot:"act" as const}};
  };
  await writeJobReplacements(site,q,[before],[after],async()=>newSha,save);
  expect(parseReplacements(captured,run,action)).toEqual(document);
  await writeJobReplacements(site,q,[],[],async()=>{throw Error("unexpected");},save);
  expect(parseReplacements(captured,run,action).replacements).toEqual([]);
});

it("rejects duplicate entries and unrelated run, action, or fields",()=>{
  for (const invalid of [
    {...document,replacements:[row,row]}, {...document,run:"eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"},
    {...document,action:"e".repeat(64)}, {...document,extra:true}, {version:1,run,replacements:[]},
  ]) expect(()=>parseReplacements(bytes(invalid),run,action)).toThrow();
});

it("rejects duplicate JSON keys, noncanonical bytes, BOM, and bad UTF-8",()=>{
  for (const invalid of [
    Buffer.from('{"action":"'+action+'","action":"'+action+'","replacements":[],"run":"'+run+'","version":1}'),
    Buffer.from(JSON.stringify(document)), Buffer.concat([Buffer.from([0xef,0xbb,0xbf]),bytes(document)]), Buffer.from([0xff]),
  ]) expect(()=>parseReplacements(invalid,run,action)).toThrow();
});
