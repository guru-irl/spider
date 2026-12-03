import { Theme, ToolExecutionComponent, type ExtensionAPI, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { colorToHex, parseColor, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { registerIntercomOnce } from "@spider/intercom";
import { localMachineLabel, withIntercomCards } from "../intercom-cards.js";
import { renderIntercomPill } from "../intercom-pill.js";
import { accentFixtureTheme } from "./fixtures/accent-theme.js";

const plain = { bg: (_: string, value: string) => value, fg: (_: string, value: string) => value, bold: (value: string) => value };
const marked = { bg: plain.bg, fg: (name: string, value: string) => `<${name}>${value}</${name}>`, bold: (value: string) => `<bold>${value}</bold>` };
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); vi.unstubAllEnvs(); });

async function fixture(initialStyle: "text" | "nerd", accentOf?: (peer: { id?: string; name?: string; remote?: boolean }) => string | undefined) {
  vi.stubEnv("PI_SUBAGENT_CHILD", "0");
  vi.stubEnv("PI_SUBAGENT_ORCHESTRATOR_TARGET", "planner");
  vi.stubEnv("PI_SUBAGENT_RUN_ID", "run");
  vi.stubEnv("PI_SUBAGENT_CHILD_AGENT", "worker");
  vi.stubEnv("PI_SUBAGENT_CHILD_INDEX", "1");
  vi.stubEnv("PI_SUBAGENT_SUPERVISOR_CHANNEL_DIR", "");
  const bus = new EventEmitter();
  const hooks = new Map<string, Function[]>();
  const tools: any[] = [], upstream: any[] = [];
  const renderers = new Map<string, Function>();
  let style = initialStyle;
  const pi: any = {
    events: { on(name: string, fn: (...args: any[]) => void) { bus.on(name, fn); return () => bus.off(name, fn); }, emit(name: string, data: unknown) { bus.emit(name, data); } },
    on(name: string, handler: Function) { hooks.set(name, [...hooks.get(name) ?? [], handler]); },
    registerTool(tool: any) { tools.push(tool); }, registerMessageRenderer(name: string, renderer: Function) { renderers.set(name, renderer); },
    registerCommand() {}, registerShortcut() {}, getAllTools: () => tools, getActiveTools: () => tools.map(tool => tool.name), setActiveTools() {},
    getSessionName: () => "alice", sendMessage() {}, appendEntry() {},
  };
  const context: any = { cwd: process.cwd(), mode: "rpc", hasUI: false, model: { id: "fixture" },
    sessionManager: { getSessionId: () => "fixture-session", getEntries: () => [] }, isIdle: () => true,
    ui: { notify() {}, setStatus() {} }, abort() {}, shutdown() {} };
  const presentation = withIntercomCards(pi, () => style, "Desk-Mac", id => id === "planner-id" ? "planner" : undefined, accentOf);
  const observed = new Proxy(presentation, { get(target, key, receiver) {
    if (key === "registerTool") return (tool: any) => { upstream.push(tool); target.registerTool(tool); };
    return Reflect.get(target, key, receiver);
  } });
  registerIntercomOnce(observed, async () => {});
  for (const start of [...hooks.get("session_start") ?? []]) await start({}, context);
  cleanups.push(async () => { for (const stop of [...hooks.get("session_shutdown") ?? []]) await stop({}, context); });
  return { tools, upstream, renderers, context, presentation, setStyle(value: "text" | "nerd") { style = value; } };
}

const lines = (component: any) => component.render(160).map((line: string) => line.trimEnd());
const messageLines = (component: any) => lines(component).slice(1, -1);
const call = (tool: any, args: object, theme: typeof plain | Theme = plain) => lines(tool.renderCall(args, theme, {})).join("\n");
const result = (tool: any, value: object, action: string, expanded = false, partial = false, theme = plain) =>
  lines(tool.renderResult(value, { isPartial: partial, expanded }, theme, { args: { action }, isError: false, expanded })).join("\n");

const local = { id: "local-session", name: "ben", cwd: "/project", model: "m", pid: 1, startedAt: 0, lastActivity: 0 };
const remote = { remote: true, id: "remote-session", address: { sessionId: "remote-session", scopeId: null }, machineId: "m", machineAlias: "peer", homeEpoch: 1, activationEpoch: "a", endpointEpoch: "e", name: "ben", cwd: "/remote", model: "m", startedAt: 0, lastActivity: 0 };
const message = { id: "msg-id", timestamp: 0, replyTo: "parent-id", provenance: { type: "extension_outbox", extensionId: "ext-id", extensionName: "Notifier", requestId: "req-id" }, content: { text: "First line\nSecond line", attachments: [{ type: "snippet", name: "note.txt", content: "details" }] } };

describe.each(["text", "nerd"] as const)("registered intercom cards in %s style", style => {
  const titleIcon = style === "nerd" ? "\uEFC0  " : "◆  ";
  const success = style === "nerd" ? "\u{F012C}  " : "✓  ";
  const failure = style === "nerd" ? "\u{F0156}  " : "×  ";
  const warning = style === "nerd" ? "\u{F002A}  " : "▲  ";
  const indent = "    ";
  const toolIndent = indent.slice(1);
  const resultIndent = "   ";

  it("renders send, ask, reply, and list calls with a bold title", async () => {
    const h = await fixture(style);
    const tool = h.tools.find(tool => tool.name === "intercom");
    for (const action of ["send", "ask", "reply"]) {
      expect(call(tool, { action, to: "planner", message: "hello\nthere" })).toBe(`${titleIcon}intercom · ${action} → planner\n${toolIndent}hello there`);
    }
    expect(call(tool, { action: "list" })).toBe(`${titleIcon}intercom · list`);
    const title = call(tool, { action: "send", to: "planner" }, marked);
    expect(title).toContain(`<toolTitle>${style === "nerd" ? "\uEFC0 " : "◆ "}</toolTitle>`);
    expect(title).toContain("<bold>intercom</bold>");
    expect(title).toContain("<muted>send → planner</muted>");
  });

  it("wraps title, preview, and result continuations under the text column", async () => {
    const h = await fixture(style);
    const tool = h.tools.find(tool => tool.name === "intercom");
    const width = 24;
    const title = tool.renderCall({ action: "send", to: "long-target-name", message: "alpha beta gamma delta epsilon zeta eta theta" }, plain, {}).render(width).map((line: string) => line.trimEnd());
    const previewRow = title.findIndex((line: string) => line.startsWith(`${toolIndent}alpha`));
    expect(previewRow).toBeGreaterThan(1);
    expect(title.slice(1, previewRow).every((line: string) => line.startsWith(toolIndent))).toBe(true);
    expect(title.length).toBeGreaterThan(previewRow + 1);
    expect(title.slice(previewRow + 1).every((line: string) => line.startsWith(toolIndent))).toBe(true);
    expect(title.every((line: string) => visibleWidth(line) <= width)).toBe(true);
    const ansi = { fg: (_: string, value: string) => `\x1b[34m${value}\x1b[39m`, bold: (value: string) => `\x1b[1m${value}\x1b[22m` };
    const styled = tool.renderCall({ action: "send", to: "long-target-name", message: "alpha beta gamma delta epsilon zeta eta theta" }, ansi, {}).render(width);
    const plainRows = styled.map((line: string) => stripTerminalSequences(line).trimEnd());
    const styledPreview = plainRows.findIndex((line: string) => line.startsWith(`${toolIndent}alpha`));
    expect(styledPreview).toBe(previewRow);
    expect(plainRows.slice(1, styledPreview).every((line: string) => line.startsWith(toolIndent))).toBe(true);
    expect(plainRows.slice(styledPreview + 1).every((line: string) => line.startsWith(toolIndent))).toBe(true);
    expect(styled.every((line: string) => visibleWidth(line) <= width)).toBe(true);
    const output = tool.renderResult({ content: [{ type: "text", text: "alpha beta gamma delta epsilon zeta\nmore alpha beta gamma delta" }], details: {} },
      { isPartial: false, expanded: true }, plain, { args: { action: "send" }, isError: false, expanded: true }).render(width);
    expect(output.slice(1).every((line: string) => line.startsWith(resultIndent))).toBe(true);
    expect(output.every((line: string) => visibleWidth(line) <= width)).toBe(true);
  });

  it("keeps tool calls and results within narrow widths", async () => {
    const h = await fixture(style);
    const tool = h.tools.find(tool => tool.name === "intercom");
    const value = { content: [{ type: "text", text: "結果計画計画 色付き本文 and a Unicode tail" }], details: {} };
    for (const width of [1, 2, 18, 31, 52]) {
      const callRows = tool.renderCall({ action: "send", to: "計画", message: "色付き本文 and a Unicode tail" }, plain, {}).render(width);
      const resultRows = tool.renderResult(value, { isPartial: false, expanded: true }, plain,
        { args: { action: "send" }, isError: false, expanded: true }).render(width);
      for (const line of [...callRows, ...resultRows]) {
        expect(visibleWidth(line), `width ${width}: ${JSON.stringify(line)}`).toBeLessThanOrEqual(width);
      }
    }
  });

  it("renders errors and warnings from both tools with monochrome glyphs", async () => {
    const h = await fixture(style);
    const cases = [
      { tool: "intercom", text: "not delivered", details: { error: true }, marker: failure },
      { tool: "intercom", text: "reply", details: { structuredReplyParseError: "invalid" }, marker: warning },
      { tool: "contact_supervisor", text: "reply", details: { structuredReplyParseError: "invalid" }, marker: warning },
      { tool: "contact_supervisor", text: "invalid reason", details: { error: true }, marker: failure },
    ];
    for (const item of cases) {
      const value = { content: [{ type: "text", text: item.text }], details: item.details };
      const before = structuredClone(value);
      const output = result(h.tools.find(tool => tool.name === item.tool), value, item.tool);
      expect(output.split("\n")[0]).toBe(`${item.marker}${item.text}`);
      expect(output).not.toContain("❌");
      expect(output).not.toContain("⚠️");
      expect(value).toEqual(before);
    }
  });

  it("aligns statuses and continuation rows, including failures and partial results", async () => {
    const h = await fixture(style);
    const tool = h.tools.find(tool => tool.name === "intercom");
    const value = { content: [{ type: "text", text: "Message sent to planner\nsecond line" }], details: { delivered: true, path: "relay box", targetMachine: "box", relaySkips: ["other"] } };
    const before = structuredClone(value);
    expect(result(tool, value, "send")).toBe(`${success}Message sent to planner\n${resultIndent}second line`);
    expect(result(tool, { content: [{ type: "text", text: "not delivered" }], details: { delivered: false } }, "send")).toBe(`${failure}not delivered`);
    expect(result(tool, value, "list", false, true)).toBe("   Intercom working...");
    expect(value).toEqual(before);
  });

  it("shows named list rows without session IDs while preserving the original result", async () => {
    const h = await fixture(style);
    const tool = h.tools.find(tool => tool.name === "intercom");
    const value = { content: [{ type: "text", text: "**Current session:**\n• alice (f00dbabe) — /project (m) [self]\n\n**Other sessions:**\n• bob (deadbeef) — /project (m)\n• Unnamed session (cafe1234) — /project (m)" }], details: {} };
    const before = structuredClone(value);
    const collapsed = result(tool, value, "list");
    expect(collapsed).toContain("alice — /project");
    expect(collapsed).toContain("bob — /project");
    expect(collapsed).not.toContain("f00dbabe");
    expect(collapsed).not.toContain("deadbeef");
    expect(collapsed).toContain("Unnamed session (cafe1234)");
    expect(result(tool, value, "list", true)).toContain("alice (f00dbabe)");
    expect(value).toEqual(before);
  });

  it("separates a relayed ask's route from its multiline reply", async () => {
    const h = await fixture(style);
    const tool = h.tools.find(tool => tool.name === "intercom");
    const value = {
      content: [{ type: "text", text: "**Reply from Alex:**\nFirst reply line\nSecond reply line\nPath: relay ridge.\nsummit: busy." }],
      details: { delivery: "replied", path: "relay ridge", targetMachine: "desk", relaySkips: [{ relay: "summit", reason: "busy" }] },
    };
    const before = structuredClone(value);
    const dim = (text: string) => `\x1b[2m${text}\x1b[22m`;
    const theme = { ...plain, fg: (role: string, text: string) => role === "dim" ? dim(text) : text };
    for (const expanded of [false, true]) {
      expect(result(tool, value, "ask", expanded, false, theme).split("\n")).toEqual([
        `${success}Reply from Alex:`,
        `${resultIndent}First reply line`,
        `${resultIndent}Second reply line`,
        `${resultIndent}${dim("→ asked via ridge")}`,
        `${resultIndent}${dim("summit skipped: busy")}`,
      ]);
    }
    expect(value).toEqual(before);
  });

  it("keeps route-like reply lines when the raw suffix is not an exact match", async () => {
    const h = await fixture(style);
    const tool = h.tools.find(tool => tool.name === "intercom");
    const details = { delivery: "replied", path: "relay ridge", relaySkips: [{ relay: "summit", reason: "busy" }] };
    for (const body of [
      "Path: **relay ridge**.\nsummit: busy.",
      "Path: relay ridge.\nsummit: down.",
      "Path: relay ridge.\nsummit: busy.\nFinal reply line.",
    ]) {
      const output = result(tool, { content: [{ type: "text", text: `Reply from Alex:\n${body}` }], details }, "ask");
      for (const line of body.replaceAll("**", "").split("\n")) expect(output).toContain(`${resultIndent}${line}`);
      expect(output).not.toContain("asked via ridge");
      expect(output).not.toContain("summit skipped: busy");
    }
  });

  it("shows the route once when transcript saving fails", async () => {
    const h = await fixture(style);
    const tool = h.tools.find(tool => tool.name === "intercom");
    const value = {
      content: [{ type: "text", text: "**Reply from Alex:**\nHello\nPath: relay ridge.\nsummit: busy.\nThe transcript entry could not be saved." }],
      details: { delivery: "replied", path: "relay ridge", relaySkips: [{ relay: "summit", reason: "busy" }] },
    };
    const output = result(tool, value, "ask");
    expect(output).toContain("The transcript entry could not be saved.");
    expect((output.match(/ridge/g) ?? [])).toHaveLength(1);
    expect((output.match(/summit/g) ?? [])).toHaveLength(1);
  });

  it.each([
    { action: "send", body: "Sent to Alex (broker accepted the message).", verb: "sent" },
    { action: "reply", body: "Reply sent to Alex", verb: "replied" },
  ])("renders the relayed $action route separately from its result", async ({ action, body, verb }) => {
    const h = await fixture(style);
    const tool = h.tools.find(tool => tool.name === "intercom");
    const value = {
      content: [{ type: "text", text: `${body}\nPath: relay ridge.\nsummit: busy.` }],
      details: { delivered: true, path: "relay ridge", relaySkips: [{ relay: "summit", reason: "busy" }] },
    };
    const before = structuredClone(value);
    const output = result(tool, value, action, false, false, marked);
    expect(output).toContain(`<dim>→ ${verb} via ridge</dim>`);
    expect(output).toContain("<dim>summit skipped: busy</dim>");
    expect(output).not.toContain("Path: relay ridge.");
    expect(output).not.toContain("summit: busy.");
    expect(value).toEqual(before);
  });

  it("describes a refused relay ask as an attempt, not a queued ask", async () => {
    const h = await fixture(style);
    const tool = h.tools.find(tool => tool.name === "intercom");
    const value = {
      content: [{ type: "text", text: "Relay busy. Nothing was queued.\nPath: relay ridge.\nsummit: busy." }],
      details: { error: true, code: "relay-busy", path: "relay ridge", relaySkips: [{ relay: "summit", reason: "busy" }] },
    };
    const output = result(tool, value, "ask", false, false, marked);
    expect(output).toContain("Relay busy. Nothing was queued.");
    expect(output).toContain("<dim>→ tried via ridge</dim>");
    expect(output).not.toContain("asked via ridge");
    expect(output).not.toContain("Path: relay ridge.");
  });

  it("leaves skips without a path as error lines on a refused ask", async () => {
    const h = await fixture(style);
    const tool = h.tools.find(tool => tool.name === "intercom");
    const value = {
      content: [{ type: "text", text: "No relay is reachable. Nothing was queued.\nsummit: down." }],
      details: { error: true, code: "no-relay", relaySkips: [{ relay: "summit", reason: "down" }] },
    };
    const output = result(tool, value, "ask", false, false, marked);
    expect(output).toContain("<error>summit: down.</error>");
    expect(output).not.toContain("skipped:");
  });

  it.each(["local", "direct"])("does not draw a route row for a %s ask", async path => {
    const h = await fixture(style);
    const tool = h.tools.find(tool => tool.name === "intercom");
    const value = {
      content: [{ type: "text", text: `Reply from Alex:\nNo updates.\nPath: ${path}.` }],
      details: { delivery: "replied", path },
    };
    expect(result(tool, value, "ask")).toBe(`${success}Reply from Alex:\n${resultIndent}No updates.`);
  });

  it("shows a too-short relay ask timeout as an error without a route row", async () => {
    const h = await fixture(style);
    const tool = h.tools.find(tool => tool.name === "intercom");
    const text = "The ask timeout is too short for a relay. At least 4001 ms must remain. Nothing was queued.";
    const value = { content: [{ type: "text", text }], details: { error: true, code: "ask-timeout-too-short" } };
    expect(result(tool, value, "ask")).toBe(`${failure}${text}`);
  });

  it("hides message IDs only in collapsed display without altering results", async () => {
    const h = await fixture(style);
    const tool = h.tools.find(tool => tool.name === "intercom");
    const id = "12345678-abcdef";
    const value = { content: [{ type: "text", text: `Queued (ID ${id}) for planner\n(ID ${id}) still pending` }], details: { delivered: true, messageId: id, path: "direct", targetMachine: "box", relaySkips: ["skip"] } };
    const before = structuredClone(value);
    expect(result(tool, value, "ask")).toBe(`${success}Queued for planner\n${resultIndent}still pending`);
    expect(result(tool, value, "ask", true)).toContain(id);
    expect(value).toEqual(before);
    const uncertain = { content: [{ type: "text", text: `Delivery could not be confirmed (ID ${id}). Check the recipient.` }], details: { delivered: false, messageId: id } };
    expect(result(tool, uncertain, "ask")).toBe(`${failure}Delivery could not be confirmed. Check the recipient.`);
    expect(result(tool, uncertain, "ask", true)).toContain(`(ID ${id}).`);
    const pending = { content: [{ type: "text", text: "Pending asks:\n- planner · abc123 · 5s ago · Please decide" }], details: {} };
    expect(result(tool, pending, "pending")).toContain("planner · 5s ago · Please decide");
    expect(result(tool, pending, "pending", true)).toContain("abc123");
    const cancel = { content: [{ type: "text", text: "Cancellation requested for abc123" }], details: { messageId: "abc123" } };
    expect(result(tool, cancel, "cancel")).toContain("Cancellation requested for message");
  });

  it("renders the supervisor call, warning and multiline reply with aligned rows", async () => {
    const h = await fixture(style);
    const tool = h.tools.find(tool => tool.name === "contact_supervisor");
    expect(call(tool, { reason: "need_decision", message: "please decide" })).toBe(`${titleIcon}contact_supervisor · need_decision → planner\n${toolIndent}please decide`);
    const warningResult = { content: [{ type: "text", text: "Reply from supervisor:\nUse stable API" }], details: { structuredReplyParseError: "invalid" } };
    expect(result(tool, warningResult, "contact_supervisor")).toBe(`${warning}Reply from supervisor:\n${resultIndent}Use stable API\n${resultIndent}Structured reply parse issue: invalid`);
    expect(result(tool, warningResult, "contact_supervisor", false, true)).toBe("   Waiting for supervisor...");
  });

  it("keeps correlation IDs out of expanded reply hints", async () => {
    const h = await fixture(style);
    const render = h.renderers.get("intercom_message")!;
    const replyCommand = `intercom({ action: "reply", replyTo: ${JSON.stringify(message.id)}, message: "..." })`;
    const details = { from: local, message, replyCommand };
    const before = structuredClone(details);
    const output = messageLines(render({ details }, { expanded: true }, plain)).join("\n");
    expect(output).toContain("To reply: use intercom for this message");
    expect(output).not.toContain(message.id);
    expect(details).toEqual(before);
  });

  it("renders local and remote messages in collapsed and expanded form", async () => {
    const h = await fixture(style);
    const render = h.renderers.get("intercom_message")!;
    for (const [from, machine] of [[local, "Desk-Mac"], [remote, "peer"]] as const) {
      const details = { from, message, replyCommand: "intercom reply" };
      const before = structuredClone(details);
      const collapsed = messageLines(render({ details }, { expanded: false }, plain));
      expect(collapsed).toEqual([` ${titleIcon}intercom · from ben · ${machine}`, `${indent}First line Second line`]);
      const expanded = messageLines(render({ details }, { expanded: true }, plain));
      expect(expanded[0]).toBe(` ${titleIcon}intercom · from ben · ${machine}`);
      for (const text of ["First line", "Second line", "To reply: intercom reply", "Attachment: note.txt", "Via extension: Notifier", "In reply to a message"]) expect(expanded).toContain(`${indent}${text}`);
      expect(expanded.join("\n")).not.toMatch(/msg-id|parent-id|ext-id|req-id|[╭╮╰╯│]/);
      const styledTitle = messageLines(render({ details }, { expanded: false }, marked))[0];
      expect(styledTitle).toContain(`<toolTitle>${style === "nerd" ? "\uEFC0 " : "◆ "}</toolTitle>`);
      expect(styledTitle).toContain("<bold>intercom</bold>");
      expect(details).toEqual(before);
    }
  });
});

// Give each shell a different background so a renderer that uses the wrong token fails.
const baseColors = Object.fromEntries(Object.entries(accentFixtureTheme().colors).map(([key, color]) => [key, colorToHex(color)]));
const pillTheme = new Theme({ ...baseColors, text: "#eeeeee", error: "#ff5555" } as ConstructorParameters<typeof Theme>[0], {
  toolPendingBg: "#101018", toolSuccessBg: "#091a14", toolErrorBg: "#201014", customMessageBg: "#131824",
} as ConstructorParameters<typeof Theme>[1], "truecolor");
const pink = "#ff79c6";
const plannerAccent = ({ id, name }: { id?: string; name?: string }) => id === "planner-id" || name === "planner" ? pink : undefined;
const unstyled = (row: string) => stripTerminalSequences(row);
const paintedName = (name: string, tint: string, ink = pink) =>
  pillTheme.style(` ${name} `, { fg: parseColor(tint), bg: parseColor(ink), italic: true, inverse: true });

it.each(["intercom", "contact_supervisor"])("paints the %s call target on the pending background", async command => {
  const h = await fixture("text", plannerAccent);
  const tool = h.tools.find(tool => tool.name === command);
  const args = command === "intercom" ? { action: "send", to: "planner-id" } : { reason: "need_decision" };
  const row = tool.renderCall(args, pillTheme, {}).render(80)[0];
  expect(row).toContain(paintedName("planner", "#45273e"));
  const before = unstyled(tool.renderCall(args, plain, {}).render(80)[0]).replace(" · ", "  ");
  expect(unstyled(row)).toBe(before.replace("planner", " planner "));
});

it.each([
  { name: "builder", tint: "#242c40", ink: "#eeeeee", label: "Desk-Mac", remote: false },
  { name: "tester", tint: "#472d48", ink: pink, label: "peer", remote: true },
])("paints the incoming name $name on the custom message background", async item => {
  const h = await fixture("text", peer => !peer.remote && peer.id === local.id ? "#6272a4" : undefined);
  const render = h.renderers.get("intercom_message")!;
  const details = { from: { ...(item.remote ? remote : local), id: local.id, name: item.name }, message };
  for (const expanded of [false, true]) {
    const row = render({ details }, { expanded }, pillTheme).render(80)[1];
    const expected = paintedName(item.name, item.tint, item.ink);
    // Pi restores the enclosing card background immediately after the pill.
    expect(row).toContain(expected.slice(0, expected.indexOf(` ${item.name} `) + item.name.length + 2));
    expect(unstyled(row).trimEnd()).toBe(`▌ ◆  intercom  from  ${item.name}  · ${item.label}`);
  }
});

it.each([
  { action: "send", text: "Message sent to planner-id", display: "Message sent to  planner ", to: "planner-id" },
  { action: "send", text: "Sent to planner-id (broker accepted the message).", display: "Sent to  planner  (broker accepted the message).", to: "planner-id" },
  { action: "send", text: "Reply sent to planner-id (inferred from pending ask)", display: "Reply sent to  planner  (inferred from pending ask)", to: "planner-id" },
  { action: "reply", text: "Reply sent to planner", display: "Reply sent to  planner " },
  { action: "reply", text: "Reply sent to planner-id", name: "planner-id", display: "Reply sent to  planner-id ", to: "planner-id" },
  { action: "ask", text: "**Reply from planner-id:**\nMessage sent to planner-id\nplanner", display: "Reply from  planner :", to: "planner-id" },
  { action: "send", text: 'Message to "planner-id" was not delivered: busy', display: "Message to  planner  was not delivered: busy", to: "planner-id", isError: true },
  { action: "send", text: 'Message to "planner-id" was not delivered: busy', display: "Message to  planner  was not delivered: busy", to: "planner-id", delivered: false },
  { action: "ask", text: 'Message to "planner-id" was not delivered: busy', name: "planner-id", display: "Message to  planner-id  was not delivered: busy", to: "planner-id", isError: true },
])("paints only the $action receipt heading for $text", async ({ action, text, display, to, name = "planner", isError = false, delivered }) => {
  const h = await fixture("text", plannerAccent);
  const tool = h.tools.find(tool => tool.name === "intercom");
  const value = { content: [{ type: "text", text }], details: { delivered } };
  const before = structuredClone(value);
  const failed = isError || delivered === false;
  const options = { isPartial: false, expanded: true };
  const component = tool.renderResult(value, options, pillTheme, { args: { action, to }, isError, expanded: true });
  const [heading, ...body] = component.render(160);
  expect(heading).toContain(paintedName(name, isError ? "#51273b" : "#3f2f3b"));
  expect(unstyled(heading)).toBe(`${failed ? "×" : "✓"}  ${display}`);
  if (failed) {
    expect(heading).toContain(pillTheme.fg("error", "Message to "));
    expect(heading).toContain(pillTheme.fg("error", " was not delivered: busy"));
  }
  expect(body.map(unstyled)).toEqual(text.split("\n").slice(1).map(line => `   ${line}`));
  expect(body.join("")).not.toContain("\x1b[3m");
  expect(value).toEqual(before);
  for (const width of [40, 80]) {
    expect(component.render(width).every((line: string) => visibleWidth(line) <= width)).toBe(true);
  }
});

function registeredCard(): ToolDefinition {
  let tool!: ToolDefinition;
  const pi = withIntercomCards({ registerTool(value: ToolDefinition) { tool = value; } } as ExtensionAPI,
    () => "text", "desk.invalid");
  pi.registerTool({ name: "intercom" } as ToolDefinition);
  return tool;
}

it.each([
  { action: "send", text: "Message sent to legacy-id", machine: null, name: "lark", display: "Message sent to lark" },
  { action: "send", text: "Sent to legacy-id (broker accepted the message).", machine: "relay.invalid", name: "tern", display: "Sent to relay.invalid/tern (broker accepted the message)." },
  { action: "send", text: "Reply sent to legacy-id (inferred from pending ask)", machine: null, name: "lark", display: "Reply sent to lark (inferred from pending ask)" },
  { action: "reply", text: "Reply sent to legacy-id", machine: null, name: "lark", display: "Reply sent to lark" },
  { action: "ask", text: "**Reply from legacy-id:**\nMessage sent to legacy-id", machine: "relay.invalid", name: null, display: "Reply from relay.invalid/12345678:\n   Message sent to legacy-id" },
])("names the resolved target in $text", ({ action, text, machine, name, display }) => {
  const value = { content: [{ type: "text", text }], details: { target: { machine, name, id: "12345678-9abc" } } };
  const before = structuredClone(value);
  expect(result(registeredCard(), value, action)).toBe(`✓  ${display}`);
  expect(value).toEqual(before);
});

it("leaves the legacy receipt alone when target metadata is absent or invalid", () => {
  const tool = registeredCard();
  const content = [{ type: "text", text: "Message sent to legacy-id" }];
  const valid = { machine: null, name: "lark", id: "12345678-9abc" };
  for (const target of [undefined, [], { name: "lark" }, { ...valid, id: 1 }, { ...valid, id: "" },
    { ...valid, machine: "\u009brelay.invalid" }, { ...valid, name: "bad\nname" }, { ...valid, id: "123\t45678" }]) {
    expect(result(tool, { content, details: { target } }, "send")).toBe("✓  Message sent to legacy-id");
  }
});

const invalidTargetLabels = [
  { kind: "bidi override", value: "a\u202eb.invalid" },
  { kind: "bidi isolate", value: "a\u2066b.invalid" },
  { kind: "zero-width space", value: "a\u200bb.invalid" },
  { kind: "leading space", value: " fern.invalid" },
  { kind: "braille blank", value: "\u2800" },
  { kind: "joiner only", value: "\u200d" },
  { kind: "non-joiner and selector only", value: "\u200c\ufe0f" },
  { kind: "text selector only", value: "\ufe0e" },
];
for (const field of ["name", "machine"] as const) {
  it.each(invalidTargetLabels)(`leaves the legacy receipt alone for ${field} with $kind`, ({ value }) => {
    const content = [{ type: "text", text: "Message sent to legacy-id" }];
    const target = { machine: null, name: "lark", id: "12345678-9abc", [field]: value };
    expect(result(registeredCard(), { content, details: { target } }, "send")).toBe("✓  Message sent to legacy-id");
  });
}

it("renders literal target names without interpreting encoded address text", () => {
  const tool = registeredCard();
  const value = { content: [{ type: "text" as const, text: "Sent to legacy-id (broker accepted the message)." }],
    details: { target: { machine: "relay.invalid", name: "%1B%20/tern", id: "12345678-9abc" } } };
  const row = tool.renderResult!(value, { isPartial: false, expanded: false }, pillTheme,
    { args: { action: "send" }, isError: false, expanded: false } as never).render(160)[0];
  expect(unstyled(row)).toBe("✓  Sent to relay.invalid/ %1B%20/tern  (broker accepted the message).");
});

it("redraws a Pi tool row once for a resolved target without duplicating its receipt", async () => {
  const tool = registeredCard();
  const args = { action: "send", to: "relay.invalid/legacy-id" };
  const requestRender = vi.fn();
  // Use Pi's real call/result lifecycle, with a plain theme and no terminal.
  const row = new ToolExecutionComponent("intercom", "target-test", args, {}, {
    renderShell: "self",
    renderCall: (args, _theme, ctx) => tool.renderCall!(args, plain as unknown as Theme, ctx),
    renderResult: (value, options, _theme, ctx) => tool.renderResult!(value, options, plain as unknown as Theme, ctx),
  }, { requestRender } as unknown as ConstructorParameters<typeof ToolExecutionComponent>[5], "/project");
  expect(row.render(160)).toContain("◆  intercom · send → relay.invalid/legacy-id");
  const value = { content: [{ type: "text" as const, text: "Sent to old.invalid/legacy-id (broker accepted the message)." }],
    details: { target: { machine: "relay.invalid", name: "tern", id: "12345678-9abc" } }, isError: false };
  row.updateResult(value);
  await Promise.resolve();
  const expected = ["", "◆  intercom · send → relay.invalid/tern", "✓  Sent to relay.invalid/tern (broker accepted the message)."];
  expect(row.render(160)).toEqual(expected);
  expect(requestRender).toHaveBeenCalledTimes(1);
  row.updateResult(structuredClone(value));
  row.setExpanded(true);
  await Promise.resolve();
  expect(row.render(160)).toEqual(expected);
  expect(requestRender).toHaveBeenCalledTimes(1);
});

it.each(["list", "list-cwd"])("paints %s rows using the self accent and preserving the visible labels", async action => {
  const h = await fixture("text", ({ id }) => id === "feedface" ? "#50fa7b" : id === "planner-id" ? pink : undefined);
  const tool = h.tools.find(tool => tool.name === "intercom");
  const value = { content: [{ type: "text", text: "Current session:\n• reviewer (feedface) — /project (m) [self, working]\nOther sessions:\n• planner (planner-id) — /project (m) [same cwd]" }] };
  const before = structuredClone(value);
  for (const expanded of [false, true]) {
    const options = { isPartial: false, expanded };
    const context = { args: { action }, isError: false, expanded };
    const component = tool.renderResult(value, options, pillTheme, context);
    const rows = component.render(80);
    expect(rows[1]).toContain(paintedName("reviewer", "#194b2b", "#50fa7b"));
    expect(rows[3]).toContain(paintedName("planner", "#3f2f3b"));
    const baseline = tool.renderResult(value, options, plain, context).render(80);
    expect(rows.map(unstyled)).toEqual(baseline.map((line: string) => line.replace(/(?<=• )(reviewer|planner)/, " $1 ")));
    for (const width of [40, 80]) expect(component.render(width).every((line: string) => visibleWidth(line) <= width)).toBe(true);
  }
  expect(value).toEqual(before);
});

it("pills only the name of a machine/name address, in the colour the incoming card uses", async () => {
  const h = await fixture("text", peer => peer.remote ? undefined : pink);
  const tool = h.tools.find(tool => tool.name === "intercom");
  const render = h.renderers.get("intercom_message")!;
  const bare = (background: Parameters<typeof renderIntercomPill>[1], name: string) =>
    renderIntercomPill(pillTheme, background, name, { name, remote: true });
  // The incoming card already shows the bare name and the machine separately.
  const incoming = render({ details: { from: { ...remote, machineAlias: "build-box", name: "tester" }, message } }, { expanded: false }, pillTheme).render(80)[1];
  const sender = bare("customMessageBg", "tester");
  expect(incoming).toContain(sender.slice(0, sender.indexOf(" tester ") + 8));

  const callRow = tool.renderCall({ action: "send", to: "build-box/tester" }, pillTheme, {}).render(80)[0];
  expect(callRow).toContain(pillTheme.fg("muted", "build-box/") + bare("toolPendingBg", "tester"));

  const context = (action: string, isError = false) => ({ args: { action, to: "build-box/tester" }, isError, expanded: false });
  const receipt = (text: string, isError = false) => tool.renderResult({ content: [{ type: "text", text }] },
    { isPartial: false, expanded: false }, pillTheme, context("send", isError)).render(80)[0];
  const sent = receipt("Message sent to build-box/tester");
  expect(sent).toContain(pillTheme.fg("text", "build-box/") + bare("toolSuccessBg", "tester"));
  const failed = receipt('Message to "build-box/tester" was not delivered: busy', true);
  expect(failed).toContain(pillTheme.fg("error", "build-box/") + bare("toolErrorBg", "tester"));
  expect(unstyled(failed).trimEnd()).toBe("×  Message to build-box/ tester  was not delivered: busy");

  const value = { content: [{ type: "text", text: "Other sessions:\n• build-box/tester (t1) — /checks (m)\n• build-box/my%20agent (a1) — /checks (m)" }] };
  const before = structuredClone(value);
  const rows = tool.renderResult(value, { isPartial: false, expanded: false }, pillTheme, context("list")).render(80);
  expect(rows[1]).toContain(pillTheme.fg("text", "build-box/") + bare("toolSuccessBg", "tester"));
  // Intercom URI-encodes remote names; the pill shows and hashes the decoded name.
  expect(rows[2]).toContain(bare("toolSuccessBg", "my agent"));
  expect(rows.slice(1, 3).map(unstyled).map((row: string) => row.trimEnd()))
    .toEqual(["   • build-box/ tester  — /checks (m)", "   • build-box/ my agent  — /checks (m)"]);
  expect(value).toEqual(before);
});

it("fits styled calls and incoming messages with wide names at 40 and 80 columns", async () => {
  const h = await fixture("text", () => pink);
  const tool = h.tools.find(tool => tool.name === "intercom");
  const render = h.renderers.get("intercom_message")!;
  const name = "計画".repeat(16);
  const call = tool.renderCall({ action: "send", to: name, message: "A longer message that needs room to wrap in the card." }, pillTheme, {});
  const incoming = render({ details: { from: { ...local, name }, message } }, { expanded: true }, pillTheme);
  for (const width of [40, 80]) {
    expect([...call.render(width), ...incoming.render(width)].every((line: string) => visibleWidth(line) <= width)).toBe(true);
  }
});

const cleanBody = "First line\nSecond\tline";
const bodyWithControls = "First\x1b]52;!;!\x07 line\x1b[99J\x1b\nSecond\x1bPfixture\x1b\\\x9b0m\x00\tline";

it("does not pass incoming message body controls to the terminal", async () => {
  const h = await fixture("text");
  const render = h.renderers.get("intercom_message")!;
  for (const expanded of [false, true]) {
    for (const override of [false, true]) {
      const details = { from: local, message: { ...message, content: { text: override ? "Fallback" : bodyWithControls } }, bodyText: override ? bodyWithControls : undefined };
      const clean = { from: local, message: { ...message, content: { text: cleanBody } } };
      const before = JSON.stringify(details);
      expect(JSON.stringify(messageLines(render({ details }, { expanded }, plain)))).toBe(JSON.stringify(messageLines(render({ details: clean }, { expanded }, plain))));
      expect(JSON.stringify(details)).toBe(before);
    }
  }
});

it("does not pass message controls through the tool call or result renderer", async () => {
  const h = await fixture("text");
  for (const name of ["intercom", "contact_supervisor"]) {
    const tool = h.tools.find(tool => tool.name === name);
    expect(JSON.stringify(call(tool, { action: "reply", message: bodyWithControls }))).toBe(JSON.stringify(call(tool, { action: "reply", message: cleanBody })));
    const value = { content: [{ type: "text", text: bodyWithControls }], details: {} };
    const clean = { content: [{ type: "text", text: cleanBody }], details: {} };
    expect(JSON.stringify(result(tool, value, "ask", true))).toBe(JSON.stringify(result(tool, clean, "ask", true)));
    expect(value.content[0].text === bodyWithControls).toBe(true);
  }
});

it("draws half edges in the custom-message color without a filled edge row", async () => {
  const h = await fixture("text");
  const render = h.renderers.get("intercom_message")!;
  const theme = { ...plain, bg: (_: string, value: string) => `\x1b[48;2;16;16;18m${value}\x1b[49m` };
  const rows = render({ details: { from: local, message } }, { expanded: false, outputPad: 1 }, theme).render(42);
  expect(rows[0]).toBe(`▖\x1b[38;2;16;16;18m${"▄".repeat(41)}\x1b[39m`);
  expect(rows[1]).toMatch(/^▌\x1b\[48;2;16;16;18m ◆  intercom/u);
  expect(rows[2]).toMatch(/^▌\x1b[\s\S]*m +\x1b\[49m$/u);
  expect(rows[3]).toMatch(/^▌\x1b\[48;2;16;16;18m {4}First line Second line/u);
  expect(rows.at(-1)).toBe(`▘\x1b[38;2;16;16;18m${"▀".repeat(41)}\x1b[39m`);
});

it.each(["nerd", "text"] as const)("puts the %s intercom icon inside a themed title pill in both directions", async style => {
  const h = await fixture(style);
  const theme = accentFixtureTheme();
  const glyph = style === "nerd" ? "\uEFC0" : "◆";
  const paint = { fg: theme.colors.dim, bg: parseColor("#101012"), bold: true, inverse: true };
  const tool = h.tools.find(tool => tool.name === "intercom");
  expect(call(tool, { action: "list" }, theme)).toContain(theme.style(`${glyph}  intercom `, paint));
  const render = h.renderers.get("intercom_message")!;
  const title = messageLines(render({ details: { from: local, message } }, { expanded: false }, theme))[0];
  expect(title).toContain(theme.style(` ${glyph}  intercom `, paint).slice(0, -"\x1b[39m".length));
});

it("uses the short hostname without changing its case", () => {
  expect(localMachineLabel(() => "Desk-Mac.local")).toBe("Desk-Mac");
  expect(localMachineLabel(() => "box-alpha")).toBe("box-alpha");
  expect(localMachineLabel(() => "")).toBe("(unknown machine)");
});

it("uses the current icon style for registered tool and incoming-message renderers", async () => {
  const h = await fixture("text");
  const render = h.renderers.get("intercom_message")!;
  const tool = h.tools.find(tool => tool.name === "intercom");
  const details = { from: local, message };
  expect(call(tool, { action: "list" })).toBe("◆  intercom · list");
  expect(messageLines(render({ details }, { expanded: false }, plain))[0]).toBe(" ◆  intercom · from ben · Desk-Mac");
  h.setStyle("nerd");
  expect(call(tool, { action: "list" })).toBe("\uEFC0  intercom · list");
  expect(messageLines(render({ details }, { expanded: false }, plain))[0]).toBe(" \uEFC0  intercom · from ben · Desk-Mac");
  expect(render({}, { expanded: false }, plain)).toBeUndefined();
});

it("preserves upstream execute and parameters and never mutates its result", async () => {
  const h = await fixture("text");
  const tool = h.tools.find(tool => tool.name === "intercom");
  const original = h.upstream.find(tool => tool.name === "intercom");
  for (const key of Object.keys(original)) {
    if (key !== "renderCall" && key !== "renderResult") expect(tool[key]).toBe(original[key]);
  }
  const output = await tool.execute("fixture", { action: "send", message: "hello" }, new AbortController().signal, undefined, h.context);
  expect(output.content[0].text).toBe("Missing 'to' or 'cwd', or missing 'message' parameter");
  expect(output.details).toMatchObject({ error: true });
  const before = structuredClone(output);
  result(tool, output, "send");
  expect(output).toEqual(before);
});

it("accounts for the Nerd pad cell in error and warning result widths", async () => {
  const h = await fixture("text");
  const cases = [
    { tool: "intercom", details: { error: true }, text: "not delivered" },
    { tool: "contact_supervisor", details: { structuredReplyParseError: "invalid" }, text: "reply" },
  ];
  for (const item of cases) {
    const tool = h.tools.find(tool => tool.name === item.tool);
    const value = { content: [{ type: "text", text: item.text }], details: item.details };
    h.setStyle("text");
    const text = result(tool, value, item.tool).split("\n")[0];
    h.setStyle("nerd");
    const nerd = result(tool, value, item.tool).split("\n")[0];
    expect(visibleWidth(nerd)).toBe(visibleWidth(text));
  }
});

it("passes unrelated tool and message renderers through unchanged", async () => {
  const h = await fixture("text");
  const unrelated = { name: "other", execute: vi.fn(), renderCall: vi.fn(), renderResult: vi.fn() };
  const renderer = vi.fn();
  h.presentation.registerTool(unrelated as never);
  h.presentation.registerMessageRenderer("other_message", renderer);
  expect(h.tools.at(-1)).toBe(unrelated);
  expect(h.renderers.get("other_message")).toBe(renderer);
});

it("keeps cards within the given widths", async () => {
  const h = await fixture("nerd");
  const render = h.renderers.get("intercom_message")!;
  const details = { from: local, message: { ...message, content: { text: "色付き本文 and a Unicode tail 計画計画" } } };
  for (const expanded of [false, true]) for (const width of [1, 2, 18, 31, 52]) {
    for (const line of render({ details }, { expanded }, plain).render(width)) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
  }
});
