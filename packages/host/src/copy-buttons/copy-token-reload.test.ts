import { AssistantMessageComponent, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { Markdown, Spacer, stripTerminalSequences, type Component, type MarkdownTheme } from "@earendil-works/pi-tui";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { disableCopyButtons, installCopyButtons } from "./index.js";

const identity = (text: string) => text;
const theme: MarkdownTheme = { heading: identity, link: identity, linkUrl: identity, code: identity, codeBlock: identity,
  codeBlockBorder: identity, quote: identity, quoteBorder: identity, hr: identity, listBullet: identity,
  bold: identity, italic: identity, strikethrough: identity, underline: identity };
const message: AssistantMessage = { role: "assistant", content: [{ type: "text", text: "Hello" }], api: "openai-completions", provider: "test", model: "test",
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  stopReason: "stop", timestamp: 0 };

it("uses new token decoration on an existing Markdown component", async () => {
  class Assistant extends AssistantMessageComponent {}
  const host = { AssistantMessageComponent: Assistant, ToolExecutionComponent, Markdown, Spacer };
  const options = { isFullscreen: () => true, copy: async () => {}, requestRender: () => {}, onError: () => {} };
  installCopyButtons(host, options);
  const assistant = new Assistant(message, false, theme, undefined, 0);
  const children = (assistant as unknown as { contentContainer: { children: Component[] } }).contentContainer.children;
  const md = children.find((child): child is Markdown => child instanceof Markdown)!;
  expect(md.render(80).map(stripTerminalSequences).join("\n")).toContain("Hello");
  vi.resetModules();
  vi.doMock("./block-layout.js", async load => {
    const layout = await load<typeof import("./block-layout.js")>();
    return { ...layout, markBlockEnd: (...args: Parameters<typeof layout.markBlockEnd>) => layout.markBlockEnd(...args).map(line => `${line} NEW`) };
  });
  try {
    const next = await import("./index.js");
    next.installCopyButtons(host, options);
    expect(md.render(80).map(stripTerminalSequences).join("\n")).toContain("Hello NEW");
  } finally { disableCopyButtons(host); vi.doUnmock("./block-layout.js"); vi.resetModules(); }
});
