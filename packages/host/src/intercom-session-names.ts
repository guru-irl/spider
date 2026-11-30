import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  INTERCOM_EXTENSION_REGISTER_EVENT, INTERCOM_EXTENSION_REGISTRY_READY_EVENT,
  type IntercomExtensionChannel, type IntercomExtensionRegistration,
} from "@spider/intercom/extension-api";
import { resolveSessionTarget } from "@spider/intercom/protocol";
import { intercomTerminalText } from "@spider/intercom/terminal-text";
import type { SessionInfo } from "@spider/intercom/types";

export type SessionTargetName = (target: string) => string | undefined;

export function cleanTargetLabel(value: unknown): string | undefined {
  return typeof value === "string" ? intercomTerminalText(value).replace(/\s+/gu, " ").trim() || undefined : undefined;
}

/** A display-only lookup. Routing and message payloads still use the original target. */
export function registerIntercomSessionNames(events: ExtensionAPI["events"]): { lookup: SessionTargetName; dispose(): void } {
  const roster = new Map<string, SessionInfo>();
  let channel: IntercomExtensionChannel | undefined;
  let loading: Map<string, SessionInfo | undefined> | undefined;
  const reset = () => { roster.clear(); loading = undefined; };
  const update = (id: string, session?: SessionInfo) => {
    if (session) roster.set(id, session); else roster.delete(id);
    loading?.set(id, session);
  };
  const registration: IntercomExtensionRegistration = {
    namespace: "spider/card-session-names", ownerEligible: false,
    onReady: ready => { channel = ready; },
    onEvent(event) {
      switch (event.type) {
        case "connection": {
          reset();
          if (!event.connected || !channel) break;
          const changes = loading = new Map<string, SessionInfo | undefined>();
          void channel.listSessions().then(sessions => {
            if (loading !== changes) return;
            const snapshot = new Map(sessions.map(session => [session.id, session]));
            // Presence may change while the initial roster request is in flight.
            for (const [id, session] of changes) {
              if (session) snapshot.set(id, session); else snapshot.delete(id);
            }
            for (const [id, session] of snapshot) roster.set(id, session);
          }).catch(() => { /* Keep any presence events already received. */ })
            .finally(() => { if (loading === changes) loading = undefined; });
          break;
        }
        case "session_joined":
        case "presence_update": update(event.session.id, event.session); break;
        case "session_left": update(event.sessionId); break;
      }
    },
  };
  const off = events.on(INTERCOM_EXTENSION_REGISTRY_READY_EVENT, () => events.emit(INTERCOM_EXTENSION_REGISTER_EVENT, registration));
  return {
    lookup(target) {
      try {
        const session = resolveSessionTarget(target.trim(), [...roster.values()]);
        if (!session?.name || session.runtimeFallbackAlias) return undefined;
        return cleanTargetLabel(session.name);
      } catch { return undefined; } // Ambiguous or invalid targets keep the original label.
    },
    dispose() { off(); reset(); channel = undefined; },
  };
}
