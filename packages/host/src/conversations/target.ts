import { registryDirectories, repositoryDirectories } from "@spider/context";
import { existsSync } from "node:fs";
import { openGlobalReadOnly, openForWrite, openExistingStore, resolveProject } from "@spider/db-core";
import { liveStore } from "../session-run-db.js";
import type { ConversationJob, ConversationTarget } from "./protocol.js";

export function resolveTarget(cwd: string, job?: ConversationJob["type"]): ConversationTarget | undefined {
  // Outside Git the folder's own repo store holds the rows, as it does for
  // repo memory; its only member directory is the folder itself.
  const info = resolveProject(cwd, { mode: "read-only" });

  // The delayed startup sweep must not allocate a repo just to look for work.
  if (job === "sweep" && !existsSync(info.repoDbPath)) return;
  const handle = openGlobalReadOnly();
  try {
    const registry = registryDirectories(handle, info.repoKey);
    return {
      open() {
        if (job !== "sweep") return liveStore(info, "repo");
        const db = openExistingStore(info, "repo");
        if (!db) throw new Error("Conversation store disappeared before the sweep");
        try { return openForWrite(info, "repo", undefined, db); }
        catch (error) { db.close(); throw error; }
      },
      directories: repositoryDirectories({ cwd, projectKey: info.projectKey, repoKey: info.repoKey }, registry),
    };
  } finally { handle?.close(); }
}
