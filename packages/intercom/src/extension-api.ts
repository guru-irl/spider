import type { DeliveryState, MessageReceipt, SessionInfo } from "./types.js";
import type { AcceptanceEvidence } from "./protocol.js";

// Extensions outside this repository use these events. Do not remove one because it has no caller here.
export const INTERCOM_EXTENSION_REGISTER_EVENT = "intercom:extension-register";
export const INTERCOM_EXTENSION_REGISTRY_READY_EVENT = "intercom:extension-registry-ready";
export const INTERCOM_OUTBOX_REQUEST_EVENT = "intercom:outbox-request";
export const INTERCOM_OUTBOX_RESULT_EVENT = "intercom:outbox-result";

export type IntercomOutboxResultStatus = "sent" | "rejected" | "blocked" | "failed" | "unknown";

export type IntercomOutboxResultCode =
  | "user_cancelled"
  | "confirmation_unavailable"
  | "session_unavailable"
  | "session_ended"
  | "invalid_request"
  | "duplicate_request"
  | "target_not_found"
  | "target_ambiguous"
  | "self_target"
  | "delivery_failed";

export interface IntercomOutboxRequestV1 {
  version: 1;
  requestId: string;
  extensionId: string;
  extensionName: string;
  to: string;
  message: string;
}

export type IntercomOutboxRequest = IntercomOutboxRequestV1;

export interface IntercomOutboxResultV1 {
  version: 1;
  requestId: string;
  status: IntercomOutboxResultStatus;
  code?: IntercomOutboxResultCode;
  extensionId?: string;
  extensionName?: string;
  messageId?: string;
  target?: { id: string; machineId: string; machineAlias: string };
  detail?: string;
  delivery?: DeliveryState;
  outcomeKnown?: boolean;
  acceptance?: AcceptanceEvidence;
  consumption?: MessageReceipt;
}

export type IntercomOutboxResult = IntercomOutboxResultV1;

export type IntercomExtensionEvent =
  | { type: "connection"; connected: boolean }
  | { type: "session_joined"; session: SessionInfo }
  | { type: "session_left"; sessionId: string }
  | { type: "presence_update"; session: SessionInfo };

export interface IntercomExtensionChannel {
  readonly namespace: string;
  snapshot(): { connected: boolean };
  listSessions(): Promise<SessionInfo[]>;
}

export interface IntercomExtensionRegistration {
  namespace: string;
  onEvent(event: IntercomExtensionEvent): void;
  onReady(channel: IntercomExtensionChannel): void;
}
