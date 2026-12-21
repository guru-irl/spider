import { createHash } from "node:crypto";
import { canonicalJson, type Roster } from "./deploy-wire";

export const hash = (bytes:Buffer|string):string => createHash("sha256").update(bytes).digest("hex");
export function sessionDigest(sessions:Roster["sessions"]):string {
  return hash(canonicalJson([...sessions].sort((a,b)=>a.home.sessionId.localeCompare(b.home.sessionId))));
}
