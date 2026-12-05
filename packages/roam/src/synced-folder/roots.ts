import { CheckedReadError, type CheckedObjectRoot, type CheckedReader } from "./checked-reader";
import type { ApprovedAccount, EnabledSyncedFolderSettings, SyncedFolderSettings } from "./settings";

export type ProviderEvidence = { kind: "unknown" | "personal" } | ({
  kind: "work";
  /** Registration is not proof of current sign-in. */
  signedIn: boolean | "unknown";
  localRoot: string;
  /** The platform probe sets which read modes may be used. Unqualified is the default. */
  readMode: "pinned" | "online-only" | "unqualified";
} & ApprovedAccount);

export interface SyncedFolderProvider {
  /** Observe the current account and its registered root independently of the approved values. */
  observe(localRoot: string): Promise<ProviderEvidence>;
}

interface QualifiedRoot {
  /** The caller must independently verify the live route and enrollment fence. */
  destination(enrollmentId: string): CheckedObjectRoot | undefined;
}

export type SyncedRootFailure =
  | { reason: "disabled" | "settings-invalid"; accountType: "unknown" }
  | { reason: "personal"; accountType: "personal" }
  | { reason: "work-unverified"; accountType: "unknown" | "work" }
  | { reason: "box-signed-out" | "root-unapproved" | "guarded-read-unavailable"; accountType: "work" };
export type SyncedRootStatus = SyncedRootFailure |
  { reason: "work-verified" | "download-on-read"; accountType: "work"; root: QualifiedRoot };

function refusal(settings: EnabledSyncedFolderSettings, evidence: ProviderEvidence): SyncedRootFailure | undefined {
  if (evidence?.kind === "personal") return { reason: "personal", accountType: "personal" };
  if (evidence?.kind !== "work") return { reason: "work-unverified", accountType: "unknown" };
  if (evidence.signedIn === false && settings.role === "box") return { reason: "box-signed-out", accountType: "work" };
  if (evidence.signedIn !== true || evidence.accountId !== settings.approved.accountId || evidence.tenantId !== settings.approved.tenantId) {
    return { reason: "work-unverified", accountType: "work" };
  }
  if (evidence.localRoot !== settings.localRoot || evidence.folderId !== settings.approved.folderId) {
    return { reason: "root-unapproved", accountType: "work" };
  }
  if (settings.role === "box" && evidence.readMode !== "pinned" && evidence.readMode !== "online-only") {
    return { reason: "guarded-read-unavailable", accountType: "work" };
  }
}

export async function probeSyncedRoot(settings: SyncedFolderSettings, provider: SyncedFolderProvider, reader: CheckedReader): Promise<SyncedRootStatus> {
  if (!settings.enabled) return { reason: "disabled", accountType: "unknown" };
  const observe = (): Promise<ProviderEvidence> => Promise.resolve().then(() => provider.observe(settings.localRoot)).catch((): ProviderEvidence => ({ kind: "unknown" }));
  const evidence = await observe(), initial = refusal(settings, evidence);
  if (initial) return initial;
  const destinations = new Map<string, CheckedObjectRoot>();
  try {
    for (const { enrollmentId, directory, identity } of settings.destinations) {
      const binding = { localRoot: settings.localRoot, mountRoot: settings.mountRoot, rootIdentity: settings.rootIdentity, directory, identity };
      destinations.set(enrollmentId, await reader.qualify(binding, async () => !refusal(settings, await observe())));
    }
  } catch (error) {
    const reason = error instanceof CheckedReadError && (error.kind === "unsafe" || error.kind === "absent") ||
      (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT" ? "root-unapproved" : "guarded-read-unavailable";
    return { reason, accountType: "work" };
  }
  const current = await observe();
  return refusal(settings, current) ?? {
    reason: current.kind === "work" && current.readMode === "online-only" && settings.role === "box" ? "download-on-read" : "work-verified",
    accountType: "work", root: { destination: enrollmentId => destinations.get(enrollmentId) },
  };
}
