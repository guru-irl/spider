import type { AssistantMessage } from "@earendil-works/pi-ai";
import { AssistantMessageComponent, CustomEditor, initTheme } from "@earendil-works/pi-coding-agent";
import { Spacer, Text, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { accentFixtureTheme } from "../__tests__/fixtures/accent-theme.js";
import { installTranscriptBands } from "./transcript.js";

const theme = accentFixtureTheme();
const host = { AssistantMessageComponent, CustomEditor, Spacer, Text };
const message = (stopReason: AssistantMessage["stopReason"], errorMessage?: string, tool = false): AssistantMessage => ({
  role: "assistant", content: [{ type: "text", text: "A partial reply." }, ...(tool ? [{ type: "toolCall" as const, id: "call", name: "read", arguments: {} }] : [])],
  api: "openai-completions", provider: "test", model: "test", stopReason, errorMessage, timestamp: 0,
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
});
const assistant = (msg: AssistantMessage, pad = 1) => new AssistantMessageComponent(msg, false, undefined, "", pad);
const plain = (rows: string[]) => rows.map(row => stripTerminalSequences(row).trimEnd());
const notice = (rows: string[]) => plain(rows).at(-1)!.replace(/[]/gu, "");
let dispose: (() => void) | undefined;
function activate(iconStyle: "text" | "nerd" = "nerd") {
  dispose = installTranscriptBands(host, { inputBand: true, theme: () => theme, iconStyle: () => iconStyle });
  return dispose;
}
beforeAll(() => { initTheme("dark", false); });
afterEach(() => { dispose?.(); dispose = undefined; });

describe("assistant status notices", () => {
  it("shows a gray stopped pill and a dim by-you label for the default abort", () => {
    const reply = assistant(message("aborted", "Request was aborted"));
    activate();
    const rows = reply.render(80);
    expect(notice(rows)).toMatch(/^\s*\s+stopped\s+by you$/u);
    expect(rows.at(-1)).toContain("\x1b[38;2;155;155;156m");
    expect(rows.at(-1)).toContain("\x1b[48;2;");
    expect(plain(rows).slice(0, -1)).toEqual(["", " A partial reply.", ""]);
  });

  it("preserves a custom abort message", () => {
    activate();
    const rows = assistant(message("aborted", "Cancelled by policy")).render(80);
    expect(notice(rows)).toMatch(/^\s*\s+stopped\s+Cancelled by policy$/u);
  });

  it.each([
    ["error", "Network unavailable", /^\s*\s+error\s+Network unavailable$/u, "255;110;110"],
    ["length", undefined, /^\s*\s+truncated\s+The reply hit the length limit\.$/u, "255;203;107"],
  ] as const)("shows a coloured %s pill and its message", (reason, error, expected, color) => {
    activate();
    const rows = assistant(message(reason, error)).render(80);
    expect(notice(rows)).toMatch(expected);
    expect(rows.at(-1)).toContain(`\x1b[38;2;${color}m`);
    expect(rows.at(-1)).toContain("\x1b[48;2;");
  });

  it("retains Pi's unknown error message when no message was supplied", () => {
    activate();
    expect(notice(assistant(message("error")).render(80))).toMatch(/^\s*\s+error\s+Unknown error$/u);
  });

  it.each(["aborted", "error", "toolUse"] as const)("leaves a tool-call reply with stop reason %s unchanged", reason => {
    const reply = assistant(message(reason, "detail", true));
    const stock = reply.render(80);
    activate();
    expect(plain(assistant(message("aborted")).render(80)).at(-1)).toContain("stopped");
    expect(reply.render(80)).toEqual(stock);
  });

  it("styles truncation even if the reply contains tool calls", () => {
    activate();
    expect(notice(assistant(message("length", undefined, true)).render(80)))
      .toMatch(/^\s*\s+truncated\s+The reply hit the length limit\.$/u);
  });

  it.each([
    ["aborted", "stopped", "by you"],
    ["error", "error", "Unknown error"],
    ["length", "truncated", "The reply hit the length limit."],
  ] as const)("uses only the %s label in text mode", (reason, label, detail) => {
    activate("text");
    const row = plain(assistant(message(reason)).render(80)).at(-1)!;
    expect(row.replace(/\s+/gu, " ").trim()).toBe(`${label} ${detail}`);
    expect(row).not.toMatch(/[]/u);
  });

  it("leaves an unrecognized trailing component untouched", () => {
    const reply = assistant(message("aborted"));
    const content = (reply as unknown as { contentContainer: { children: unknown[] } }).contentContainer;
    (content.children.at(-1) as Text).setText("A host-specific notice");
    const stock = reply.render(80);
    activate();
    expect(plain(assistant(message("aborted")).render(80)).at(-1)).toContain("stopped");
    expect(reply.render(80)).toEqual(stock);
  });

  it("leaves malformed private message fields to the host", () => {
    const reply = assistant(message("aborted"));
    const internal = reply as unknown as { lastMessage: { content: unknown[] } };
    internal.lastMessage.content = [null];
    const stock = reply.render(80);
    activate();
    expect(reply.render(80)).toEqual(stock);
  });

  it("restores stock output for an existing reply on dispose", () => {
    const reply = assistant(message("aborted"));
    const stock = reply.render(80);
    const off = activate();
    expect(plain(reply.render(80)).at(-1)).toContain("stopped");
    off();
    expect(reply.render(80)).toEqual(stock);
  });

  it("fits narrow widths while retaining a long custom message", () => {
    activate();
    const reply = assistant(message("error", "one two three four five six seven eight"));
    const rows = reply.render(24);
    expect(rows.every(row => visibleWidth(row) <= 24)).toBe(true);
    expect(plain(rows).join(" ")).toContain("eight");
    expect(plain(rows).join(" ")).toContain("error");
  });
});
