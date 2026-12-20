import { expect, it } from "vitest";
import { canonicalJson } from "../deploy-wire";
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
