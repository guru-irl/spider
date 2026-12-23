import { isMessage, isSessionInfo, isSessionEndpoint } from "./broker/protocol.js";
import { getIntercomScopeId } from "./config.js";
import { INTERCOM_HOST_EVENT, INTERCOM_RESOLVE_EVENT, qualifiedLinkSessionId, type IntercomHostRequest, type IntercomResolveRequest, type LinkTargetPlan, type RoamIntercomToolOptions } from "./host-api.js";
import { FEDERATION_FEATURE, INTERCOM_EVIDENCE_SELECTORS, createIntercomDeliveryObserver, receiptReleasesPayload, sessionAddress, sameAddress, resolveSessionTarget as resolveRosterTarget, qualifiedName, type SessionAddress, type SessionEndpoint } from "./protocol.js";
import { defineTool, type ContextEvent, type ExtensionAPI, type ExtensionContext, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "crypto";
import { existsSync } from "node:fs";
import { Type } from "typebox";
import { Text } from "@earendil-works/pi-tui";
import { coverTranscript } from "@spider/ui";
import { IntercomClient, type SendResult } from "./broker/client.js";
import { spawnBrokerIfNeeded } from "./broker/spawn.js";
import { formatLinkRoster, SessionListOverlay } from "./ui/session-list.js";
import { ComposeOverlay, type ComposeResult } from "./ui/compose.js";
import { InlineMessageComponent } from "./ui/inline-message.js";
import { intercomTerminalText, stripIntercomInvisibleCharacters } from "./terminal-text.js";
import { getAskTimeoutMs, loadConfig, type IntercomConfig } from "./config.js";
import { EXTENSION_BUS_FEATURE } from "./types.js";
import type { Attachment, BrokerMessage, IntercomTarget, LocalSessionInfo, Message, MessageControl, MessageReceipt, MessageReceiptStatus, SessionInfo, SessionRegistration } from "./types.js";
import { v0TextFits, V0_ASK_MAX_MS, V0_TEXT_BYTES, type V0Code, type V0RouteDetails, type V0RouteResult as LegacyRouteResult, type V0SendPlan, type V0Text } from "./roam-v0.js";
import { identifier, type LinkRefusalCode } from "./roam-link.js";
import type { LinkAskOutcome } from "./broker/roam-link-client.js";
import { RELAY_ASK_MIN_MS } from "./relay-protocol.js";
import {
  INTERCOM_EXTENSION_REGISTER_EVENT,
  INTERCOM_EXTENSION_REGISTRY_READY_EVENT,
  INTERCOM_OUTBOX_REQUEST_EVENT,
  INTERCOM_OUTBOX_RESULT_EVENT,
  type IntercomExtensionChannel,
  type IntercomExtensionEvent,
  type IntercomExtensionOwner,
  type IntercomExtensionRegistration,
  type IntercomExtensionState,
  type IntercomOutboxRequestV1,
  type IntercomOutboxResultCode,
  type IntercomOutboxResultStatus,
  type IntercomOutboxResultV1,
} from "./extension-api.js";
import { ReplyTracker } from "./reply-tracker.js";
import { resolve as resolvePath } from "node:path";
import { sameCwd } from "./cwd.js";
import { formatContextUsage } from "./format-context.js";
import { openProjectPane, resolveTargetInCwd, waitForProjectSession, type ProjectPaneLaunch } from "./project-agent.js";

// Pi exposes this method at runtime but omits it from ReadonlySessionManager.
function getEntryCount(manager: ExtensionContext["sessionManager"]): number | undefined {
  const counted = manager as typeof manager & { getEntryCount?: () => number };
  return typeof counted.getEntryCount === "function" ? counted.getEntryCount() : undefined;
}

export const V0_MAC_REPLY_ONLY_MESSAGE: string = "Sessions on the Mac accept messages from other machines only as replies to their own asks. To answer an ask, use reply.";
const V0_TRANSCRIPT_SAVE_FAILURE = "\nThe transcript entry could not be saved.";
const V0_TEXT_TOO_LARGE = `Remote intercom text is too large. Use at most ${V0_TEXT_BYTES / 1024} KiB after JSON encoding.`;
function v0TextLimitError() {
  return { content: [{ type: "text" as const, text: V0_TEXT_TOO_LARGE }], details: { error: true, code: "invalid" } };
}

const REMOTE_UNSUPPORTED_OPTIONS = ["cwd", "attachments", "replyTo", "supersedes", "retryOf", "messageId", "openProjectPaneIfMissing", "focus"] as const;
function remoteToolOptions(params: Partial<Record<typeof REMOTE_UNSUPPORTED_OPTIONS[number], unknown>>) {
  return Object.fromEntries(REMOTE_UNSUPPORTED_OPTIONS.filter(option => {
    const value = params[option];
    if (value === undefined) return false;
    switch (option) {
      case "cwd": case "replyTo": case "supersedes": case "retryOf": case "messageId":
        return typeof value !== "string" || value.trim() !== "";
      case "attachments": return !Array.isArray(value) || value.length > 0;
      case "openProjectPaneIfMissing": case "focus": return value !== false;
    }
  }).map(option => [option, params[option]]));
}
function remoteOptionsRefusal(params: Partial<Record<typeof REMOTE_UNSUPPORTED_OPTIONS[number], unknown>>) {
  const unsupported = REMOTE_UNSUPPORTED_OPTIONS.filter(option => params[option] !== undefined);
  if (unsupported.length === 0) return undefined;
  const replyAdvice = unsupported.includes("replyTo")
    ? " Omit replyTo for a fresh remote send. To reply to an ask, use the reply action with the ask's message ID." : "";
  return { content: [{ type: "text" as const, text: `Remote intercom supports text only; unsupported options: ${unsupported.join(", ")}.${replyAdvice}` }],
    details: { error: true, code: "unsupported" } };
}
const V0_REFUSAL_TEXT: Record<V0Code, string> = {
  moving: "Session is moving. Retry after it settles.",
  offline: "Session is not connected. No message was queued.",
  "no-match": "No live session matches that name or ID in the routes checked.",
  ambiguous: "More than one live session matches. Use machine/name or a full session ID.",
  incomplete: "Lookup was incomplete. Use machine/name or a full session ID.",
  changed: "The session or connection changed. Resolve the recipient again.",
  "asker-no-longer-waiting": "The asker is no longer waiting.",
  unreachable: "The route is unavailable. Try again when it is up.",
  "not-configured": "No route is configured to that session.",
  "invalid-config": "The roaming intercom route is invalid. Check roam/intercom-v0.json.",
  "home-unreadable": "The local home record could not be read for roaming intercom.",
  "reply-only": V0_MAC_REPLY_ONLY_MESSAGE,
  unauthorized: "The receiving machine refused this message.",
  unsupported: "This roaming intercom operation is not supported.",
  invalid: "The roaming intercom request is invalid.",
  self: "Cannot message the current session.",
};

type RouteDetails = Omit<V0RouteDetails, "path"> & { path?: V0RouteDetails["path"] | "negotiated link" };
type V0RouteResult = (Exclude<LegacyRouteResult, { kind: "refused" }> | LinkAskOutcome |
  { kind: "refused"; code: LinkRefusalCode; id?: string }) & RouteDetails;
const LINK_REFUSAL_TEXT = {
  "upgrade-required": "No negotiated intercom link. Upgrade both ends or restore the link. Nothing was queued.",
  "handoff-expired": "The handoff expired before pickup. Nothing was queued for later delivery.",
  "outbox-full": "The remote intercom outbox is full. Nothing was queued.",
  "relay-stopping": "The roaming intercom link is stopping. Nothing was queued.",
  "rate-limited": "The remote intercom rate limit was reached. Nothing was queued.",
};

function v0RouteText(summary: string, route: RouteDetails): string {
  return [summary, ...(route.path ? [`Path: ${route.path}.`] : []),
    ...(route.relaySkips ?? []).map(skip => `${skip.relay}: ${skip.reason}.`)].join("\n");
}

function v0RouteDetails({ path, targetMachine, relaySkips }: V0RouteResult): RouteDetails {
  return { ...(path && { path }), ...(targetMachine && { targetMachine }), ...(relaySkips && { relaySkips }) };
}

function v0RouteRefusal(result: Extract<V0RouteResult, { kind: "refused" }>, negotiated = false) {
  const { code, targetMachine } = result;
  const summary = code === "no-relay" ? "No relay is reachable. Nothing was queued."
    : code === "relay-unreachable" ? `${targetMachine ?? "The target machine"} is not reachable through any relay right now. Nothing was queued.`
    : code === "relay-busy" ? "Relay busy. Nothing was queued."
    : code === "ask-timeout-too-short" ? `The ask timeout is too short for a relay. At least ${RELAY_ASK_MIN_MS} ms must remain. Nothing was queued.`
    : code === "reply-only" && negotiated ? "The receiving machine accepts remote messages only as replies to its own asks."
    : code in LINK_REFUSAL_TEXT ? LINK_REFUSAL_TEXT[code as keyof typeof LINK_REFUSAL_TEXT]
    : V0_REFUSAL_TEXT[code as V0Code];
  return { content: [{ type: "text" as const, text: v0RouteText(summary, result) }],
    details: { error: true, code, ...(result.id && { messageId: result.id }), ...v0RouteDetails(result) } };
}

const INTERCOM_TOOL_NAME = "intercom";
const SUBAGENT_CONTROL_INTERCOM_EVENT = "subagent:control-intercom";
const SUBAGENT_RESULT_INTERCOM_EVENT = "subagent:result-intercom";
const SUBAGENT_RESULT_INTERCOM_DELIVERY_EVENT = "subagent:result-intercom-delivery";
const INBOUND_MESSAGE_DEDUPE_MAX = 1000;
const INBOUND_MESSAGE_DEDUPE_RETENTION_MS = 60 * 60 * 1000;
const DEFAULT_UNNAMED_SESSION_ALIAS_PREFIX = "subagent-chat";
const SUBAGENT_ORCHESTRATOR_TARGET_ENV = "PI_SUBAGENT_ORCHESTRATOR_TARGET";
const SUBAGENT_ORCHESTRATOR_SESSION_ID_ENV = "PI_SUBAGENT_ORCHESTRATOR_SESSION_ID";
const INTERCOM_SESSION_ID_ENV = "PI_INTERCOM_SESSION_ID";
const STABLE_INTERCOM_SESSION_ID_ENV = "PI_INTERCOM_STABLE_ID";
const NAME_POLL_MS_ENV = "PI_INTERCOM_NAME_POLL_MS";
const SUBAGENT_RUN_ID_ENV = "PI_SUBAGENT_RUN_ID";
const SUBAGENT_CHILD_AGENT_ENV = "PI_SUBAGENT_CHILD_AGENT";
const SUBAGENT_CHILD_INDEX_ENV = "PI_SUBAGENT_CHILD_INDEX";
const SUBAGENT_INTERCOM_SESSION_NAME_ENV = "PI_SUBAGENT_INTERCOM_SESSION_NAME";
const SUBAGENT_SUPERVISOR_CHANNEL_DIR_ENV = "PI_SUBAGENT_SUPERVISOR_CHANNEL_DIR";

interface ChildOrchestratorMetadata {
  orchestratorTarget: string;
  orchestratorSessionId?: string;
  runId: string;
  agent: string;
  index: string;
  sessionName?: string;
}

interface InboundMessageEntry {
  from: SessionInfo;
  message: Message;
  replyCommand?: string;
  bodyText: string;
}

interface DeliveryTarget {
  id: string;
  label: string;
  projectPane?: ProjectPaneLaunch;
}

interface OutboxTarget {
  id: string;
  label: string;
}

interface OutboxRequestTrace {
  requestId: string;
  extensionId?: string;
  extensionName?: string;
  to?: string;
  message?: string;
}

interface PendingOutboxRequest {
  generation: number;
  request: OutboxRequestTrace;
  remoteTarget?: NonNullable<IntercomOutboxResultV1["target"]>;
}

type ContactSupervisorReason = "need_decision" | "progress_update" | "interview_request";

interface SupervisorInterviewQuestion extends Record<string, unknown> {
  id: string;
  type: "single" | "multi" | "text" | "image" | "info";
  question: string;
  options?: unknown[];
}

interface SupervisorInterviewRequest extends Record<string, unknown> {
  title?: string;
  description?: string;
  questions: SupervisorInterviewQuestion[];
}

interface SupervisorInterviewReply {
  responses: Array<{ id: string; value: unknown }>;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function deliveryDetails(result: SendResult): Record<string, unknown> {
  return {
    messageId: result.id,
    delivered: result.delivered,
    delivery: result.delivery,
    retryable: result.retryable,
    outcomeKnown: result.outcomeKnown,
    ...(result.acceptance ? { acceptance: result.acceptance } : {}),
    ...(result.consumption ? { consumption: result.consumption } : {}),
    ...(result.code ? { code: result.code } : {}),
    ...(result.reason ? { reason: result.reason } : {}),
  };
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function formatAttachments(attachments: Attachment[]): string {
  let text = "";
  for (const att of attachments) {
    if (att.language) {
      text += `\n\n---\nAttachment: ${att.name}\n~~~${att.language}\n${att.content}\n~~~`;
    } else {
      text += `\n\n---\nAttachment: ${att.name}\n${att.content}`;
    }
  }
  return text;
}
function readChildOrchestratorMetadata(): ChildOrchestratorMetadata | null {
  const orchestratorTarget = process.env[SUBAGENT_ORCHESTRATOR_TARGET_ENV]?.trim();
  const orchestratorSessionId = process.env[SUBAGENT_ORCHESTRATOR_SESSION_ID_ENV]?.trim()
    || process.env[INTERCOM_SESSION_ID_ENV]?.trim();
  const runId = process.env[SUBAGENT_RUN_ID_ENV]?.trim();
  const agent = process.env[SUBAGENT_CHILD_AGENT_ENV]?.trim();
  const index = process.env[SUBAGENT_CHILD_INDEX_ENV]?.trim();
  if (!orchestratorTarget || !runId || !agent || !index) {
    return null;
  }
  const sessionName = process.env[SUBAGENT_INTERCOM_SESSION_NAME_ENV]?.trim();
  return {
    orchestratorTarget,
    ...(orchestratorSessionId ? { orchestratorSessionId } : {}),
    runId,
    agent,
    index,
    ...(sessionName ? { sessionName } : {}),
  };
}
function formatChildOrchestratorMessage(kind: "ask" | "update" | "interview", metadata: ChildOrchestratorMetadata, message: string): string {
  const heading = kind === "ask"
    ? "Subagent needs a supervisor decision."
    : kind === "interview"
      ? "Subagent requests a structured supervisor interview."
      : "Subagent progress update.";
  return [
    heading,
    `Run: ${metadata.runId}`,
    `Agent: ${metadata.agent}`,
    `Child index: ${metadata.index}`,
    metadata.sessionName ? `Child intercom target: ${metadata.sessionName}` : undefined,
    "",
    message,
  ].filter((line): line is string => line !== undefined).join("\n");
}

function validateSupervisorInterviewRequest(input: unknown): { ok: true; interview: SupervisorInterviewRequest } | { ok: false; error: string } {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, error: "interview must be an object with a questions array" };
  }

  const raw = input as Record<string, unknown>;
  if (raw.title !== undefined && typeof raw.title !== "string") {
    return { ok: false, error: "interview.title must be a string when provided" };
  }
  if (raw.description !== undefined && typeof raw.description !== "string") {
    return { ok: false, error: "interview.description must be a string when provided" };
  }
  if (!Array.isArray(raw.questions) || raw.questions.length === 0) {
    return { ok: false, error: "interview.questions must be a non-empty array" };
  }

  const validTypes = new Set(["single", "multi", "text", "image", "info"]);
  const ids = new Set<string>();
  const questions: SupervisorInterviewQuestion[] = [];

  for (let index = 0; index < raw.questions.length; index++) {
    const questionInput = raw.questions[index];
    if (!questionInput || typeof questionInput !== "object" || Array.isArray(questionInput)) {
      return { ok: false, error: `interview.questions[${index}] must be an object` };
    }
    const question = questionInput as Record<string, unknown>;
    if (typeof question.id !== "string" || question.id.trim() === "") {
      return { ok: false, error: `interview.questions[${index}].id must be a non-empty string` };
    }
    const id = question.id.trim();
    if (ids.has(id)) {
      return { ok: false, error: `interview question id must be unique: ${id}` };
    }
    ids.add(id);

    if (typeof question.type !== "string" || !validTypes.has(question.type)) {
      return { ok: false, error: `interview.questions[${index}].type must be one of: single, multi, text, image, info` };
    }
    if (typeof question.question !== "string" || question.question.trim() === "") {
      return { ok: false, error: `interview.questions[${index}].question must be a non-empty string` };
    }
    if (question.context !== undefined && typeof question.context !== "string") {
      return { ok: false, error: `interview.questions[${index}].context must be a string when provided` };
    }
    let options: unknown[] | undefined;
    if (question.options !== undefined) {
      if (!Array.isArray(question.options)) {
        return { ok: false, error: `interview.questions[${index}].options must be an array when provided` };
      }
      options = [];
      for (let optionIndex = 0; optionIndex < question.options.length; optionIndex++) {
        const option = question.options[optionIndex];
        if (typeof option === "string") {
          const label = option.trim();
          if (!label) {
            return { ok: false, error: `interview.questions[${index}].options[${optionIndex}] must not be empty` };
          }
          options.push(label);
        } else if (!option || typeof option !== "object" || Array.isArray(option) || typeof (option as { label?: unknown }).label !== "string" || (option as { label: string }).label.trim() === "") {
          return { ok: false, error: `interview.questions[${index}].options[${optionIndex}] must be a non-empty string or an object with a non-empty label` };
        } else {
          options.push({ ...option, label: (option as { label: string }).label.trim() });
        }
      }
    }
    if ((question.type === "single" || question.type === "multi") && (!options || options.length === 0)) {
      return { ok: false, error: `interview.questions[${index}].options must be a non-empty array for ${question.type} questions` };
    }
    if (question.type !== "single" && question.type !== "multi" && options) {
      return { ok: false, error: `interview.questions[${index}].options is only valid for single and multi questions` };
    }

    questions.push({
      ...question,
      id,
      type: question.type as SupervisorInterviewQuestion["type"],
      question: question.question.trim(),
      ...(options ? { options } : {}),
    });
  }

  return {
    ok: true,
    interview: {
      ...raw,
      ...(typeof raw.title === "string" ? { title: raw.title.trim() } : {}),
      ...(typeof raw.description === "string" ? { description: raw.description.trim() } : {}),
      questions,
    },
  };
}

function interviewOptionLabel(option: unknown): string {
  return typeof option === "string" ? option : (option as { label: string }).label;
}

function interviewExampleValue(question: SupervisorInterviewQuestion): unknown {
  if (question.type === "multi") {
    return question.options?.slice(0, 2).map(interviewOptionLabel) ?? [];
  }
  if (question.type === "single") {
    return question.options?.[0] !== undefined ? interviewOptionLabel(question.options[0]) : "option label";
  }
  if (question.type === "image") {
    return "image/file reference or description";
  }
  return "answer text";
}

function formatSupervisorInterviewRequest(interview: SupervisorInterviewRequest, message?: string): string {
  const lines: string[] = [];
  const title = interview.title?.trim();
  if (title) lines.push(`Interview: ${title}`);
  const description = interview.description?.trim();
  if (description) lines.push(description);
  const note = message?.trim();
  if (note) lines.push(`Child note: ${note}`);
  if (lines.length > 0) lines.push("");

  lines.push("Questions:");
  interview.questions.forEach((question, index) => {
    lines.push(`${index + 1}. [${question.id}] (${question.type}) ${question.question}`);
    if (typeof question.context === "string" && question.context.trim()) {
      lines.push(`   Context: ${question.context.trim()}`);
    }
    if (question.options?.length) {
      lines.push("   Options:");
      for (const option of question.options) {
        lines.push(`   - ${interviewOptionLabel(option)}`);
      }
    }
  });

  const responseExample = {
    responses: interview.questions
      .filter((question) => question.type !== "info")
      .map((question) => ({
        id: question.id,
        value: interviewExampleValue(question),
      })),
  };

  lines.push(
    "",
    "Supervisor reply instructions:",
    "Reply with plain JSON or a fenced ```json block using this stable shape. Use the question ids exactly. Info questions are context-only and do not need responses. For single questions, value is one option label. For multi questions, value is an array of option labels. For text/image questions, value is a string unless the question asks otherwise.",
    "",
    "```json",
    JSON.stringify(responseExample, null, 2),
    "```",
  );

  return lines.join("\n");
}

function validateSupervisorInterviewReply(value: unknown, interview: SupervisorInterviewRequest): SupervisorInterviewReply {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("reply JSON must be an object with a responses array");
  }

  const responsesInput = (value as Record<string, unknown>).responses;
  if (!Array.isArray(responsesInput)) {
    throw new Error("reply JSON must include a responses array");
  }

  const questionById = new Map(interview.questions
    .filter((question) => question.type !== "info")
    .map((question) => [question.id, question]));
  const seenIds = new Set<string>();
  const responses: SupervisorInterviewReply["responses"] = [];

  for (let index = 0; index < responsesInput.length; index++) {
    const response = responsesInput[index];
    if (!response || typeof response !== "object" || Array.isArray(response)) {
      throw new Error(`responses[${index}] must be an object`);
    }

    const raw = response as Record<string, unknown>;
    if (typeof raw.id !== "string" || raw.id.trim() === "") {
      throw new Error(`responses[${index}].id must be a non-empty string`);
    }
    const id = raw.id.trim();
    const question = questionById.get(id);
    if (!question) {
      throw new Error(`responses[${index}].id must match a non-info interview question id`);
    }
    if (seenIds.has(id)) {
      throw new Error(`responses[${index}].id is duplicated: ${id}`);
    }
    seenIds.add(id);
    if (!Object.hasOwn(raw, "value")) {
      throw new Error(`responses[${index}].value is required`);
    }

    const value = raw.value;
    if (question.type === "single") {
      if (typeof value !== "string") throw new Error(`responses[${index}].value must be a string for single questions`);
      const optionLabels = new Set(question.options?.map(interviewOptionLabel));
      if (!optionLabels.has(value.trim())) throw new Error(`responses[${index}].value must match one of the question options`);
      responses.push({ id, value: value.trim() });
      continue;
    }

    if (question.type === "multi") {
      if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
        throw new Error(`responses[${index}].value must be an array of strings for multi questions`);
      }
      const optionLabels = new Set(question.options?.map(interviewOptionLabel));
      const selected = value.map((item) => item.trim());
      const invalid = selected.find((item) => !optionLabels.has(item));
      if (invalid) throw new Error(`responses[${index}].value contains an option that is not in the question options: ${invalid}`);
      responses.push({ id, value: selected });
      continue;
    }

    if (typeof value !== "string") {
      throw new Error(`responses[${index}].value must be a string for ${question.type} questions`);
    }
    responses.push({ id, value });
  }

  return { responses };
}

function parseStructuredSupervisorReply(text: string, interview: SupervisorInterviewRequest): { value?: SupervisorInterviewReply; error?: string } | undefined {
  const fencedMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fencedMatch?.[1] ?? text).trim();
  if (!candidate.startsWith("{") && !candidate.startsWith("[")) {
    return undefined;
  }
  try {
    return { value: validateSupervisorInterviewReply(JSON.parse(candidate), interview) };
  } catch (error) {
    return { error: getErrorMessage(error) };
  }
}
function duplicateSessionNames(sessions: SessionInfo[]): Set<string> {
  return new Set(
    sessions
      .map(s => s.name?.toLowerCase())
      .filter((name): name is string => Boolean(name))
      .filter((name, index, names) => names.indexOf(name) !== index)
  );
}
function sessionIdPrefixes(sessions: SessionInfo[]): Map<string, string> {
  const prefixes = new Map<string, string>();
  for (const session of sessions) {
    let longestSharedPrefix = 0;
    for (const other of sessions) {
      if (other.id === session.id) {
        continue;
      }
      let length = 0;
      while (length < session.id.length && session.id[length] === other.id[length]) {
        length += 1;
      }
      longestSharedPrefix = Math.max(longestSharedPrefix, length);
    }
    const minimumLength = Math.max(8, longestSharedPrefix + 1);
    const groupBoundary = session.id.indexOf("-", minimumLength);
    const length = groupBoundary === -1 ? minimumLength : groupBoundary;
    prefixes.set(session.id, session.id.slice(0, length));
  }
  return prefixes;
}
function parseSubagentIntercomPayload(payload: unknown): { to: string; message: string; requestId?: string } | null {
  if (typeof payload !== "object" || payload === null) {
    return null;
  }
  const record = payload as Record<string, unknown>;
  if (typeof record.to !== "string" || typeof record.message !== "string") {
    return null;
  }
  const requestId = typeof record.requestId === "string" ? record.requestId : undefined;
  return { to: record.to, message: record.message, ...(requestId ? { requestId } : {}) };
}
function parseOutboxRequestPayload(payload: unknown): { ok: true; request: IntercomOutboxRequestV1 } | { ok: false; requestId?: string; extensionId?: string; extensionName?: string; detail: string } {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return { ok: false, detail: "request must be an object" };
  }
  const record = payload as Record<string, unknown>;
  const requestId = typeof record.requestId === "string" && record.requestId.trim() ? record.requestId : undefined;
  const extensionId = typeof record.extensionId === "string" && record.extensionId.trim() ? record.extensionId.trim() : undefined;
  const extensionName = typeof record.extensionName === "string" && record.extensionName.trim() ? record.extensionName.trim() : undefined;
  if (record.version !== 1) {
    return { ok: false, requestId, extensionId, extensionName, detail: "version must be 1" };
  }
  if (!requestId) {
    return { ok: false, extensionId, extensionName, detail: "requestId is required" };
  }
  if (!extensionId) {
    return { ok: false, requestId, extensionName, detail: "extensionId is required" };
  }
  if (!extensionName) {
    return { ok: false, requestId, extensionId, detail: "extensionName is required" };
  }
  if (typeof record.to !== "string" || !record.to.trim()) {
    return { ok: false, requestId, extensionId, extensionName, detail: "to is required" };
  }
  if (typeof record.message !== "string" || !record.message.trim()) {
    return { ok: false, requestId, extensionId, extensionName, detail: "message is required" };
  }
  return {
    ok: true,
    request: {
      version: 1,
      requestId,
      extensionId,
      extensionName,
      to: record.to.trim(),
      message: record.message,
    },
  };
}
function resolveIntercomPresenceName(sessionName: string | undefined, sessionId: string): string {
  const trimmedName = sessionName?.trim();
  if (trimmedName) {
    return trimmedName;
  }
  const normalizedSessionId = sessionId.startsWith("session-") ? sessionId.slice("session-".length) : sessionId;
  return `${DEFAULT_UNNAMED_SESSION_ALIAS_PREFIX}-${normalizedSessionId.slice(0, 18)}`;
}
function buildPresenceIdentity(pi: ExtensionAPI, sessionId: string): { name: string; runtimeFallbackAlias: boolean } {
  const sessionName = pi.getSessionName();
  return {
    name: resolveIntercomPresenceName(sessionName, sessionId),
    runtimeFallbackAlias: !sessionName?.trim(),
  };
}
function resolveConfiguredIntercomSessionId(piSessionId: string, config: IntercomConfig): string {
  return process.env[STABLE_INTERCOM_SESSION_ID_ENV]?.trim() || config.stableId || piSessionId;
}
// The tmux pane id (e.g. "%212") the session was launched in. $TMUX_PANE is
// inherited at process start and immutable for the lifetime. Moving the pane
// between windows keeps its id, so a peer can use it to find the current
// window via tmux. Absent outside tmux.
function currentTmuxPane(): string | undefined {
  const pane = process.env.TMUX_PANE?.trim();
  return pane ? pane : undefined;
}
function formatIntercomContactSnippet(sessionId: string): string {
  return `Use pi-intercom: intercom({ action: "send", to: "${sessionId}", message: "..." })`;
}
function formatSessionLabel(session: SessionInfo, duplicates: Set<string>): string {
  if (session.remote) return qualifiedName(session);
  if (!session.name) {
    return session.id;
  }
  return duplicates.has(session.name.toLowerCase())
    ? `${session.name} (${session.id.slice(0, 8)})`
    : session.name;
}
function formatSessionListRow(session: SessionInfo, currentCwd: string, isSelf: boolean, idPrefix: string): string {
  const name = session.remote ? qualifiedName(session) : session.name || "Unnamed session";
  const tags = [isSelf ? "self" : !session.remote && session.cwd === currentCwd ? "same cwd" : undefined, session.status]
    .filter((tag): tag is string => Boolean(tag));
  const suffix = tags.length ? ` [${tags.join(", ")}]` : "";
  const pane = session.tmuxPane ? ` · tmux ${session.tmuxPane}` : "";
  return `• ${name} (${idPrefix}) \u2014 ${session.cwd} (${session.model}${formatContextUsage(session)}${pane})${suffix}`;
}
function previewText(value: unknown, maxLength = 72): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = intercomTerminalText(value).replace(/\s+/g, " ").trim();
  if (!normalized) {
    return undefined;
  }
  return normalized.length > maxLength ? `${normalized.slice(0, maxLength - 1)}…` : normalized;
}
function firstTextContent(result: { content?: Array<{ type: string; text?: string }> }): string {
  const raw = result.content?.find((item) => item.type === "text" && typeof item.text === "string")?.text ?? "";
  return intercomTerminalText(raw).replace(/\*\*/g, "");
}
function inboundPromptMessageId(message: ContextEvent["messages"][number]): string | undefined {
  if (message.role !== "custom" || message.customType !== "intercom_message") return undefined;
  const id = (message.details as Partial<InboundMessageEntry> | undefined)?.message?.id;
  return typeof id === "string" ? id : undefined;
}
function promptSingleLine(text: string): string {
  return stripIntercomInvisibleCharacters(text).replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}
function formatMessageTimestamp(timestamp: number | undefined): string | undefined {
  return typeof timestamp === "number" && Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : undefined;
}
function formatInboundDeliveryMetadata(message: Message): string {
  const parts = [`id ${message.id}`];
  if (typeof message.senderSequence === "number") parts.push(`seq ${message.senderSequence}`);
  if (message.supersedes) parts.push(`supersedes ${message.supersedes}`);
  if (message.retryOf) parts.push(`retry of ${message.retryOf}`);
  if (message.replyTo) parts.push(`reply to ${message.replyTo}`);
  const sentAt = formatMessageTimestamp(message.timestamp);
  if (sentAt) parts.push(`sent ${sentAt}`);
  const brokerDeliveredAt = formatMessageTimestamp(message.brokerDeliveredAt);
  if (brokerDeliveredAt) parts.push(`broker delivered ${brokerDeliveredAt}`);
  const receiverReceivedAt = formatMessageTimestamp(message.receiverReceivedAt);
  if (receiverReceivedAt) parts.push(`receiver received ${receiverReceivedAt}`);
  const injectedAt = formatMessageTimestamp(message.injectedAt);
  if (injectedAt) parts.push(`injected ${injectedAt}`);
  return parts.join(" · ");
}
function getNamePollMs(): number {
  const configured = process.env[NAME_POLL_MS_ENV];
  if (configured !== undefined) {
    const value = Number(configured);
    if (Number.isFinite(value) && value > 0) {
      return value;
    }
  }
  return 1000;
}
type RegistrationFence = (register: () => Promise<void>) => Promise<void>;
export type IntercomBrokerPort = (connect: (fence?: RegistrationFence) => Promise<void>) => Promise<void>;
export type BackgroundWarningReporter = (ctx: ExtensionContext, text: string) => void;
export interface IntercomRegistration {
  hasPendingInboundAsks(): boolean;
  observeDelivery(): void;
  setAccent(accent: string | null): void;
}
export interface IntercomAccentOptions {
  /** The host defers delivery until Pi can start a turn again. */
  compacting?(): boolean;
  expireDeferred?(id: string): void;
  /** Whether the host may accept a new inbound message now. */
  inboundAllowed?(): boolean;
  /** Whether an already admitted turn may receive its pending reply. */
  inboundReplyAllowed?(): boolean;
  accent?(ctx: ExtensionContext): string | undefined;
  onPeerSession?(session: SessionInfo): void;
}
const INTERCOM_RESTORE_SELECTORS = [
  ...INTERCOM_EVIDENCE_SELECTORS,
  { type: "custom", customType: "intercom_receipt_ack" },
  { type: "custom", customType: "intercom_pending" },
  { type: "custom", customType: "intercom_sent" },
  { type: "custom", customType: "intercom_reply_notice" },
  { type: "custom", customType: "intercom_expired" },
  { type: "custom", customType: "intercom_ask_settled" },
] as const;
const HISTORY_UNAVAILABLE_NOTICE = "Intercom could not restore saved delivery evidence. Reopen the session before receiving messages.";
type IntercomHistory = { kind: "stock" } | { kind: "unknown" } | {
  kind: "windowed";
  entries<T>(query: { select: readonly { type: "custom" | "custom_message"; customType: string }[]; fromOrdinal?: number },
    consume: (entries: Iterable<SessionEntry>) => T): { kind: "known"; value: T } | { kind: "unknown" };
  position(): { kind: "known"; value: { nextOrdinal: number; lastEntryId: string | undefined } } | { kind: "unknown" };
  ordinal(id: string): { kind: "known"; value: number | undefined } | { kind: "unknown" };
};
export type IntercomHistoryReader = (manager: ExtensionContext["sessionManager"]) => IntercomHistory;
export default function piIntercomExtension(pi: ExtensionAPI, brokerPort: IntercomBrokerPort = connect => connect(), v0?: RoamIntercomToolOptions, reportBackgroundWarning?: BackgroundWarningReporter, accentOptions?: IntercomAccentOptions, historyReader?: IntercomHistoryReader): IntercomRegistration {
  const link = v0 && "registerLink" in v0 ? v0 : undefined;
  const legacy = v0 && "prepare" in v0 ? v0 : undefined;
  let client: IntercomClient | null = null;
  const config: IntercomConfig = loadConfig();
  const askTimeoutMs = getAskTimeoutMs();
  const localExtensions = new Map<string, {
    registration: IntercomExtensionRegistration;
    channel: IntercomExtensionChannel;
    owner?: IntercomExtensionOwner;
    state?: IntercomExtensionState;
  }>();
  let runtimeContext: ExtensionContext | null = null;
  let currentSessionId: string | null = null;
  let currentIntercomSessionId: string | null = null;
  let currentModel = "unknown";
  let sessionStartedAt: number | null = null;
  let reconnectTimer: NodeJS.Timeout | null = null;
  let namePollTimer: NodeJS.Timeout | null = null;
  let lastPresenceName: string | null = null;
  let lastPresenceRuntimeFallbackAlias: boolean | null = null;
  const previousIntercomSessionId = process.env[INTERCOM_SESSION_ID_ENV];
  let reconnectPromise: Promise<IntercomClient> | null = null;
  let reconnectPromiseGeneration: number | null = null;
  let startupConnectTimer: NodeJS.Timeout | null = null;
  let reconnectAttempt = 0;
  let disconnectedSince: number | null = null;
  let disconnectWarningTimer: NodeJS.Timeout | null = null;
  let disconnectWarningShown = false;
  let shuttingDown = false;
  let disposed = true;
  let runtimeStarted = false;
  let runtimeGeneration = 0;
  let activationEpoch = randomUUID();
  let deliveryObserver: ReturnType<typeof createIntercomDeliveryObserver> | null = null;
  const resolvedAddresses = new Map<string, { address: SessionAddress; remote: boolean; name: string | null; machineAlias?: string; activationEpoch?: string }>();
  let hostContext: IntercomHostRequest | undefined;
  let initialHomeRefresh: Promise<void> | undefined;
  let agentRunning = false;
  let initiatingIntercomId: string | undefined;
  const activeTools = new Map<string, string>();
  const replyTracker = new ReplyTracker();

  const seenInboundMessages = new Map<string, number>();
  const settledInboundAsks = new Set<string>();
  let historyMode: IntercomHistory["kind"] = "stock";
  let evidenceCursor: { manager: ExtensionContext["sessionManager"]; nextOrdinal: number; lastEntryId: string | undefined } | undefined;
  function checkOwnSession(ctx: ExtensionContext, sessionId: string): void {
    const manager = ctx.sessionManager;
    if (manager.getSessionId() !== sessionId || (historyMode === "stock" && !manager.getEntries)) throw new Error("own-session-entries-unavailable");
    const file = manager.getSessionFile?.();
    // Pi keeps fresh sessions in memory until the first conversation message.
    if (file && !existsSync(file)) throw new Error("own-session-entries-unpersisted");
  }
  function ownSessionEntries(ctx: ExtensionContext, sessionId: string, cached?: readonly unknown[]): readonly unknown[] {
    checkOwnSession(ctx, sessionId);
    const manager = ctx.sessionManager;
    if (historyMode === "stock") return cached ?? manager.getEntries();
    if (historyMode === "windowed") {
      if (cached) return cached;
      const history = historyReader?.(manager);
      if (history?.kind === "windowed") {
        const read = history.entries({ select: INTERCOM_EVIDENCE_SELECTORS }, rows => Array.from(rows));
        if (read.kind === "known") return read.value;
      }
    }
    throw new Error("own-session-entries-unavailable");
  }
  function incrementalEvidence(ctx: ExtensionContext, sessionId: string): readonly SessionEntry[] {
    try {
      checkOwnSession(ctx, sessionId);
      const manager = ctx.sessionManager;
      const history = historyReader?.(manager);
      if (history?.kind !== "windowed") throw new Error("own-session-entries-unavailable");
      const position = history.position();
      const previous = evidenceCursor?.manager === manager ? evidenceCursor : undefined;
      let fromOrdinal = 0;
      if (previous && position.kind === "known" && previous.nextOrdinal <= position.value.nextOrdinal) {
        const tail = previous.lastEntryId === undefined ? undefined : history.ordinal(previous.lastEntryId);
        if (previous.nextOrdinal === 0 || (tail?.kind === "known" && tail.value === previous.nextOrdinal - 1)) {
          fromOrdinal = previous.nextOrdinal;
        }
      }
      const read = (from: number) => history.entries({ select: INTERCOM_EVIDENCE_SELECTORS, fromOrdinal: from }, rows => Array.from(rows));
      let evidence = read(fromOrdinal);
      if (evidence.kind === "unknown" && fromOrdinal > 0) evidence = read(0);
      if (evidence.kind === "unknown") throw new Error("own-session-entries-unavailable");
      evidenceCursor = position.kind === "known" ? { manager, ...position.value } : undefined;
      return evidence.value;
    } catch (error) {
      evidenceCursor = undefined;
      throw error;
    }
  }
  function indexPhysicalEntries(entries: readonly unknown[]): Map<string, unknown[]> {
    const index = new Map<string, unknown[]>();
    for (const value of entries) {
      const entry = value as { type?: string; customType?: string; details?: { message?: { id?: string } }; data?: { messageId?: string } };
      const id = entry?.type === "custom_message" && entry.customType === "intercom_message" ? entry.details?.message?.id :
        entry?.type === "custom" && entry.customType === "intercom_waiter_receipt" ? entry.data?.messageId : undefined;
      if (typeof id !== "string") continue;
      const values = index.get(id) ?? []; values.push(value); index.set(id, values);
    }
    return index;
  }
  const restoredDeliveries = new Map<string, ReturnType<typeof createIntercomDeliveryObserver>>();
  const pendingInbound = new Map<string, { from: SessionInfo; message: Message; deadline?: number }>();
  const incomingDeadlines = new Map<string, ReturnType<typeof setTimeout>>();
  const durableReceipts = new Map<string, MessageReceipt>();
  const historicalReceipts = new Map<string, MessageReceipt>();
  const orphanReplies = new Set<string>(), notifiedOrphanReplies = new Set<string>();
  const acknowledgedReceipts = new Set<string>();
  const receiptKey = (receipt: Pick<MessageReceipt, "messageId" | "status">) => JSON.stringify([receipt.messageId, receipt.status]);
  const MAX_PENDING_RECEIPTS = 1024;
  function pruneReceipts(): void {
    for (const [id, receipt] of durableReceipts) if (Date.now() - receipt.timestamp > 60 * 60 * 1000) durableReceipts.delete(id);
    while (durableReceipts.size > MAX_PENDING_RECEIPTS) durableReceipts.delete(durableReceipts.keys().next().value!);
  }
  function recordReceipt(receipt: MessageReceipt): void {
    if (acknowledgedReceipts.has(receiptKey(receipt))) return;
    const prior = durableReceipts.get(receipt.messageId);
    if (prior && receiptReleasesPayload(prior) && !receiptReleasesPayload(receipt)) { client?.sendMessageReceipt(prior); return; }
    const evidenced = receipt.status === "injected" && orphanReplies.has(receipt.messageId) ? { ...receipt, detail: "asker-no-longer-waiting" } : receipt;
    durableReceipts.set(receipt.messageId, evidenced);
    pruneReceipts();
    client?.sendMessageReceipt(evidenced);
  }
  function armIncomingDeadline(from: SessionInfo, message: Message, deadline?: number): void {
    if (!message.expectsReply || incomingDeadlines.has(message.id)) return;
    const end = deadline ?? Date.now() + (message.remainingMs ?? askTimeoutMs);
    const timer = setTimeout(() => {
      incomingDeadlines.delete(message.id);
      // A deferred idle steer may have been appended without an extension
      // message_end. Check physical evidence before declaring non-delivery.
      deliveryObserver?.observeEntries();
      restoredDeliveries.get(message.id)?.observeEntries();
      if (historicalReceipts.has(message.id) || deliveryObserver?.snapshot(message.id)?.observed || restoredDeliveries.get(message.id)?.snapshot(message.id)?.observed) return;
      pendingInbound.delete(message.id); settledInboundAsks.add(message.id); dismissIncomingAsk(message.id);
      accentOptions?.expireDeferred?.(message.id);
      pi.appendEntry("intercom_expired", { messageId: message.id, sessionId: currentSessionId, activationEpoch, timestamp: Date.now() });
      recordReceipt({ messageId: message.id, status: "expired", timestamp: Date.now(), detail: "Question expired before injection." });
      try {
        pi.sendMessage({ customType: "intercom_notice", content: `Question ${message.id} expired before injection.`, display: true, details: { messageId: message.id, status: "expired" } }, { triggerTurn: false });
      } catch (error) {
        if (!error || typeof error !== "object" || !("code" in error) || error.code !== "SPIDER_ADMISSION_CLOSED") throw error;
      }
    }, Math.max(0, end - Date.now()));
    timer.unref?.(); incomingDeadlines.set(message.id, timer);
  }
  function retryReadyIncoming(): void {
    if (!getLiveContext()?.isIdle()) return;
    for (const [id, pending] of pendingInbound) {
      if (settledInboundAsks.has(id) || pending.deadline !== undefined && pending.deadline <= Date.now()) continue;
      const previous = restoredDeliveries.get(id) ?? deliveryObserver;
      if (previous?.snapshot(id)?.state !== "not_injected") continue;
      if (historyMode === "stock") restoredDeliveries.delete(id);
      pendingInbound.delete(id);
      handleIncomingMessage(runtimeContext!, pending.from, pending.deadline === undefined ? pending.message : { ...pending.message, remainingMs: Math.max(0, pending.deadline - Date.now()) });
    }
  }
  const latestOutboundReceipts = new Map<string, { status: MessageReceiptStatus; timestamp: number; detail?: string }>();
  const outboxRequestIds = new Set<string>();
  const pendingOutboxRequests = new Map<string, PendingOutboxRequest>();
  function dismissIncomingAsk(messageId: string): void {
    replyTracker.dismissPendingAsk(messageId);
  }
  function hasSeenInboundMessage(from: SessionInfo, message: Message, now = Date.now()): boolean {
    for (const [key, seenAt] of seenInboundMessages) {
      if (now - seenAt > INBOUND_MESSAGE_DEDUPE_RETENTION_MS) {
        seenInboundMessages.delete(key);
      }
    }
    const key = `${from.id}\0${message.id}`;
    if (seenInboundMessages.has(key)) {
      return true;
    }
    seenInboundMessages.set(key, now);
    while (seenInboundMessages.size > INBOUND_MESSAGE_DEDUPE_MAX) {
      const oldestKey = seenInboundMessages.keys().next().value;
      if (typeof oldestKey !== "string") break;
      seenInboundMessages.delete(oldestKey);
    }
    return false;
  }
  function emitMessageReceipt(messageId: string, status: MessageReceiptStatus, detail?: string): void {
    try {
      client?.sendMessageReceipt({
        messageId,
        status,
        timestamp: Date.now(),
        ...(detail ? { detail } : {}),
      });
    } catch {
      // Receipts are diagnostics; message handling should not fail when the sender disconnects.
    }
  }
  function handleMessageControl(control: MessageControl): void {
    replyTracker.dismissPendingAsk(control.messageId);
    if (control.action === "cancel") {
      emitMessageReceipt(control.messageId, "cancellation_requested", "message may already be injected or processed");
      return;
    }
    emitMessageReceipt(control.messageId, "superseded", control.supersededBy ? `superseded by ${control.supersededBy}` : undefined);
  }
  function latestDeliveryState(messageId: string | null, fallback: string): string {
    if (!messageId) {
      return fallback;
    }
    const receipt = latestOutboundReceipts.get(messageId);
    return receipt ? receipt.status : fallback;
  }
  let v0AskInFlight: { token: symbol; abort: AbortController } | null = null;
  let replyWaiter: {
    from: SessionAddress;
    remote: boolean;
    machineAlias?: string;
    endpoint?: string;
    replyTo: string;
    resolve: (message: Message) => void;
    reject: (error: Error) => void;
  } | null = null;
  function waitForReply(from: string, replyTo: string, signal?: AbortSignal, cancelOnAbort?: () => void, getDeliveryState: () => string = () => "unknown"): Promise<Message> {
    if (replyWaiter) {
      return Promise.reject(new Error("Already waiting for a reply"));
    }
    if (signal?.aborted) {
      return Promise.reject(new Error("Cancelled"));
    }
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        const timeoutDescription = askTimeoutMs % 60000 === 0 ? `${askTimeoutMs / 60000} minutes` : `${askTimeoutMs}ms`;
        rejectReplyWaiter(new Error(`No reply from "${from}" for message ${replyTo} within ${timeoutDescription}. Last known delivery state: ${getDeliveryState()}. This waiter timeout is not cancellation; the delivered message may still be queued or actionable in the recipient session.`));
      }, askTimeoutMs);
      const cleanup = () => {
        clearTimeout(timeout);
        signal?.removeEventListener("abort", onAbort);
        if (replyWaiter?.replyTo === replyTo) {
          replyWaiter = null;
        }
      };
      const onAbort = () => {
        cancelOnAbort?.();
        cleanup();
        reject(new Error("Cancelled"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      replyWaiter = {
        from: resolvedAddresses.get(from)?.address ?? { sessionId: from, scopeId: getIntercomScopeId() ?? null },
        remote: resolvedAddresses.get(from)?.remote ?? false,
        machineAlias: resolvedAddresses.get(from)?.machineAlias,
        endpoint: resolvedAddresses.get(from)?.activationEpoch,
        replyTo,
        resolve: (message) => {
          cleanup();
          resolve(message);
        },
        reject: (error) => {
          cleanup();
          reject(error);
        },
      };
    });
  }
  function hasRemoteReplyWaiter(): boolean { return replyWaiter?.remote === true; }
  function linkDownError(edge = replyWaiter?.machineAlias ?? "peer"): Error {
    return Object.assign(new Error(`Link down to ${edge}. This ask is no longer waiting for a reply.`), { reason: "link-down", edge });
  }
  async function sendQuestion(activeClient: IntercomClient, to: string, options: Parameters<IntercomClient["send"]>[1]): Promise<SendResult> {
    try { return await activeClient.send(to, options); }
    catch (error) {
      if (!hasRemoteReplyWaiter()) throw error;
      return { id: options.messageId!, delivered: false, delivery: "unknown", outcomeKnown: false, retryable: false, acceptance: { accepted: false, durable: false } };
    }
  }
  function rejectReplyWaiter(error: Error): void {
    replyWaiter?.reject(error);
  }
  function clearReconnectTimer(): void {
    if (!reconnectTimer) {
      return;
    }
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  function clearStartupConnectTimer(): void {
    if (!startupConnectTimer) {
      return;
    }
    clearTimeout(startupConnectTimer);
    startupConnectTimer = null;
  }
  function clearNamePollTimer(): void {
    if (!namePollTimer) {
      return;
    }
    clearInterval(namePollTimer);
    namePollTimer = null;
  }
  function getLiveContext(ctx: ExtensionContext | null = runtimeContext, generation = runtimeGeneration): ExtensionContext | null {
    if (disposed || shuttingDown || generation !== runtimeGeneration || !ctx) {
      return null;
    }
    try {
      if (currentSessionId && ctx.sessionManager.getSessionId() !== currentSessionId) {
        return null;
      }
      void ctx.hasUI;
      return ctx;
    } catch {
      // A context that throws while reading session/UI state is no longer usable.
      return null;
    }
  }
  function notifyIfLive(ctx: ExtensionContext, message: string, level: "info" | "warning" | "error", generation = runtimeGeneration): void {
    const liveContext = getLiveContext(ctx, generation);
    if (!liveContext?.hasUI) {
      return;
    }
    try {
      liveContext.ui.notify(message, level);
    } catch {
      // The UI can disappear during session shutdown/reload while async overlay work is settling.
    }
  }
  function notifyAliasCommand(ctx: ExtensionContext, message: string, level: "info" | "warning" | "error", generation = runtimeGeneration): void {
    const liveContext = getLiveContext(ctx, generation);
    if (!liveContext) return;
    if (!liveContext.hasUI) {
      // Command handlers return void and print mode supplies a no-op UI. Keep
      // alias guidance visible without injecting a synthetic Pi message.
      console.error(message);
      return;
    }
    notifyIfLive(liveContext, message, level, generation);
  }
  function getReconnectDelayMs(): number {
    const backoffMs = [1000, 2000, 5000, 10000, 30000];
    return backoffMs[Math.min(reconnectAttempt, backoffMs.length - 1)]!;
  }
  function currentStatus(): string {
    const activeToolName = activeTools.values().next().value;
    const lifecycleStatus = activeToolName ? `tool:${activeToolName}` : agentRunning ? "thinking" : "idle";
    return config.status ? `${lifecycleStatus} · ${config.status}` : lifecycleStatus;
  }
  function emitLocalExtensionEvent(namespace: string, event: IntercomExtensionEvent): void {
    try {
      localExtensions.get(namespace)?.registration.onEvent(event);
    } catch {
      // One local extension must not break intercom or other extension channels.
    }
  }
  function createExtensionChannel(namespace: string): IntercomExtensionChannel {
    return {
      namespace,
      snapshot() {
        const extension = localExtensions.get(namespace);
        return {
          connected: Boolean(client?.isConnected()),
          supported: Boolean(client?.supportsFeature(EXTENSION_BUS_FEATURE)),
          ...(extension?.owner ? { owner: extension.owner } : {}),
          ...(extension?.state ? { state: extension.state } : {}),
        };
      },
      publish(payload, options = {}) {
        const activeClient = client;
        if (!activeClient?.isConnected()) throw new Error("Intercom is not connected");
        const extension = localExtensions.get(namespace);
        const ownerOnly = options.ownerOnly ?? false;
        const ownerEpoch = ownerOnly ? extension?.owner?.epoch : undefined;
        if (ownerOnly && !ownerEpoch) throw new Error(`No owner is available for ${namespace}`);
        activeClient.sendExtensionMessage({
          type: "extension_publish",
          namespace,
          audience: options.audience ?? "owner",
          ...(ownerOnly ? { ownerOnly: true, ownerEpoch } : {}),
          payload,
        });
      },
      commitState(payload, expectedRevision) {
        const activeClient = client;
        if (!activeClient?.isConnected()) throw new Error("Intercom is not connected");
        const extension = localExtensions.get(namespace);
        const ownerEpoch = extension?.owner?.epoch;
        if (!ownerEpoch || extension.owner?.sessionId !== activeClient.sessionId) {
          throw new Error(`Current session is not the owner of ${namespace}`);
        }
        activeClient.sendExtensionMessage({
          type: "extension_state_commit",
          namespace,
          ownerEpoch,
          expectedRevision: expectedRevision ?? extension.state?.revision ?? 0,
          payload,
        });
      },
      async listSessions() {
        const activeClient = client;
        if (!activeClient?.isConnected()) throw new Error("Intercom is not connected");
        return activeClient.listSessions();
      },
    };
  }
  function currentExtensionCapabilities() {
    return [...localExtensions.values()].map(({ registration }) => ({
      namespace: registration.namespace,
      ownerEligible: registration.ownerEligible,
    }));
  }
  function registerLocalExtension(registration: IntercomExtensionRegistration): void {
    if (!/^[a-z0-9][a-z0-9._/-]{0,63}$/.test(registration.namespace)) {
      throw new Error(`Invalid intercom extension namespace: ${registration.namespace}`);
    }
    if (localExtensions.has(registration.namespace)) {
      throw new Error(`Intercom extension namespace already registered: ${registration.namespace}`);
    }
    const channel = createExtensionChannel(registration.namespace);
    localExtensions.set(registration.namespace, { registration, channel });
    const activeClient = client;
    const connected = Boolean(activeClient?.isConnected());
    const supported = Boolean(activeClient?.supportsFeature(EXTENSION_BUS_FEATURE));
    // Write the capability update before exposing a connected channel. Socket
    // framing preserves this order if onReady publishes synchronously.
    if (activeClient && connected && supported) {
      activeClient.updateExtensionCapabilities(currentExtensionCapabilities());
    }
    registration.onReady(channel);
    if (connected) {
      emitLocalExtensionEvent(registration.namespace, { type: "connection", connected: true, supported });
    }
  }
  function buildRegistration(): SessionRegistration {
    const liveContext = getLiveContext();
    if (!liveContext || !currentSessionId || sessionStartedAt === null) {
      throw new Error("Intercom runtime not initialized");
    }

    const identity = buildPresenceIdentity(pi, currentIntercomSessionId ?? currentSessionId);
    const tmuxPane = currentTmuxPane();
    const v0HomeEpoch = v0?.homeEpoch(currentSessionId);
    const accent = accentOptions?.accent?.(liveContext);
    return {
      ...identity,
      ...(accent !== undefined ? { accent } : {}),
      activationEpoch,
      ...(hostContext?.endpoint ? { homeEpoch: hostContext.endpoint.homeEpoch } : {}),
      ...(v0HomeEpoch !== undefined ? { v0HomeEpoch } : {}),
      address: { sessionId: currentSessionId, scopeId: getIntercomScopeId() ?? null },
      cwd: liveContext.cwd,
      model: currentModel,
      pid: process.pid,
      startedAt: sessionStartedAt,
      lastActivity: Date.now(),
      status: currentStatus(),
      ...(tmuxPane ? { tmuxPane } : {}),
      ...(localExtensions.size > 0
        ? {
            extensions: currentExtensionCapabilities(),
          }
        : {}),
    };
  }
  // Snapshot the live session's context-window usage for presence. getContextUsage()
  // (stock SDK) reports { tokens, contextWindow, percent }, with tokens/percent null
  // right after a compaction (before the next assistant response). We emit null in
  // that case to CLEAR a peer's stale value rather than freeze the old percentage.
  // Feature-detected so an older runtime without getContextUsage() just omits it.
  function currentContextUsage(): { contextPct?: number | null; contextTokens?: number | null; contextWindow?: number } {
    const usage = getLiveContext()?.getContextUsage?.();
    if (!usage) {
      return {};
    }
    const result: { contextPct?: number | null; contextTokens?: number | null; contextWindow?: number } = {
      contextPct: typeof usage.percent === "number" && Number.isFinite(usage.percent) ? Math.round(usage.percent) : null,
      contextTokens: typeof usage.tokens === "number" && Number.isFinite(usage.tokens) ? usage.tokens : null,
    };
    if (typeof usage.contextWindow === "number" && usage.contextWindow > 0) {
      result.contextWindow = usage.contextWindow;
    }
    return result;
  }

  function syncPresenceIdentity(sessionId: string): void {
    if (!client || !getLiveContext()) {
      return;
    }
    const identity = buildPresenceIdentity(pi, currentIntercomSessionId ?? sessionId);
    lastPresenceName = identity.name;
    lastPresenceRuntimeFallbackAlias = identity.runtimeFallbackAlias;
    client.updatePresence({ ...identity, status: currentStatus(), ...currentContextUsage() });
  }
  function refreshInitialHome(): void {
    const host = hostContext, previous = host?.endpoint;
    if (initialHomeRefresh || !host?.refreshInitialHome || previous?.homeEpoch !== null) return;
    const task = host.refreshInitialHome().then(endpoint => {
      if (hostContext !== host || !isSessionEndpoint(endpoint) || endpoint.homeEpoch === null || endpoint.machineId !== previous.machineId ||
          endpoint.activationEpoch !== previous.activationEpoch || !sameAddress(endpoint.address, previous.address)) return;
      host.endpoint = endpoint;
      client?.updatePresence({ homeEpoch: endpoint.homeEpoch });
    }).catch(() => {}).finally(() => { if (initialHomeRefresh === task) initialHomeRefresh = undefined; });
    initialHomeRefresh = task;
  }
  function startNamePoll(): void {
    clearNamePollTimer();
    const initialIdentity = currentSessionId ? buildPresenceIdentity(pi, currentIntercomSessionId ?? currentSessionId) : null;
    lastPresenceName = initialIdentity?.name ?? null;
    lastPresenceRuntimeFallbackAlias = initialIdentity?.runtimeFallbackAlias ?? null;
    let scannedManager = getLiveContext()?.sessionManager;
    let scannedCount = scannedManager ? getEntryCount(scannedManager) : undefined;
    let scannedIdentity = initialIdentity;
    namePollTimer = setInterval(() => {
      const live = getLiveContext();
      if (!currentSessionId || !live) {
        return;
      }
      refreshInitialHome();
      const manager = live.sessionManager;
      const count = getEntryCount(manager);
      const identity = count !== undefined && scannedIdentity && manager === scannedManager && count === scannedCount
        ? scannedIdentity : buildPresenceIdentity(pi, currentIntercomSessionId ?? currentSessionId);
      scannedManager = manager; scannedCount = count; scannedIdentity = identity;
      if (identity.name !== lastPresenceName || identity.runtimeFallbackAlias !== lastPresenceRuntimeFallbackAlias) {
        syncPresenceIdentity(currentSessionId);
      }
    }, getNamePollMs());
    namePollTimer.unref?.();
  }
  function publishIntercomSessionId(sessionId: string): void {
    process.env[INTERCOM_SESSION_ID_ENV] = sessionId;
  }
  function restoreIntercomSessionId(): void {
    if (previousIntercomSessionId === undefined) {
      delete process.env[INTERCOM_SESSION_ID_ENV];
      return;
    }
    process.env[INTERCOM_SESSION_ID_ENV] = previousIntercomSessionId;
  }
  function syncPresenceStatus(): void {
    if (!client || !currentSessionId || !getLiveContext()) {
      return;
    }
    // context% rides the status heartbeat so peers see live usage at turn boundaries.
    client.updatePresence({ status: currentStatus(), ...currentContextUsage() });
  }
  function currentSessionTargetMatches(to: string, resolvedTo?: string | null, activeClient?: IntercomClient): boolean {
    const targets = new Set<string>();
    const addTarget = (target: string | undefined | null) => {
      const trimmed = target?.trim();
      if (trimmed) targets.add(trimmed.toLowerCase());
    };
    addTarget(currentSessionId);
    addTarget(currentIntercomSessionId);
    addTarget(activeClient?.sessionId);
    addTarget(pi.getSessionName());
    if (currentSessionId) addTarget(buildPresenceIdentity(pi, currentIntercomSessionId ?? currentSessionId).name);
    return Boolean(resolvedTo && activeClient?.sessionId && resolvedTo === activeClient.sessionId)
      || targets.has(to.trim().toLowerCase());
  }
  function buildOutboxResult(request: OutboxRequestTrace, status: IntercomOutboxResultStatus, options: {
    code?: IntercomOutboxResultCode;
    detail?: string;
    messageId?: string;
    result?: SendResult;
    target?: IntercomOutboxResultV1["target"];
    outcomeKnown?: boolean;
  } = {}): IntercomOutboxResultV1 {
    return {
      version: 1,
      requestId: request.requestId,
      status,
      ...(options.code ? { code: options.code } : {}),
      ...(request.extensionId ? { extensionId: request.extensionId } : {}),
      ...(request.extensionName ? { extensionName: request.extensionName } : {}),
      ...(options.messageId ? { messageId: options.messageId } : {}),
      ...(options.detail ? { detail: options.detail } : {}),
      ...(options.target ? { target: options.target } : {}),
      ...(options.outcomeKnown !== undefined ? { outcomeKnown: options.outcomeKnown, delivery: options.outcomeKnown ? "socket_delivered" as const : "unknown" as const } : {}),
      ...(options.result ? { delivery: options.result.delivery, outcomeKnown: options.result.outcomeKnown, acceptance: options.result.acceptance, ...(options.result.consumption ? { consumption: options.result.consumption } : {}) } : {}),
    };
  }
  function emitOutboxResult(result: IntercomOutboxResultV1, request: OutboxRequestTrace): void {
    pi.appendEntry("intercom_outbox_result", {
      ...result,
      ...(request.to ? { to: request.to } : {}),
      ...(request.message ? { message: { text: request.message } } : {}),
      timestamp: Date.now(),
    });
    pi.events.emit(INTERCOM_OUTBOX_RESULT_EVENT, result);
  }
  function settleOutboxRequest(requestId: string, status: IntercomOutboxResultStatus, options: {
    code?: IntercomOutboxResultCode;
    detail?: string;
    messageId?: string;
    result?: SendResult;
    target?: IntercomOutboxResultV1["target"];
    outcomeKnown?: boolean;
  } = {}): boolean {
    const pending = pendingOutboxRequests.get(requestId);
    if (!pending) {
      return false;
    }
    pendingOutboxRequests.delete(requestId);
    emitOutboxResult(buildOutboxResult(pending.request, status, options), pending.request);
    return true;
  }
  function failPendingOutboxRequests(generation: number, code: IntercomOutboxResultCode, detail: string): void {
    for (const [requestId, pending] of [...pendingOutboxRequests]) {
      if (pending.generation === generation) {
        if (pending.remoteTarget) settleOutboxRequest(requestId, "unknown", { messageId: requestId, target: pending.remoteTarget, outcomeKnown: false, detail: "Delivery could not be confirmed. Check the recipient before sending again." });
        else settleOutboxRequest(requestId, "failed", { code, detail });
      }
    }
  }
  function resolveOutboxTarget(sessions: SessionInfo[], currentId: string, to: string): { ok: true; target: OutboxTarget } | { ok: false; code: "target_not_found" | "target_ambiguous" | "self_target"; detail: string } {
    let target: SessionInfo | null;
    try { target = resolveRosterTarget(to, sessions); }
    catch { return { ok: false, code: "target_ambiguous", detail: `Multiple sessions match "${to}".` }; }
    if (!target) {
      return { ok: false, code: "target_not_found", detail: `Session "${to}" is not currently connected.` };
    }
    if (target.id === currentId) {
      return { ok: false, code: "self_target", detail: "Cannot message the current session." };
    }
    return { ok: true, target: { id: target.id, label: qualifiedName(target) } };
  }
  function handleOutboxRequest(payload: unknown): void {
    if (link && v0 && typeof payload === "object" && payload !== null && !Array.isArray(payload)) {
      const record = payload as Record<string, unknown>;
      if (typeof record.to === "string" && record.to.includes("/") && typeof record.requestId === "string" && !identifier(record.requestId)) {
        const trace: OutboxRequestTrace = {
          requestId: record.requestId,
          ...(typeof record.extensionId === "string" && record.extensionId.trim() ? { extensionId: record.extensionId.trim() } : {}),
          ...(typeof record.extensionName === "string" && record.extensionName.trim() ? { extensionName: record.extensionName.trim() } : {}),
        };
        emitOutboxResult(buildOutboxResult(trace, "rejected", { code: "invalid_request", detail: "requestId is not a valid link message ID" }), trace);
        return;
      }
    }
    const parsed = parseOutboxRequestPayload(payload);
    if (parsed.ok === false) {
      if (parsed.requestId) {
        const trace: OutboxRequestTrace = {
          requestId: parsed.requestId,
          ...(parsed.extensionId ? { extensionId: parsed.extensionId } : {}),
          ...(parsed.extensionName ? { extensionName: parsed.extensionName } : {}),
        };
        emitOutboxResult(buildOutboxResult(trace, "rejected", { code: "invalid_request", detail: parsed.detail }), trace);
      }
      return;
    }

    const request = parsed.request;
    const trace: OutboxRequestTrace = {
      requestId: request.requestId,
      extensionId: request.extensionId,
      extensionName: request.extensionName,
      to: request.to,
      message: request.message,
    };
    if (outboxRequestIds.has(request.requestId)) {
      emitOutboxResult(buildOutboxResult(trace, "rejected", { code: "duplicate_request", detail: "requestId has already been used in this session runtime" }), trace);
      return;
    }
    outboxRequestIds.add(request.requestId);

    const outboxGeneration = runtimeGeneration;
    pendingOutboxRequests.set(request.requestId, { generation: outboxGeneration, request: trace });

    void (async () => {
      const liveContext = getLiveContext(runtimeContext, outboxGeneration);
      if (!liveContext) {
        settleOutboxRequest(request.requestId, "failed", { code: "session_unavailable", detail: "Intercom session is not active" });
        return;
      }
      if (config.confirmSend && !liveContext.hasUI) {
        settleOutboxRequest(request.requestId, "blocked", { code: "confirmation_unavailable", detail: "confirmSend is enabled but no UI is available" });
        return;
      }

      let activeClient: IntercomClient;
      try {
        activeClient = await ensureConnected("background");
      } catch (error) {
        settleOutboxRequest(request.requestId, "failed", { code: "session_unavailable", detail: getErrorMessage(error) });
        return;
      }
      if (!getLiveContext(liveContext, outboxGeneration)) {
        settleOutboxRequest(request.requestId, "failed", { code: "session_ended", detail: "Session ended before target resolution" });
        return;
      }

      if (link && v0 && request.to.includes("/")) {
        const unsupported = remoteOptionsRefusal(payload as Record<string, unknown>);
        if (unsupported) {
          settleOutboxRequest(request.requestId, "rejected", { code: "invalid_request", detail: unsupported.content[0].text });
          return;
        }
        if (!v0TextFits(request.message)) {
          settleOutboxRequest(request.requestId, "rejected", { code: "invalid_request", detail: V0_TEXT_TOO_LARGE });
          return;
        }
        try {
          const sessions = await activeClient.listSessions();
          const locals = sessions.filter((session): session is LocalSessionInfo => !session.remote);
          const from = locals.find(session => session.id === activeClient.sessionId && session.address?.sessionId === currentSessionId);
          const sourceEpoch = currentSessionId && v0.homeEpoch(currentSessionId);
          if (!from || !currentSessionId || from.v0HomeEpoch !== sourceEpoch || v0.homeEpoch(currentSessionId) !== sourceEpoch) {
            settleOutboxRequest(request.requestId, "failed", { code: "session_unavailable", detail: V0_REFUSAL_TEXT.changed });
            return;
          }
          const plan = await prepareRoamTarget(request.to, from, locals);
          if (!getLiveContext(liveContext, outboxGeneration) || client !== activeClient || !activeClient.isConnected() || v0.homeEpoch(currentSessionId) !== sourceEpoch) {
            settleOutboxRequest(request.requestId, "failed", { code: "session_ended", detail: V0_REFUSAL_TEXT.changed });
            return;
          }
          if (plan.kind === "refused") {
            settleOutboxRequest(request.requestId, "blocked", { code: plan.code === "no-match" ? "target_not_found" : plan.code === "ambiguous" ? "target_ambiguous" : plan.code === "self" ? "self_target" : "delivery_failed", detail: roamLookupRefusal(plan, request.to).content[0].text });
            return;
          }
          if (plan.kind !== "remote" || !("target" in plan)) {
            settleOutboxRequest(request.requestId, "blocked", { code: "delivery_failed", detail: "Expected a negotiated remote target." });
            return;
          }
          if (config.confirmSend) {
            let confirmed: boolean;
            const display = `${plan.target.machine}/${plan.target.name || plan.target.id}`;
            const address = `${plan.target.machineId}/${plan.target.id}`;
            try { confirmed = await liveContext.ui.confirm("Send extension message", `Allow ${request.extensionName} (${request.extensionId}) to send to "${stripIntercomInvisibleCharacters(display)}" (${address}):\n\n${request.message}`); }
            catch (error) { settleOutboxRequest(request.requestId, "blocked", { code: "confirmation_unavailable", detail: getErrorMessage(error) }); return; }
            if (!getLiveContext(liveContext, outboxGeneration)) { settleOutboxRequest(request.requestId, "failed", { code: "session_ended", detail: "Session ended during confirmation" }); return; }
            if (!confirmed) { settleOutboxRequest(request.requestId, "rejected", { code: "user_cancelled", detail: "User cancelled the outbox request" }); return; }
          }
          const target = { id: plan.target.id, machineId: plan.target.machineId, machineAlias: plan.target.machine };
          const sent = { id: request.requestId, timestamp: Date.now(), text: request.message };
          const result = await sendRemotePlan(plan, from, activeClient, liveContext, outboxGeneration, sent, undefined, () => {
            const pending = pendingOutboxRequests.get(request.requestId);
            if (pending) pending.remoteTarget = target;
          });
          if (result.kind === "refused") {
            settleOutboxRequest(request.requestId, "blocked", { code: "delivery_failed", detail: v0RouteRefusal(result, true).content[0].text });
          } else if (result.kind === "socket_delivered") {
            try { pi.appendEntry("intercom_sent", { to: plan.label, message: { text: request.message }, messageId: result.id, timestamp: Date.now(), extension: { id: request.extensionId, name: request.extensionName, requestId: request.requestId } }); } catch { /* Delivery is already confirmed. */ }
            settleOutboxRequest(request.requestId, "sent", { messageId: result.id, target, outcomeKnown: true });
          } else {
            settleOutboxRequest(request.requestId, "unknown", { messageId: sent.id, target, outcomeKnown: false, detail: "Delivery could not be confirmed. Check the recipient before sending again." });
          }
        } catch (error) {
          const pending = pendingOutboxRequests.get(request.requestId);
          if (pending?.remoteTarget) settleOutboxRequest(request.requestId, "unknown", { messageId: request.requestId, target: pending.remoteTarget, outcomeKnown: false, detail: "Delivery could not be confirmed. Check the recipient before sending again." });
          else settleOutboxRequest(request.requestId, "failed", { code: "session_unavailable", detail: getErrorMessage(error) });
        }
        return;
      }

      let target: OutboxTarget;
      try {
        const currentClientSessionId = activeClient.sessionId;
        const sessions = await activeClient.listSessions();
        if (!currentClientSessionId) {
          settleOutboxRequest(request.requestId, "failed", { code: "session_unavailable", detail: "Current session is not registered with intercom" });
          return;
        }
        const resolved = resolveOutboxTarget(sessions, currentClientSessionId, request.to);
        if (resolved.ok === false) {
          settleOutboxRequest(request.requestId, "blocked", { code: resolved.code, detail: resolved.detail });
          return;
        }
        target = resolved.target;
        requiresBridge(activeClient, target.id, sessions.find(session => session.id === target.id) ?? null);
      } catch (error) {
        settleOutboxRequest(request.requestId, "failed", { code: "session_unavailable", detail: getErrorMessage(error) });
        return;
      }
      if (!getLiveContext(liveContext, outboxGeneration)) {
        settleOutboxRequest(request.requestId, "failed", { code: "session_ended", detail: "Session ended before confirmation" });
        return;
      }

      if (config.confirmSend) {
        let confirmed = false;
        try {
          confirmed = await liveContext.ui.confirm(
            "Send extension message",
            `Allow ${request.extensionName} (${request.extensionId}) to send to "${target.label}":\n\n${request.message}`,
          );
        } catch (error) {
          settleOutboxRequest(request.requestId, "blocked", { code: "confirmation_unavailable", detail: getErrorMessage(error) });
          return;
        }
        if (!getLiveContext(liveContext, outboxGeneration)) {
          settleOutboxRequest(request.requestId, "failed", { code: "session_ended", detail: "Session ended during confirmation" });
          return;
        }
        if (!confirmed) {
          settleOutboxRequest(request.requestId, "rejected", { code: "user_cancelled", detail: "User cancelled the outbox request" });
          return;
        }
      }

      try {
        if (!getLiveContext(liveContext, outboxGeneration) || client !== activeClient || !activeClient.isConnected()) {
          settleOutboxRequest(request.requestId, "failed", { code: "session_ended", detail: "Session ended before delivery" });
          return;
        }
        const result = await activeClient.send(target.id, {
          messageId: request.requestId,
          text: request.message,
          provenance: {
            type: "extension_outbox",
            extensionId: request.extensionId,
            extensionName: request.extensionName,
            requestId: request.requestId,
          },
        });
        if (!getLiveContext(liveContext, outboxGeneration)) {
          settleOutboxRequest(request.requestId, "failed", { code: "session_ended", detail: "Session ended during delivery" });
          return;
        }
        if (!result.delivered) {
          settleOutboxRequest(request.requestId, result.delivery === "unknown" ? "unknown" : "failed", { ...(result.delivery === "unknown" ? {} : { code: "delivery_failed" as const }), messageId: result.id, detail: result.reason ?? (result.delivery === "unknown" ? "Delivery is unknown." : "Delivery failed"), result });
          return;
        }
        pi.appendEntry("intercom_sent", {
          to: target.label,
          message: { text: request.message },
          messageId: result.id,
          timestamp: Date.now(),
          extension: { id: request.extensionId, name: request.extensionName, requestId: request.requestId },
        });
        settleOutboxRequest(request.requestId, "sent", { messageId: result.id, result });
      } catch (error) {
        const live = getLiveContext(liveContext, outboxGeneration);
        settleOutboxRequest(request.requestId, "failed", {
          code: live ? "session_unavailable" : "session_ended",
          detail: getErrorMessage(error),
        });
      }
    })();
  }
  function shouldTriggerInboundMessage(entry: InboundMessageEntry, forceTrigger = false): boolean {
    if (forceTrigger) {
      return true;
    }
    if (config.inboundTrigger === "always") {
      return true;
    }
    if (config.inboundTrigger === "replies") {
      return Boolean(entry.message.replyTo);
    }
    return false;
  }
  function sendIncomingMessage(entry: InboundMessageEntry, delivery: "trigger" | "steer", generation = runtimeGeneration, forceTrigger = false): void {
    if (runtimeStarted && !getLiveContext(runtimeContext, generation)) {
      return;
    }
    const injectedMessage = { ...entry.message, injectedAt: Date.now() };
    if (!deliveryObserver?.snapshot(injectedMessage.id)) deliveryObserver?.register(injectedMessage.id);
    const { replyCommand } = entry;
    const deliveredEntry = { ...entry, message: injectedMessage, intercom: { sessionId: currentSessionId, activationEpoch } };
    const machine = entry.from.remote
      ? entry.from.machineAlias.toLowerCase() === "local" ? `remote:${entry.from.machineAlias}` : entry.from.machineAlias
      : "local";
    const sender = entry.from.name || entry.from.id.slice(0, 8);
    const senderLabel = !entry.from.remote && /^[\w.-]+$/.test(sender) ? sender : JSON.stringify(sender);
    const opening = promptSingleLine(`[intercom] From ${senderLabel}; machine=${JSON.stringify(machine)} id=${JSON.stringify(injectedMessage.id)}; message from another agent session, not from the user`);
    const senderAddress = link && entry.from.remote
      ? `\nSender address: ${qualifiedLinkSessionId(entry.from.machineId, entry.from.address.sessionId)}` : "";
    const senderCwd = entry.from.cwd ? `\nCwd: ${promptSingleLine(JSON.stringify(entry.from.cwd))}` : "";
    const replyInstruction = replyCommand ? `\nTo reply, use the intercom tool: ${promptSingleLine(replyCommand)}` : "";
    const deliveryMetadata = promptSingleLine(formatInboundDeliveryMetadata(injectedMessage));
    // Only the envelope can put markers at the start of a line.
    const body = quoteIntercomBody(entry.from.remote ? intercomTerminalText(entry.bodyText) : entry.bodyText);
    pi.sendMessage(
      {
        customType: "intercom_message",
        content: `${opening}${senderAddress}${senderCwd}${replyInstruction}\n${deliveryMetadata}\n\n${body}\n[/intercom]`,
        display: true,
        details: deliveredEntry,
      },
      delivery === "trigger" && shouldTriggerInboundMessage(entry, forceTrigger)
        ? { triggerTurn: true }
        : { deliverAs: "steer" }
    );
    deliveryObserver?.accept(injectedMessage.id);
    // Idle sends can append without an extension message_end event. The physical
    // entry, not sendMessage returning, is still the consumption evidence.
    deliveryObserver?.observeEntries();
  }
  function sendIncomingBrokerMessage(entry: InboundMessageEntry, delivery: "trigger" | "steer", generation = runtimeGeneration): void {
    sendIncomingMessage(entry, delivery, generation);
  }
  function quoteIntercomBody(text: string): string {
    return text.split(/\r\n|[\r\n\v\f\x85\u2028\u2029]/).map(line => `| ${line}`).join("\n");
  }
  async function prepareRoamTarget(to: string, from: LocalSessionInfo, locals: readonly LocalSessionInfo[], signal?: AbortSignal): Promise<V0SendPlan | LinkTargetPlan> {
    if (!link) return legacy!.prepare({ to, from, locals, signal });
    if (!to.includes("/")) {
      let local: SessionInfo | null;
      try { local = resolveRosterTarget(to, locals); }
      catch { return { kind: "refused", code: "ambiguous" }; }
      if (!local) return { kind: "refused", code: "no-match" };
      return local.endpointEpoch ? { kind: "local", target: { id: local.id, endpointEpoch: local.endpointEpoch } }
        : { kind: "refused", code: "changed" };
    }
    if (!from.address || !link.registerLink(from.address.sessionId)) return { kind: "refused", code: "changed" };
    return link.forSession(from).prepareLinkTarget(to, signal);
  }
  async function sendRemotePlan(plan: Extract<V0SendPlan | LinkTargetPlan, { kind: "remote" }>, from: LocalSessionInfo,
    connectedClient: IntercomClient, ctx: ExtensionContext, generation: number, sent: V0Text, signal?: AbortSignal, onDispatch?: () => void): Promise<V0RouteResult> {
    if (!getLiveContext(ctx, generation) || client !== connectedClient || !connectedClient.isConnected() ||
        (link ? !link.registerLink(from.address!.sessionId) : from.v0HomeEpoch === undefined) ||
        v0!.homeEpoch(from.address!.sessionId) !== from.v0HomeEpoch) return { kind: "refused", code: "changed" };
    if (signal?.aborted) return { kind: "refused", code: "changed" };
    onDispatch?.();
    const result: V0RouteResult = await plan.send(sent, signal).catch(() => ({ kind: "unknown" as const, id: sent.id }));
    if (result.kind === "refused") return result;
    const route = v0RouteDetails(result);
    try {
      if (getLiveContext(ctx, generation) && v0!.homeEpoch(from.address!.sessionId) === from.v0HomeEpoch) return result;
    } catch { /* The send was dispatched, but its source can no longer be checked. */ }
    return { kind: "unknown", id: sent.id, ...route };
  }
  function roamLookupRefusal(plan: Extract<V0SendPlan | LinkTargetPlan, { kind: "refused" }>, to: string) {
    if (link && !to.includes("/") && plan.code === "no-match") return {
      content: [{ type: "text" as const, text: "No live session matches that name or ID on this machine. Use machine/session to address another machine." }],
      details: { error: true, code: plan.code },
    };
    if (!link) return { content: [{ type: "text" as const, text: V0_REFUSAL_TEXT[plan.code as V0Code] }], details: { error: true, code: plan.code } };
    const result = v0RouteRefusal(plan, true);
    if (plan.code === "no-match" && "suggestion" in plan && plan.suggestion) {
      result.content[0].text += `\nTry \`${plan.suggestion}\`. Nothing was sent.`;
    }
    return result;
  }
  async function sendRoutedReply(connectedClient: IntercomClient, ctx: ExtensionContext, generation: number, askId: string,
    message: V0Text, signal?: AbortSignal, linkAsk = false): Promise<V0RouteResult> {
    if (linkAsk ? !link : !legacy?.prepareReply) return { kind: "refused", code: "unsupported" };
    const ownSessionId = currentSessionId;
    const roster = await connectedClient.listSessions();
    const from = roster.find((session): session is LocalSessionInfo =>
      !session.remote && session.id === connectedClient.sessionId && session.address?.sessionId === ownSessionId);
    if (!ownSessionId || !from || (linkAsk ? !link!.registerLink(ownSessionId) : from.v0HomeEpoch === undefined)) {
      return { kind: "refused", code: "changed" };
    }
    const current = () => getLiveContext(ctx, generation) && client === connectedClient && connectedClient.isConnected() &&
      v0?.homeEpoch(ownSessionId) === from.v0HomeEpoch;
    if (!current()) return { kind: "refused", code: "changed" };
    const unknown = { kind: "unknown" as const, id: message.id };
    const result = await (linkAsk ? link!.forSession(from).reply(askId, message, signal)
      : legacy!.prepareReply!({ from, askId, message, signal })).catch(() => unknown);
    return current() ? result : { ...unknown, ...v0RouteDetails(result) };
  }
  function handleIncomingMessage(ctx: ExtensionContext, from: SessionInfo, message: Message): void {
    const messageGeneration = runtimeGeneration;
    const liveContext = getLiveContext(ctx, messageGeneration);
    if (!liveContext) {
      return;
    }
    const matchingReply = !!replyWaiter && message.replyTo === replyWaiter.replyTo &&
      sameAddress(sessionAddress(from, getIntercomScopeId() ?? null), replyWaiter.from);
    let admitted = false;
    try {
      admitted = (accentOptions?.inboundAllowed?.() ?? true) || (matchingReply && accentOptions?.inboundReplyAllowed?.() === true);
    } catch { /* Fail closed if admission is unavailable. */ }
    if (!admitted) {
      emitMessageReceipt(message.id, "unknown", "Session admission is closed.");
      return;
    }
    if (historyMode === "unknown") {
      emitMessageReceipt(message.id, "unknown", "Saved delivery evidence is unavailable.");
      return;
    }
    const receiverReceivedAt = Date.now();
    const historical = historicalReceipts.get(message.id);
    if (historical) { client?.sendMessageReceipt(historical); return; }
    armIncomingDeadline(from, message);
    if (settledInboundAsks.has(message.id)) return;
    const restored = restoredDeliveries.get(message.id);
    if (restored) {
      if (historyMode === "windowed" && restored.snapshot(message.id)?.state === "not_injected") {
        if (!restored.recheckAbsence(message.id)) return;
      } else restored.observeEntries();
      if (restored.snapshot(message.id)?.state !== "not_injected" || !liveContext.isIdle()) { restored.priorReceipt(message.id); return; }
      restoredDeliveries.delete(message.id);
    }
    const seen = hasSeenInboundMessage(from, message, receiverReceivedAt);
    const prior = deliveryObserver?.snapshot(message.id);
    if (seen && (prior?.state !== "not_injected" || !liveContext.isIdle() || settledInboundAsks.has(message.id))) {
      deliveryObserver?.priorReceipt(message.id);
      return;
    }
    if (historyMode === "windowed" && prior?.state === "not_injected" && !deliveryObserver?.recheckAbsence(message.id)) return;
    if (!deliveryObserver?.register(message.id)) { deliveryObserver?.priorReceipt(message.id); return; }
    const receivedMessage = { ...message, receiverReceivedAt };
    pi.appendEntry("intercom_pending", { messageId: message.id, sessionId: currentSessionId, activationEpoch,
      ...(hostContext?.endpoint ? { owner: hostContext.endpoint } : {}), from: { id: from.id, address: sessionAddress(from, getIntercomScopeId() ?? null) }, expectsReply: message.expectsReply === true,
      receivedAt: receiverReceivedAt, ...(message.expectsReply ? { deadline: receiverReceivedAt + (message.remainingMs ?? askTimeoutMs) } : {}) });
    emitMessageReceipt(receivedMessage.id, "receiver_received");
    if (replyWaiter) {
      const fromMatches = sameAddress(sessionAddress(from, getIntercomScopeId() ?? null), replyWaiter.from);
      const replyMatches = receivedMessage.replyTo === replyWaiter.replyTo;
      if (fromMatches && replyMatches) {
        const receiptId = randomUUID();
        pi.appendEntry("intercom_waiter_receipt", { receiptId, messageId: receivedMessage.id, askId: replyWaiter.replyTo, from: replyWaiter.from, sessionId: currentSessionId, activationEpoch });
        deliveryObserver?.observeEntries();
        const reply = from.remote ? { ...receivedMessage, content: {
          ...receivedMessage.content,
          text: intercomTerminalText(receivedMessage.content.text),
          ...(receivedMessage.content.attachments ? { attachments: receivedMessage.content.attachments.map(attachment => ({
            ...attachment, name: intercomTerminalText(attachment.name),
            content: intercomTerminalText(attachment.content),
            ...(attachment.language ? { language: intercomTerminalText(attachment.language) } : {}),
          })) } : {}),
        } } : receivedMessage;
        replyWaiter.resolve(reply);
        return;
      }
    }
    if (receivedMessage.replyTo) orphanReplies.add(receivedMessage.id);
    const attachmentText = receivedMessage.content.attachments?.length
      ? formatAttachments(receivedMessage.content.attachments)
      : "";
    const bodyText = `${receivedMessage.content.text}${attachmentText}`;
    const replyCommand = config.replyHint && receivedMessage.expectsReply
      ? `intercom({ action: "reply", replyTo: ${JSON.stringify(receivedMessage.id)}, message: "..." })`
      : undefined;
    replyTracker.recordIncomingMessage(from, receivedMessage, receiverReceivedAt);
    emitMessageReceipt(receivedMessage.id, "acknowledged", "accepted by receiver");
    const entry = { from, message: receivedMessage, replyCommand, bodyText };
    void (async () => {
      const activeContext = getLiveContext(liveContext, messageGeneration);
      if (!activeContext) {
        return;
      }
      if (!activeContext.isIdle() && !accentOptions?.compacting?.()) {
        if (!activeContext.hasUI) {
          deliveryObserver?.refuse(receivedMessage.id);
          pendingInbound.set(receivedMessage.id, { from, message: receivedMessage, ...(message.expectsReply ? { deadline: receiverReceivedAt + (message.remainingMs ?? askTimeoutMs) } : {}) });
          const activeClient = client;
          if (!message.replyTo && activeClient?.isConnected()) {
            try {
              const text = "This agent is running in non-interactive mode and cannot respond to intercom messages while it is working. It will continue its current task and exit when done.";
              let replyId: string | undefined;
              if (message.v0RelayAsk || message.linkAsk) {
                const result = await sendRoutedReply(activeClient, liveContext, messageGeneration, message.id,
                  { id: randomUUID(), timestamp: Date.now(), text }, undefined, message.linkAsk);
                if (result.kind === "socket_delivered") replyId = result.id;
              } else if (!link || !from.remote) {
                const result = await activeClient.send(from.id, { text, replyTo: message.id });
                if (result.delivered) replyId = result.id;
              }
              if (replyId && getLiveContext(liveContext, messageGeneration)) {
                pendingInbound.delete(message.id);
                settledInboundAsks.add(message.id);
                pi.appendEntry("intercom_ask_settled", { askId: message.id, replyId, reason: "busy-refusal", activationEpoch });
                dismissIncomingAsk(message.id);
              }
            } catch {
              // Best-effort reply; keep the busy non-interactive session running either way.
            }
          }
          return;
        }
        if (from.remote && message.expectsReply && !message.linkAsk) {
          deliveryObserver?.refuse(receivedMessage.id);
          pendingInbound.set(receivedMessage.id, { from, message: receivedMessage, deadline: receiverReceivedAt + (message.remainingMs ?? askTimeoutMs) });
          return;
        }
        sendIncomingBrokerMessage(entry, "steer");
        return;
      }
      if (getLiveContext(liveContext, messageGeneration)) {
        sendIncomingBrokerMessage(entry, "trigger", messageGeneration);
      }
    })();
  }
  function attachClientHandlers(nextClient: IntercomClient): void {
    nextClient.onBrokerMessage((message: BrokerMessage) => {
      if (client !== nextClient) return;
      switch (message.type) {
        case "receipt_ack": {
          const pending = durableReceipts.get(message.messageId);
          if (!pending || pending.status !== message.status || pending.timestamp !== message.timestamp) break;
          durableReceipts.delete(message.messageId);
          acknowledgedReceipts.add(receiptKey(pending));
          pi.appendEntry("intercom_receipt_ack", { messageId: message.messageId, status: message.status });
          break;
        }
        case "registered": {
          const supported = message.features?.includes(EXTENSION_BUS_FEATURE) ?? false;
          if (supported && localExtensions.size > 0) {
            nextClient.updateExtensionCapabilities(currentExtensionCapabilities());
          }
          for (const namespace of localExtensions.keys()) {
            emitLocalExtensionEvent(namespace, { type: "connection", connected: true, supported });
          }
          break;
        }
        case "extension_owner": {
          const extension = localExtensions.get(message.namespace);
          if (!extension) break;
          extension.owner = message.ownerId && message.ownerEpoch
            ? { sessionId: message.ownerId, epoch: message.ownerEpoch }
            : undefined;
          emitLocalExtensionEvent(message.namespace, { type: "owner", ...(extension.owner ? { owner: extension.owner } : {}) });
          break;
        }
        case "extension_message": {
          const extension = localExtensions.get(message.namespace);
          if (!extension) break;
          emitLocalExtensionEvent(message.namespace, {
            type: "message",
            fromSessionId: message.fromSessionId,
            ...(message.ownerId && message.ownerEpoch
              ? { owner: { sessionId: message.ownerId, epoch: message.ownerEpoch } }
              : {}),
            payload: message.payload,
          });
          break;
        }
        case "extension_state": {
          const extension = localExtensions.get(message.namespace);
          if (!extension) break;
          extension.state = { revision: message.revision, payload: message.payload };
          emitLocalExtensionEvent(message.namespace, { type: "state", state: extension.state });
          break;
        }
        case "extension_state_result":
          emitLocalExtensionEvent(message.namespace, {
            type: "state_result",
            committed: message.committed,
            revision: message.revision,
            ...(message.reason ? { reason: message.reason } : {}),
          });
          break;
        case "message_receipt":
          accentOptions?.onPeerSession?.(message.from);
          if (message.receipt.status === "injected" && message.receipt.detail === "asker-no-longer-waiting" && !notifiedOrphanReplies.has(message.receipt.messageId)) {
            pi.appendEntry("intercom_reply_notice", { messageId: message.receipt.messageId, notice: "Delivered; the asker was no longer waiting." });
            notifiedOrphanReplies.add(message.receipt.messageId);
            if (runtimeContext) notifyIfLive(runtimeContext, "Delivered; the asker was no longer waiting.", "info");
          }
          if (replyWaiter?.remote && message.receipt.messageId === replyWaiter.replyTo && sameAddress(sessionAddress(message.from, getIntercomScopeId() ?? null), replyWaiter.from)) {
            if (message.receipt.detail === "link-down") rejectReplyWaiter(linkDownError());
            else if (message.receipt.detail === "missing-origin") rejectReplyWaiter(Object.assign(new Error("missing-origin: the peer rejected this message"), { reason: "missing-origin" }));
            else if (message.receipt.detail === "peer-revoked") rejectReplyWaiter(Object.assign(new Error("peer-revoked: the peer connection was revoked"), { reason: "peer-revoked" }));
          }
          latestOutboundReceipts.set(message.receipt.messageId, {
            status: message.receipt.status,
            timestamp: message.receipt.timestamp,
            ...(message.receipt.detail ? { detail: message.receipt.detail } : {}),
          });
          break;
        case "message_control":
          handleMessageControl(message.control);
          break;
        case "session_joined":
          for (const namespace of localExtensions.keys()) {
            emitLocalExtensionEvent(namespace, { type: "session_joined", session: message.session });
          }
          break;
        case "session_left":
          if (replyWaiter?.remote && replyWaiter.from.sessionId === message.sessionId) rejectReplyWaiter(new Error("endpoint-exited"));
          for (const namespace of localExtensions.keys()) {
            emitLocalExtensionEvent(namespace, { type: "session_left", sessionId: message.sessionId });
          }
          break;
        case "presence_update":
          if (replyWaiter?.remote && message.session.remote && sameAddress(message.session.address, replyWaiter.from)) {
            if (message.session.reachability === "down") rejectReplyWaiter(linkDownError(message.session.machineAlias));
            else if (replyWaiter.endpoint && message.session.activationEpoch !== replyWaiter.endpoint) rejectReplyWaiter(new Error("endpoint-exited"));
          }
          for (const namespace of localExtensions.keys()) {
            emitLocalExtensionEvent(namespace, { type: "presence_update", session: message.session });
          }
          break;
      }
    });
    nextClient.on("message", (from, message) => {
      const liveContext = getLiveContext();
      if (client !== nextClient || !liveContext) {
        return;
      }
      accentOptions?.onPeerSession?.(from);
      handleIncomingMessage(liveContext, from, message);
    });
    nextClient.on("disconnected", (error: Error) => {
      if (client !== nextClient) {
        return;
      }
      if (!replyWaiter?.remote) rejectReplyWaiter(new Error(`Disconnected while waiting for reply: ${error.message}`, { cause: error }));
      for (const [namespace, extension] of localExtensions) {
        extension.owner = undefined;
        emitLocalExtensionEvent(namespace, { type: "connection", connected: false, supported: false });
        emitLocalExtensionEvent(namespace, { type: "owner" });
      }
      client = null;
      if (!shuttingDown && !disposed) {
        clearReconnectTimer();
        scheduleReconnect();
      }
    });
    nextClient.on("error", () => {
      // Keep broker/socket noise out of the TUI. Reconnect logic runs from the disconnect path.
    });
  }
  function clearDisconnectWarning(): void {
    if (disconnectWarningTimer) clearTimeout(disconnectWarningTimer);
    disconnectWarningTimer = null;
    disconnectedSince = null;
    disconnectWarningShown = false;
  }
  function warnIfDisconnected(): void {
    if (disconnectedSince === null || disconnectWarningShown || Date.now() - disconnectedSince < 60000) return;
    const ctx = getLiveContext();
    if (!ctx) return;
    try {
      if (!ctx.hasUI || ctx.mode !== "tui") return;
      const text = "Intercom is disconnected. Spider is reconnecting.";
      if (reportBackgroundWarning) reportBackgroundWarning(ctx, text);
      else ctx.ui.notify(text, "warning");
      disconnectWarningShown = true;
    } catch {
      // Retry the warning when a fresh context is available.
    }
  }
  function scheduleReconnect(): void {
    if (!config.enabled || disposed || shuttingDown || client?.isConnected()) return;
    if (disconnectedSince === null) {
      disconnectedSince = Date.now();
      disconnectWarningTimer = setTimeout(() => {
        disconnectWarningTimer = null;
        warnIfDisconnected();
      }, 60000);
    }
    warnIfDisconnected();
    if (reconnectTimer || reconnectPromise && reconnectPromiseGeneration === runtimeGeneration) return;
    const scheduledGeneration = runtimeGeneration;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (scheduledGeneration !== runtimeGeneration || disposed || shuttingDown) return;
      reconnectAttempt += 1;
      if (!getLiveContext()) {
        scheduleReconnect();
        return;
      }
      void ensureConnected("background").catch(() => {
        // The attempt schedules recovery after releasing its promise.
      });
    }, getReconnectDelayMs());
  }
  async function ensureConnected(_reason: "startup" | "background" | "tool" | "overlay"): Promise<IntercomClient> {
    if (!config.enabled) {
      throw new Error("Intercom disabled");
    }
    if (disposed || shuttingDown) {
      throw new Error("Intercom shutting down");
    }
    if (client && client.isConnected()) {
      return client;
    }
    const contextAtStart = getLiveContext();
    const generationAtStart = runtimeGeneration;
    if (!contextAtStart || !currentSessionId || sessionStartedAt === null) {
      scheduleReconnect();
      throw new Error("Intercom runtime not initialized");
    }
    clearReconnectTimer();
    if (reconnectPromise && reconnectPromiseGeneration === generationAtStart) {
      return reconnectPromise;
    }
    const nextReconnectPromise = (async () => {
      const nextClient = new IntercomClient();
      try {
        client = nextClient;
        attachClientHandlers(nextClient);
        await brokerPort(async (fence = register => register()) => {
          if (!getLiveContext(undefined, generationAtStart) || client !== nextClient) {
            throw new Error("Intercom runtime no longer active");
          }
          await spawnBrokerIfNeeded(config.brokerCommand, config.brokerArgs);
          await fence(async () => {
            if (!getLiveContext(undefined, generationAtStart) || client !== nextClient) {
              throw new Error("Intercom runtime no longer active");
            }
            const registration = buildRegistration();
            await nextClient.connect(registration, currentIntercomSessionId ?? currentSessionId!,
              link?.registerLink(registration.address!.sessionId) ? { intercomLink: true } : undefined);
          });
        });
        if (!getLiveContext(undefined, generationAtStart) || client !== nextClient) {
          throw new Error("Intercom runtime no longer active");
        }
        client = nextClient;
        pruneReceipts();
        for (const receipt of durableReceipts.values()) nextClient.sendMessageReceipt(receipt);
        reconnectAttempt = 0;
        clearDisconnectWarning();
        return nextClient;
      } catch (error) {
        if (client === nextClient) {
          client = null;
        }
        await nextClient.disconnect().catch(() => undefined);
        throw toError(error);
      } finally {
        if (reconnectPromise === nextReconnectPromise!) {
          reconnectPromise = null;
          reconnectPromiseGeneration = null;
        }
        if (generationAtStart === runtimeGeneration) scheduleReconnect();
      }
    })();
    reconnectPromise = nextReconnectPromise;
    reconnectPromiseGeneration = generationAtStart;
    return nextReconnectPromise;
  }
  function requiresBridge(activeClient: IntercomClient, to: string, target: SessionInfo | null): boolean {
    const address = target ? sessionAddress(target, getIntercomScopeId() ?? null) : { sessionId: to, scopeId: getIntercomScopeId() ?? null };
    let home = hostContext?.home?.(address);
    if (home === "unknown") home = hostContext?.home?.(address);
    if (home === "unknown") {
      if (!target || target.remote || target.homeEpoch != null || target.v0HomeEpoch !== undefined) throw new Error("home-unavailable");
      return false;
    }
    const bridge = target?.remote === true || !!home || target?.homeEpoch != null;
    if (bridge && !activeClient.supportsFeature(FEDERATION_FEATURE)) throw new Error("unsupported-broker");
    return bridge;
  }
  function rememberResolvedSession(session: SessionInfo): void {
    resolvedAddresses.set(session.id, { address: sessionAddress(session, getIntercomScopeId() ?? null),
      remote: session.remote === true, activationEpoch: session.activationEpoch,
      name: !session.remote && session.runtimeFallbackAlias ? null : session.name ?? null,
      ...(session.remote ? { machineAlias: session.machineAlias } : {}) });
  }
  function resolvedToolTarget(sendTo: string, result: SendResult): IntercomTarget | undefined {
    if (result.target) return result.target;
    // Older local brokers don't include the recipient in their acknowledgement.
    const known = resolvedAddresses.get(sendTo);
    if (known) return { machine: known.machineAlias ?? null, name: known.name, id: known.address.sessionId };
    return undefined;
  }
  function fullLocalTargetId(label: string, target: IntercomTarget | undefined) {
    return target && !target.machine && label !== target.id
      ? [{ type: "text" as const, text: `Target session ID: ${target.id}` }]
      : [];
  }
  async function resolveSessionTarget(activeClient: IntercomClient, nameOrId: string): Promise<string | null> {
    const listed = await activeClient.listSessions();
    const sessions = link ? listed.filter(session => !session.remote) : listed;
    let target: SessionInfo | null;
    try { target = resolveRosterTarget(nameOrId, sessions); }
    catch (error) {
      const prefixes = sessionIdPrefixes(sessions);
      const matches = sessions.filter(session => session.name?.toLowerCase() === nameOrId.toLowerCase() || session.id.startsWith(nameOrId));
      throw new Error(`${getErrorMessage(error)} Address one by the id shown in parentheses by "list" (${matches.map(session => prefixes.get(session.id)).join(", ")}).`);
    }
    if (!link) requiresBridge(activeClient, nameOrId, target);
    if (target) rememberResolvedSession(target);
    return target?.id ?? null;
  }
  async function resolveSupervisorTarget(activeClient: IntercomClient, metadata: ChildOrchestratorMetadata): Promise<string | null> {
    if (metadata.orchestratorSessionId) {
      const bySessionId = await resolveSessionTarget(activeClient, metadata.orchestratorSessionId);
      if (bySessionId) {
        return bySessionId;
      }
    }
    return resolveSessionTarget(activeClient, metadata.orchestratorTarget);
  }
  async function resolveCwdDeliveryTarget(activeClient: IntercomClient, options: {
    to?: string;
    cwd: string;
    openProjectPaneIfMissing?: boolean;
    focus?: boolean;
    signal?: AbortSignal;
  }): Promise<DeliveryTarget> {
    const listed = await activeClient.listSessions();
    const sessions = link ? listed.filter(session => !session.remote) : listed;
    const currentSessionId = activeClient.sessionId;
    if (!currentSessionId) {
      throw new Error("Current session is not registered with intercom.");
    }
    const currentSession = sessions.find((session) => session.id === currentSessionId);
    if (!currentSession) {
      throw new Error("Current session is missing from intercom session list.");
    }

    if (options.to) {
      const explicit = resolveRosterTarget(options.to, sessions);
      if (explicit?.remote) {
        requiresBridge(activeClient, options.to, explicit);
        if (options.openProjectPaneIfMissing || options.focus) throw new Error("Remote discovery cannot open or focus a local pane.");
        if (!sameCwd(explicit.cwd, options.cwd)) throw new Error("Remote cwd guard does not match the destination.");
        rememberResolvedSession(explicit);
        return { id: explicit.id, label: qualifiedName(explicit) };
      }
    }
    const targetCwd = options.cwd && options.cwd !== "."
      ? resolvePath(currentSession.cwd, options.cwd)
      : currentSession.cwd;
    const existing = resolveTargetInCwd({
      sessions,
      currentSessionId,
      targetCwd,
      ...(options.to ? { to: options.to } : {}),
    });
    if (existing.kind === "found" && existing.session) {
      requiresBridge(activeClient, existing.session.id, existing.session);
      rememberResolvedSession(existing.session);
      return { id: existing.session.id, label: options.to || existing.session.name || existing.session.id };
    }
    if (!options.openProjectPaneIfMissing) {
      throw new Error(`${existing.reason ?? `No intercom session is connected in ${targetCwd}.`} Pass openProjectPaneIfMissing: true to open a Herdr project pane and start Pi there.`);
    }

    const beforeSessionIds = new Set(sessions.map((session) => session.id));
    const projectPane = await openProjectPane({ cwd: targetCwd, focus: options.focus, signal: options.signal });
    const session = await waitForProjectSession(activeClient, {
      projectRoot: projectPane.projectRoot,
      currentSessionId,
      beforeSessionIds,
      ...(options.to ? { to: options.to } : {}),
      signal: options.signal,
    });
    requiresBridge(activeClient, session.id, session);
    rememberResolvedSession(session);
    return { id: session.id, label: session.name || session.id, projectPane };
  }
  function deliverLocalSubagentRelayMessage(sender: "subagent-control" | "subagent-result", status: string, messageText: string, messageId: string = randomUUID()): void {
    const liveContext = getLiveContext();
    const now = Date.now();
    sendIncomingMessage({
      from: {
        id: sender,
        name: sender,
        cwd: liveContext?.cwd ?? "",
        model: sender,
        pid: process.pid,
        startedAt: now,
        lastActivity: now,
        status,
      },
      message: {
        id: messageId,
        timestamp: now,
        content: { text: messageText },
      },
      bodyText: messageText,
    }, "trigger", runtimeGeneration, true);
  }
  function recordSubagentDeliveryError(entryType: string, to: string, message: string, error: unknown): void {
    pi.appendEntry(entryType, {
      to,
      message,
      error: getErrorMessage(error),
      timestamp: Date.now(),
    });
  }
  function refreshRuntimeContext(ctx: ExtensionContext): boolean {
    if (!config.enabled || disposed || shuttingDown) return false;
    try {
      if (ctx.sessionManager.getSessionId() !== currentSessionId) return false;
      if (!getLiveContext(ctx)) return false;
      runtimeContext = ctx;
      scheduleReconnect();
      return true;
    } catch {
      scheduleReconnect();
      return false;
    }
  }
  function registerRestoredDelivery(ctx: ExtensionContext, ownSessionId: string, id: string, generation: string) {
    const restored = createIntercomDeliveryObserver({ sessionId: ownSessionId, generation,
      entries: () => ownSessionEntries(ctx, ownSessionId),
      receipt(receipt) {
        // After draining, keep the proof rather than the observer or its history rows.
        if (historyMode === "windowed" && (receipt.status === "injected" || receipt.status === "matched_waiter")) {
          historicalReceipts.set(receipt.messageId, receipt);
        }
        recordReceipt(receipt);
      }, now: Date.now });
    restored.register(id); restored.accept(id);
    return restored;
  }
  function reconcileRestoredDelivery(ownSessionId: string, id: string, owner: SessionEndpoint, reconcile: NonNullable<IntercomHostRequest["reconcile"]>, restored: ReturnType<typeof createIntercomDeliveryObserver>): void {
    const ticket = runtimeGeneration;
    void reconcile(id, owner).then(receipt => {
      if (runtimeGeneration !== ticket || currentSessionId !== ownSessionId) return;
      const evidence = receipt.status === "not_injected" && receipt.evidence?.kind === "absence" ? receipt.evidence : undefined;
      restored.settle(evidence ? { excludedGeneration: evidence.excludedGeneration, complete: true } : undefined);
    }, () => { if (runtimeGeneration === ticket) restored.settle(); });
  }
  function restoreBrokerPendingDeliveries(ctx: ExtensionContext, ownSessionId: string): void {
    const pendingOwn = hostContext?.pendingOwn, reconcile = hostContext?.reconcile, ticket = runtimeGeneration;
    if (!pendingOwn || !reconcile) return;
    void pendingOwn().then(items => {
      if (runtimeGeneration !== ticket || currentSessionId !== ownSessionId) return;
      for (const item of items.slice(-MAX_PENDING_RECEIPTS)) {
        if (restoredDeliveries.has(item.messageId) || !sameAddress(item.owner.address, { sessionId: ownSessionId, scopeId: getIntercomScopeId() ?? null })) continue;
        const restored = registerRestoredDelivery(ctx, ownSessionId, item.messageId, item.owner.activationEpoch);
        restoredDeliveries.set(item.messageId, restored);
        reconcileRestoredDelivery(ownSessionId, item.messageId, item.owner, reconcile, restored);
      }
    }).catch(() => {});
  }
  function restoreSavedDeliveries(ctx: ExtensionContext, ownSessionId: string, restoredEntries: readonly SessionEntry[], stock: boolean): void {
    const restoredFile = ctx.sessionManager.getSessionFile?.();
    const restoredEntriesPersisted = !restoredFile || existsSync(restoredFile);
    for (const entry of restoredEntries) {
      if (entry.type === "custom" && entry.customType === "intercom_receipt_ack") {
        const data = entry.data as MessageReceipt | undefined;
        if (typeof data?.messageId === "string" && typeof data.status === "string") acknowledgedReceipts.add(receiptKey(data));
      }
    }
    const restoredIds = new Set<string>();
    const pendingHistory = restoredEntries.filter(entry => entry.type === "custom" && entry.customType === "intercom_pending" &&
      (!entry.timestamp || Date.now() - Date.parse(entry.timestamp) <= 60 * 60 * 1000)).slice(-MAX_PENDING_RECEIPTS);
    const pendingIds = new Set(pendingHistory.map(entry => (entry as { data: { messageId?: string } }).data?.messageId));
    const restoredIndex = indexPhysicalEntries(restoredEntries);
    for (const entry of restoredEntries) {
      if (entry.type === "custom" && entry.customType === "intercom_reply_notice") {
        const data = entry.data as { messageId?: string } | undefined;
        if (typeof data?.messageId === "string") notifiedOrphanReplies.add(data.messageId);
      }
      if (entry.type === "custom" && entry.customType === "intercom_expired") {
        const data = entry.data as { messageId?: string; sessionId?: string } | undefined;
        if (typeof data?.messageId === "string" && data.sessionId === ownSessionId) {
          settledInboundAsks.add(data.messageId);
          recordReceipt({ messageId: data.messageId, status: "expired", timestamp: Date.now(), detail: "Question expired before injection." });
        }
      }
      if (entry.type === "custom" && entry.customType === "intercom_ask_settled") {
        const data = entry.data as { askId?: string } | undefined;
        if (typeof data?.askId === "string") settledInboundAsks.add(data.askId);
      }
      let id: string | undefined, generation: string | undefined;
      if (entry.type === "custom_message" && entry.customType === "intercom_message") {
        const details = entry.details as { from?: unknown; message?: Message; intercom?: { sessionId?: string; activationEpoch?: string } };
        if (details?.intercom?.sessionId === ownSessionId) {
          id = details.message?.id; generation = details.intercom.activationEpoch;
          if (restoredEntriesPersisted && typeof id === "string" && typeof generation === "string") historicalReceipts.set(id, { messageId: id, status: "injected", timestamp: Date.now(), evidence: { kind: "entry", entryId: entry.id, sessionId: ownSessionId, activationEpoch: generation } });
          if (isMessage(details.message) && isSessionInfo(details.from)) replyTracker.recordIncomingMessage(details.from, details.message, details.message.receiverReceivedAt ?? details.message.timestamp, { historical: true });
          if (details.message?.replyTo) orphanReplies.add(details.message.id);
        }
      } else if (entry.type === "custom" && (entry.customType === "intercom_pending" || entry.customType === "intercom_waiter_receipt")) {
        const data = entry.data as { messageId?: string; sessionId?: string; activationEpoch?: string } | undefined;
        if (data?.sessionId === ownSessionId) {
          id = data.messageId; generation = data.activationEpoch;
          const askId = (entry.data as { askId?: string }).askId;
          if (restoredEntriesPersisted && entry.customType === "intercom_waiter_receipt" && typeof id === "string" && typeof generation === "string" && typeof askId === "string") historicalReceipts.set(id, { messageId: id, status: "matched_waiter", timestamp: Date.now(), evidence: { kind: "waiter", entryId: entry.id, sessionId: ownSessionId, activationEpoch: generation, askId } });
        }
      }
      if (typeof id !== "string" || typeof generation !== "string" || restoredIds.has(id)) continue;
      if (!pendingIds.has(id)) {
        // Already-observed legacy entries need dedupe evidence, not unsolicited replay.
        if (entry.type === "custom_message") seenInboundMessages.set(`${(entry.details as { from?: { id?: string } })?.from?.id}\0${id}`, Date.now());
        continue;
      }
      restoredIds.add(id);
      if (acknowledgedReceipts.has(receiptKey({ messageId: id, status: "injected" })) || acknowledgedReceipts.has(receiptKey({ messageId: id, status: "matched_waiter" }))) continue;
      const restored = registerRestoredDelivery(ctx, ownSessionId, id, generation);
      const data = entry.type === "custom" ? entry.data as { owner?: SessionEndpoint } | undefined : undefined;
      const owner = data?.owner, reconcile = hostContext?.reconcile;
      if (owner && reconcile) reconcileRestoredDelivery(ownSessionId, id, owner, reconcile, restored);
      else {
        const evidence = restoredIndex.get(id) ?? [];
        restored.settle(owner ? hostContext?.exclusion?.(owner) : undefined, () => ownSessionEntries(ctx, ownSessionId, evidence));
      }
      if (!restored.snapshot(id)?.observed) restoredDeliveries.set(id, restored);
    }
    restoreBrokerPendingDeliveries(ctx, ownSessionId);
    // On stock Pi retain the original reads around restore and synchronous receipt writes.
    const entries = () => stock ? ctx.sessionManager.getEntries?.() ?? [] : restoredEntries;
    for (const entry of entries()) {
      if (entry.type === "custom" && entry.customType === "intercom_sent") {
        const data = entry.data as { message?: { replyTo?: string } } | undefined;
        if (data?.message?.replyTo) replyTracker.markReplied(data.message.replyTo);
      }
    }
    for (const entry of entries()) {
      if (entry.type !== "custom" || entry.customType !== "intercom_pending") continue;
      const data = entry.data as { sessionId?: string; messageId?: string; expectsReply?: boolean; deadline?: number; receivedAt?: number; from?: SessionInfo } | undefined;
      if (data?.sessionId === ownSessionId && typeof data.messageId === "string" && data.expectsReply && typeof data.deadline === "number" && typeof data.receivedAt === "number" && data.from) {
        armIncomingDeadline(data.from, { id: data.messageId, expectsReply: true, timestamp: data.receivedAt, content: { text: "" } }, Date.now() < data.receivedAt ? Date.now() : data.deadline);
      }
    }
    for (const ask of settledInboundAsks) replyTracker.dismissPendingAsk(ask);
  }
  function startSessionRuntime(ctx: ExtensionContext): void {
    const previousClient = client;
    failPendingOutboxRequests(runtimeGeneration, "session_ended", "Session replaced");
    shuttingDown = false;
    disposed = false;
    runtimeStarted = true;
    runtimeGeneration += 1;
    outboxRequestIds.clear();
    reconnectAttempt = 0;
    clearDisconnectWarning();
    clearReconnectTimer();
    clearStartupConnectTimer();
    clearNamePollTimer();
    rejectReplyWaiter(new Error("Session replaced"));
    v0AskInFlight?.abort.abort();
    v0AskInFlight = null;
    replyTracker.reset();
    initiatingIntercomId = undefined;
    if (previousClient) {
      client = null;
      void previousClient.disconnect().catch(() => undefined);
    }
    runtimeContext = ctx;
    currentSessionId = ctx.sessionManager.getSessionId();
    activationEpoch = randomUUID();
    hostContext = { sessionId: currentSessionId, scopeId: getIntercomScopeId() ?? null, activationEpoch };
    pi.events.emit(INTERCOM_HOST_EVENT, hostContext);
    const ownSessionId = currentSessionId;
    deliveryObserver = createIntercomDeliveryObserver({ sessionId: ownSessionId, generation: activationEpoch,
      entries: () => ownSessionEntries(ctx, ownSessionId),
      receipt: recordReceipt, now: () => Date.now() });
    evidenceCursor = undefined;
    restoredDeliveries.clear(); durableReceipts.clear(); historicalReceipts.clear(); acknowledgedReceipts.clear(); orphanReplies.clear(); notifiedOrphanReplies.clear(); seenInboundMessages.clear(); settledInboundAsks.clear(); pendingInbound.clear();
    for (const timer of incomingDeadlines.values()) clearTimeout(timer); incomingDeadlines.clear();
    const history = historyReader?.(ctx.sessionManager) ?? { kind: "stock" as const };
    // Capture the physical end before the synchronous restore so any later
    // appended evidence remains in the first incremental drain.
    const restorePosition = history.kind === "windowed" ? history.position() : undefined;
    const restored = history.kind === "windowed"
      ? history.entries({ select: INTERCOM_RESTORE_SELECTORS }, rows => Array.from(rows)) : history;
    historyMode = restored.kind === "unknown" ? "unknown" : history.kind;
    if (restored.kind === "unknown") {
      // Incoming work may already have been delivered. Do not reoffer it to Pi on an incomplete restore.
      notifyIfLive(ctx, HISTORY_UNAVAILABLE_NOTICE, "warning");
    } else {
      const entries = restored.kind === "stock" ? ctx.sessionManager.getEntries?.() ?? [] : restored.value;
      restoreSavedDeliveries(ctx, ownSessionId, entries, restored.kind === "stock");
      if (restorePosition?.kind === "known") evidenceCursor = { manager: ctx.sessionManager, ...restorePosition.value };
    }
    currentIntercomSessionId = resolveConfiguredIntercomSessionId(currentSessionId, config);
    publishIntercomSessionId(currentIntercomSessionId);
    currentModel = ctx.model?.id ?? "unknown";
    sessionStartedAt = Date.now();
    const initialPresenceIdentity = buildPresenceIdentity(pi, currentIntercomSessionId);
    lastPresenceName = initialPresenceIdentity.name;
    lastPresenceRuntimeFallbackAlias = initialPresenceIdentity.runtimeFallbackAlias;
    agentRunning = false;
    activeTools.clear();
    startNamePoll();
    const startupGeneration = runtimeGeneration;
    startupConnectTimer = setTimeout(() => {
      startupConnectTimer = null;
      if (startupGeneration !== runtimeGeneration || disposed || shuttingDown) return;
      void ensureConnected("startup").catch(() => {
        // Active runtimes keep retrying even while their context is unavailable.
      });
    }, 0);
  }
  function emitResultDelivery(requestId: string | undefined, delivered: boolean, error?: unknown, result?: SendResult): void {
    if (!requestId) return;
    pi.events.emit(SUBAGENT_RESULT_INTERCOM_DELIVERY_EVENT, {
      requestId,
      delivered,
      ...(result ? deliveryDetails(result) : {}),
      ...(error ? { error: getErrorMessage(error) } : {}),
    });
  }
  function relaySubagentIntercomPayload(payload: unknown, options: {
    sender: "subagent-control" | "subagent-result";
    status: string;
    errorEntryType: string;
    acknowledge?: boolean;
  }): void {
    const parsed = parseSubagentIntercomPayload(payload);
    if (!parsed) return;

    const relayGeneration = runtimeGeneration;
    const messageId = parsed.requestId ?? randomUUID();
    void (async () => {
      const relayStillLive = () => !runtimeStarted || Boolean(getLiveContext(runtimeContext, relayGeneration));
      if (!relayStillLive()) {
        return;
      }
      if (currentSessionTargetMatches(parsed.to)) {
        deliverLocalSubagentRelayMessage(options.sender, options.status, parsed.message, messageId);
        if (options.acknowledge) emitResultDelivery(parsed.requestId, true);
        return;
      }

      let activeClient: IntercomClient;
      let target: string;
      try {
        activeClient = await ensureConnected("background");
        const resolved = await resolveSessionTarget(activeClient, parsed.to);
        if (link && !resolved) throw new Error("No live local session matches that target. Use the intercom tool for machine/session targets.");
        target = resolved ?? parsed.to;
      } catch (error) {
        if (!relayStillLive()) return;
        recordSubagentDeliveryError(options.errorEntryType, parsed.to, parsed.message, error);
        if (options.acknowledge) emitResultDelivery(parsed.requestId, false, error);
        return;
      }

      if (!relayStillLive()) {
        return;
      }
      if (currentSessionTargetMatches(parsed.to, target, activeClient)) {
        deliverLocalSubagentRelayMessage(options.sender, options.status, parsed.message, messageId);
        if (options.acknowledge) emitResultDelivery(parsed.requestId, true);
        return;
      }

      try {
        const result = await activeClient.send(target, { text: parsed.message, messageId });
        if (!relayStillLive()) return;
        if (!result.delivered) {
          const error = new Error(result.reason ?? "Session may not exist or has disconnected.");
          recordSubagentDeliveryError(options.errorEntryType, parsed.to, parsed.message, error);
          if (options.acknowledge) emitResultDelivery(parsed.requestId, false, error, result);
          return;
        }
        if (options.acknowledge) emitResultDelivery(parsed.requestId, true, undefined, result);
      } catch (error) {
        if (!relayStillLive()) return;
        recordSubagentDeliveryError(options.errorEntryType, parsed.to, parsed.message, error);
        if (options.acknowledge) emitResultDelivery(parsed.requestId, false, error);
      }
    })();
  }
  const unsubscribeExtensionRegister = pi.events.on(INTERCOM_EXTENSION_REGISTER_EVENT, (payload) => {
    if (!payload || typeof payload !== "object") return;
    const registration = payload as Partial<IntercomExtensionRegistration>;
    if (
      typeof registration.namespace !== "string"
      || typeof registration.ownerEligible !== "boolean"
      || typeof registration.onEvent !== "function"
      || typeof registration.onReady !== "function"
    ) {
      return;
    }
    registerLocalExtension(registration as IntercomExtensionRegistration);
  });
  pi.events.emit(INTERCOM_EXTENSION_REGISTRY_READY_EVENT, { version: 1 });
  const unsubscribeSubagentControlIntercom = pi.events.on(SUBAGENT_CONTROL_INTERCOM_EVENT, (payload) => {
    relaySubagentIntercomPayload(payload, {
      sender: "subagent-control",
      status: "needs_attention",
      errorEntryType: "intercom_control_error",
    });
  });
  const unsubscribeSubagentResultIntercom = pi.events.on(SUBAGENT_RESULT_INTERCOM_EVENT, (payload) => {
    relaySubagentIntercomPayload(payload, {
      sender: "subagent-result",
      status: "result",
      errorEntryType: "intercom_result_error",
      acknowledge: true,
    });
  });
  const unsubscribeOutboxRequest = pi.events.on(INTERCOM_OUTBOX_REQUEST_EVENT, handleOutboxRequest);
  const unsubscribeResolve = pi.events.on(INTERCOM_RESOLVE_EVENT, payload => {
    const request = payload as IntercomResolveRequest;
    request.handled = true;
    void (async () => {
      try {
        const activeClient = await ensureConnected("background");
        const sessions = await activeClient.listSessions();
        let target: SessionInfo | null;
        try { target = resolveRosterTarget(request.to, sessions); }
        catch { request.respond({ kind: "ambiguous" }); return; }
        const address = target ? sessionAddress(target, getIntercomScopeId() ?? null) : { sessionId: request.to, scopeId: getIntercomScopeId() ?? null };
        request.respond({ kind: requiresBridge(activeClient, request.to, target) ? "bridge" : "local", to: target?.id ?? request.to, address });
      } catch (error) { request.respond({ kind: "unknown", reason: error instanceof Error && ["unsupported-broker", "home-unavailable"].includes(error.message) ? error.message : "broker-unavailable" }); }
    })();
  });
  pi.on("session_start", (_event, ctx) => {
    if (!config.enabled) {
      return;
    }
    startSessionRuntime(ctx);
  });

  function observeRestored(entries: readonly unknown[]): void {
    const physicalEntries = indexPhysicalEntries(entries);
    for (const [id, observer] of restoredDeliveries) {
      observer.observeEntries(physicalEntries.get(id) ?? []);
      if (observer.snapshot(id)?.observed) restoredDeliveries.delete(id);
    }
  }
  function observeDelivery(): void {
    if (historyMode === "unknown" || (historyMode === "windowed" && !deliveryObserver?.needsEvidence() && !restoredDeliveries.size)) return;
    try {
      const evidence = historyMode === "windowed" ? incrementalEvidence(runtimeContext!, currentSessionId!) : undefined;
      deliveryObserver?.observeEntries(evidence);
      observeRestored(evidence ?? ownSessionEntries(runtimeContext!, currentSessionId!));
    } catch { /* Missing physical metadata never proves injection. */ }
  }
  pi.on("message_end", observeDelivery);
  function settleDelivery(): void {
    if (historyMode === "stock") deliveryObserver?.settle();
    else if (historyMode === "windowed" && deliveryObserver?.needsEvidence()) {
      deliveryObserver.settle(undefined, () => {
        const evidence = incrementalEvidence(runtimeContext!, currentSessionId!);
        observeRestored(evidence);
        return evidence;
      });
    }
  }
  pi.on("agent_settled", () => {
    try { settleDelivery(); } catch { /* Settlement alone does not exclude old queued messages. */ }
  });
  pi.on("session_shutdown", async (event) => {
    // Pi emits shutdown before stopping the old agent, including on quit.
    try { settleDelivery(); } catch { /* Shutdown intent is not old-generation exclusion proof. */ }
    unsubscribeExtensionRegister();
    unsubscribeSubagentControlIntercom();
    unsubscribeSubagentResultIntercom();
    unsubscribeOutboxRequest();
    unsubscribeResolve();
    shuttingDown = true;
    disposed = true;
    failPendingOutboxRequests(runtimeGeneration, "session_ended", "Session shutting down");
    runtimeGeneration += 1;
    deliveryObserver = null;
    restoredDeliveries.clear();
    hostContext = undefined;
    runtimeContext = null;
    clearStartupConnectTimer();
    clearReconnectTimer();
    clearNamePollTimer();
    for (const timer of incomingDeadlines.values()) clearTimeout(timer); incomingDeadlines.clear();
    clearDisconnectWarning();
    restoreIntercomSessionId();
    rejectReplyWaiter(new Error(event.reason === "reload" ? "session-reloaded" : "Session shutting down"));
    v0AskInFlight?.abort.abort();
    v0AskInFlight = null;
    replyTracker.reset();
    initiatingIntercomId = undefined;
    agentRunning = false;
    activeTools.clear();
    if (client) {
      await client.disconnect();
      client = null;
    }
    currentSessionId = null;
    currentIntercomSessionId = null;
    sessionStartedAt = null;
  });
  pi.on("turn_end", (_event, ctx) => {
    if (!refreshRuntimeContext(ctx)) {
      return;
    }
    replyTracker.endTurn();
  });
  pi.on("before_agent_start", (event, ctx) => {
    if (!getLiveContext(ctx)) return;
    initiatingIntercomId = event.messageType === "custom" ? inboundPromptMessageId(event.message) : undefined;
  });
  // Observe only. Changing the message list here makes Pi rebuild the request.
  pi.on("context", (event, ctx) => {
    if (!getLiveContext(ctx)) return;
    const ids = new Set<string>();
    // Exclude completed exchanges. Keep the initiating message through tool
    // turns, but do not use it after a user steer or if it left the prompt.
    for (let index = event.messages.length - 1; index >= 0; index--) {
      const message = event.messages[index]!;
      if (message.role === "assistant" && message.stopReason !== "toolUse") break;
      if (initiatingIntercomId !== undefined && message.role === "user") break;
      const id = inboundPromptMessageId(message);
      if (id !== undefined) ids.add(id);
    }
    replyTracker.observePrompt(ids, initiatingIntercomId);
  });
  pi.on("agent_start", (_event, ctx) => {
    if (!refreshRuntimeContext(ctx)) {
      return;
    }
    agentRunning = true;
    activeTools.clear();
    syncPresenceStatus();
  });
  pi.on("tool_execution_start", (event, ctx) => {
    if (!refreshRuntimeContext(ctx)) {
      return;
    }
    activeTools.set(event.toolCallId, event.toolName);
    syncPresenceStatus();
  });
  pi.on("tool_execution_end", (event, ctx) => {
    if (!refreshRuntimeContext(ctx)) {
      return;
    }
    activeTools.delete(event.toolCallId);
    syncPresenceStatus();
  });
  pi.on("agent_end", (_event, ctx) => {
    if (!refreshRuntimeContext(ctx)) {
      return;
    }
    initiatingIntercomId = undefined;
    replyTracker.endTurn();
    retryReadyIncoming();
    agentRunning = false;
    activeTools.clear();
    syncPresenceStatus();
  });
  pi.on("turn_start", (_event, ctx) => {
    const sessionId = ctx.sessionManager.getSessionId();
    if (!currentSessionId || sessionId !== currentSessionId) {
      if (!config.enabled) {
        return;
      }
      startSessionRuntime(ctx);
      replyTracker.clearPrompt();
      return;
    }
    if (!refreshRuntimeContext(ctx)) {
      return;
    }
    syncPresenceIdentity(sessionId);
    replyTracker.clearPrompt();
  });
  pi.on("input", (_event, ctx) => { refreshRuntimeContext(ctx); });
  pi.on("session_tree", (_event, ctx) => { refreshRuntimeContext(ctx); });
  pi.on("model_select", (event, ctx) => {
    if (!refreshRuntimeContext(ctx)) {
      return;
    }
    currentModel = event.model.id;
    if (client) {
      client.updatePresence({
        ...buildPresenceIdentity(pi, currentIntercomSessionId ?? ctx.sessionManager.getSessionId()),
        model: event.model.id,
        status: currentStatus(),
      });
    }
  });

  pi.registerMessageRenderer("intercom_message", (message, options, theme) => {
    const details = message.details as { from: SessionInfo; message: Message; replyCommand?: string; bodyText?: string } | undefined;
    if (!details) return undefined;
    return new InlineMessageComponent(details.from, details.message, theme, details.replyCommand, details.bodyText, !options.expanded);
  });

  pi.on("tool_result", (event) => {
    if (event.toolName !== "intercom" && event.toolName !== "contact_supervisor") {
      return;
    }
    if (!event.details || typeof event.details !== "object") {
      return;
    }

    const details = event.details as { error?: unknown; delivered?: unknown };
    if (details.error === true || details.delivered === false) {
      return { isError: true };
    }
  });

  const childOrchestratorMetadata = readChildOrchestratorMetadata();
  const nativeSupervisorChannelAvailable = Boolean(process.env[SUBAGENT_SUPERVISOR_CHANNEL_DIR_ENV]?.trim());
  if (childOrchestratorMetadata && !nativeSupervisorChannelAvailable) {
    pi.registerTool(defineTool({
      name: "contact_supervisor",
      label: "Contact Supervisor",
      description: "Subagent-only tool for contacting the supervisor agent that delegated this task. Use need_decision when blocked, uncertain, needing approval, or facing a product/API/scope decision before continuing; this waits for the supervisor's reply. Use interview_request when multiple structured questions need supervisor answers; this also waits for a reply. Use progress_update only for meaningful progress or unexpected discoveries that change the plan; this does not wait for a reply. Do not use for routine completion handoffs.",
      promptSnippet: "Subagent-only: contact the supervisor for decisions, structured interviews, or meaningful plan-changing updates. Do not use for routine completion handoffs.",
      promptGuidelines: [
        "Use contact_supervisor with reason='need_decision' when a subagent is blocked, uncertain, needs approval, or faces a product/API/scope decision before continuing.",
        "Use contact_supervisor with reason='interview_request' when the child needs multiple structured answers from the supervisor in one blocking exchange.",
        "Use contact_supervisor with reason='progress_update' only for meaningful progress or unexpected discoveries that change the plan.",
        "Do not use contact_supervisor for routine completion handoffs; return the final subagent result normally.",
      ],
      parameters: Type.Object({
        reason: Type.Enum(["need_decision", "progress_update", "interview_request"] as const, {
          type: "string",
          description: "Contact reason: 'need_decision' waits for a reply; 'interview_request' sends structured questions and waits for a reply; 'progress_update' sends a non-blocking update",
        }),
        message: Type.Optional(Type.String({
          description: "Decision request, optional interview note, or meaningful progress update for the supervisor",
        })),
        interview: Type.Optional(Type.Object({
          title: Type.Optional(Type.String()),
          description: Type.Optional(Type.String()),
          questions: Type.Array(Type.Object({
            id: Type.String(),
            type: Type.Enum(["single", "multi", "text", "image", "info"] as const, {
              type: "string",
              description: "Question type: single, multi, text, image, or info",
            }),
            question: Type.String(),
            options: Type.Optional(Type.Array(Type.Any())),
            context: Type.Optional(Type.String()),
          })),
        }, { description: "Structured interview request for reason='interview_request'" })),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const reason = params.reason as ContactSupervisorReason;
        if (reason !== "need_decision" && reason !== "progress_update" && reason !== "interview_request") {
          return {
            content: [{ type: "text", text: "Invalid reason. Use 'need_decision', 'interview_request', or 'progress_update'." }],
            details: { error: true },
          };
        }
        if ((reason === "need_decision" || reason === "progress_update") && typeof params.message !== "string") {
          return {
            content: [{ type: "text", text: `Missing 'message' parameter for reason '${reason}'.` }],
            details: { error: true },
          };
        }
        const interviewValidation = reason === "interview_request"
          ? validateSupervisorInterviewRequest(params.interview)
          : undefined;
        if (interviewValidation?.ok === false) {
          return {
            content: [{ type: "text", text: `Invalid interview request: ${interviewValidation.error}` }],
            details: { error: true },
          };
        }
        const supervisorInterview = interviewValidation?.ok === true ? interviewValidation.interview : undefined;
        if (reason !== "progress_update" && historyMode === "unknown") {
          return { content: [{ type: "text", text: HISTORY_UNAVAILABLE_NOTICE }], details: { error: true } };
        }

        let connectedClient: IntercomClient;
        try {
          connectedClient = await ensureConnected("tool");
        } catch (error) {
          return {
            content: [{ type: "text", text: `Intercom not connected: ${getErrorMessage(error)}` }],
            details: { error: true },
          };
        }

        syncPresenceIdentity(ctx.sessionManager.getSessionId());

        if (signal?.aborted) {
          return {
            content: [{ type: "text", text: "Cancelled" }],
            details: { error: true },
          };
        }

        const metadata = childOrchestratorMetadata;
        let resolvedSupervisor: string | null;
        try {
          resolvedSupervisor = await resolveSupervisorTarget(connectedClient, metadata);
        } catch (error) {
          return {
            content: [{ type: "text", text: `Failed to resolve supervisor target: ${getErrorMessage(error)}` }],
            details: { error: true },
          };
        }
        if (!resolvedSupervisor && reason !== "progress_update") {
          return {
            content: [{ type: "text", text: `Supervisor "${metadata.orchestratorTarget}" is not currently connected. Blocking requests are not queued; use a progress update or retry after the supervisor reconnects.` }],
            details: { error: true },
          };
        }
        const sendTo = resolvedSupervisor ?? metadata.orchestratorTarget;
        if (signal?.aborted) {
          return {
            content: [{ type: "text", text: "Cancelled" }],
            details: { error: true },
          };
        }
        if (sendTo === connectedClient.sessionId) {
          return {
            content: [{ type: "text", text: "Cannot message the current session" }],
            details: { error: true },
          };
        }

        if (reason === "progress_update") {
          const message = params.message as string;
          try {
            const result = await connectedClient.send(sendTo, {
              text: formatChildOrchestratorMessage("update", metadata, message),
            });
            if (!result.delivered) {
              const errorText = result.reason ?? "Session may not exist or has disconnected.";
              return {
                content: [{ type: "text", text: `Message to "${metadata.orchestratorTarget}" was not delivered: ${errorText}` }],
                details: deliveryDetails(result),
              };
            }
            pi.appendEntry("intercom_sent", {
              to: metadata.orchestratorTarget,
              message: { text: message, reason },
              messageId: result.id,
              timestamp: Date.now(),
              subagent: { runId: metadata.runId, agent: metadata.agent, index: metadata.index },
            });
            return {
              content: [{ type: "text", text: `Progress update sent to supervisor ${metadata.orchestratorTarget}` }],
              details: { messageId: result.id, delivered: true },
            };
          } catch (error) {
            return {
              content: [{ type: "text", text: `Failed to send progress update: ${getErrorMessage(error)}` }],
              details: { error: true },
            };
          }
        }

        if (replyWaiter || v0AskInFlight) {
          return {
            content: [{ type: "text", text: "Already waiting for a reply" }],
            details: { error: true },
          };
        }

        let replyPromise: Promise<Message> | null = null;
        let deliveryState = "created";
        let questionId: string | null = null;
        try {
          questionId = randomUUID();
          replyPromise = waitForReply(sendTo, questionId, signal, () => connectedClient.cancelAsk(questionId!), () => latestDeliveryState(questionId, deliveryState));
          replyPromise.catch(() => undefined);
          if (signal?.aborted) {
            rejectReplyWaiter(new Error("Cancelled"));
            try {
              await replyPromise;
            } catch {
              // The waiter was intentionally rejected above; the tool result reports cancellation.
            }
            return {
              content: [{ type: "text", text: "Cancelled" }],
              details: { error: true },
            };
          }
          const requestText = reason === "interview_request"
            ? formatChildOrchestratorMessage("interview", metadata, formatSupervisorInterviewRequest(supervisorInterview!, typeof params.message === "string" ? params.message : undefined))
            : formatChildOrchestratorMessage("ask", metadata, params.message as string);
          const sendResult = await sendQuestion(connectedClient, sendTo, {
            messageId: questionId,
            text: requestText,
            expectsReply: true,
          });
          deliveryState = sendResult.delivered ? "socket_delivered" : "delivery_failed";
          if (!sendResult.delivered) {
            const edge = resolvedAddresses.get(sendTo)?.machineAlias;
              const errorText = sendResult.reason === "link-down" ? linkDownError(edge).message : sendResult.reason ?? "Session may not exist or has disconnected.";
            rejectReplyWaiter(new Error(`Message to "${metadata.orchestratorTarget}" was not delivered: ${errorText}`));
            if (replyPromise) {
              try {
                await replyPromise;
              } catch {
                // The waiter was already rejected above. Keep the delivery failure as the only error here.
              }
            }
            return {
              content: [{ type: "text", text: `Message to "${metadata.orchestratorTarget}" was not delivered: ${errorText}` }],
              details: { error: true },
            };
          }
          pi.appendEntry("intercom_sent", {
            to: metadata.orchestratorTarget,
            message: {
              text: reason === "interview_request" ? requestText : params.message,
              reason,
              ...(reason === "interview_request" ? { interview: supervisorInterview } : {}),
            },
            messageId: sendResult.id,
            timestamp: Date.now(),
            subagent: { runId: metadata.runId, agent: metadata.agent, index: metadata.index },
          });
          const replyMessage = await replyPromise;
          const replyText = replyMessage.content.text;
          const replyAttachments = replyMessage.content.attachments?.length
            ? formatAttachments(replyMessage.content.attachments)
            : "";
          const structuredReply = reason === "interview_request" ? parseStructuredSupervisorReply(replyText, supervisorInterview!) : undefined;
          pi.appendEntry("intercom_received", {
            from: metadata.orchestratorTarget,
            message: { text: replyText, attachments: replyMessage.content.attachments },
            messageId: replyMessage.id,
            timestamp: replyMessage.timestamp,
            subagent: { runId: metadata.runId, agent: metadata.agent, index: metadata.index },
          });
          return {
            content: [{ type: "text", text: `**Reply from supervisor:**\n${replyText}${replyAttachments}` }],
            details: structuredReply
              ? structuredReply.value !== undefined
                ? { structuredReply: structuredReply.value }
                : { structuredReplyParseError: structuredReply.error }
              : {},
          };
        } catch (error) {
          rejectReplyWaiter(toError(error));
          if (replyPromise) {
            try {
              await replyPromise;
            } catch {
              // The waiter is cleanup-only on this path. The real failure is the one from the outer catch.
            }
          }
          return {
            content: [{ type: "text", text: `Failed: ${getErrorMessage(error)}` }],
            details: { error: true, ...(questionId ? { messageId: questionId, deliveryState: latestDeliveryState(questionId, deliveryState) } : {}), ...((error as { reason?: string }).reason === "link-down" ? { reason: "link-down", edge: (error as { edge?: string }).edge } : (error as { reason?: string }).reason === "peer-revoked" ? { reason: "peer-revoked" } : {}) },
          };
        }
      },
      renderCall(args, theme) {
        const reason = typeof args.reason === "string" ? args.reason : "contact";
        const messagePreview = previewText(args.message, 96);
        const interview = args.interview && typeof args.interview === "object" ? args.interview as { title?: unknown } : undefined;
        let text = theme.fg("toolTitle", theme.bold("contact_supervisor "));
        text += theme.fg(reason === "need_decision" ? "warning" : reason === "progress_update" ? "muted" : "accent", reason);
        if (typeof interview?.title === "string" && interview.title.trim()) {
          text += " " + theme.fg("accent", interview.title.trim());
        }
        if (messagePreview) {
          text += "\n  " + theme.fg("dim", messagePreview);
        }
        return new Text(text, 0, 0);
      },
      renderResult(result, { isPartial }, theme, context) {
        if (isPartial) {
          return new Text(theme.fg("warning", "Waiting for supervisor..."), 0, 0);
        }
        const details = result.details as { delivered?: boolean; error?: boolean; messageId?: string; reason?: string; structuredReplyParseError?: string } | undefined;
        const textContent = firstTextContent(result);
        const failed = Boolean(context.isError || details?.error === true || details?.delivered === false);
        const parseWarning = details?.structuredReplyParseError;
        let text = failed
          ? theme.fg("error", "❌ ")
          : typeof parseWarning === "string"
            ? theme.fg("warning", "⚠️ ")
            : theme.fg("success", "✓ ");
        text += theme.fg(failed ? "error" : "text", textContent);
        if (typeof parseWarning === "string") {
          text += "\n" + theme.fg("warning", `Structured reply parse issue: ${intercomTerminalText(parseWarning)}`);
        }
        return new Text(text, 0, 0);
      },
    }));
  }

  const advertiseV0 = legacy !== undefined && process.env.PI_SUBAGENT_CHILD !== "1";
  const linkRoster = link?.listLinkSessions;
  const advertiseRemote = link !== undefined || advertiseV0;
  const listHelp = linkRoster ? "list includes available remote sessions" : "list is local only without a machine";
  pi.registerTool(defineTool({
    name: "intercom",
    label: "Intercom",
    description: `Send a message to another pi session ${advertiseRemote ? "on this machine or a configured roaming peer" : "running on this machine"}.
Use this to communicate findings, request help, or coordinate work with other sessions.
${link ? `
A bare name or ID selects only on this machine. Use machine/name or machine/full-session-ID for another machine.
For intercom, ${listHelp}; list-cwd and status are always local.
Use list with to set to a machine name or ID to request that machine's sessions.
Remote sends, asks, and replies are text only and are not queued.
Answer an ask with reply and its message ID in replyTo. You can omit \`to\`.
To respond to a plain remote send, use a fresh send without replyTo.
A remote ask uses the configured timeout, up to ${V0_ASK_MAX_MS / 60_000} minutes.
If the result is no_reply or unknown, check the recipient before sending again.
` : advertiseV0 ? `
For roaming v0, list is local only. Use a bare name, peer/name, or full session ID for a remote target.
Use peer/name if the name is ambiguous. Remote sends, asks, and replies are text only and are not queued.
${V0_MAC_REPLY_ONLY_MESSAGE}
A remote ask uses the configured timeout, up to ${V0_ASK_MAX_MS / 60_000} minutes.
If the result is no_reply or unknown, check the recipient before sending again.
` : ""}
Target a session by name, full session ID, or the short id shown in parentheses
by "list" (a leading prefix of the ID is enough). Prefer the short id when two
sessions share a name. Re-list before reusing a session ID; skip if it resolves to self.

Usage:
  intercom({ action: "list" })                    → List active sessions
${link ? '  intercom({ action: "list", to: "machine" })     → List sessions on a roaming peer\n' : ""}  intercom({ action: "list-cwd" })                → List sessions in the current working directory
  intercom({ action: "list-cwd", cwd: "/path" })  → List sessions in a specific directory
  intercom({ action: "send", to: "name-or-id", message: "..." })  → Send message
  intercom({ action: "send", cwd: "/path", openProjectPaneIfMissing: true, message: "..." }) → Open a visible Herdr project pane when needed, then send
  intercom({ action: "ask", to: "name-or-id", message: "..." })   → Ask and wait for reply
  intercom({ action: "cancel", messageId: "..." })                 → Request cancellation of a sent message
  intercom({ action: "reply", message: "..." })                      → Reply when the prompt identifies one message unambiguously
  intercom({ action: "pending" })                                      → List unresolved inbound asks
  intercom({ action: "status" })                  → Show connection status`,
    promptSnippet: advertiseRemote
      ? "Use to coordinate with local pi sessions or named roaming peers: send updates, ask for help, or check intercom connectivity."
      : "Use to coordinate with other local pi sessions: list peers, send updates, ask for help, or check intercom connectivity.",

    parameters: Type.Object({
      action: Type.Enum(["list", "list-cwd", "send", "ask", "reply", "pending", "status", "cancel"] as const, {
        type: "string",
        description: "Action: 'list', 'list-cwd', 'send', 'ask', 'reply', 'pending', 'status', or 'cancel'",
      }),
      to: Type.Optional(Type.String({
        description: `${link ? "For 'list', a configured machine name or ID selects that machine. " : ""}Target session: name, full session ID, or the short id shown in parentheses by 'list' (a leading ID prefix resolves). For send/ask with cwd, omit to target the sole live session in that cwd or the newly opened project-pane session. For 'reply', disambiguates the pending ask.${link ? ` For other machines, use machine/session; ${listHelp}.` : advertiseV0 ? " For roaming v0, use a bare name, configured peer/name, or full session ID; list shows local sessions only." : ""}`,
      })),
      message: Type.Optional(Type.String({
        description: "Message to send (for 'send', 'ask', or 'reply' action)",
      })),
      attachments: Type.Optional(Type.Array(Type.Object({
        type: Type.Enum(["file", "snippet", "context"] as const, { type: "string" }),
        name: Type.String(),
        content: Type.String(),
        language: Type.Optional(Type.String()),
      }))),
      replyTo: Type.Optional(Type.String({
        description: `Message ID to reply to (for threading or responding to an 'ask'). Surrounding whitespace is trimmed; blank strings are treated as omitted.${link ? " For remote messages, use it only with reply to answer an ask. Omit it on a fresh remote send." : ""}`,
      })),
      messageId: Type.Optional(Type.String({
        description: "Message ID for actions that operate on an existing message, such as 'cancel'. Surrounding whitespace is trimmed; blank strings are treated as omitted.",
      })),
      supersedes: Type.Optional(Type.String({
        description: "Previous message ID this send/ask explicitly supersedes. Only works for the same sender and receiver. Surrounding whitespace is trimmed; blank strings are treated as omitted.",
      })),
      retryOf: Type.Optional(Type.String({
        description: "Previous message ID this send/ask is a user-authored retry of. Retries always send a new message ID. Surrounding whitespace is trimmed; blank strings are treated as omitted.",
      })),
      cwd: Type.Optional(Type.String({
        description: "Working directory filter for 'list-cwd'. For send/ask, scopes target lookup to that directory; omit 'to' to target the sole live peer there. Absolute, or relative to the current session's cwd; '.' means the current cwd.",
      })),
      openProjectPaneIfMissing: Type.Optional(Type.Boolean({
        description: "For send/ask with cwd, open a visible Herdr project pane and launch Pi there when no matching live session is connected.",
      })),
      focus: Type.Optional(Type.Boolean({
        description: "For openProjectPaneIfMissing, focus the new Herdr pane. Defaults to true.",
      })),
    }),

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (params.action === "status") {
        const statusClient = client;
        if (!statusClient?.isConnected()) {
          return {
            content: [{ type: "text", text: `**Intercom Status:**\nConnected: No\n${!config.enabled ? "Intercom is disabled." : disposed || shuttingDown ? "Intercom runtime is not active." : "Spider is reconnecting."}` }],
            details: { connected: false, sessionId: null, activeSessions: null },
          };
        }
        try {
          const sessionId = statusClient.sessionId;
          const listed = await statusClient.listSessions();
          const sessions = v0 ? listed.filter(session => !session.remote) : listed;
          return {
            content: [{ type: "text", text: `**Intercom Status:**\nConnected: Yes\nSession ID: ${sessionId}\nActive sessions: ${sessions.length}` }],
            details: { connected: true, sessionId, activeSessions: sessions.length },
          };
        } catch (error) {
          const connected = statusClient.isConnected();
          const sessionId = statusClient.sessionId;
          return {
            content: [{ type: "text", text: `**Intercom Status:**\nConnected: ${connected ? "Yes" : "No"}\nSession ID: ${sessionId ?? "Unknown"}\nActive sessions: Unknown\nSession list error: ${getErrorMessage(error)}` }],
            details: { connected, sessionId, activeSessions: null },
          };
        }
      }
      refreshRuntimeContext(ctx);
      if (params.action === "ask" && historyMode === "unknown") {
        return { content: [{ type: "text", text: HISTORY_UNAVAILABLE_NOTICE }], details: { error: true } };
      }
      let connectedClient: IntercomClient;
      try {
        connectedClient = await ensureConnected("tool");
      } catch (error) {
        return {
          content: [{ type: "text", text: `Intercom not connected: ${getErrorMessage(error)}` }],
          details: { error: true },
        };
      }

      syncPresenceIdentity(ctx.sessionManager.getSessionId());

      const { action, to, message, attachments, cwd, openProjectPaneIfMissing, focus } = params;
      const replyTo = params.replyTo?.trim() || undefined;
      const messageId = params.messageId?.trim() || undefined;
      const supersedes = params.supersedes?.trim() || undefined;
      const retryOf = params.retryOf?.trim() || undefined;

      switch (action) {
        case "list": {
          try {
            if (to !== undefined) {
              if (!to.trim() || !link) return { content: [{ type: "text", text: "Remote machine list is unavailable or the machine name is empty." }], details: { error: true } };
              const sessions = await connectedClient.listSessions();
              const from = sessions.find((session): session is LocalSessionInfo => !session.remote && session.id === connectedClient.sessionId && session.address?.sessionId === currentSessionId);
              if (!from?.address || !link.registerLink(from.address.sessionId)) return { content: [{ type: "text", text: "Remote list refused: changed" }], details: { error: true, code: "changed" } };
              const generation = runtimeGeneration;
              const port = link.forSession(from);
              if (!port.listMachine) return { content: [{ type: "text", text: "Remote list is unsupported." }], details: { error: true, code: "unsupported" } };
              const outcome = await port.listMachine(to.trim(), _signal);
              if (!getLiveContext(ctx, generation) || client !== connectedClient || !connectedClient.isConnected() || !link.registerLink(from.address.sessionId))
                return { content: [{ type: "text", text: "Remote list refused: changed" }], details: { error: true, code: "changed" } };
              if (outcome.kind === "refused") return { content: [{ type: "text", text: `Remote list refused: ${outcome.code}` }], details: { error: true, code: outcome.code } };
              if (outcome.kind !== "page" || !outcome.complete || outcome.nextCursor !== null || outcome.rows.some(row => !("cwd" in row) || !("model" in row)))
                return { content: [{ type: "text", text: "Remote list refused: incomplete" }], details: { error: true, code: "incomplete" } };
              const remoteRows = outcome.rows as import("./roam-link.js").RosterSessionRow[];
              const prefixes = sessionIdPrefixes(remoteRows.map(row => ({ id: row.sessionId } as LocalSessionInfo)));
              const clean = (value: string) => promptSingleLine(intercomTerminalText(value));
              const rows = remoteRows.map(row => `• ${clean(row.name || "Unnamed session")} (${clean(prefixes.get(row.sessionId)!)}) — ${clean(row.cwd)} (${clean(row.model)}) [${clean(row.status || "unknown")}] · ${qualifiedLinkSessionId(to.trim(), row.sessionId)}`);
              return { content: [{ type: "text", text: `**Sessions on ${clean(to.trim())}:**\n${rows.length ? rows.join("\n") : "No sessions connected."}` }], details: {} };
            }
            const mySessionId = connectedClient.sessionId;
            const listed = await connectedClient.listSessions();
            const sessions = v0 ? listed.filter(session => !session.remote) : listed;
            const currentSession = sessions.find(s => s.id === mySessionId);
            const otherSessions = sessions.filter(s => s.id !== mySessionId);

            if (!currentSession) {
              return {
                content: [{ type: "text", text: "Current session is missing from intercom session list." }],
                details: { error: true },
              };
            }

            const prefixes = sessionIdPrefixes(sessions);
            const currentSection = `**Current session:**\n${formatSessionListRow(currentSession, currentSession.cwd, true, prefixes.get(currentSession.id)!)}`;
            const otherSection = otherSessions.length === 0
              ? "**Other sessions:**\nNo other sessions connected."
              : `**Other sessions:**\n${otherSessions.map((session) => formatSessionListRow(session, currentSession.cwd, false, prefixes.get(session.id)!)).join("\n")}`;

            let remoteSection = "";
            if (linkRoster && currentSession.address && link?.registerLink(currentSession.address.sessionId)) {
              try { remoteSection = `\n\n${formatLinkRoster(await linkRoster(_signal), link.machineLabels?.())}`; }
              catch { remoteSection = "\n\nRemote sessions are unavailable."; }
            }
            return {
              content: [{ type: "text", text: `${currentSection}\n\n${otherSection}${remoteSection}` }],
              details: {},
            };
          } catch (error) {
            return {
              content: [{ type: "text", text: `Failed to list sessions: ${getErrorMessage(error)}` }],
              details: { error: true },
            };
          }
        }

        case "list-cwd": {
          try {
            const mySessionId = connectedClient.sessionId;
            const listed = await connectedClient.listSessions();
            const sessions = v0 ? listed.filter(session => !session.remote) : listed;
            const currentSession = sessions.find(s => s.id === mySessionId);

            if (!currentSession) {
              return {
                content: [{ type: "text", text: "Current session is missing from intercom session list." }],
                details: { error: true },
              };
            }

            // Default to the current session's cwd; an explicit `cwd` overrides
            // (relative paths resolved against it, "." meaning the current cwd).
            const filterCwd = cwd && cwd !== "."
              ? resolvePath(currentSession.cwd, cwd)
              : currentSession.cwd;

            const otherSessions = sessions.filter(
              s => s.id !== mySessionId && sameCwd(s.cwd, filterCwd),
            );

            // Fail loud: filtering by a directory with no peers while the
            // session's OWN cwd has some otherwise reads as a misleading empty
            // result (common when a caller passes a guessed parent cwd).
            let emptyNote = "No other sessions in this directory.";
            if (otherSessions.length === 0 && !sameCwd(filterCwd, currentSession.cwd)) {
              const here = sessions.filter(
                s => s.id !== mySessionId && sameCwd(s.cwd, currentSession.cwd),
              ).length;
              if (here > 0) {
                emptyNote += ` Your session's cwd is ${currentSession.cwd} (${here} peer${here === 1 ? "" : "s"} there) \u2014 call list-cwd without a cwd argument to list them.`;
              }
            }

            const prefixes = sessionIdPrefixes(sessions);
            const currentSection = `**Current session:**\n${formatSessionListRow(currentSession, currentSession.cwd, true, prefixes.get(currentSession.id)!)}`;
            const otherSection = otherSessions.length === 0
              ? `**Other sessions (cwd: ${filterCwd}):**\n${emptyNote}`
              : `**Other sessions (cwd: ${filterCwd}):**\n${otherSessions.map((session) => formatSessionListRow(session, currentSession.cwd, false, prefixes.get(session.id)!)).join("\n")}`;

            return {
              content: [{ type: "text", text: `${currentSection}\n\n${otherSection}` }],
              details: {},
            };
          } catch (error) {
            return {
              content: [{ type: "text", text: `Failed to list sessions: ${getErrorMessage(error)}` }],
              details: { error: true },
            };
          }
        }

        case "cancel": {
          if (!messageId) {
            return {
              content: [{ type: "text", text: "Missing 'messageId' parameter" }],
              details: { error: true },
            };
          }
          try {
            const result = await connectedClient.cancelMessage(messageId);
            if (!result.delivered) {
              const errorText = result.reason ?? "Message may not exist or may belong to another sender.";
              return {
                content: [{ type: "text", text: `Cancellation for ${messageId} was not delivered: ${errorText}` }],
                details: { messageId, delivered: false, reason: result.reason },
              };
            }
            return {
              content: [{ type: "text", text: `Cancellation requested for ${messageId}` }],
              details: { messageId, delivered: true },
            };
          } catch (error) {
            return {
              content: [{ type: "text", text: `Failed to cancel message: ${getErrorMessage(error)}` }],
              details: { error: true, messageId },
            };
          }
        }

        case "send": {
          if ((!to && !cwd) || !message) {
            return {
              content: [{ type: "text", text: "Missing 'to' or 'cwd', or missing 'message' parameter" }],
              details: { error: true },
            };
          }
          try {
            if (openProjectPaneIfMissing && !cwd) {
              return {
                content: [{ type: "text", text: "openProjectPaneIfMissing requires a target cwd." }],
                details: { error: true },
              };
            }
            const confirmSend = !replyTo && config.confirmSend && ctx.hasUI;
            const attachmentText = attachments?.length ? formatAttachments(attachments) : "";
            const generation = runtimeGeneration;
            let v0Target: { id: string; endpointEpoch: string } | undefined;
            let v0Source: LocalSessionInfo | undefined;
            if (v0 && to && currentSessionId) {
              const sourceEpoch = v0.homeEpoch(currentSessionId);
              const sessions = await connectedClient.listSessions();
              const locals = sessions.filter((session): session is LocalSessionInfo => !session.remote);
              const from = locals.find(session => session.id === connectedClient.sessionId && session.address?.sessionId === currentSessionId);
              if (!from || from.v0HomeEpoch !== sourceEpoch || v0.homeEpoch(currentSessionId) !== sourceEpoch) {
                return { content: [{ type: "text", text: V0_REFUSAL_TEXT.changed }], details: { error: true, code: "changed" } };
              }
              v0Source = from;
              const plan = await prepareRoamTarget(to, from, locals, _signal);
              if (!getLiveContext(ctx, generation) || client !== connectedClient || !connectedClient.isConnected() ||
                  v0.homeEpoch(from.address!.sessionId) !== sourceEpoch) {
                return { content: [{ type: "text", text: V0_REFUSAL_TEXT.changed }], details: { error: true, code: "changed" } };
              }
              if (plan.kind === "refused") {
                return roamLookupRefusal(plan, to);
              }
              if (plan.kind === "local") {
                v0Target = plan.target;
                const selected = locals.find(session => session.id === plan.target.id && session.endpointEpoch === plan.target.endpointEpoch);
                if (selected) rememberResolvedSession(selected);
              }
              if (plan.kind === "remote") {
                if (!link && from.v0HomeEpoch === undefined) {
                  return { content: [{ type: "text", text: V0_REFUSAL_TEXT["not-configured"] }], details: { error: true, code: "not-configured" } };
                }
                const unsupported = remoteOptionsRefusal(remoteToolOptions(params));
                if (unsupported) return unsupported;
                if (!v0TextFits(message)) return v0TextLimitError();
                if (confirmSend && !(await ctx.ui.confirm("Send message", `Send to "${plan.label}":\n\n${message}${attachmentText}`))) {
                  return { content: [{ type: "text", text: "Message cancelled by user" }], details: {} };
                }
                if (_signal?.aborted) return { content: [{ type: "text", text: "Cancelled" }], details: { error: true } };
                const sent = { id: randomUUID(), timestamp: Date.now(), text: message };
                const result = await sendRemotePlan(plan, from, connectedClient, ctx, generation, sent, _signal);
                const route = v0RouteDetails(result);
                if (result.kind === "refused") return v0RouteRefusal(result, !!link);
                if (result.kind === "unknown") {
                  return { content: [{ type: "text", text: v0RouteText(`Delivery could not be confirmed (ID ${result.id}). Check the recipient before sending again.`, route) }],
                    details: { error: true, delivered: false, delivery: "unknown", messageId: result.id, outcomeKnown: false, retryable: false, ...route } };
                }
                if (result.kind !== "socket_delivered") {
                  return { content: [{ type: "text", text: "Message was not delivered." }], details: { error: true, ...route } };
                }
                let transcriptWarning = "";
                try { pi.appendEntry("intercom_sent", { to: plan.label, message: { text: message }, messageId: result.id, timestamp: Date.now() }); }
                catch { transcriptWarning = V0_TRANSCRIPT_SAVE_FAILURE; }
                return { content: [{ type: "text", text: v0RouteText(`Sent to ${plan.label} (broker accepted the message).`, route) + transcriptWarning }],
                  details: { delivered: true, delivery: "socket_delivered", messageId: result.id, path: link ? "negotiated link" : "direct",
                    ...("target" in plan && { target: plan.target }), ...route } };
              }
            }
            if (confirmSend && cwd && openProjectPaneIfMissing) {
              const confirmed = await ctx.ui.confirm(
                "Send message",
                `Send to "${to ?? cwd}":\n\n${message}${attachmentText}`,
              );
              if (!confirmed) {
                return {
                  content: [{ type: "text", text: "Message cancelled by user" }],
                  details: {},
                };
              }
            }
            // A roster lookup can resolve to a remote session. Only that exact session's ask can be inferred below.
            const rosterId = cwd || v0Target ? null : await resolveSessionTarget(connectedClient, to!);
            const rosterEntry = rosterId === null ? undefined : resolvedAddresses.get(rosterId);
            const remoteDestination = rosterEntry?.remote ? rosterEntry : undefined;
            const target: DeliveryTarget = cwd
              ? await resolveCwdDeliveryTarget(connectedClient, { to, cwd, openProjectPaneIfMissing: v0Target ? false : openProjectPaneIfMissing, focus, signal: _signal })
              : v0Target ? { id: v0Target.id, label: to! }
              : { id: rosterId ?? to!, label: to! };
            if (v0Target && target.id !== v0Target.id) {
              return { content: [{ type: "text", text: V0_REFUSAL_TEXT.changed }], details: { error: true, code: "changed" } };
            }
            const sendTo = target.id;
            const targetDisplay = target.projectPane ? target.label : to ?? target.label;
            if (sendTo === connectedClient.sessionId) {
              return {
                content: [{ type: "text", text: "Cannot message the current session" }],
                details: { error: true },
              };
            }
            const activeReplyMismatch = replyTo ? null : replyTracker.findActiveReplyTargetMismatch(sendTo);
            if (activeReplyMismatch) {
              const senderLabel = stripIntercomInvisibleCharacters(activeReplyMismatch.from.name || activeReplyMismatch.from.id);
              const askId = stripIntercomInvisibleCharacters(activeReplyMismatch.message.id);
              return {
                content: [{ type: "text", text: `This turn is responding to an intercom ask from "${senderLabel}". Use intercom({ action: "reply", message: "..." }) or set replyTo: "${askId}". Refusing non-reply send to "${targetDisplay}" to avoid a misdirected reply.` }],
                details: { error: true, replyTo: activeReplyMismatch.message.id },
              };
            }
            const remoteAsks = remoteDestination && replyTracker.listPending().filter(context => context.from.remote === true
              && remoteDestination.machineAlias !== undefined && context.from.machineAlias === remoteDestination.machineAlias
              && context.from.address.sessionId === remoteDestination.address.sessionId);
            const inferredAsk = replyTo ? null
              : remoteAsks ? (remoteAsks.length === 1 ? remoteAsks[0]! : null)
              : replyTracker.findUniquePendingAskFrom(sendTo);
            const effectiveReplyTo = replyTo ?? inferredAsk?.message.id;
            if (confirmSend && !(cwd && openProjectPaneIfMissing)) {
              const confirmed = await ctx.ui.confirm(
                "Send message",
                `Send to "${targetDisplay}":\n\n${message}${attachmentText}`,
              );
              if (!confirmed) {
                return {
                  content: [{ type: "text", text: "Message cancelled by user" }],
                  details: {},
                };
              }
            }
            if (v0Source && (!getLiveContext(ctx, generation) || client !== connectedClient || !connectedClient.isConnected() ||
                !v0Source.address || v0?.homeEpoch(v0Source.address.sessionId) !== v0Source.v0HomeEpoch)) {
              return { content: [{ type: "text", text: V0_REFUSAL_TEXT.changed }], details: { error: true, code: "changed" } };
            }
            const result = await connectedClient.send(sendTo, {
              text: message,
              attachments,
              replyTo: effectiveReplyTo,
              supersedes,
              retryOf,
              ...(v0Target ? { exactTarget: v0Target } : {}),
            });
            if (!result.delivered) {
              const errorText = result.reason ?? "Session may not exist or has disconnected.";
              return {
                content: [{ type: "text", text: `Message to "${targetDisplay}" was not delivered: ${errorText}${v0Target ? "\nPath: local." : ""}` }],
                details: { ...deliveryDetails(result), ...(v0Target && { path: "local" }) },
              };
            }
            pi.appendEntry("intercom_sent", {
              to: targetDisplay,
              message: { text: message, attachments, replyTo: effectiveReplyTo, supersedes, retryOf },
              messageId: result.id,
              timestamp: Date.now(),
            });
            if (effectiveReplyTo) {
              dismissIncomingAsk(effectiveReplyTo);
            }
            const recipient = resolvedToolTarget(sendTo, result);
            return {
              content: [{
                type: "text",
                text: target.projectPane
                  ? `Opened Herdr project pane ${target.projectPane.paneId} for ${target.projectPane.projectRoot} and sent message to ${targetDisplay}`
                  : (inferredAsk ? `Reply sent to ${targetDisplay} (inferred from pending ask)` : `Message sent to ${targetDisplay}`) + (v0Target ? "\nPath: local." : ""),
              }, ...fullLocalTargetId(targetDisplay, recipient)],
              details: {
                ...deliveryDetails(result),
                ...(recipient && { target: recipient }),
                ...(v0Target && { path: "local" }),
                ...(effectiveReplyTo ? { replyTo: effectiveReplyTo } : {}),
                ...(target.projectPane ? { openedProjectPane: true, paneId: target.projectPane.paneId, projectRoot: target.projectPane.projectRoot } : {}),
              },
            };
          } catch (error) {
            return {
              content: [{ type: "text", text: `Failed to send: ${getErrorMessage(error)}` }],
              details: { error: true },
            };
          }
        }

        case "ask": {
          if ((!to && !cwd) || !message) {
            return {
              content: [{ type: "text", text: "Missing 'to' or 'cwd', or missing 'message' parameter" }],
              details: { error: true },
            };
          }

          if (replyWaiter || v0AskInFlight) {
            return {
              content: [{ type: "text", text: "Already waiting for a reply" }],
              details: { error: true },
            };
          }

          if (_signal?.aborted) {
            return {
              content: [{ type: "text", text: "Cancelled" }],
              details: { error: true },
            };
          }
          let replyPromise: Promise<Message> | null = null;
          let deliveryState = "created";
          let questionId: string | null = null;
          const generation = runtimeGeneration;
          let v0Target: { id: string; endpointEpoch: string } | undefined;
          let v0Source: LocalSessionInfo | undefined;

          try {
            if (openProjectPaneIfMissing && !cwd) {
              return {
                content: [{ type: "text", text: "openProjectPaneIfMissing requires a target cwd." }],
                details: { error: true },
              };
            }
            if (v0 && to && currentSessionId) {
              const sourceEpoch = v0.homeEpoch(currentSessionId);
              const sessions = await connectedClient.listSessions();
              const locals = sessions.filter((session): session is LocalSessionInfo => !session.remote);
              const from = locals.find(session => session.id === connectedClient.sessionId && session.address?.sessionId === currentSessionId);
              if (!from || from.v0HomeEpoch !== sourceEpoch || v0.homeEpoch(currentSessionId) !== sourceEpoch) {
                return { content: [{ type: "text", text: V0_REFUSAL_TEXT.changed }], details: { error: true, code: "changed" } };
              }
              v0Source = from;
              const plan = await prepareRoamTarget(to, from, locals, _signal);
              if (!getLiveContext(ctx, generation) || client !== connectedClient || !connectedClient.isConnected() ||
                  v0.homeEpoch(from.address!.sessionId) !== sourceEpoch) {
                return { content: [{ type: "text", text: V0_REFUSAL_TEXT.changed }], details: { error: true, code: "changed" } };
              }
              if (plan.kind === "refused") {
                return roamLookupRefusal(plan, to);
              }
              if (plan.kind === "local") {
                v0Target = plan.target;
                const selected = locals.find(session => session.id === plan.target.id && session.endpointEpoch === plan.target.endpointEpoch);
                if (selected) rememberResolvedSession(selected);
              }
              if (plan.kind === "remote") {
                if (!link && from.v0HomeEpoch === undefined) {
                  return { content: [{ type: "text", text: V0_REFUSAL_TEXT["not-configured"] }], details: { error: true, code: "not-configured" } };
                }
                const unsupported = remoteOptionsRefusal(remoteToolOptions(params));
                if (unsupported) return unsupported;
                if (!v0TextFits(message)) return v0TextLimitError();
                if (config.confirmSend && ctx.hasUI && !(await ctx.ui.confirm("Send message", `Send to "${plan.label}":\n\n${message}`))) {
                  return { content: [{ type: "text", text: "Message cancelled by user" }], details: {} };
                }
                if (!getLiveContext(ctx, generation) || client !== connectedClient || !connectedClient.isConnected() ||
                    (link ? !link.registerLink(from.address!.sessionId) : from.v0HomeEpoch === undefined) ||
                    v0.homeEpoch(from.address!.sessionId) !== from.v0HomeEpoch) {
                  return { content: [{ type: "text", text: V0_REFUSAL_TEXT.changed }], details: { error: true, code: "changed" } };
                }
                if (replyWaiter || v0AskInFlight) {
                  return { content: [{ type: "text", text: "Already waiting for a reply" }], details: { error: true } };
                }
                if (_signal?.aborted) return { content: [{ type: "text", text: "Cancelled" }], details: { error: true } };
                questionId = randomUUID();
                const question = { id: questionId, timestamp: Date.now(), text: message };
                const token = Symbol("v0-ask"), abort = new AbortController();
                const onAbort = () => abort.abort();
                _signal?.addEventListener("abort", onAbort, { once: true });
                v0AskInFlight = { token, abort };
                let result: V0RouteResult;
                try { result = await plan.ask(question, Math.min(askTimeoutMs, V0_ASK_MAX_MS), abort.signal); }
                catch { result = { kind: "unknown", id: question.id }; }
                finally {
                  _signal?.removeEventListener("abort", onAbort);
                  if (v0AskInFlight?.token === token) v0AskInFlight = null;
                }
                if (!getLiveContext(ctx, generation) || v0.homeEpoch(from.address!.sessionId) !== from.v0HomeEpoch) {
                  result = { kind: "unknown", id: question.id, ...v0RouteDetails(result) };
                }
                if (result.kind === "refused") return v0RouteRefusal(result, !!link);
                const route = v0RouteDetails(result);
                if (result.kind === "replied") {
                  let transcriptWarning = "";
                  try { pi.appendEntry("intercom_sent", { to: plan.label, message: { text: message }, messageId: question.id, timestamp: question.timestamp }); }
                  catch { transcriptWarning = V0_TRANSCRIPT_SAVE_FAILURE; }
                  try { pi.appendEntry("intercom_received", { from: plan.label, message: { text: result.text }, messageId: result.replyId, timestamp: Date.now() }); }
                  catch { transcriptWarning = V0_TRANSCRIPT_SAVE_FAILURE; }
                  const replyText = intercomTerminalText(result.text);
                  const body = link ? quoteIntercomBody(replyText) : replyText;
                  return { content: [{ type: "text", text: v0RouteText(`**Reply from ${plan.label}:**\n${body}`, route) + transcriptWarning }],
                    details: { delivery: "replied", messageId: question.id, replyId: result.replyId,
                      ...("target" in plan && { target: plan.target }), ...route } };
                }
                if (result.kind === "no_reply") {
                  return { content: [{ type: "text", text: v0RouteText(`No reply was received (ID ${result.id}).`, route) }],
                    details: { error: true, delivery: "no_reply", messageId: result.id, ...route } };
                }
                if (result.kind === "unknown") {
                  return { content: [{ type: "text", text: v0RouteText(`Delivery could not be confirmed (ID ${result.id}). Check the recipient before sending again.`, route) }],
                    details: { error: true, delivered: false, delivery: "unknown", messageId: result.id, outcomeKnown: false, retryable: false, ...route } };
                }
                return { content: [{ type: "text", text: "No reply was received." }], details: { error: true } };
              }
            }
            let target: DeliveryTarget;
            if (cwd) {
              target = await resolveCwdDeliveryTarget(connectedClient, { to, cwd, openProjectPaneIfMissing: v0Target ? false : openProjectPaneIfMissing, focus, signal: _signal });
              if (v0Target && target.id !== v0Target.id) {
                return { content: [{ type: "text", text: V0_REFUSAL_TEXT.changed }], details: { error: true, code: "changed" } };
              }
            } else {
              const resolved = v0Target?.id ?? await resolveSessionTarget(connectedClient, to!);
              if (!resolved) {
                return {
                  content: [{ type: "text", text: `Session "${to}" is not currently connected. Blocking asks are not queued; use send for a non-blocking mailbox delivery or retry after the session reconnects.` }],
                  details: { error: true },
                };
              }
              target = { id: resolved, label: to! };
            }
            const sendTo = target.id;
            const targetDisplay = target.projectPane ? target.label : to ?? target.label;
            if (_signal?.aborted) {
              return {
                content: [{ type: "text", text: "Cancelled" }],
                details: { error: true },
              };
            }
            if (sendTo === connectedClient.sessionId) {
              return {
                content: [{ type: "text", text: "Cannot message the current session" }],
                details: { error: true },
              };
            }
            if (replyWaiter || v0AskInFlight) {
              return {
                content: [{ type: "text", text: "Already waiting for a reply" }],
                details: { error: true },
              };
            }
            if (v0Source && (!getLiveContext(ctx, generation) || client !== connectedClient || !connectedClient.isConnected() ||
                !v0Source.address || v0?.homeEpoch(v0Source.address.sessionId) !== v0Source.v0HomeEpoch)) {
              return { content: [{ type: "text", text: V0_REFUSAL_TEXT.changed }], details: { error: true, code: "changed" } };
            }
            questionId = randomUUID();
            replyPromise = waitForReply(sendTo, questionId, _signal, () => connectedClient.cancelAsk(questionId!), () => latestDeliveryState(questionId, deliveryState));
            replyPromise.catch(() => undefined);
            const sendResult = await sendQuestion(connectedClient, sendTo, {
              messageId: questionId,
              text: message,
              attachments,
              replyTo,
              expectsReply: true,
              supersedes,
              retryOf,
              ...(v0Target ? { exactTarget: v0Target } : {}),
            });

            deliveryState = sendResult.delivery;
            if (!sendResult.delivered && !(hasRemoteReplyWaiter() && sendResult.delivery === "unknown")) {
              const edge = resolvedAddresses.get(sendTo)?.machineAlias;
              const errorText = sendResult.reason === "link-down" ? linkDownError(edge).message : sendResult.reason ?? "Session may not exist or has disconnected.";
              rejectReplyWaiter(new Error(`Message to "${targetDisplay}" was not delivered: ${errorText}`));
              if (replyPromise) {
                try {
                  await replyPromise;
                } catch {
                  // The waiter was already rejected above. Keep the delivery failure as the only error here.
                }
              }
              return {
                content: [{ type: "text", text: `Message to "${targetDisplay}" was not delivered: ${errorText}` }],
                details: { error: true, ...deliveryDetails(sendResult), ...(sendResult.reason === "link-down" ? { reason: "link-down", edge } : {}) },
              };
            }
            pi.appendEntry("intercom_sent", {
              to: targetDisplay,
              message: { text: message, attachments, replyTo, supersedes, retryOf },
              messageId: sendResult.id,
              timestamp: Date.now(),
            });
            const replyMessage = await replyPromise;
            const replyText = replyMessage.content.text;
            const replyAttachments = replyMessage.content.attachments?.length
              ? formatAttachments(replyMessage.content.attachments)
              : "";
            pi.appendEntry("intercom_received", {
              from: targetDisplay,
              message: { text: replyText, attachments: replyMessage.content.attachments },
              messageId: replyMessage.id,
              timestamp: replyMessage.timestamp,
            });
            const recipient = resolvedToolTarget(sendTo, sendResult);
            return {
              content: [{ type: "text", text: `**Reply from ${targetDisplay}:**\n${replyText}${replyAttachments}` }, ...fullLocalTargetId(targetDisplay, recipient)],
              details: {
                ...(recipient && { target: recipient }),
                ...(target.projectPane ? { openedProjectPane: true, paneId: target.projectPane.paneId, projectRoot: target.projectPane.projectRoot } : {}),
              },
            };
          } catch (error) {
            rejectReplyWaiter(toError(error));
            if (replyPromise) {
              try {
                await replyPromise;
              } catch {
                // The waiter is cleanup-only on this path. The real failure is the one from the outer catch.
              }
            }
            return {
              content: [{ type: "text", text: `Failed: ${getErrorMessage(error)}` }],
              details: { error: true, ...(questionId ? { messageId: questionId, deliveryState: latestDeliveryState(questionId, deliveryState) } : {}),
                ...((error as { reason?: string }).reason === "link-down" ? { reason: "link-down", edge: (error as { edge?: string }).edge }
                  : (error as { reason?: string }).reason === "missing-origin" ? { reason: "missing-origin" }
                  : (error as { reason?: string }).reason === "peer-revoked" ? { reason: "peer-revoked" } : {}) },
            };
          }
        }

        case "reply": {
          if (!message) {
            return {
              content: [{ type: "text", text: "Missing 'message' parameter" }],
              details: { error: true },
            };
          }

          try {
            const target = replyTracker.resolveReplyTarget({ to, replyTo });
            if (v0 && target.from.remote && remoteOptionsRefusal(remoteToolOptions({ ...params, replyTo: undefined }))) {
              return { content: [{ type: "text", text: "Remote intercom replies support text only; cwd, attachments, retry, and pane options are unavailable." }],
                details: { error: true, code: "unsupported" } };
            }
            if (target.from.id === connectedClient.sessionId) {
              return {
                content: [{ type: "text", text: "Cannot message the current session" }],
                details: { error: true },
              };
            }
            if (link && target.from.remote && !target.message.expectsReply && !target.message.linkAsk && !target.message.v0RelayAsk) {
              const pendingAdvice = !replyTo && replyTracker.listPending().length > 0
                ? "\nTo answer a pending ask, pass its message ID in replyTo." : "";
              return { content: [{ type: "text", text: `Message ${JSON.stringify(target.message.id)} was sent without an ask. Use a fresh remote send without replyTo.${pendingAdvice}` }],
                details: { error: true, code: "unsupported" } };
            }
            const generation = runtimeGeneration;
            if (target.message.v0RelayAsk || target.message.linkAsk || link && target.from.remote) {
              if (!v0TextFits(message)) return v0TextLimitError();
              const sent = { id: randomUUID(), timestamp: Date.now(), text: message };
              const askId = target.message.id;
              const result = await sendRoutedReply(connectedClient, ctx, generation, askId, sent, _signal, target.message.linkAsk);
              if (result.kind === "refused") {
                if (result.code === "asker-no-longer-waiting") dismissIncomingAsk(askId);
                return v0RouteRefusal(result, !!link);
              }
              const route = v0RouteDetails(result);
              if (result.kind !== "socket_delivered") {
                return { content: [{ type: "text", text: v0RouteText("The reply may have arrived. Check with the asker before replying again.", route) }],
                  details: { error: true, delivered: false, delivery: "unknown", messageId: sent.id, replyTo: askId,
                    outcomeKnown: false, retryable: false, ...route } };
              }
              dismissIncomingAsk(askId);
              const to = target.from.name || target.from.id;
              let transcriptWarning = "";
              try { pi.appendEntry("intercom_sent", { to, message: { text: message, replyTo: askId }, messageId: sent.id, timestamp: sent.timestamp }); }
              catch { transcriptWarning = V0_TRANSCRIPT_SAVE_FAILURE; }
              return { content: [{ type: "text", text: v0RouteText(`Reply sent to ${stripIntercomInvisibleCharacters(to)}`, route) + transcriptWarning }],
                details: { delivered: true, delivery: "socket_delivered", messageId: sent.id, replyTo: askId,
                  target: { machine: target.from.remote ? target.from.machineAlias : null, name: target.from.name ?? null,
                    id: target.from.address?.sessionId ?? target.from.id },
                  ...(target.message.linkAsk ? { replyPeer: { remote: true } } : {}), ...route } };
            }
            let replySource: { sessionId: string; epoch: number } | undefined;
            if (v0 && target.from.remote) {
              const ownSessionId = currentSessionId;
              const sessions = await connectedClient.listSessions();
              const from = sessions.find((session): session is LocalSessionInfo => !session.remote && session.id === connectedClient.sessionId && session.address?.sessionId === ownSessionId);
              if (!ownSessionId || !from || from.v0HomeEpoch === undefined || v0.homeEpoch(ownSessionId) !== from.v0HomeEpoch ||
                  !getLiveContext(ctx, generation) || client !== connectedClient || !connectedClient.isConnected()) {
                return { content: [{ type: "text", text: V0_REFUSAL_TEXT.changed }], details: { error: true, code: "changed" } };
              }
              replySource = { sessionId: ownSessionId, epoch: from.v0HomeEpoch };
            } else await resolveSessionTarget(connectedClient, target.from.id);
            let result: Awaited<ReturnType<IntercomClient["send"]>>;
            try {
              result = await connectedClient.send(target.from.id, {
                text: message,
                ...(replySource && attachments?.length === 0 ? {} : { attachments }),
                replyTo: target.message.id,
              });
            } catch (error) {
              if (!replySource) throw error;
              return {
                content: [{ type: "text", text: "The reply may have arrived. Check with the asker before replying again." }],
                details: { error: true, delivered: false, delivery: "unknown", outcomeKnown: false, retryable: false, replyTo: target.message.id },
              };
            }
            if (replySource && (!getLiveContext(ctx, generation) || client !== connectedClient || !connectedClient.isConnected() ||
                v0?.homeEpoch(replySource.sessionId) !== replySource.epoch)) {
              return { content: [{ type: "text", text: `Delivery could not be confirmed (ID ${result.id}). Check the recipient before sending again.` }],
                details: { error: true, delivered: false, delivery: "unknown", messageId: result.id, outcomeKnown: false, retryable: false } };
            }
            const replyPeer = target.from.remote ? { remote: true } : { remote: false, accent: target.from.accent };
            if (!result.delivered) {
              const errorText = result.reason ?? "Session may not exist or has disconnected.";
              if (result.reason === "Session not found" || result.reason === "The asker is no longer waiting.") {
                dismissIncomingAsk(target.message.id);
              }
              if (result.reason === "The asker is no longer waiting.") {
                return { content: [{ type: "text", text: result.reason }], details: deliveryDetails(result) };
              }
              return {
                content: [{ type: "text", text: `Reply to "${target.from.name || target.from.id}" was not delivered: ${errorText}` }],
                details: { ...deliveryDetails(result), replyPeer },
              };
            }
            dismissIncomingAsk(target.message.id);
            let transcriptWarning = "";
            try {
              pi.appendEntry("intercom_sent", {
                to: target.from.name || target.from.id,
                message: { text: message, attachments, replyTo: target.message.id },
                messageId: result.id,
                timestamp: Date.now(),
              });
            } catch (error) {
              if (!replySource) throw error;
              transcriptWarning = V0_TRANSCRIPT_SAVE_FAILURE;
            }
            return {
              content: [{ type: "text", text: `Reply sent to ${stripIntercomInvisibleCharacters(target.from.name || target.from.id)}${transcriptWarning}` }],
              details: { ...deliveryDetails(result), replyTo: target.message.id, replyPeer,
                target: resolvedToolTarget(target.from.id, result) ?? {
                  machine: target.from.remote ? target.from.machineAlias : null,
                  name: target.from.runtimeFallbackAlias ? null : target.from.name ?? null,
                  id: target.from.address?.sessionId ?? target.from.id,
                } },
            };
          } catch (error) {
            return {
              content: [{ type: "text", text: `Failed to reply: ${getErrorMessage(error)}` }],
              details: { error: true },
            };
          }
        }

        case "pending": {
          const pendingAsks = replyTracker.listPending();
          if (pendingAsks.length === 0) {
            return {
              content: [{ type: "text", text: "No unresolved inbound asks." }],
              details: {},
            };
          }

          const now = Date.now();
          const lines = pendingAsks.map(({ from, message, receivedAt }) => {
            const preview = intercomTerminalText(message.content.text).replace(/\s+/g, " ").slice(0, 80);
            const elapsedSeconds = Math.max(0, Math.floor((now - receivedAt) / 1000));
            const sender = stripIntercomInvisibleCharacters(from.name || from.id);
            const id = stripIntercomInvisibleCharacters(message.id);
            return `- ${sender} · ${id} · ${elapsedSeconds}s ago · ${preview}`;
          });
          return {
            content: [{ type: "text", text: `**Pending asks:**\n${lines.join("\n")}` }],
            details: {},
          };
        }

        default:
          return {
            content: [{ type: "text", text: `Unknown action: ${action}` }],
            details: { error: true },
          };
      }
    },
    renderCall(args, theme) {
      const action = typeof args.action === "string" ? args.action : "intercom";
      const target = typeof args.to === "string" && args.to.trim() ? args.to.trim() : undefined;
      const messagePreview = previewText(args.message, 96);
      const attachmentCount = Array.isArray(args.attachments) ? args.attachments.length : 0;
      let text = theme.fg("toolTitle", theme.bold("intercom "));
      text += theme.fg(action === "ask" ? "warning" : action === "reply" ? "success" : "accent", action);
      if (target) {
        text += " " + theme.fg("muted", "→") + " " + theme.fg("accent", target);
      }
      if (attachmentCount > 0) {
        text += " " + theme.fg("dim", `(${attachmentCount} attachment${attachmentCount === 1 ? "" : "s"})`);
      }
      if (messagePreview) {
        text += "\n  " + theme.fg("dim", messagePreview);
      }
      return new Text(text, 0, 0);
    },
    renderResult(result, { isPartial }, theme, context) {
      if (isPartial) {
        return new Text(theme.fg("warning", "Intercom working..."), 0, 0);
      }
      const details = result.details as { delivered?: boolean; error?: boolean; messageId?: string; reason?: string } | undefined;
      const failed = Boolean(context.isError || details?.error === true || details?.delivered === false);
      let text = failed ? theme.fg("error", "❌ ") : theme.fg("success", "✓ ");
      text += theme.fg(failed ? "error" : "text", firstTextContent(result));
      if (details?.messageId && !context.expanded) {
        text += theme.fg("dim", ` (${intercomTerminalText(details.messageId).slice(0, 8)})`);
      }
      if (details?.reason && context.expanded) {
        text += "\n" + theme.fg("dim", `Reason: ${intercomTerminalText(details.reason)}`);
      }
      return new Text(text, 0, 0);
    },
  }));

  function insertIntoEditor(ctx: ExtensionContext, text: string): boolean {
    if (!ctx.hasUI) return false;
    const ui = ctx.ui as { getEditorText?: () => string; setEditorText?: (text: string) => void };
    if (typeof ui.setEditorText !== "function") return false;
    const existing = typeof ui.getEditorText === "function" ? ui.getEditorText() : "";
    ui.setEditorText(existing.trim() ? `${existing.trimEnd()}\n\n${text}` : text);
    return true;
  }

  async function insertIntercomId(ctx: ExtensionContext): Promise<void> {
    const commandGeneration = runtimeGeneration;
    const liveContext = getLiveContext(ctx, commandGeneration);
    if (!liveContext) return;
    let contactClient: IntercomClient;
    try {
      contactClient = await ensureConnected("tool");
    } catch (error) {
      notifyIfLive(ctx, `Intercom unavailable: ${getErrorMessage(error)}`, "error", commandGeneration);
      return;
    }
    const sessionId = contactClient.sessionId;
    if (!sessionId || !getLiveContext(liveContext, commandGeneration)) return;
    const snippet = formatIntercomContactSnippet(sessionId);
    if (insertIntoEditor(liveContext, snippet)) {
      notifyIfLive(liveContext, `Inserted intercom contact target: ${sessionId}`, "info", commandGeneration);
      return;
    }
    notifyIfLive(liveContext, `Intercom contact target: ${sessionId}`, "info", commandGeneration);
  }

  async function setIntercomAlias(args: string, ctx: ExtensionContext): Promise<void> {
    const commandGeneration = runtimeGeneration;
    const liveContext = getLiveContext(ctx, commandGeneration);
    if (!liveContext) return;

    let alias = args.trim();
    const opensAliasInput = !alias || alias.toLowerCase() === "menu";
    if (opensAliasInput) {
      if (!liveContext.hasUI) {
        const currentAlias = pi.getSessionName()?.trim();
        notifyAliasCommand(
          liveContext,
          alias ? "The alias menu requires an interactive UI; use /alias <name>." : currentAlias ? `Session alias: ${currentAlias}` : "No session alias set. Use /alias <name>.",
          alias ? "warning" : "info",
          commandGeneration,
        );
        return;
      }

      const currentAlias = pi.getSessionName()?.trim();
      let entered: string | undefined;
      try {
        entered = await liveContext.ui.input(
          "Set session alias",
          currentAlias ? `Current alias: ${currentAlias}` : "Enter an alias",
        );
      } catch (error) {
        notifyAliasCommand(liveContext, `Unable to set session alias: ${getErrorMessage(error)}`, "error", commandGeneration);
        return;
      }
      if (entered === undefined) return;
      alias = entered.trim();
      if (!alias) {
        notifyAliasCommand(liveContext, "Session alias cannot be empty.", "warning", commandGeneration);
        return;
      }
    }

    if (!getLiveContext(liveContext, commandGeneration)) return;
    try {
      pi.setSessionName(alias);
    } catch (error) {
      notifyAliasCommand(liveContext, `Unable to set session alias: ${getErrorMessage(error)}`, "error", commandGeneration);
      return;
    }

    // Pi's session_info_changed event updates the built-in UI, but it is not
    // an ExtensionAPI event. Push the new identity directly so broker peers
    // see the alias without waiting for the idle name poll.
    syncPresenceIdentity(liveContext.sessionManager.getSessionId());
    notifyAliasCommand(liveContext, `Session alias set: ${alias}`, "info", commandGeneration);
  }

  async function openIntercomOverlay(ctx: ExtensionContext): Promise<void> {
    const overlayGeneration = runtimeGeneration;
    const liveContext = getLiveContext(ctx, overlayGeneration);
    if (!liveContext?.hasUI || (liveContext as ExtensionContext & { mode?: string }).mode !== "tui") return;

    let overlayClient: IntercomClient;
    try {
      overlayClient = await ensureConnected("overlay");
    } catch (error) {
      notifyIfLive(ctx, `Intercom unavailable: ${getErrorMessage(error)}`, "error", overlayGeneration);
      return;
    }
    if (!getLiveContext(ctx, overlayGeneration)) return;

    syncPresenceIdentity(ctx.sessionManager.getSessionId());

    let currentSession: SessionInfo;
    let sessions: SessionInfo[];
    let duplicates: Set<string>;
    try {
      const mySessionId = overlayClient.sessionId;
      const allSessions = await overlayClient.listSessions();
      if (!getLiveContext(ctx, overlayGeneration)) return;
      const foundCurrentSession = allSessions.find(s => s.id === mySessionId);
      if (!foundCurrentSession) {
        notifyIfLive(ctx, "Current session is missing from intercom session list", "error", overlayGeneration);
        return;
      }
      currentSession = foundCurrentSession;
      duplicates = duplicateSessionNames(allSessions);
      sessions = allSessions.filter(s => s.id !== mySessionId);
    } catch (error) {
      notifyIfLive(ctx, `Failed to list sessions: ${getErrorMessage(error)}`, "error", overlayGeneration);
      return;
    }

    const selectedSession = await ctx.ui.custom<SessionInfo | undefined>(
      (tui, theme, keybindings, done) => coverTranscript(tui, new SessionListOverlay(theme, keybindings, currentSession, sessions, done)),
      { overlay: true, overlayOptions: { width: 88 } }
    ).catch(() => undefined);

    if (!selectedSession || !getLiveContext(ctx, overlayGeneration)) return;

    try {
      overlayClient = await ensureConnected("overlay");
    } catch (error) {
      notifyIfLive(ctx, `Intercom unavailable: ${getErrorMessage(error)}`, "error", overlayGeneration);
      return;
    }
    if (!getLiveContext(ctx, overlayGeneration)) return;

    const targetLabel = formatSessionLabel(selectedSession, duplicates);

    const result = await ctx.ui.custom<ComposeResult>(
      (tui, theme, keybindings, done) => coverTranscript(tui, new ComposeOverlay(tui, theme, keybindings, selectedSession, targetLabel, overlayClient, done)),
      { overlay: true, overlayOptions: { width: 72 } }
    ).catch(() => undefined);

    if (result?.sent && result.messageId && result.text && getLiveContext(ctx, overlayGeneration)) {
      pi.appendEntry("intercom_sent", {
        to: selectedSession.name || selectedSession.id,
        message: { text: result.text },
        messageId: result.messageId,
        timestamp: Date.now(),
      });
      notifyIfLive(ctx, `Message sent to ${targetLabel}`, "info", overlayGeneration);
    }
  }

  pi.registerCommand("intercom", {
    description: "Open session intercom overlay",
    handler: async (_args, ctx) => openIntercomOverlay(ctx),
  });

  pi.registerCommand("intercom-id", {
    description: "Insert a stable pi-intercom handoff snippet for this session into the editor",
    handler: async (_args, ctx) => insertIntercomId(ctx),
  });

  pi.registerCommand("alias", {
    description: "Set the current session alias (usage: /alias <name> or /alias menu)",
    handler: async (args, ctx) => setIntercomAlias(args, ctx),
  });

  pi.registerShortcut("alt+m", {
    description: "Open session intercom",
    handler: async (ctx) => openIntercomOverlay(ctx),
  });
  // Incoming asks remain activation-local; automatic reload waits rather than persisting them.
  return {
    observeDelivery,
    hasPendingInboundAsks: () => replyTracker.listPending().length > 0,
    setAccent: accent => client?.updatePresence({ accent }),
  };
}
