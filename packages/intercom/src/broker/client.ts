import { RECEIPT_ACK_FEATURE, RECEIPT_EVIDENCE_FEATURE, compatibleReceipt, receiptReleasesPayload, FEDERATION_FEATURE, FREEZE_BLOCKERS_FEATURE, FEDERATION_NOTICE_ACK_FEATURE, HELPER_EXCHANGE_FEATURE, isHelperExchangeError, resolveSessionTarget, type BridgeRegistration, type FederationBridge, type RemoteSessionInfo, type SessionAddress, type SessionEndpoint, type FederationDispatchResult, type FederationBlockers, type FederationClientMessage, type FederationBrokerMessage, type MessageReceipt as FederationReceipt, type MessageControl as FederationControl } from "../protocol.js";
import { INTERCOM_LINK_FEATURE } from "../roam-link.js";
import { isFederationDispatchResult, parseFederationBrokerMessage } from "./protocol.js";
import { EventEmitter } from "events";
import net from "net";
import { randomUUID } from "crypto";
import { writeMessage, createMessageReader } from "./framing.js";
import { getBrokerConnectTarget, type BrokerConnectTarget } from "./paths.js";
import { isIntercomTarget, isMessage, isMessageControl, isMessageReceipt, isSessionInfo } from "./protocol.js";
import { getAskTimeoutMs, getIntercomScopeId } from "../config.js";
import { EXACT_SEND_FEATURE, EXTENSION_BUS_FEATURE, type DeliveryDetails } from "../types.js";
import type {
  Attachment,
  BrokerMessage,
  ClientMessage,
  IntercomTarget,
  Message,
  MessageControl,
  MessageProvenance,
  MessageReceipt,
  SessionInfo,
  SessionRegistration,
} from "../types.js";

interface SendOptions {
  text: string;
  attachments?: Attachment[];
  replyTo?: string;
  expectsReply?: boolean;
  remainingMs?: number;
  messageId?: string;
  supersedes?: string;
  retryOf?: string;
  provenance?: MessageProvenance;
  exactTarget?: { id: string; endpointEpoch: string };
}

export interface SendResult extends DeliveryDetails {
  id: string;
  target?: IntercomTarget;
  delivered: boolean;
  reason?: string;
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function receiptPriority(receipt: MessageReceipt): number {
  // Consumption and expiry outrank unresolved durable receipts, which outrank transient notices.
  if (receiptReleasesPayload(receipt)) return 2;
  return receipt.status === "injected" || receipt.status === "matched_waiter" || receipt.status === "expired"
    || receipt.status === "not_injected" || receipt.status === "unknown" ? 1 : 0;
}

/**
 * Liveness heartbeat interval. A half-open socket (peer killed with SIGKILL or
 * crashed without sending a FIN) stays "writable" indefinitely, so passive
 * close-event detection never fires and the client silently drops out of the
 * roster. The heartbeat actively round-trips a lightweight request and tears
 * down the socket if the broker does not respond within the timeout, letting
 * the existing onClose -> "disconnected" path drive reconnection.
 */
function getLivenessIntervalMs(): number {
  const raw = Number.parseInt(process.env.PI_INTERCOM_LIVENESS_INTERVAL_MS ?? "", 10);
  return Number.isFinite(raw) && raw > 0 ? raw : 30_000;
}

function getLivenessTimeoutMs(): number {
  const raw = Number.parseInt(process.env.PI_INTERCOM_LIVENESS_TIMEOUT_MS ?? "", 10);
  return Number.isFinite(raw) && raw > 0 ? Math.min(raw, getLivenessIntervalMs()) : 5_000;
}

function connectToBrokerTarget(target: BrokerConnectTarget): net.Socket {
  return typeof target === "string"
    ? net.connect(target)
    : net.connect({ host: target.host, port: target.port });
}

export class IntercomClient extends EventEmitter {
  private socket: net.Socket | null = null;
  private _sessionId: string | null = null;
  private _features = new Set<string>();
  private receiptQueue = new Map<string, { receipt: MessageReceipt; priority: number }>();
  private receiptTimer: ReturnType<typeof setTimeout> | null = null;
  private receiptBudget = 20;
  private pendingSends = new Map<string, { resolve: (r: SendResult) => void; reject: (e: Error) => void }>();
  private pendingLists = new Map<string, { resolve: (sessions: SessionInfo[]) => void; reject: (e: Error) => void }>();
  private nextSenderSequence = 1;
  private disconnecting = false;
  private disconnectError: Error | null = null;
  private livenessTimer: NodeJS.Timeout | null = null;
  private livenessInFlight = false;

  private failPending(error: Error): void {
    for (const pending of this.pendingSends.values()) {
      pending.reject(error);
    }
    this.pendingSends.clear();
    for (const pending of this.pendingLists.values()) {
      pending.reject(error);
    }
    this.pendingLists.clear();
  }

  get sessionId(): string | null {
    return this._sessionId;
  }

  supportsFeature(feature: string): boolean {
    return this._features.has(feature);
  }

  isConnected(): boolean {
    const socket = this.socket;
    return Boolean(socket && this._sessionId && !this.disconnecting && !socket.destroyed && !socket.writableEnded && socket.writable);
  }

  /**
   * Start the liveness heartbeat. Must be called once the connection is
   * registered. The heartbeat periodically round-trips a lightweight list
   * request and tears down the socket if the broker does not respond within
   * the liveness timeout, so a half-open connection is detected within a
   * bounded window instead of silently lingering forever.
   */
  private startLivenessHeartbeat(): void {
    this.stopLivenessHeartbeat();
    this.livenessTimer = setInterval(() => {
      this.runLivenessProbe();
    }, getLivenessIntervalMs());
    this.livenessTimer.unref?.();
  }

  private stopLivenessHeartbeat(): void {
    if (this.livenessTimer) {
      clearInterval(this.livenessTimer);
      this.livenessTimer = null;
    }
    this.livenessInFlight = false;
  }

  private async runLivenessProbe(): Promise<void> {
    if (this.livenessInFlight || !this.isConnected()) {
      return;
    }
    this.livenessInFlight = true;
    try {
      await this.listSessions({ timeoutMs: getLivenessTimeoutMs() });
    } catch (error) {
      // A timeout or write error means the socket is half-open: the broker is
      // gone but the OS never delivered a close event. Destroy the socket so
      // the onClose handler emits "disconnected" and the extension reconnects.
      const socket = this.socket;
      if (socket && !socket.destroyed) {
        this.disconnectError = toError(error);
        socket.destroy();
      }
    } finally {
      this.livenessInFlight = false;
    }
  }

  private requireActiveSocket(): net.Socket {
    if (this.disconnecting) {
      throw new Error("Client disconnecting");
    }

    const socket = this.socket;
    if (!socket || !this._sessionId) {
      throw new Error("Not connected");
    }

    if (socket.destroyed || socket.writableEnded || !socket.writable) {
      throw new Error("Client disconnected");
    }

    return socket;
  }

  connect(session: SessionRegistration, sessionId?: string, registration?: { intercomLink?: boolean; scopeId?: string; timeoutMs?: number }): Promise<void> {
    if (this.socket) {
      return Promise.reject(new Error("Already connected"));
    }

    return new Promise((resolve, reject) => {
      let socket: net.Socket;
      let target: BrokerConnectTarget;
      try {
        target = getBrokerConnectTarget();
        socket = connectToBrokerTarget(target);
      } catch (error) {
        reject(toError(error));
        return;
      }
      this.socket = socket;
      this.disconnectError = null;
      let settled = false;
      const timeout = setTimeout(() => {
        if (!this._sessionId) {
          cleanupConnectionAttempt();
          cleanupSocketListeners();
          if (this.socket === socket) {
            this.socket = null;
          }
          socket.destroy();
          reject(new Error("Connection timeout"));
        }
      }, registration?.timeoutMs ?? 10000);

      let connectionEstablished = false;

      const onRegistered = () => {
        settled = true;
        connectionEstablished = true;
        cleanupConnectionAttempt();
        this.startLivenessHeartbeat();
        resolve();
      };

      const onError = (err: Error) => {
        settled = true;
        cleanupConnectionAttempt();
        cleanupSocketListeners();
        if (this.socket === socket) {
          this.socket = null;
        }
        socket.destroy();
        reject(err);
      };

      const onClose = () => {
        const wasConnecting = !settled && !this._sessionId;
        const wasDisconnecting = this.disconnecting;
        const disconnectError = this.disconnectError ?? new Error("Client disconnected");
        this.disconnecting = false;
        this.stopLivenessHeartbeat();
        if (this.receiptTimer) clearTimeout(this.receiptTimer);
        this.receiptTimer = null; this.receiptQueue.clear(); this.receiptBudget = 20;
        cleanupConnectionAttempt();
        cleanupSocketListeners();
        this.failPending(disconnectError);
        if (this.socket === socket) {
          this.socket = null;
        }
        this._sessionId = null;
        this._features.clear();
        this.disconnectError = null;
        if (connectionEstablished && !wasDisconnecting) {
          this.emit("disconnected", disconnectError);
        }
        if (wasConnecting) {
          reject(new Error("Connection closed before registration"));
        }
      };

      const onSocketError = (err: Error) => {
        if (connectionEstablished) {
          this.disconnectError = err;
          const code = (err as NodeJS.ErrnoException).code;
          if (!this.disconnecting || (code !== "EPIPE" && code !== "ECONNRESET")) {
            this.emit("error", err);
          }
          // A socket error after registration means the connection is dead.
          // Destroy the socket so onClose fires and emits "disconnected",
          // driving the extension's reconnect path. Without this, a half-open
          // socket can linger with isConnected() returning true.
          if (!socket.destroyed) {
            socket.destroy();
          }
        }
      };

      const onReaderError = (error: Error) => {
        const protocolError = new Error(`Intercom protocol error: ${error.message}`, { cause: error });
        if (!connectionEstablished) {
          onError(protocolError);
          return;
        }
        this.disconnectError = protocolError;
        this.emit("error", protocolError);
        socket.destroy();
      };

      const reader = createMessageReader((msg) => {
        this.handleBrokerMessage(msg);
      }, onReaderError);

      const cleanupConnectionAttempt = () => {
        this.off("_registered", onRegistered);
        socket.off("error", onError);
        clearTimeout(timeout);
      };

      const cleanupSocketListeners = () => {
        socket.off("data", reader);
        socket.off("error", onSocketError);
        socket.off("close", onClose);
      };

      socket.on("data", reader);
      socket.on("error", onError);
      socket.on("close", onClose);

      socket.on("error", onSocketError);
      this.once("_registered", onRegistered);

      try {
        const scopeId = registration?.scopeId ?? getIntercomScopeId();
        writeMessage(socket, {
          type: "register",
          features: [FEDERATION_FEATURE, RECEIPT_EVIDENCE_FEATURE, RECEIPT_ACK_FEATURE,
            ...(registration?.intercomLink ? [INTERCOM_LINK_FEATURE] : [])],
          session,
          ...(sessionId ? { sessionId } : {}),
          ...(scopeId ? { scopeId } : {}),
          ...(typeof target === "string" ? {} : { stateId: target.stateId }),
        });
      } catch (error) {
        cleanupConnectionAttempt();
        cleanupSocketListeners();
        if (this.socket === socket) {
          this.socket = null;
        }
        socket.destroy();
        reject(toError(error));
      }
    });
  }

  private handleBrokerMessage(msg: unknown): void {
    if (typeof msg !== "object" || msg === null || !("type" in msg) || typeof msg.type !== "string") {
      throw new Error("Invalid broker message");
    }

    const brokerMessage = msg as { type: string } & Record<string, unknown>;

    if (this._sessionId === null && brokerMessage.type !== "registered" && brokerMessage.type !== "error") {
      throw new Error(`Received ${brokerMessage.type} before registered`);
    }

    switch (brokerMessage.type) {
      case "registered": {
        if (typeof brokerMessage.sessionId !== "string") {
          throw new Error("Invalid registered message");
        }

        if (this._sessionId !== null) {
          throw new Error("Received duplicate registered message");
        }

        if (
          brokerMessage.features !== undefined
          && (!Array.isArray(brokerMessage.features) || !brokerMessage.features.every((feature) => typeof feature === "string"))
        ) {
          throw new Error("Invalid registered features");
        }

        this._sessionId = brokerMessage.sessionId;
        this._features = new Set((brokerMessage.features as string[] | undefined) ?? []);
        const registered: BrokerMessage = {
          type: "registered",
          sessionId: brokerMessage.sessionId,
          ...(this._features.size > 0 ? { features: [...this._features] } : {}),
        };
        this.emit("broker_message", registered);
        this.emit("_registered", registered);
        break;
      }

      case "sessions": {
        const { requestId, sessions } = brokerMessage;
        if (typeof requestId !== "string" || !Array.isArray(sessions) || !sessions.every(isSessionInfo)) {
          throw new Error("Invalid sessions message");
        }

        const pending = this.pendingLists.get(requestId);
        if (!pending) {
          // Late list responses can still arrive after the caller has already timed out.
          return;
        }

        this.pendingLists.delete(requestId);
        pending.resolve(sessions);
        break;
      }

      case "message": {
        const { from, message } = brokerMessage;
        if (!isSessionInfo(from) || !isMessage(message)) {
          throw new Error("Invalid message event");
        }

        this.emit("message", from, message);
        break;
      }

      case "delivered": {
        const { messageId, delivery, retryable, outcomeKnown } = brokerMessage;
        if (typeof messageId !== "string" || (delivery !== undefined && delivery !== "socket_delivered" && delivery !== "queued") || (retryable !== undefined && typeof retryable !== "boolean") || (outcomeKnown !== undefined && typeof outcomeKnown !== "boolean")) {
          throw new Error("Invalid delivered message");
        }

        const pending = this.pendingSends.get(messageId);
        if (!pending) {
          // Late send responses are harmless once the caller has already timed out.
          return;
        }

        this.pendingSends.delete(messageId);
        pending.resolve({ id: messageId, delivered: true, ...(isIntercomTarget(brokerMessage.target) && { target: brokerMessage.target }), delivery: delivery as "socket_delivered" | "queued" | undefined ?? "socket_delivered", retryable: retryable as boolean | undefined ?? false, outcomeKnown: outcomeKnown as boolean | undefined ?? true, ...(typeof brokerMessage.code === "string" ? { code: brokerMessage.code } : {}), ...(brokerMessage.acceptance ? { acceptance: brokerMessage.acceptance as import("../protocol.js").AcceptanceEvidence } : {}), ...(brokerMessage.consumption ? { consumption: brokerMessage.consumption as MessageReceipt } : {}) });
        break;
      }

      case "delivery_failed": {
        const { messageId, reason, delivery, retryable, outcomeKnown } = brokerMessage;
        if (typeof messageId !== "string" || typeof reason !== "string" || (delivery !== undefined && delivery !== "failed" && delivery !== "unknown") || (retryable !== undefined && typeof retryable !== "boolean") || (outcomeKnown !== undefined && typeof outcomeKnown !== "boolean")) {
          throw new Error("Invalid delivery_failed message");
        }

        const pending = this.pendingSends.get(messageId);
        if (!pending) {
          // Late send responses are harmless once the caller has already timed out.
          return;
        }

        this.pendingSends.delete(messageId);
        pending.resolve({ id: messageId, delivered: false, reason, delivery: delivery as "failed" | "unknown" | undefined ?? "failed", retryable: retryable as boolean | undefined ?? false, outcomeKnown: outcomeKnown as boolean | undefined ?? true, ...(typeof brokerMessage.code === "string" ? { code: brokerMessage.code } : {}), ...(brokerMessage.acceptance ? { acceptance: brokerMessage.acceptance as import("../protocol.js").AcceptanceEvidence } : {}), ...(brokerMessage.consumption ? { consumption: brokerMessage.consumption as MessageReceipt } : {}) });
        break;
      }

      case "receipt_ack": {
        if (!this.supportsFeature(RECEIPT_ACK_FEATURE) || typeof brokerMessage.messageId !== "string" ||
            !isMessageReceipt({ messageId: brokerMessage.messageId, status: brokerMessage.status, timestamp: brokerMessage.timestamp })) throw new Error("Invalid receipt acknowledgement");
        this.emit("broker_message", brokerMessage as BrokerMessage);
        break;
      }
      case "message_receipt": {
        if (!isSessionInfo(brokerMessage.from) || !isMessageReceipt(brokerMessage.receipt)) {
          throw new Error("Invalid message_receipt event");
        }
        const noticeId = brokerMessage.noticeId;
        if (noticeId !== undefined && (typeof noticeId !== "string" || !/^[0-9a-f-]{36}$/.test(noticeId))) throw new Error("Invalid notice acknowledgement");
        const handled = this.listenerCount("broker_message") > 0 || this.listenerCount("message_receipt") > 0;
        this.emit("broker_message", brokerMessage as BrokerMessage);
        this.emit("message_receipt", brokerMessage.from, brokerMessage.receipt);
        if (typeof noticeId === "string" && handled && this.isConnected()) writeMessage(this.socket!, { type: "notice_ack", noticeId });
        break;
      }

      case "message_control": {
        if (!isSessionInfo(brokerMessage.from) || !isMessageControl(brokerMessage.control)) {
          throw new Error("Invalid message_control event");
        }
        this.emit("broker_message", brokerMessage as BrokerMessage);
        this.emit("message_control", brokerMessage.from, brokerMessage.control);
        break;
      }

      case "session_joined": {
        if (!isSessionInfo(brokerMessage.session)) {
          throw new Error("Invalid session_joined message");
        }

        const message: BrokerMessage = { type: "session_joined", session: brokerMessage.session };
        this.emit("broker_message", message);
        this.emit("session_joined", brokerMessage.session);
        break;
      }

      case "session_left": {
        if (typeof brokerMessage.sessionId !== "string") {
          throw new Error("Invalid session_left message");
        }

        const message: BrokerMessage = { type: "session_left", sessionId: brokerMessage.sessionId };
        this.emit("broker_message", message);
        this.emit("session_left", brokerMessage.sessionId);
        break;
      }

      case "presence_update": {
        if (!isSessionInfo(brokerMessage.session)) {
          throw new Error("Invalid presence_update message");
        }

        const message: BrokerMessage = { type: "presence_update", session: brokerMessage.session };
        this.emit("broker_message", message);
        this.emit("presence_update", brokerMessage.session);
        break;
      }

      case "error": {
        if (typeof brokerMessage.error !== "string") {
          throw new Error("Invalid error message");
        }

        if (this._sessionId === null) {
          throw new Error(brokerMessage.error);
        }
        this.emit("error", new Error(brokerMessage.error));
        break;
      }

      case "extension_owner": {
        const hasOwnerId = typeof brokerMessage.ownerId === "string";
        const hasOwnerEpoch = typeof brokerMessage.ownerEpoch === "string";
        if (
          typeof brokerMessage.namespace !== "string"
          || hasOwnerId !== hasOwnerEpoch
          || (brokerMessage.ownerId !== undefined && !hasOwnerId)
          || (brokerMessage.ownerEpoch !== undefined && !hasOwnerEpoch)
        ) {
          throw new Error("Invalid extension_owner message");
        }
        this.emit("broker_message", brokerMessage as BrokerMessage);
        this.emit("extension_owner", brokerMessage);
        break;
      }

      case "extension_message": {
        const hasOwnerId = typeof brokerMessage.ownerId === "string";
        const hasOwnerEpoch = typeof brokerMessage.ownerEpoch === "string";
        if (
          typeof brokerMessage.namespace !== "string"
          || typeof brokerMessage.fromSessionId !== "string"
          || hasOwnerId !== hasOwnerEpoch
          || (brokerMessage.ownerId !== undefined && !hasOwnerId)
          || (brokerMessage.ownerEpoch !== undefined && !hasOwnerEpoch)
        ) {
          throw new Error("Invalid extension_message");
        }
        this.emit("broker_message", brokerMessage as BrokerMessage);
        this.emit("extension_message", brokerMessage);
        break;
      }

      case "extension_state": {
        if (
          typeof brokerMessage.namespace !== "string"
          || !Number.isSafeInteger(brokerMessage.revision)
          || Number(brokerMessage.revision) < 0
        ) {
          throw new Error("Invalid extension_state");
        }
        this.emit("broker_message", brokerMessage as BrokerMessage);
        this.emit("extension_state", brokerMessage);
        break;
      }

      case "extension_state_result": {
        if (
          typeof brokerMessage.namespace !== "string"
          || typeof brokerMessage.committed !== "boolean"
          || !Number.isSafeInteger(brokerMessage.revision)
          || Number(brokerMessage.revision) < 0
          || (brokerMessage.reason !== undefined && typeof brokerMessage.reason !== "string")
        ) {
          throw new Error("Invalid extension_state_result");
        }
        this.emit("broker_message", brokerMessage as BrokerMessage);
        this.emit("extension_state_result", brokerMessage);
        break;
      }

      default:
        throw new Error(`Unknown broker message type: ${brokerMessage.type}`);
    }
  }

  async disconnect(): Promise<void> {
    const socket = this.socket;
    if (!socket) {
      return;
    }

    this.disconnecting = true;
    this.disconnectError = null;
    this.stopLivenessHeartbeat();
    this.failPending(new Error("Client disconnected"));

    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timeout);
        socket.off("close", onClose);
        socket.off("error", onError);
        resolve();
      };
      const onClose = () => finish();
      const onError = () => {
        socket.destroy();
      };
      const timeout = setTimeout(() => {
        socket.destroy();
      }, 2000);

      socket.once("close", onClose);
      socket.once("error", onError);

      try {
        if (socket.readableEnded || socket.destroyed || socket.writableEnded || !socket.writable) {
          socket.destroy();
        } else {
          writeMessage(socket, { type: "unregister" });
          socket.end();
        }
      } catch {
        // Disconnect should still finish even if the unregister write fails.
        socket.destroy();
      }
    });
  }

  updateExtensionCapabilities(extensions: SessionRegistration["extensions"]): void {
    if (!this.supportsFeature(EXTENSION_BUS_FEATURE)) return;
    const socket = this.requireActiveSocket();
    writeMessage(socket, { type: "extension_capabilities_update", extensions: extensions ?? [] });
  }

  listSessions(options: { timeoutMs?: number } = {}): Promise<SessionInfo[]> {
    let socket: net.Socket;
    try {
      socket = this.requireActiveSocket();
    } catch (error) {
      return Promise.reject(toError(error));
    }

    return new Promise((resolve, reject) => {
      const requestId = randomUUID();
      const wrappedResolve = (sessions: SessionInfo[]) => {
        clearTimeout(timeout);
        resolve(sessions);
      };
      const wrappedReject = (error: Error) => {
        clearTimeout(timeout);
        reject(error);
      };
      const timeout = setTimeout(() => {
        if (this.pendingLists.has(requestId)) {
          this.pendingLists.delete(requestId);
          wrappedReject(new Error("List sessions timeout"));
        }
      }, options.timeoutMs ?? 5000);
      this.pendingLists.set(requestId, { resolve: wrappedResolve, reject: wrappedReject });
      try {
        writeMessage(socket, { type: "list", requestId });
      } catch (error) {
        clearTimeout(timeout);
        this.pendingLists.delete(requestId);
        reject(toError(error));
      }
    });
  }

  async send(to: string, options: SendOptions): Promise<SendResult> {
    let socket: net.Socket;
    try {
      socket = this.requireActiveSocket();
    } catch (error) {
      throw toError(error);
    }

    const messageId = options.messageId ?? randomUUID();
    const startedAt = Date.now();
    const deadline = options.expectsReply ? startedAt + (options.remainingMs ?? getAskTimeoutMs()) : undefined;
    const message: Message = {
      id: messageId,
      timestamp: Date.now(),
      senderSequence: this.nextSenderSequence++,
      supersedes: options.supersedes,
      retryOf: options.retryOf,
      replyTo: options.replyTo,
      expectsReply: options.expectsReply,
      remainingMs: options.remainingMs,
      provenance: options.provenance,
      content: {
        text: options.text,
        attachments: options.attachments,
      },
    };

    const sendOnce = (targetId?: string, targetEpoch?: string): Promise<SendResult> => new Promise((resolve, reject) => {
      if (deadline !== undefined) {
        message.remainingMs = Math.max(0, deadline - Date.now());
        if (Date.now() < startedAt || message.remainingMs <= 0) {
          resolve({ id: message.id, delivered: false, delivery: "failed", code: "E_ASK_EXPIRED", reason: "The original ask deadline expired", retryable: false, outcomeKnown: true });
          return;
        }
      }
      const wrappedResolve = (result: SendResult) => {
        clearTimeout(timeout);
        resolve(result);
      };
      const wrappedReject = (error: Error) => {
        clearTimeout(timeout);
        reject(error);
      };
      const timeout = setTimeout(() => {
        if (this.pendingSends.has(messageId)) {
          this.pendingSends.delete(messageId);
          wrappedReject(new Error("Send timeout"));
        }
      }, 10000);
      this.pendingSends.set(messageId, { resolve: wrappedResolve, reject: wrappedReject });

      try {
        writeMessage(socket, { type: "send", to, message, ...(targetId && targetEpoch ? { targetId, targetEpoch } : {}) });
      } catch (error) {
        clearTimeout(timeout);
        this.pendingSends.delete(messageId);
        reject(toError(error));
      }
    });

    if (options.exactTarget) {
      if (!this.supportsFeature(EXACT_SEND_FEATURE) || !options.exactTarget.id || !options.exactTarget.endpointEpoch) {
        return { id: messageId, delivered: false, delivery: "failed", code: "E_EXACT_SEND_UNSUPPORTED", reason: "Exact target is unavailable", retryable: false, outcomeKnown: true };
      }
      return sendOnce(options.exactTarget.id, options.exactTarget.endpointEpoch);
    }
    if (!this.supportsFeature(EXACT_SEND_FEATURE) || options.replyTo) {
      return sendOnce();
    }

    const resolveTarget = async (): Promise<{ id: string; epoch: string } | null> => {
      const sessions = await this.listSessions();
      let target: SessionInfo | null;
      try { target = resolveSessionTarget(to, sessions); } catch { return null; }
      return target?.endpointEpoch ? { id: target.id, epoch: target.endpointEpoch } : null;
    };

    const target = await resolveTarget();
    if (!target) return sendOnce();
    const result = await sendOnce(target.id, target.epoch);
    if (result.code !== "E_TARGET_REBOUND") return result;
    const reboundTarget = await resolveTarget();
    return reboundTarget ? sendOnce(reboundTarget.id, reboundTarget.epoch) : result;
  }

  cancelMessage(messageId: string): Promise<SendResult> {
    let socket: net.Socket;
    try {
      socket = this.requireActiveSocket();
    } catch (error) {
      return Promise.reject(toError(error));
    }

    return new Promise((resolve, reject) => {
      const wrappedResolve = (result: SendResult) => {
        clearTimeout(timeout);
        resolve(result);
      };
      const wrappedReject = (error: Error) => {
        clearTimeout(timeout);
        reject(error);
      };
      const timeout = setTimeout(() => {
        if (this.pendingSends.has(messageId)) {
          this.pendingSends.delete(messageId);
          wrappedReject(new Error("Cancel timeout"));
        }
      }, 10000);
      this.pendingSends.set(messageId, { resolve: wrappedResolve, reject: wrappedReject });

      try {
        writeMessage(socket, { type: "cancel_message", messageId });
      } catch (error) {
        clearTimeout(timeout);
        this.pendingSends.delete(messageId);
        reject(toError(error));
      }
    });
  }

  sendMessageReceipt(receipt: MessageReceipt): void {
    if (this.disconnecting) {
      return;
    }

    const socket = this.socket;
    if (!socket || !this._sessionId || socket.destroyed || socket.writableEnded || !socket.writable) {
      return;
    }

    const compatible = compatibleReceipt(receipt, this.supportsFeature(RECEIPT_EVIDENCE_FEATURE));
    if (!compatible) return;
    const priority = receiptPriority(receipt);
    const pending = this.receiptQueue.get(receipt.messageId);
    if (pending && pending.priority > priority) return;
    // Updating a Map entry retains its original place in the queue.
    this.receiptQueue.set(receipt.messageId, { receipt: compatible, priority });
    while (this.receiptQueue.size > 4096) {
      let transient: string | undefined;
      for (const [id, queued] of this.receiptQueue) {
        if (queued.priority === 0) { transient = id; break; }
      }
      // Durable receipts can temporarily exceed the limit rather than being discarded.
      if (transient === undefined) break;
      this.receiptQueue.delete(transient);
    }
    this.flushReceipts();
  }

  private flushReceipts(): void {
    if (!this.isConnected()) return;
    while (this.receiptBudget > 0 && this.receiptQueue.size) {
      const [id, pending] = this.receiptQueue.entries().next().value!;
      this.receiptQueue.delete(id);
      this.receiptBudget--;
      writeMessage(this.socket!, { type: "message_receipt", receipt: pending.receipt });
    }
    if (!this.receiptTimer && this.receiptBudget < 20) {
      this.receiptTimer = setTimeout(() => { this.receiptTimer = null; this.receiptBudget = 20; this.flushReceipts(); }, 250);
      this.receiptTimer.unref?.();
    }
  }

  cancelAsk(messageId: string): void {
    if (this.disconnecting) {
      return;
    }

    const socket = this.socket;
    if (!socket || !this._sessionId || socket.destroyed || socket.writableEnded || !socket.writable) {
      return;
    }

    try {
      writeMessage(socket, { type: "cancel_ask", messageId });
    } catch {
      // Cancellation is best-effort; local waiter cleanup must still proceed.
    }
  }

  updatePresence(updates: { homeEpoch?: number; name?: string; accent?: string | null; runtimeFallbackAlias?: boolean; status?: string; model?: string; contextPct?: number | null; contextTokens?: number | null; contextWindow?: number | null }): void {
    if (this.disconnecting) {
      return;
    }

    const socket = this.socket;
    if (!socket || !this._sessionId || socket.destroyed || socket.writableEnded || !socket.writable) {
      return;
    }

    writeMessage(socket, { type: "presence", ...updates });
  }

  sendExtensionMessage(message: Extract<ClientMessage, { type: "extension_publish" | "extension_state_commit" }>): void {
    if (!this.supportsFeature(EXTENSION_BUS_FEATURE)) {
      throw new Error(`Connected broker does not support ${EXTENSION_BUS_FEATURE}`);
    }
    const socket = this.requireActiveSocket();
    writeMessage(socket, message);
  }

  onBrokerMessage(handler: (message: BrokerMessage) => void): () => void {
    this.on("broker_message", handler);
    return () => this.off("broker_message", handler);
  }

  onMessageReceipt(handler: (from: SessionInfo, receipt: MessageReceipt) => void): () => void {
    this.on("message_receipt", handler);
    return () => this.off("message_receipt", handler);
  }

  onMessageControl(handler: (from: SessionInfo, control: MessageControl) => void): () => void {
    this.on("message_control", handler);
    return () => this.off("message_control", handler);
  }
}


/** Only a failed connection preflight proves that no request bytes reached a socket. */
import { MOVE_FENCE_FEATURE, type IntercomIntakeAction, type IntercomIntakeFence } from "../protocol.js";

export class FederationRequestNotSentError extends Error {
  constructor() { super("federation-disconnected"); this.name = "FederationRequestNotSentError"; }
}

/** One service-owned connection. Session clients cannot publish remote identities. */
export class IntercomFederationClient extends EventEmitter {
  private socket: net.Socket | null = null;
  private bridge: FederationBridge | null = null;
  private ready = false;
  private features = new Set<string>();
  private helperHandler: ((input: unknown, signal: AbortSignal) => Promise<unknown>) | null = null;
  private helperRequests = new Map<string, AbortController>();
  private requests = new Map<string, { resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout }>();

  async connect(registration: BridgeRegistration, bridge: FederationBridge): Promise<void> {
    if (this.socket) throw new Error("bridge-already-connected");
    const target = getBrokerConnectTarget(process.platform, { ...process.env, PI_CODING_AGENT_DIR: registration.agentDir });
    if (typeof target !== "string") throw new Error("federation-private-socket-required");
    const socket = net.connect(target);
    this.socket = socket;
    this.bridge = bridge;
    await new Promise<void>((resolve, reject) => {
      let registered = false;
      const timer = setTimeout(() => { reject(new Error("federation-registration-timeout")); socket.destroy(); }, 4000);
      socket.on("error", error => { if (!registered) reject(error); });
      socket.once("close", () => {
        clearTimeout(timer); this.ready = false; this.socket = null; this.features.clear(); this.helperHandler = null;
        for (const request of this.helperRequests.values()) request.abort();
        this.helperRequests.clear();
        for (const request of this.requests.values()) { clearTimeout(request.timer); request.reject(new Error("federation-disconnected")); }
        this.requests.clear();
        if (!registered) reject(new Error("federation-unavailable"));
        this.emit("disconnected");
      });
      socket.on("data", createMessageReader(message => {
        const value = parseFederationBrokerMessage(message);
        if (!value) throw new Error("invalid-bridge-message");
        if (value.type === "federation_registered") {
          if (registered || !Array.isArray(value.features) || !value.features.includes(FEDERATION_FEATURE)) throw new Error("federation-feature-required");
          registered = true; this.ready = true; this.features = new Set(value.features); clearTimeout(timer); resolve();
        } else if (!registered) throw new Error("federation-unavailable");
        else this.handleMessage(value, socket);
      }, error => { if (!registered) reject(error); socket.destroy(); }));
      writeMessage(socket, { type: "federation_register", ...registration });
    });
  }
  private send(message: FederationClientMessage): void {
    if (!this.socket || !this.ready || this.socket.destroyed) throw new FederationRequestNotSentError();
    writeMessage(this.socket, message);
  }
  /** Late results belong only to the connection that received the request. */
  private sendCompletion(socket: net.Socket, message: FederationClientMessage): void {
    if (this.socket !== socket || !this.ready || socket.destroyed) return;
    try { writeMessage(socket, message); } catch { socket.destroy(); }
  }
  private handleMessage(message: FederationBrokerMessage, socket: net.Socket): void {
    if (message.type === "federation_dispatch") {
      const requestId = message.requestId;
      void this.bridge!.dispatch(message.dispatch).then(result => {
        if (!isFederationDispatchResult(result)) throw new Error("invalid-federation-result");
        this.sendCompletion(socket, { type: "federation_result", requestId, result });
      }).catch(() => {
        this.sendCompletion(socket, { type: "federation_result", requestId, result: { delivery: "unknown", retryable: false, outcomeKnown: false, acceptance: { accepted: false, durable: false }, reason: "bridge-dispatch-unknown" } });
      });
    } else if (message.type === "federation_local_presence") {
      this.emit("presence", message.sessions);
    } else if (message.type === "federation_receipt") {
      this.bridge!.receipt(message.from, message.receipt);
    } else if (message.type === "federation_control") {
      this.bridge!.control(message.from, message.to, message.control);
    } else if (message.type === "federation_helper_exchange") {
      const handler = this.helperHandler, aborter = new AbortController();
      if (!handler || this.helperRequests.has(message.requestId)) {
        this.send({ type: "federation_helper_result", requestId: message.requestId, error: "bridge-exchange-failed" });
        return;
      }
      this.helperRequests.set(message.requestId, aborter);
      void Promise.resolve().then(() => handler(message.input, aborter.signal)).then(output => {
        if (!aborter.signal.aborted) this.sendCompletion(socket, { type: "federation_helper_result", requestId: message.requestId, output });
      }).catch((error: unknown) => {
        const code = error && typeof error === "object" && "code" in error ? error.code : null;
        if (!aborter.signal.aborted) this.sendCompletion(socket, { type: "federation_helper_result", requestId: message.requestId,
          error: isHelperExchangeError(code) ? code : "bridge-exchange-failed" });
      }).finally(() => { if (this.helperRequests.get(message.requestId) === aborter) this.helperRequests.delete(message.requestId); });
    } else if (message.type === "federation_intake_apply") {
      const socket = this.socket;
      if (!this.features.has(MOVE_FENCE_FEATURE) || !this.bridge?.intake || !socket) throw new Error("intercom-fence-unsupported");
      void Promise.resolve(this.bridge.intake(message.action, message.fence)).then(generation => {
        this.sendCompletion(socket, { type: "federation_intake_applied", requestId: message.requestId, generation });
      }, () => this.sendCompletion(socket, { type: "federation_intake_applied", requestId: message.requestId, generation: null }));
    } else if (message.type === "intake_result") {
      const request = this.requests.get(message.requestId);
      if (!request) return;
      clearTimeout(request.timer); this.requests.delete(message.requestId); request.resolve(message.generation);
    } else if (message.type === "federation_helper_cancel") {
      this.helperRequests.get(message.requestId)?.abort();
      this.helperRequests.delete(message.requestId);
    } else if (message.type === "federation_delivery_result" || message.type === "federation_notice_result" || message.type === "blockers" || message.type === "helper_authorized") {
      const request = this.requests.get(message.requestId);
      if (!request) return;
      clearTimeout(request.timer); this.requests.delete(message.requestId);
      request.resolve(message.type === "blockers" ? message.blockers : message.type === "federation_delivery_result" ? message.result :
        message.type === "federation_notice_result" ? message.confirmed : undefined);
    } else throw new Error("invalid-bridge-message");
  }
  private request(message: FederationClientMessage & { requestId: string }): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.requests.delete(message.requestId); reject(new Error("federation-request-timeout")); }, 4000);
      timer.unref(); this.requests.set(message.requestId, { resolve, reject, timer });
      try { this.send(message); } catch (error) { clearTimeout(timer); this.requests.delete(message.requestId); reject(toError(error)); }
    });
  }
  async enableHelpers(token: string, handler: (input: unknown, signal: AbortSignal) => Promise<unknown>): Promise<void> {
    if (!this.features.has(HELPER_EXCHANGE_FEATURE)) throw new Error("unsupported-broker");
    if (!/^[0-9a-f]{64}$/.test(token) || this.helperHandler) throw new Error("invalid-helper-authorization");
    this.helperHandler = handler;
    try { await this.request({ type: "helper_authorize", requestId: randomUUID(), token }); }
    catch (error) { this.helperHandler = null; throw error; }
  }
  supportsFeature(feature: string): boolean { return this.features.has(feature); }
  async intake(action: IntercomIntakeAction, fence: IntercomIntakeFence): Promise<string | null> {
    if (!this.features.has(MOVE_FENCE_FEATURE)) throw new Error("intercom-fence-unsupported");
    const generation = await this.request({ type: "federation_intake", requestId: randomUUID(), action, fence });
    if (generation !== null && typeof generation !== "string") throw new Error("invalid-intake-result");
    return generation;
  }
  publishPresence(sessions: RemoteSessionInfo[]): void { this.send({ type: "federation_presence", sessions }); }
  deliver(from: RemoteSessionInfo, to: SessionEndpoint, message: Message): Promise<FederationDispatchResult> {
    return this.request({ type: "federation_deliver", requestId: randomUUID(), from, to, message }) as Promise<FederationDispatchResult>;
  }
  deliverReceipt(from: RemoteSessionInfo, to: SessionAddress, receipt: FederationReceipt): void { this.send({ type: "federation_deliver_receipt", from, to, receipt }); }
  /** True only when the addressed session acknowledged processing; errors and timeouts are uncertain. */
  async deliverRevocationNotice(from: RemoteSessionInfo, to: SessionAddress, receipt: FederationReceipt): Promise<boolean> {
    if (!this.features.has(FEDERATION_NOTICE_ACK_FEATURE)) throw new Error("unsupported-broker");
    const result = await this.request({ type: "federation_deliver_notice", requestId: randomUUID(), from, to, receipt });
    if (typeof result !== "boolean") throw new Error("invalid-broker-reply");
    return result;
  }
  deliverControl(from: RemoteSessionInfo, to: SessionAddress, control: FederationControl): void { this.send({ type: "federation_deliver_control", from, to, control }); }
  inspectBlockers(address: SessionAddress): Promise<FederationBlockers> {
    return this.request({ type: "inspect_blockers", requestId: randomUUID(), address }) as Promise<FederationBlockers>;
  }
  inspectFreezeBlockers(address: SessionAddress): Promise<FederationBlockers> {
    if (!this.features.has(FREEZE_BLOCKERS_FEATURE)) return Promise.reject(new Error("unsupported-freeze-blocker-snapshot"));
    return this.request({ type: "inspect_blockers", requestId: randomUUID(), address, includeExpired: true }) as Promise<FederationBlockers>;
  }
  async close(): Promise<void> {
    const socket = this.socket;
    if (!socket) return;
    await new Promise<void>(resolve => { socket.once("close", resolve); socket.destroy(); });
  }
}
