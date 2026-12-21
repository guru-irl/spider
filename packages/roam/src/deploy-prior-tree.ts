import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { artifactPath, canonicalJson, strictFleetJson, type Artifact, type Site } from "./deploy-wire";
import { privateBytes, publishEvidence } from "./fleet-observe";
import { publicationRecordContents, readPublishedRecord, type ShimExpectation } from "./deploy-publication-record";
import { legacyBoxTree,legacyMacTree,legacyMacRoot,verifyInstalledTree, type PriorTree } from "./deploy-mac";

export type PriorTreeOrigin = {run:string;action:string;slot:string};
const hash = (bytes:string|Buffer) => createHash("sha256").update(bytes).digest("hex");
const object = (value:unknown):value is Record<string,unknown> => !!value && typeof value === "object" && !Array.isArray(value);
function check(value:unknown):asserts value { if (!value) throw Error("prior-tree-unverified"); }
type Entry = {path:string;size:number;sha256:string;exec:boolean};
function entry(value:unknown,dependency:boolean):Entry {
  check(object(value) && Object.keys(value).sort().join() === (dependency ? "exec,path,sha256,size,version" : "exec,path,sha256,size") &&
    typeof value.path === "string" && !!value.path && value.path.startsWith("node_modules/") === dependency &&
    typeof value.sha256 === "string" && /^[a-f0-9]{64}$/.test(value.sha256) &&
    Number.isSafeInteger(value.size) && (value.size as number) >= 0 && (value.size as number) <= 256*1024*1024 &&
    typeof value.exec === "boolean" && (!dependency || typeof value.version === "string" && !!value.version));
  return {path:value.path,size:value.size as number,sha256:value.sha256,exec:value.exec};
}
export async function readApprovedPriorTree(site:Site,expected?:ShimExpectation):Promise<Buffer> {
  const published = await readPublishedRecord(site,expected), contents = publicationRecordContents(published.bytes);
  const manifest = strictFleetJson(Buffer.from(contents.manifest)), index = strictFleetJson(Buffer.from(contents.platforms));
  check(object(manifest) && manifest.archiveSha256 === published.sha && Array.isArray(manifest.entries) && manifest.entries.length > 0 && manifest.entries.length <= 20000 &&
    typeof manifest.lockSha256 === "string" && /^[a-f0-9]{64}$/.test(manifest.lockSha256) && object(index) && index.archiveSha256 === published.sha &&
    index.manifestSha256 === published.manifestSha256 && index.lockSha256 === manifest.lockSha256 && Array.isArray(index.platforms) && index.platforms.length <= 8);
  const platforms = index.platforms.filter(row=>object(row) && row.os === (site.role === "hub" ? "darwin":"linux") && row.arch === process.arch);
  check(platforms.length === 1 && object(platforms[0]));
  const platform = platforms[0];
  check(platform.archiveSha256 === published.sha && platform.lockSha256 === manifest.lockSha256 && Array.isArray(platform.inventory) &&
    platform.inventory.length <= 10000 && platform.inventorySha256 === hash(JSON.stringify(platform.inventory)));
  const files = [...manifest.entries.map(row=>entry(row,false)),...platform.inventory.map(row=>entry(row,true))]
    .sort((a,b)=>a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  check(files.length <= 30000 && new Set(files.map(row=>row.path)).size === files.length &&
    files.some(row=>row.path === "npm-shrinkwrap.json" && row.sha256 === manifest.lockSha256));
  const entries:PriorTree["entries"][number][] = files.map(row=>({path:row.path,kind:"file",sha256:row.sha256,mode:row.exec?0o700:0o600,exec:row.exec}));
  if (site.role === "hub") entries.push({path:".spider-deploy/published.json",kind:"file",sha256:hash(published.bytes),mode:0o400,exec:false});
  entries.sort((a,b)=>a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const tree:PriorTree = {version:1,entries}, bytes = Buffer.from(canonicalJson(tree));
  check(bytes.length <= 1048576);
  const recordRoot = dirname(dirname(published.path));
  const pkg = site.role === "hub" ? recordRoot : join(recordRoot,"node_modules/@guru-irl/spider");
  verifyInstalledTree(pkg,tree,hash(bytes));
  const after = await readPublishedRecord(site,expected);
  check(after.sha === published.sha && after.path === published.path && after.manifestSha256 === published.manifestSha256 && after.bytes.equals(published.bytes));
  return bytes;
}
function stagePriorTree(site:Site,expected?:ShimExpectation,legacySha?:string):Promise<Buffer> {
  if(legacySha===undefined)return readApprovedPriorTree(site,expected);
  const pkg=site.role==='box'?strictFleetJson(privateBytes(join(site.root,'roam/active-release.json'),16384)):legacyMacRoot();
  check(typeof pkg==='string');
  const data=Buffer.from(canonicalJson(site.role==='box'?legacyBoxTree(pkg):legacyMacTree(pkg)));
  check(data.length<=1048576 && hash(data)===legacySha);
  return Promise.resolve(data);
}
export async function capturePriorTree(site:Site,at:PriorTreeOrigin,expected?:ShimExpectation,legacySha?:string):Promise<Artifact> {
  check((!expected || expected.mode==="active" || expected.mode==="inert" && expected.run===at.run) && at.slot === "act");
  const bytes = await stagePriorTree(site,expected,legacySha), name = "prior-tree.json";
  publishEvidence(artifactPath(site,at.run,at.action,at.slot,name),bytes);
  return {name,bytes:bytes.length,sha256:hash(bytes)};
}
export async function verifyPriorTree(site:Site,at:PriorTreeOrigin,ref:Artifact,expected?:ShimExpectation,legacySha?:string):Promise<void> {
  check((!expected || expected.mode==="active" || expected.mode==="inert" && expected.run===at.run) && at.slot === "act" && ref.name === "prior-tree.json");
  const bytes = privateBytes(artifactPath(site,at.run,at.action,at.slot,ref.name),1048576);
  check(bytes.length === ref.bytes && hash(bytes) === ref.sha256 && isDeepStrictEqual(bytes,await stagePriorTree(site,expected,legacySha)));
}
