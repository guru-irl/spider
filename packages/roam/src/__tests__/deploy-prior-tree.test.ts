import { inertNotice } from "../deploy-legacy-shim";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { deployFakes } from "./deploy-fakes";
import { artifactPath, canonicalJson, type Site } from "../deploy-wire";
import { capturePriorTree, verifyPriorTree } from "../deploy-prior-tree";

const hash = (value:string|Buffer) => createHash("sha256").update(value).digest("hex");
const run = "00000000-0000-4000-8000-000000000001", oldSha = "a".repeat(64), action = "b".repeat(64);
function fixture(role:Site["role"]) {
  const root = mkdtempSync(join(tmpdir(),"prior-tree-")), site = {...deployFakes().site,root,role,agentDir:join(root,"agent"),runDir:join(root,"roam/deploy/runs")};
  const release = join(root,"runtime/spider-releases",oldSha), pkg = role === "box" ? join(release,"node_modules/@guru-irl/spider") : join(root,"package/spider");
  const recordRoot = role === "box" ? release : pkg;
  const put = (path:string,bytes:string,mode=0o600) => {mkdirSync(dirname(path),{recursive:true,mode:0o700});writeFileSync(path,bytes,{mode});};
  const sources = [{path:"dist/cli.mjs",bytes:"cli",exec:true},{path:"npm-shrinkwrap.json",bytes:"lock",exec:false}];
  const deps = [{path:"node_modules/dep/index.js",bytes:"dependency",exec:false}];
  for (const row of [...sources,...deps]) put(join(pkg,row.path),row.bytes,row.exec?0o700:0o600);
  const entries = sources.map(row=>({path:row.path,size:Buffer.byteLength(row.bytes),sha256:hash(row.bytes),exec:row.exec}));
  const inventory = deps.map(row=>({path:row.path,size:Buffer.byteLength(row.bytes),sha256:hash(row.bytes),version:"1.0.0",exec:row.exec}));
  const manifest = JSON.stringify({version:1,archiveSha256:oldSha,lockSha256:hash("lock"),entries}), manifestSha256 = hash(manifest);
  const platforms = JSON.stringify({version:1,archiveSha256:oldSha,manifestSha256,lockSha256:hash("lock"),platforms:[{os:role === "hub" ? "darwin":"linux",arch:process.arch,archiveSha256:oldSha,lockSha256:hash("lock"),inventorySha256:hash(JSON.stringify(inventory)),inventory}]});
  const record = Buffer.from(canonicalJson({version:1,run,archiveSha256:oldSha,manifestSha256,manifest,platformsSha256:hash(platforms),platforms,approvalSha256:"f".repeat(64)}));
  const meta = join(recordRoot,".spider-deploy"), recordPath = join(meta,"published.json");
  put(recordPath,record.toString(),0o400); chmodSync(meta,0o500);
  mkdirSync(join(root,"roam/deploy"),{recursive:true,mode:0o700});
  if (role === "box") put(join(root,"roam/active-release.json"),JSON.stringify(pkg));
  else {
    put(join(site.agentDir,"extensions/spider.ts"),`// spider STABLE shim, generated from scripts/extension-shim.mjs.\n  const bundle = ${JSON.stringify(join(pkg,"dist/extension.js"))};\n`,0o644);
    put(join(root,"roam/deploy",`published-${site.machine.slice(0,8)}.json`),canonicalJson({version:1,machine:site.machine,packageDir:pkg,archiveSha256:oldSha,manifestSha256,recordSha256:hash(record)}));
  }
  const at={run,action,slot:"act"}; mkdirSync(dirname(artifactPath(site,run,action,"act","prior-tree.json")),{recursive:true,mode:0o700});
  onTestFinished(()=>{chmodSync(meta,0o700);rmSync(root,{recursive:true,force:true});});
  return {site,pkg,at,entries,inventory};
}

test.each(["box","hub"] as const)("captures the approved active %s tree, including modes",async role=>{
  const f=fixture(role), ref=await capturePriorTree(f.site,f.at);
  const bytes=readFileSync(artifactPath(f.site,run,action,"act",ref.name));
  expect(ref).toEqual({name:"prior-tree.json",bytes:bytes.length,sha256:hash(bytes)});
  const tree=JSON.parse(bytes.toString());
  expect(tree.entries).toEqual(expect.arrayContaining([
    {path:"dist/cli.mjs",kind:"file",mode:0o700,exec:true,sha256:hash("cli")},
    {path:"node_modules/dep/index.js",kind:"file",mode:0o600,exec:false,sha256:hash("dependency")},
  ]));
  expect(tree.entries.some((row:{path:string})=>row.path===".spider-deploy/published.json")).toBe(role==="hub");
});

test.each(["changed","extra","mode"] as const)("holds on %s bytes in the previous install",async kind=>{
  const f=fixture("box"), file=join(f.pkg,"dist/cli.mjs");
  if (kind==="changed") writeFileSync(file,"not-approved");
  else if (kind==="extra") writeFileSync(join(f.pkg,"unmanaged"),"extra",{mode:0o600});
  else chmodSync(file,0o600);
  await expect(capturePriorTree(f.site,f.at)).rejects.toThrow();
});

test("trial stage captures and rechecks an inert hub without accepting it in compatible mode",async()=>{
  const {site,at}=fixture('hub');
  writeFileSync(join(site.agentDir,'extensions/spider.ts'),inertNotice(run));
  const expected={mode:'inert' as const,run};
  await expect(capturePriorTree(site,at)).rejects.toThrow();
  const proof=await capturePriorTree(site,at,expected);
  await verifyPriorTree(site,at,proof,expected);
  await expect(verifyPriorTree(site,at,proof,{mode:'inert',run:'00000000-0000-4000-8000-000000000002'})).rejects.toThrow();
});
