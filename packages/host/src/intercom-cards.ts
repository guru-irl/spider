import { createHalfBox } from "./input-band/box.js";
import { cardTitleSeparator, isShippedToolCard, renderCardTitle } from "./input-band/card-title.js";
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

function callCard(
  command: IntercomCommand, args: Record<string, unknown>, theme: Theme,
  style: IconStyle, supervisor: string | undefined, sessionTargetName?: SessionTargetName,
): Component {
  const action = command === "intercom"
    ? typeof args.action === "string" ? args.action : "intercom"
    : typeof args.reason === "string" ? args.reason : "contact";
  const target = command === "intercom"
    ? typeof args.to === "string" ? args.to.trim() : undefined
    : supervisor;
  const targetLabel = target ? sessionTargetName?.(target) ?? cleanTargetLabel(target) : undefined;
  let details = action + (targetLabel ? ` ${icon("text", "arrowRight")} ${targetLabel}` : "");
  const interview = args.interview && typeof args.interview === "object"
    ? args.interview as { title?: unknown } : undefined;
  if (command === "contact_supervisor" && typeof interview?.title === "string" && interview.title.trim()) {
    details += ` · ${interview.title.trim()}`;
  }
  const count = Array.isArray(args.attachments) ? args.attachments.length : 0;
  if (command === "intercom" && count) details += ` (${count} attachment${count === 1 ? "" : "s"})`;
  const preview = previewText(args.message);
  const { title, pill } = renderCardTitle(theme, command, command, style, { color: "dim", background: "toolPendingBg" });
  const rows = [` ${title}${cardTitleSeparator(pill)}${theme.fg("muted", details)}`];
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
  relaySkips?: readonly { relay: string; reason: "down" | "cannot reach the target" | "busy" }[];
}
interface ResultContent { content?: Array<{ type: string; text?: string }>; details?: unknown }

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

function nameReceiptTarget(text: string, action: string | undefined, target?: string, name?: string): string {
  if (!target || !name || name === target) return text;
  // Update only the generated heading, never mentions of the ID in a reply body.
  const end = text.indexOf("\n");
  const heading = end < 0 ? text : text.slice(0, end);
  const tail = end < 0 ? "" : text.slice(end);
  if (action === "ask" && heading === `Reply from ${target}:`) return `Reply from ${name}:${tail}`;
  if (action === "send") {
    for (const prefix of ["Message sent to ", "Reply sent to ", "Sent to "]) {
      const address = prefix + target;
      if (heading === address || heading.startsWith(address + " (")) {
        return prefix + name + heading.slice(address.length) + tail;
      }
    }
    const failed = `Message to "${target}" was not delivered:`;
    if (heading.startsWith(failed)) return `Message to "${name}" was not delivered:${heading.slice(failed.length)}${tail}`;
  }
  return text;
}

function resultCard(
  command: IntercomCommand, result: ResultContent, partial: boolean, expanded: boolean,
  isError: boolean, action: string | undefined, theme: Theme, style: IconStyle,
  target?: string, displayTarget?: string,
): Component {
  if (partial) {
    const text = command === "intercom" ? "Intercom working..." : "Waiting for supervisor...";
    return { render: width => [truncateToWidth(cardDetailIndent() + theme.fg("warning", text), width, "…")], invalidate() {} };
  }
  const details = result.details as ResultDetails | undefined;
  const failed = isError || details?.error === true || details?.delivered === false;
  const parseMessage = details?.structuredReplyParseError;
  const parseWarning = typeof parseMessage === "string";
  const role = failed ? "failure" : parseWarning ? "warning" : "success";
  const color = failed ? "error" : parseWarning ? "warning" : "success";
  const routeVerb = action === "ask" ? "asked" : action === "send" ? "sent" : action === "reply" ? "replied" : undefined;
  const route = command === "intercom" && routeVerb ? routeFromDetails(details) : undefined;
  let content = result.content?.find(item => item.type === "text" && typeof item.text === "string")?.text ?? "";
  const strippedRoute = route !== undefined && content.endsWith(route.suffix);
  if (strippedRoute) content = content.slice(0, -route.suffix.length);
  content = nameReceiptTarget(intercomTerminalText(content).replace(/\*\*/g, ""), action, target, displayTarget);
  if (!expanded) {
    // Change the display copy only; the original result remains model-facing.
    content = content.replace(/(^|[ \t]+)\(ID [^)]+\)([ \t]*)/gm, (_match, before: string, after: string) => before && after ? " " : "");
    if (action === "cancel" && details?.messageId) content = content.replaceAll(details.messageId, "message");
    if (action === "pending") content = content.replace(/^(- .+?) · [^\s·]+ · (\d+s ago · )/gm, "$1 · $2");
    if (action === "list" || action === "list-cwd") {
      // Named rows carry an ID prefix for disambiguation; keep it only if the name is missing.
      const bullet = `${icon("text", "bullet")} `;
      content = content.split("\n").map(line => {
        if (!line.startsWith(bullet)) return line;
        const separator = line.indexOf(" — ", bullet.length);
        if (separator < 0) return line;
        const label = line.slice(bullet.length, separator);
        const name = label.replace(/ \([^()]*\)$/, "");
        if (!name || name === label || name === "Unnamed session") return line;
        return `${icon(style, "bullet")} ${name}${line.slice(separator)}`;
      }).join("\n");
    }
  }
  const marker = cardMarker(theme.fg(color, icon(style, role)));
  const indent = cardDetailIndent();
  const rows = content.split("\n").map((line, index) => index === 0
    ? `${marker}${theme.fg(failed ? "error" : "text", line)}`
    : `${indent}${theme.fg(failed ? "error" : "text", line)}`);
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
    private style: IconStyle, private localMachineName: string,
  ) {
    this.bodyText = intercomTerminalText(details.bodyText || details.message.content.text);
  }
  invalidate(): void {}

  render(width: number): string[] {
    const { from, message, replyCommand } = this.details;
    const prefix = cardDetailIndent().slice(1);
    const bodyWidth = Math.max(1, width - prefix.length);
    const sender = from.name || from.id.slice(0, 8);
    const machine = from.remote ? from.machineAlias : this.localMachineName;
    const { title, pill } = renderCardTitle(this.theme, "intercom", "intercom", this.style, { color: "dim", background: "customMessageBg" });
    const subject = this.theme.fg("muted", intercomTerminalText(`from ${sender} · ${machine}`));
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
export function withIntercomCards(pi: ExtensionAPI, iconStyle: () => IconStyle, localMachineName: string, sessionTargetName?: SessionTargetName): ExtensionAPI {
  // Pi restores saved messages before session_start on reload. The fork starts later.
  pi.registerMessageRenderer?.(INCOMING_MESSAGE_TYPE, withClickExpansion((message, options, theme) => {
    const details = message.details as IncomingDetails | undefined;
    if (!details) return undefined;
    const box = createHalfBox(options.outputPad ?? 1, text => theme.bg("customMessageBg", text), glyph => theme.fg("dim", glyph), true);
    box.addChild(new IncomingIntercomCard(details, theme, !options.expanded, iconStyle(), localMachineName));
    return box;
  }));

  return new Proxy(pi, { get(target, key) {
    if (key === "registerTool") return (tool: RegisteredTool) => {
      if (!isShippedToolCard(tool.name) || tool.name === "spider") return target.registerTool(tool);
      const command = tool.name;
      const supervisor = process.env.PI_SUBAGENT_ORCHESTRATOR_TARGET?.trim();
      const wrapped: RegisteredTool = {
        ...tool,
        renderCall: (args, theme) => {
          const params = args && typeof args === "object" ? args as Record<string, unknown> : {};
          return flushLeft(callCard(command, params, theme, iconStyle(), supervisor, sessionTargetName));
        },
        renderResult: (result, options, theme, context) => {
          const args = context.args as Record<string, unknown> | undefined;
          const action = typeof args?.action === "string" ? args.action : undefined;
          const to = typeof args?.to === "string" ? args.to.trim() : undefined;
          return flushLeft(resultCard(command, result, options.isPartial, context.expanded ?? options.expanded,
            context.isError, action, theme, iconStyle(), to, to ? sessionTargetName?.(to) : undefined));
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
