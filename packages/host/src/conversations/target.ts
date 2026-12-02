import { registryDirectories, repositoryDirectories } from "@spider/context";
import { openGlobalReadOnly, openRepo, resolveProject } from "@spider/db-core";
import type { ConversationTarget } from "./protocol.js";

export function resolveTarget(cwd: string): ConversationTarget | undefined {
  // Outside Git the folder's own repo store holds the rows, as it does for
  // repo memory; its only member directory is the folder itself.
  const info = resolveProject(cwd, { mode: "read-only" });

  const handle = openGlobalReadOnly();
  try {
    const registry = registryDirectories(handle, info.repoKey);
    return {
      open: () => openRepo(info),
      directories: repositoryDirectories({ cwd, projectKey: info.projectKey, repoKey: info.repoKey }, registry),
    };
  } finally { handle?.close(); }
}
