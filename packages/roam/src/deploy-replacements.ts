import { canonicalJson, strictFleetJson, type Artifact, type Stage } from "./deploy-wire";

export type ReplacementsRef = {artifact:Artifact;from:Stage["manifest"]["from"]};
export type Replacement = {kind:"launchd"|"systemd-service"|"systemd-timer";id:string;priorSha256:string;newSha256:string};
export type Replacements = {version:1;run:string;action:string;replacements:readonly Replacement[]};

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const digest = /^[0-9a-f]{64}$/;
const id = /^[A-Za-z0-9][A-Za-z0-9_.@:-]{0,254}$/;
const keys = (value:unknown, expected:string) => !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).sort().join(",") === expected;

export function parseReplacements(bytes:Buffer, run:string, action:string):Replacements {
  const value = strictFleetJson(bytes) as Replacements;
  if (!keys(value,"action,replacements,run,version") || value.version!==1 || !uuid.test(run) || value.run!==run || !digest.test(action) || value.action!==action ||
      !Array.isArray(value.replacements) || value.replacements.length>2048 || canonicalJson(value)!==bytes.toString("utf8")) throw Error("replacements-invalid");
  const seen = new Set<string>();
  for (const row of value.replacements) {
    if (!keys(row,"id,kind,newSha256,priorSha256") || !["launchd","systemd-service","systemd-timer"].includes(row.kind) ||
        typeof row.id!=="string" || !id.test(row.id) || typeof row.priorSha256!=="string" || !digest.test(row.priorSha256) ||
        typeof row.newSha256!=="string" || !digest.test(row.newSha256)) throw Error("replacements-invalid");
    const key = `${row.kind}\0${row.id}`;
    if (seen.has(key)) throw Error("replacements-invalid");
    seen.add(key);
  }
  return value;
}
