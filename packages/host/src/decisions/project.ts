import { openRoamingCatalogReadOnly, resolveProject, type ProjectInfo } from "@spider/db-core";
import { readLocalStorePlacement } from "@spider/db-core/roam/store-links";

/** A local placement owns managed decisions; ordinary decisions use the native session directory. */
export function resolveDecisionProject(cwd: string, sessionId: string, mode: "register" | "read-only" = "register"): ProjectInfo {
  const catalog = openRoamingCatalogReadOnly();
  let placed: boolean;
  try { placed = !!catalog && readLocalStorePlacement(catalog, sessionId)?.kind === "linked"; }
  finally { catalog?.close(); }
  return resolveProject(cwd, { sessionId, explicitCwd: !placed, mode });
}
