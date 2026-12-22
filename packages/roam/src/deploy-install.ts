import type {MigrationInstall} from './deploy-migration-install';
import {inertNotice} from './deploy-legacy-shim';
import {createHash} from 'node:crypto';
import { journalStep, readInputs } from "./deploy-action";
import { observePublicationReplacements, parseInstallInputs, publishBoxArtifacts, readInstallStage, type InstallInputs, type PublicationDriver } from "./deploy-box";
import {createDeployManagerPorts} from "./maintenance-jobs";
import { createBoxDriver, supervisorPublication, type BoxDriverPorts } from "./deploy-box-driver";
import { publishMacArtifacts } from "./deploy-mac";
import { createMacDriver, type MacDriverPorts } from "./deploy-mac-driver";
import { beforePublish, requireInactiveSupervisor } from "./deploy-preflight";
import { phaseFence } from "./deploy-phase-fence";
import { createInstalledVerifier, parseInstalledInputs, publicationChecks,
  type InstalledDependencies, type InstalledInputs } from "./deploy-installed";
import { parseReleaseManifest } from "./deploy-release";
import { canonicalJson, type Provider, type Request, type Site } from "./deploy-wire";

export type InstallActionInputs = {version:1; publication:InstallInputs; verification:InstalledInputs};
export function parseInstallActionInputs(value:unknown):InstallActionInputs {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).sort().join(",") !== "publication,verification,version") throw Error("install-input-invalid");
  const row = value as Record<string,unknown>;
  if (row.version !== 1) throw Error("install-input-invalid");
  const publication = parseInstallInputs(row.publication), verification = parseInstalledInputs(row.verification);
  if (publication.archiveSha256 !== verification.archiveSha256 || canonicalJson(publication.stage) !== canonicalJson(verification.manifest) ||
      canonicalJson(publication.manifest) !== canonicalJson(verification.releaseManifest)) throw Error("evidence-conflict");
  return {version:1,publication,verification};
}
function part<T>(site:Site,q:Request,select:"publication"|"verification",parse:(value:unknown)=>T):T {
  return readInputs(site,q,value=>parse(parseInstallActionInputs(value)[select]));
}

export type JoinedInstallPorts = {
  driver(site:Site,q:Request):PublicationDriver;
  verifier:Provider;
  authenticate(site:Site,q:Request):Promise<void>;
};
export function joinInstallProvider(ports:JoinedInstallPorts):Provider {
  return {
    async act(site,q) {
      if (q.step !== "install" || q.role !== "act") throw Error("install-input-invalid");
      await ports.authenticate(site,q);
      const driver = ports.driver(site,q);
      const publication = site.role === "hub" ? await publishMacArtifacts(site,q,driver) : await publishBoxArtifacts(site,q,driver);
      if (publication.claim.name !== "publication.json" || !publication.artifacts.some(a=>a.name === "replacements.json")) throw Error("evidence-conflict");
      const verified = await ports.verifier.act(site,q);
      if (verified.name !== "claim.json") throw Error("evidence-conflict");
      return {...verified,artifacts:[...publication.artifacts,...(verified.artifacts ?? [])]};
    },
    async observe(site,q,nonce) {
      if (q.step !== "install" || q.role !== "observe") throw Error("install-input-invalid");
      await ports.authenticate(site,q);
      const recovery = await observePublicationReplacements(site,q,ports.driver(site,q));
      const verified = await ports.verifier.observe(site,q,nonce);
      if (verified.job !== nonce || verified.action !== q.action || verified.target !== q.target) throw Error("evidence-conflict");
      return {...verified,artifacts:[recovery.observation.artifact,...(verified.artifacts ?? [])]};
    },
  };
}

type BoxDependencies = Pick<BoxDriverPorts,"managerDirectory"|"home"|"guard"|"inactive"|"inactiveRaw"|"launcherState"|"reloadState"|"reload">;
type MacDependencies = Pick<MacDriverPorts,"managerDirectory"|"cliLink"|"guard"|"unloaded"|"stableConfig"|"readPeer"|"verifyPeer"|"publishPeer"|"beginPeerOperation">;
export type ProductionInstallDependencies = {migration?:MigrationInstall;box:BoxDependencies;mac:MacDependencies;verification:InstalledDependencies};
type LocalInstallDependencies = {verification:InstalledDependencies} & (
  {migration:MigrationInstall;box:BoxDependencies;mac?:never} |
  {migration:MigrationInstall;mac:MacDependencies;box?:never});

/** Callers supply manager, native and live-census adapters, not proof or stage overrides. */
export function createProductionInstallProvider(deps:ProductionInstallDependencies|LocalInstallDependencies):Provider {
  const verifier = createInstalledVerifier({...deps.verification,
    readInputs:(site,q,parse)=>part(site,q,"verification",parse), fence:phaseFence, parseManifest:parseReleaseManifest,
    ...publicationChecks(deps.migration?.record.run)}).verifyProvider;
  const publicationInputs:BoxDriverPorts["readInputs"] = (site,q,parse)=>part(site,q,"publication",parse);
  return joinInstallProvider({verifier,
    async authenticate(site,q) {
      const inputs = readInputs(site,q,parseInstallActionInputs);
      if (inputs.publication.strictness==='migration') {
        if (!deps.migration || deps.migration.record.run!==q.run || inputs.verification.shim.sha256!==createHash('sha256').update(inertNotice(q.run)).digest('hex')) throw Error('migration-install-latch');
      } else if (deps.migration) throw Error('migration-install-latch');
      if (inputs.verification.workerSha256 !== q.workerSha256 || !(await phaseFence(site,q,inputs.verification.generation))) throw Error("install-unverified");
      const stage = await readInstallStage(site,q,inputs.publication);
      if (canonicalJson(stage.node) !== canonicalJson(inputs.verification.node)) throw Error("evidence-conflict");
    },
    driver(site,q) {
      const inputs = readInputs(site,q,parseInstallActionInputs);
      const step:BoxDriverPorts["step"] = (request,ordinal,expected,work)=>journalStep(site,request,ordinal,expected,work);
      const guard = async (additional:()=>Promise<void>)=>{
        if (!(await phaseFence(site,q,inputs.verification.generation))) throw Error("install-unverified");
        await additional();
      };
      if(site.role==='box'){
        const {box}=deps;if(!box)throw Error('publication-role');
        const manager=deps.migration?supervisorPublication(deps.migration.record,createDeployManagerPorts(site)):undefined;
        return createBoxDriver({...box,...manager,migration:deps.migration,readInputs:publicationInputs,beforePublish,step,
          guard:()=>guard(box.guard),
          async inactive(actual){await requireInactiveSupervisor(actual);await box.inactive(actual);},
          async inactiveRaw(actual){
            if(manager)return manager.inactiveRaw(actual);
            await requireInactiveSupervisor(actual);await box.inactiveRaw(actual);
          }});
      }
      const {mac}=deps;if(!mac)throw Error('publication-role');
      return createMacDriver({...mac,migration:deps.migration,readInputs:publicationInputs,beforePublish,step,guard:()=>guard(mac.guard)});
    },
  });
}
