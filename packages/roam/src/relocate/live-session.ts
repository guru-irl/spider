import { lstatSync } from "node:fs";
import type { Limits } from "../contracts";
import { inspectSessionWithName } from "../session-file";
import { MoveRefusal } from "./logical-path";

/** A running agent may append while its transcript is read. Read again; a move compares the final text after Stop. */
export function inspectLiveSession(file: string, expectedId: string, limits?: Readonly<Limits>): ReturnType<typeof inspectSessionWithName> {
  const version = () => { const { ino, size, mtimeNs } = lstatSync(file, { bigint: true }); return [ino, size, mtimeNs].join(":"); };
  for (let attempt = 1;; attempt++) {
    const before = version();
    try { return inspectSessionWithName(file, expectedId, limits); }
    catch (error) {
      if (version() === before) throw error;
      if (attempt === 3) throw new MoveRefusal("session-busy", "The agent is writing its transcript. Let its turn finish, then retry.");
    }
  }
}
