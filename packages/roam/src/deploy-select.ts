import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import { deployEnrolled, readAdmission } from "./deploy-admission";
import { withMaintenanceLock } from "./maintenance";
import { privateBytes, privateDirectory, publishEvidence } from "./fleet-observe";
import { canonicalJson, type IO } from "./deploy-wire";
import { selectRetireCandidates, type RetireCounts, type RetireHolderPort } from "./store-retire";

export type SelectRetirementSummary = { counts: RetireCounts; held: Record<string, number>; expectSha256: string | null; protectSha256: string };
export type SelectRetirementOptions = { root: string; protectFile: string; outDir: string; disposablePrefixes?: readonly string[]; holders?: RetireHolderPort };
const sha=(bytes:Buffer)=>createHash("sha256").update(bytes).digest("hex");
const canonicalPath=(value:string)=>isAbsolute(value) && resolve(value)===value && !/[\u0000-\u001f\u007f]/.test(value);

export function normalizeDisposablePrefixes(input:readonly string[]):string[] {
  const prefixes=new Set<string>();
  for (const raw of input) {
    if (!isAbsolute(raw) || raw.length>4096 || /[\u0000-\u001f\u007f]/.test(raw)) throw Error("disposable-prefix-invalid");
    let current=sep as string;
    for (const part of raw.split(sep)) {
      current=resolve(current,part);
      const st=lstatSync(current,{throwIfNoEntry:false});
      if (st && !st.isDirectory()) throw Error("disposable-prefix-invalid");
    }
    if (current===sep) throw Error("disposable-prefix-invalid");
    prefixes.add(current);
  }
  return [...prefixes].sort();
}

/** Selection only writes private inputs and the operator's held list, never the catalog. */
export async function selectRetirement(options: SelectRetirementOptions): Promise<SelectRetirementSummary> {
  const {root,protectFile,outDir,holders}=options;
  if (![root,protectFile,outDir].every(canonicalPath) || realpathSync(root)!==root || realpathSync(protectFile)!==protectFile || realpathSync(outDir)!==outDir)
    throw Error("selection-path-invalid");
  if (!deployEnrolled(root)) throw Error("admission-not-enrolled");
  return withMaintenanceLock(root,async()=>{
    const admission=await readAdmission(root);
    if (admission.state!=="valid" || admission.mode!=="closed" || !admission.run) throw Error("admission-not-closed");
    const out=lstatSync(outDir);
    if (!out.isDirectory() || out.isSymbolicLink() || out.uid!==process.getuid?.() || (out.mode & 0o7777)!==0o700) throw Error("out-directory-unsafe");
    const report=join(outDir,"held.json");
    if (lstatSync(report,{throwIfNoEntry:false})) throw Error("out-exists");
    const protect=privateBytes(protectFile,4*1024*1024);
    const disposablePrefixes=normalizeDisposablePrefixes(options.disposablePrefixes ?? []);
    const selection=await selectRetireCandidates(root,protectFile,holders,disposablePrefixes);
    if (!privateBytes(protectFile,4*1024*1024).equals(protect) || canonicalJson(await readAdmission(root))!==canonicalJson(admission)) throw Error("selection-changed");
    const expect=selection.entries.length ? Buffer.from(canonicalJson(selection.entries)) : null;
    if (expect && expect.length>4*1024*1024) throw Error("selection-too-large");
    const stores=new Map(selection.entries.flatMap(e=>e.kind==="disposable-registration" ? e.stores.map(s=>[s.path,s] as const) : []));
    const heldBytes=Buffer.from(canonicalJson({version:1,held:selection.held,orphans:selection.orphans,
      ...(disposablePrefixes.length?{disposablePrefixes,stores:[...stores.values()]}:{})}));
    if (heldBytes.length>16*1024*1024) throw Error("selection-too-large");
    for (const dir of [join(root,"roam"),join(root,"roam/deploy"),join(root,"roam/deploy/cut-inputs")]) privateDirectory(dir);
    const base=join(root,"roam/deploy/cut-inputs"), protectSha256=sha(protect), expectSha256=expect && sha(expect);
    const save=(file:string,bytes:Buffer)=>{
      try {publishEvidence(file,bytes);}
      catch (error) {if ((error as NodeJS.ErrnoException).code!=="EEXIST") throw error;}
      if (!privateBytes(file,bytes.length).equals(bytes)) throw Error("selection-changed");
    };
    save(join(base,`${protectSha256}.txt`),protect);
    if (expect && expectSha256) save(join(base,`${expectSha256}.json`),expect);
    publishEvidence(report,heldBytes);
    if (canonicalJson(await readAdmission(root))!==canonicalJson(admission)) throw Error("selection-changed");
    const held:Record<string,number>={};
    for (const {reason} of selection.held) held[reason]=(held[reason] ?? 0)+1;
    return {counts:selection.counts,held,expectSha256,protectSha256};
  });
}

/** CLI adapter; usage parsing stays at the command boundary. */
export async function runSelectRetire(options:SelectRetirementOptions,io:IO):Promise<number> {
  try {
    const summary=await selectRetirement(options), text=canonicalJson(summary)+"\n";
    if (Buffer.byteLength(text)>4096) throw Error("selection-summary-too-large");
    io.out(text);
    return 0;
  } catch (error) {
    const message=error instanceof Error && /^[a-z][a-z0-9-]{0,63}$/.test(error.message) ? error.message : "selection-unavailable";
    io.err(`${message}\n`);
    return 1;
  }
}
