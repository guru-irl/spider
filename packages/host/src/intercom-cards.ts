import { createHalfBox } from "./input-band/box.js";
import { cardTitleSeparator, isShippedToolCard, renderCardTitle } from "./input-band/card-title.js";
import { renderIntercomPill, type IntercomAccentLookup, type IntercomPillBackground } from "./intercom-pill.js";
import { cleanTargetLabel, type SessionTargetName } from "./intercom-session-names.js";
import { withClickExpansion } from "./message-click-expansion.js";
import type { ExtensionAPI, MessageRenderer, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import { intercomTerminalText } from "@spider/intercom/terminal-text";
import type { Message, SessionInfo } from "@spider/intercom/types";
import { cardDetailIndent, cardMarker, fitResultLines, flushLeft, icon, type IconStyle } from "@spider/ui";

export { localMachineLabel } from "../../herdr/src/machine-label.js";

function previewText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = intercomTerminalText(value).replace(/\s+/g, " ").trim();
  return text.length > 96 ? `${text.slice(0, 95)}…` : text || undefined;
}

type IntercomCommand = "intercom" | "contact_supervisor";
interface IntercomTarget { machine: string | null; name: string | null; id: string }
const RESOLVED_TARGET = Symbol("intercom-target");
interface IntercomRenderState { [RESOLVED_TARGET]?: IntercomTarget }

function readTarget(value: unknown): IntercomTarget | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { machine, name, id } = value as Partial<Record<keyof IntercomTarget, unknown>>;
  const clean = (text: unknown): text is string => typeof text === "string" && text.trim() !== ""
    && !/\p{Cc}/u.test(text) && intercomTerminalText(text) === text;
  const cleanLabel = (text: unknown): text is string => clean(text) && text === text.trim()
    && /[^\s\u2800\p{Default_Ignorable_Code_Point}]/u.test(text);
  if ((machine === null || cleanLabel(machine)) && (name === null || cleanLabel(name)) && clean(id)) return { machine, name, id };
}

function renderResolvedTarget(theme: Theme, background: IntercomPillBackground, target: IntercomTarget,
  ink: (text: string) => string, accentOf?: IntercomAccentLookup): string {
  const { machine, id } = target;
  const name = target.name ?? id.slice(0, 8);
  const prefix = machine === null ? "" : `${machine}/`;
  // Structured names are literal, unlike the URI-encoded legacy addresses.
  const pill = renderIntercomPill(theme, background, name, { name, id, remote: machine !== null }, accentOf);
  return pill === name ? ink(prefix + name) : (prefix ? ink(prefix) : "") + pill;
}

function callCard(
  command: IntercomCommand, args: Record<string, unknown>, theme: Theme,
  style: IconStyle, supervisor: string | undefined, sessionTargetName?: SessionTargetName, accentOf?: IntercomAccentLookup,
  resolvedTarget?: IntercomTarget,
): Component {
  const action = command === "intercom"
    ? typeof args.action === "string" ? args.action : "intercom"
    : typeof args.reason === "string" ? args.reason : "contact";
  const target = command === "intercom"
    ? typeof args.to === "string" ? args.to.trim() : undefined
    : supervisor;
  const targetLabel = target ? sessionTargetName?.(target) ?? cleanTargetLabel(target) : undefined;
  const targetText = resolvedTarget || targetLabel ? ` ${icon("text", "arrowRight")} ` : "";
  let suffix = "";
  const interview = args.interview && typeof args.interview === "object"
    ? args.interview as { title?: unknown } : undefined;
  if (command === "contact_supervisor" && typeof interview?.title === "string" && interview.title.trim()) {
    suffix += ` · ${interview.title.trim()}`;
  }
  const count = Array.isArray(args.attachments) ? args.attachments.length : 0;
  if (command === "intercom" && count) suffix += ` (${count} attachment${count === 1 ? "" : "s"})`;
  const preview = previewText(args.message);
  const { title, pill } = renderCardTitle(theme, command, command, style, { color: "dim", background: "toolPendingBg" });
  const muted = (text: string) => theme.fg("muted", text);
  const peer = resolvedTarget ? renderResolvedTarget(theme, "toolPendingBg", resolvedTarget, muted, accentOf)
    : targetLabel && renderIntercomPill(theme, "toolPendingBg", targetLabel, { id: target, name: targetLabel }, accentOf, { ink: muted });
  const details = peer && peer !== targetLabel
    ? muted(action + targetText) + peer + (suffix ? muted(suffix) : "")
    : muted(action + targetText + (targetLabel ?? "") + suffix);
  const rows = [` ${title}${cardTitleSeparator(pill)}${details}`];
  const indent = cardDetailIndent();
  if (preview) rows.push(indent + theme.fg("dim", preview));
  return { render: width => fitResultLines(rows, width, true, indent.length), invalidate() {} };
}

interface ResultDetails {
  delivered?: boolean;
  error?: boolean;
  messageId?: string;
  reason?: string;
  structuredReplyParseError?: string;
  path?: "local" | "direct" | `relay ${string}`;
  replyPeer?: { remote: boolean; accent?: string };
  target?: unknown;
  relaySkips?: readonly { relay: string; reason: "down" | "cannot reach the target" | "busy" }[];
}
interface ResultContent { content?: Array<{ type: string; text?: string }>; details?: unknown }

function failedResult(details: ResultDetails | undefined, isError: boolean): boolean {
  return isError || details?.error === true || details?.delivered === false;
}

function routeFromDetails(details: ResultDetails | undefined) {
  const path = details?.path;
  const prefix = "relay ";
  const alias = typeof path === "string" && path.startsWith(prefix) ? path.slice(prefix.length) : undefined;
  if (!alias && path !== "local" && path !== "direct") return undefined;
  const skips = details?.relaySkips ?? [];
  if (!Array.isArray(skips) || skips.some(skip => typeof skip?.relay !== "string" || typeof skip.reason !== "string")) return undefined;
  // Match v0RouteText on the raw result, before rewriting any display text.
  const suffix = ["", `Path: ${path}.`, ...skips.map(skip => `${skip.relay}: ${skip.reason}.`)].join("\n");
  return { alias, skips, suffix };
}

type NameSpan = [before: string, name: string, after: string, peer: Parameters<IntercomAccentLookup>[0]];

// Only the first line can be a generated receipt heading. Prefer an exact
// match with the typed target, then cover receipts that have no `to` argument.
function receiptName(heading: string, action: string | undefined, target?: string, displayTarget?: string): NameSpan | undefined {
  const span = (before: string, label: string, after: string, rename = action === "send"): NameSpan => {
    const name = rename && label === target ? displayTarget ?? label : label;
    return [before, name, after, { id: label === target ? target : undefined, name }];
  };
  if (action === "ask") {
    const match = /^(Reply from )(.+)(:)$/u.exec(heading);
    if (match) return span(match[1], match[2], match[3], true);
  }
  if (action === "send" || action === "reply") {
    const prefixes = action === "send" ? ["Message sent to ", "Reply sent to ", "Sent to "] : ["Reply sent to "];
    for (const before of prefixes) {
      if (!heading.startsWith(before)) continue;
      const rest = heading.slice(before.length);
      if (target && (rest === target || rest.startsWith(target + " ("))) return span(before, target, rest.slice(target.length));
      const suffix = before === "Sent to " ? " (broker accepted the message)."
        : before === "Reply sent to " && action === "send" ? " (inferred from pending ask)" : "";
      const after = suffix && rest.endsWith(suffix) ? suffix : "";
      const label = rest.slice(0, rest.length - after.length);
      if (label) return span(before, label, after);
    }
  }
  if (action === "send" || action === "ask" || action === "reply") {
    const before = action === "reply" ? 'Reply to "' : 'Message to "';
    const failure = '" was not delivered:';
    if (!heading.startsWith(before)) return;
    const rest = heading.slice(before.length);
    const end = target && rest.startsWith(target + failure) ? target.length : rest.indexOf(failure);
    if (end > 0) return span(before, rest.slice(0, end), rest.slice(end));
  }
}

function sessionListName(line: string, style: IconStyle, expanded: boolean): NameSpan | undefined {
  const bullet = `${icon("text", "bullet")} `;
  if (!line.startsWith(bullet)) return;
  const separator = line.indexOf(" — ", bullet.length);
  if (separator < 0) return;
  const label = line.slice(bullet.length, separator);
  const id = / \(([^()]*)\)$/u.exec(label);
  const name = id ? label.slice(0, id.index) : label;
  if (!name) return;
  const tail = line.slice(separator);
  const self = / \[self(?:, [^\]]*)?\]$/u.test(tail);
  const hideId = !expanded && id && name !== "Unnamed session";
  return [hideId ? `${icon(style, "bullet")} ` : bullet, name, (id && !hideId ? id[0] : "") + tail,
    { id: id?.[1], name, remote: self ? false : undefined }];
}

function resultCard(
  command: IntercomCommand, result: ResultContent, partial: boolean, expanded: boolean,
  isError: boolean, action: string | undefined, theme: Theme, style: IconStyle,
  target?: string, displayTarget?: string, accentOf?: IntercomAccentLookup, resolvedTarget?: IntercomTarget,
): Component {
  if (partial) {
    const text = command === "intercom" ? "Intercom working..." : "Waiting for supervisor...";
    return { render: width => [truncateToWidth(cardDetailIndent() + theme.fg("warning", text), width, "…")], invalidate() {} };
  }
  const details = result.details as ResultDetails | undefined;
  const failed = failedResult(details, isError);
  const parseMessage = details?.structuredReplyParseError;
  const parseWarning = typeof parseMessage === "string";
  const role = failed ? "failure" : parseWarning ? "warning" : "success";
  const color = failed ? "error" : parseWarning ? "warning" : "success";
  const routeVerb = action === "ask" ? "asked" : action === "send" ? "sent" : action === "reply" ? "replied" : undefined;
  const route = command === "intercom" && routeVerb ? routeFromDetails(details) : undefined;
  let content = result.content?.find(item => item.type === "text" && typeof item.text === "string")?.text ?? "";
  const strippedRoute = route !== undefined && content.endsWith(route.suffix);
  if (strippedRoute) content = content.slice(0, -route.suffix.length);
  content = intercomTerminalText(content).replace(/\*\*/g, "");
  if (!expanded) {
    // Change the display copy only; the original result remains model-facing.
    content = content.replace(/(^|[ \t]+)\(ID [^)]+\)([ \t]*)/gm, (_match, before: string, after: string) => before && after ? " " : "");
    if (action === "cancel" && details?.messageId) content = content.replaceAll(details.messageId, "message");
    if (action === "pending") content = content.replace(/^(- .+?) · [^\s·]+ · (\d+s ago · )/gm, "$1 · $2");
  }
  const marker = cardMarker(theme.fg(color, icon(style, role)));
  const indent = cardDetailIndent();
  const ink = (text: string) => theme.fg(failed ? "error" : "text", text);
  // Pi chooses its tool box paint from context.isError, not result details.
  const background = isError ? "toolErrorBg" : "toolSuccessBg";
  const list = action === "list" || action === "list-cwd";
  const rows = content.split("\n").map((line, index) => {
    const gutter = index === 0 ? marker : indent;
    const span = list ? sessionListName(line, style, expanded) : index === 0 ? receiptName(line, action, target, displayTarget) : undefined;
    if (!span) return gutter + ink(line);
    const [before, name, after, peer] = span;
    const quoted = before.endsWith('"') && after.startsWith('"');
    if (resolvedTarget && !quoted) {
      return gutter + ink(before) + renderResolvedTarget(theme, background, resolvedTarget, ink, accentOf) + (after ? ink(after) : "");
    }
    const remoteReceipt = !list && (details?.path === "direct" || route?.alias !== undefined);
    const replyPeer = action === "reply" ? details?.replyPeer : undefined;
    const pill = renderIntercomPill(theme, background, name, { ...peer, ...replyPeer,
      ...(remoteReceipt ? { remote: true } : {}) }, accentOf, { ink });
    if (pill === name) return gutter + ink(before + name + after);
    // The pill marks where the name starts and ends, so quotes around it are redundant on screen.
    const [lead, rest] = quoted ? [before.slice(0, -1), after.slice(1)] : [before, after];
    return gutter + ink(lead) + pill + (rest ? ink(rest) : "");
  });
  if (strippedRoute && route?.alias) {
    rows.push(indent + theme.fg("dim", `${icon(style, "arrowRight")} ${failed ? "tried" : routeVerb} via ${intercomTerminalText(route.alias)}`));
    for (const skip of route.skips) rows.push(indent + theme.fg("dim", intercomTerminalText(`${skip.relay} skipped: ${skip.reason}`)));
  }
  if (parseWarning) rows.push(`${indent}${theme.fg("warning", `Structured reply parse issue: ${intercomTerminalText(parseMessage)}`)}`);
  if (command === "intercom" && expanded && details?.reason) {
    rows.push(`${indent}${theme.fg("dim", `Reason: ${intercomTerminalText(details.reason)}`)}`);
  }
  return { render: width => fitResultLines(rows, width, true, indent.length), invalidate() {} };
}

interface IncomingDetails { from: SessionInfo; message: Message; replyCommand?: string; bodyText?: string }

class IncomingIntercomCard implements Component {
  private readonly bodyText: string;
  private collapsedPreview?: string;
  private wrappedBody?: { width: number; lines: string[] };

  constructor(
    private details: IncomingDetails, private theme: Theme, private collapsed: boolean,
    private style: IconStyle, private localMachineName: string, private accentOf?: IntercomAccentLookup,
  ) {
    this.bodyText = intercomTerminalText(details.bodyText || details.message.content.text);
  }
  invalidate(): void {}

  render(width: number): string[] {
    const { from, message, replyCommand } = this.details;
    const prefix = cardDetailIndent().slice(1);
    const bodyWidth = Math.max(1, width - prefix.length);
    const sender = intercomTerminalText(from.name || from.id.slice(0, 8));
    const machine = from.remote ? from.machineAlias : this.localMachineName;
    const { title, pill } = renderCardTitle(this.theme, "intercom", "intercom", this.style, { color: "dim", background: "customMessageBg" });
    const peer = renderIntercomPill(this.theme, "customMessageBg", sender, { ...from, remote: from.remote === true }, this.accentOf);
    const suffix = intercomTerminalText(` · ${machine}`);
    const muted = (text: string) => this.theme.fg("muted", text);
    const subject = peer === sender ? muted(`from ${sender}${suffix}`) : muted("from ") + peer + muted(suffix);
    const lines = [truncateToWidth(`${title}${cardTitleSeparator(pill)}${subject}`, width, "")];
    if (this.collapsed) {
      this.collapsedPreview ??= this.bodyText.replace(/\s+/g, " ").trim();
      lines.push(truncateToWidth(prefix + this.theme.fg("text", this.collapsedPreview), width, ""));
      return lines;
    }
    if (this.wrappedBody?.width !== bodyWidth) {
      this.wrappedBody = { width: bodyWidth, lines: wrapTextWithAnsi(this.bodyText, bodyWidth) };
    }
    for (const line of this.wrappedBody.lines) lines.push(truncateToWidth(prefix + this.theme.fg("text", line), width, ""));
    const details: string[] = [];
    if (replyCommand) {
      const hasReplyId = replyCommand.includes(`replyTo: ${JSON.stringify(message.id)}`);
      details.push(hasReplyId ? "To reply: use intercom for this message" : `To reply: ${replyCommand}`);
    }
    for (const attachment of message.content.attachments ?? []) details.push(`Attachment: ${attachment.name}`);
    if (message.provenance?.type === "extension_outbox") details.push(`Via extension: ${message.provenance.extensionName}`);
    if (message.replyTo && !message.expectsReply) details.push("In reply to a message");
    for (const detail of details) {
      for (const line of wrapTextWithAnsi(intercomTerminalText(detail), bodyWidth)) {
        lines.push(truncateToWidth(prefix + this.theme.fg("dim", line), width, ""));
      }
    }
    return lines;
  }
}

type RegisteredTool = Parameters<ExtensionAPI["registerTool"]>[0];
const INCOMING_MESSAGE_TYPE = "intercom_message";

/** Replace only presentation hooks; the fork keeps its execute and result objects. */
export function withIntercomCards(pi: ExtensionAPI, iconStyle: () => IconStyle, localMachineName: string,
  sessionTargetName?: SessionTargetName, accentOf?: IntercomAccentLookup): ExtensionAPI {
  // Pi restores saved messages before session_start on reload. The fork starts later.
  pi.registerMessageRenderer?.(INCOMING_MESSAGE_TYPE, withClickExpansion((message, options, theme) => {
    const details = message.details as IncomingDetails | undefined;
    if (!details) return undefined;
    const box = createHalfBox(options.outputPad ?? 1, text => theme.bg("customMessageBg", text), glyph => theme.fg("dim", glyph), true);
    box.addChild(new IncomingIntercomCard(details, theme, !options.expanded, iconStyle(), localMachineName, accentOf));
    return box;
  }));

  return new Proxy(pi, { get(target, key) {
    if (key === "registerTool") return (tool: RegisteredTool) => {
      if (!isShippedToolCard(tool.name) || tool.name === "spider") return target.registerTool(tool);
      const command = tool.name;
      const supervisor = process.env.PI_SUBAGENT_ORCHESTRATOR_TARGET?.trim();
      const wrapped: RegisteredTool = {
        ...tool,
        renderCall: (args, theme, context) => {
          const params = args && typeof args === "object" ? args as Record<string, unknown> : {};
          const state = context?.state as IntercomRenderState | undefined;
          return flushLeft(callCard(command, params, theme, iconStyle(), supervisor, sessionTargetName, accentOf, state?.[RESOLVED_TARGET]));
        },
        renderResult: (result, options, theme, context) => {
          const args = context.args as Record<string, unknown> | undefined;
          const action = typeof args?.action === "string" ? args.action : undefined;
          const to = typeof args?.to === "string" ? args.to.trim() : undefined;
          const details = result.details as ResultDetails | undefined;
          const resolvedTarget = command === "intercom" && (action === "send" || action === "ask" || action === "reply")
            && !options.isPartial && !failedResult(details, context.isError) ? readTarget(details?.target) : undefined;
          const state = context.state as IntercomRenderState | undefined;
          const previous = state?.[RESOLVED_TARGET];
          if (state && (previous?.id !== resolvedTarget?.id || previous?.name !== resolvedTarget?.name || previous?.machine !== resolvedTarget?.machine)) {
            state[RESOLVED_TARGET] = resolvedTarget;
            // Pi rebuilds the row synchronously; let the current result finish attaching first.
            queueMicrotask(() => context.invalidate());
          }
          return flushLeft(resultCard(command, result, options.isPartial, context.expanded ?? options.expanded,
            context.isError, action, theme, iconStyle(), to, to ? sessionTargetName?.(to) : undefined, accentOf, resolvedTarget));
        },
      };
      return target.registerTool(wrapped);
    };
    if (key === "registerMessageRenderer") return (name: string, renderer: MessageRenderer) => {
      // Keep the host renderer when the fork registers its own at session_start.
      if (name !== INCOMING_MESSAGE_TYPE) target.registerMessageRenderer(name, renderer);
    };
    const value = Reflect.get(target, key, target);
    return typeof value === "function" ? value.bind(target) : value;
  } });
}
