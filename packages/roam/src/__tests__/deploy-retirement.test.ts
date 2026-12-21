import {helperPins} from './deploy-helper-fixture';
import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { canonicalJson } from "../deploy-wire";
import { verifyRetirementInputs } from "../deploy-retirement";

const hash=(bytes:Buffer|string)=>createHash("sha256").update(bytes).digest("hex");
const bytes=(value:unknown)=>Buffer.from(canonicalJson(value));
const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,"0")}`;
const h=(s:string)=>s.repeat(64);
const machine=id(1), other=id(2), run=id(3);
const expectBytes=bytes([{kind:"absent-registration"},{kind:"legacy-store"}]);
const protectBytes=Buffer.from("/protected\n");
const retire={expectSha256:hash(expectBytes),protectSha256:hash(protectBytes),counts:{absent:1,stub:0,legacy:1,staleBinding:0,orphanBinding:0}};
const scope={cohort:[{id:machine,core:"one"},{id:other,core:"two"}],limits:{[machine]:{partBytes:1,planBytes:1},[other]:{partBytes:1,planBytes:1}},
  release:h("1"),old:{[machine]:h("2"),[other]:h("3")},helperManifestSha256:'a'.repeat(64),helper:helperPins([machine,other],h("4")),policy:h("5"),window:{start:1,end:10},retire:{[machine]:retire}};
const spec={run,machines:[machine,other],cut:{scope:hash(bytes(scope))}};
const ref=(name:string,content:Buffer,slot:string,action:string)=>({artifact:{name,sha256:hash(content),bytes:content.length},from:{run,action,slot}});
const expectRef=ref("expect.json",expectBytes,"in",h("a")), protectRef=ref("protect.txt",protectBytes,"in",h("b"));
function fixture(target=machine) {
  const doc=target===machine?{version:1,verb:"catalog:retire",mode:"retire",expect:expectRef,protect:protectRef}:
    {version:1,verb:"catalog:retire",mode:"skip"};
  const document=ref("inputs.json",bytes(doc),"inputs",h("c")), files=new Map([
    [canonicalJson(document),bytes(doc)],[canonicalJson(expectRef),expectBytes],[canonicalJson(protectRef),protectBytes]]);
  return {document,files,auth:{scope:()=>scope,read:(_spec:unknown,_target:string,pin:unknown)=>{
    const result=files.get(canonicalJson(pin)); if(!result) throw Error("missing"); return result;
  }}};
}

test("journal authorization binds the exact uploaded expect and protect bytes to the approved site",()=>{
  const f=fixture();
  expect(verifyRetirementInputs(spec,machine,f.document,f.auth)).toEqual({mode:"retire",expect:expectRef,protect:protectRef,approved:retire});
  f.files.set(canonicalJson(protectRef),Buffer.from("/changed\n"));
  expect(()=>verifyRetirementInputs(spec,machine,f.document,f.auth)).toThrow();
});

test("an approved stale binding is verified at replay",()=>{
  const bindingBytes=bytes([{kind:"stale-binding"}]),bindingRef=ref("expect.json",bindingBytes,"in",h("a"));
  const approved={...retire,expectSha256:hash(bindingBytes),counts:{absent:0,stub:0,legacy:0,staleBinding:1,orphanBinding:0}};
  const scoped={...scope,retire:{[machine]:approved}},bound={...spec,cut:{scope:hash(bytes(scoped))}};
  const doc={version:1,verb:"catalog:retire",mode:"retire",expect:bindingRef,protect:protectRef},document=ref("inputs.json",bytes(doc),"inputs",h("c"));
  const files=new Map([[canonicalJson(document),bytes(doc)],[canonicalJson(bindingRef),bindingBytes],[canonicalJson(protectRef),protectBytes]]);
  expect(verifyRetirementInputs(bound,machine,document,{scope:()=>scoped,read:(_spec,_target,pin)=>files.get(canonicalJson(pin))!}))
    .toMatchObject({mode:"retire",approved});
});

test("an approved empty protect file remains a bound artifact",()=>{
  const empty=Buffer.alloc(0), protection=ref("protect.txt",empty,"in",h("b"));
  const approved={...retire,protectSha256:hash(empty)}, scoped={...scope,retire:{[machine]:approved}};
  const bound={...spec,cut:{scope:hash(bytes(scoped))}},doc={version:1,verb:"catalog:retire",mode:"retire",expect:expectRef,protect:protection};
  const document=ref("inputs.json",bytes(doc),"inputs",h("c")),files=new Map([[canonicalJson(document),bytes(doc)],[canonicalJson(expectRef),expectBytes],[canonicalJson(protection),empty]]);
  expect(verifyRetirementInputs(bound,machine,document,{scope:()=>scoped,read:(_spec,_target,pin)=>files.get(canonicalJson(pin))!})).toMatchObject({mode:"retire",approved});
});

test("an absent per-site retirement is an explicit authenticated skip",()=>{
  const f=fixture(other);
  expect(verifyRetirementInputs(spec,other,f.document,f.auth)).toEqual({mode:"skip"});
  expect(()=>verifyRetirementInputs(spec,machine,f.document,f.auth)).toThrow();
  const wrong={...scope,retire:{}};
  expect(()=>verifyRetirementInputs(spec,other,f.document,{...f.auth,scope:()=>wrong})).toThrow();
});
