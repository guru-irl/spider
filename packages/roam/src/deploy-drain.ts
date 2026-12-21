import { AsyncLocalStorage } from "node:async_hooks";
import { parseSession, type Roster, type Session, type Site } from "./deploy-wire";
import { terminateLocalPi, type LocalIO } from "./relocate/local";
import type { SessionProcessTree } from "./relocate/local-process";

export interface DrainPorts extends Pick<LocalIO,"probe"|"signal"> {
  now():number;
  wait(ms:number):Promise<void>;
  tree(pid:number):Promise<SessionProcessTree>;
  permit(row:Session, stopped:ReadonlySet<string>):Promise<void>;
  intent(row:Session,work:()=>Promise<void>):Promise<void>;
  released(row:Session):Promise<boolean>;
}
const active = new AsyncLocalStorage<DrainPorts>();
export function withDrainPorts<T>(ports:DrainPorts, work:()=>Promise<T>):Promise<T> {
  return active.run(ports,work);
}

/** A maintenance pass, not a relocation. Children outside the roster are never targets. */
export async function drainRoster(site:Site, roster:Roster, ports:DrainPorts|undefined=active.getStore()):Promise<void> {
  if (!ports) throw Error("not-authorized");
  const pending = new Map<number,Session>(), seen = new Set<string>();
  for (const saved of roster.sessions) {
    const row = parseSession(saved), owner = row.home.owner!;
    if (row.home.machine!==site.machine || seen.has(row.home.sessionId) || pending.has(owner.pid)) throw Error("owner-drift");
    seen.add(row.home.sessionId);
    pending.set(owner.pid,row);
  }
  const children = new Map<number,number[]>();
  for (const pid of pending.keys()) {
    const saved:number[]=[];
    for (const member of (await ports.tree(pid)).descendants) {
      const child = pending.get(member.pid);
      if (!child) continue;
      if (member.ancestryVerified===false || child.home.owner!.birth!==member.startIdentity) throw Error("owner-drift");
      saved.push(member.pid);
    }
    children.set(pid,saved);
  }
  const stopped = new Set<string>();
  while (pending.size) {
    const leaf = [...pending.keys()].find(pid=>children.get(pid)!.every(child=>!pending.has(child)));
    if (leaf===undefined) throw Error("owner-drift");
    const row = pending.get(leaf)!, {pid,birth} = row.home.owner!;
    await ports.permit(row,stopped);
    await ports.intent(row,async()=>{
      const result = await terminateLocalPi(pid,birth,ports,async()=>{
        await ports.permit(row,stopped);
        return true;
      },()=>false);
      if (result!=="delivered" && result!=="ESRCH") throw Error("owner-drift");
      const deadline = ports.now()+15000;
      for (;;) {
        const current = await ports.probe(pid);
        if (current.kind==="absent" && await ports.released(row)) break;
        if (current.kind==="unknown" || current.kind==="live" && (current.startIdentity!==birth || !current.pi)) throw Error("owner-drift");
        if (ports.now()>=deadline) throw Error("owner-survived");
        await ports.wait(100);
      }
    });
    pending.delete(pid);
    stopped.add(row.home.sessionId);
  }
}
