import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CustomEditor, initTheme, ToolExecutionComponent, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Box, parseColor, stripTerminalSequences, visibleWidth, type TUI } from "@earendil-works/pi-tui";
import { flushLeft, type IconStyle } from "@spider/ui";
import { INTERCOM_EXTENSION_REGISTER_EVENT, INTERCOM_EXTENSION_REGISTRY_READY_EVENT, type IntercomExtensionChannel, type IntercomExtensionRegistration } from "@spider/intercom/extension-api";
import type { SessionInfo } from "@spider/intercom/types";
import type { ToolReply } from "@spider/ledger";
import { installTranscriptBands } from "../input-band/transcript.js";
import { withIntercomCards } from "../intercom-cards.js";
import { registerIntercomSessionNames } from "../intercom-session-names.js";
import { renderOrganismEntry, renderSpiderCall, renderSpiderResult } from "../render-result.js";
import { accentFixtureTheme } from "./fixtures/accent-theme.js";

const theme = accentFixtureTheme();
const tui = { requestRender() {} } as unknown as TUI;
let stop: () => void;
beforeEach(() => {
  initTheme("dark", false);
  stop = installTranscriptBands({ Box, CustomEditor, ToolExecutionComponent }, { inputBand: true, theme: () => theme, iconStyle: () => "text" });
});
afterEach(() => stop());

function column(row: string | undefined, text: string): number {
  const plain = stripTerminalSequences(row ?? "");
  const i = plain.indexOf(text);
  return i === -1 ? -1 : visibleWidth(plain.slice(0, i));
}

function pillColumn(row: string, label: string, color: "dim" | "success"): number {
  const sentinel = "\0";
  const sample = theme.style(sentinel, { fg: theme.colors[color], bg: parseColor("#101012"), bold: true, inverse: true });
  const start = sample.slice(0, sample.indexOf(sentinel));
  const at = row.lastIndexOf(start, row.indexOf(label));
  return at < 0 ? -1 : visibleWidth(row.slice(0, at));
}

function titleColumns(row: string, label: string, glyph: string, color: "dim" | "success") {
  return { pill: pillColumn(row, label, color), glyph: column(row, glyph), text: column(row, label) };
}

function spiderCard(args: Record<string, unknown>, details: unknown, style: IconStyle, width: number, outputPad = 1) {
  const card = new ToolExecutionComponent("spider", "id", args, { outputPad }, {
    renderCall: (params, _theme, ctx) => flushLeft(renderSpiderCall(params, theme, { ...ctx, iconStyle: style })),
    renderResult: (result, options, _theme, ctx) => flushLeft(renderSpiderResult(result, options, theme, { ...ctx, iconStyle: style })),
  }, tui, "/project");
  card.updateResult({ content: [], details, isError: false }, false);
  return card.render(width);
}

function intercomCards(style: IconStyle, sessionName?: (target: string) => string | undefined) {
  type Tool = Parameters<ExtensionAPI["registerTool"]>[0];
  const tools: Tool[] = [];
  const renderers: Parameters<ExtensionAPI["registerMessageRenderer"]>[1][] = [];
  const api = {
    registerTool: (tool: Tool) => tools.push(tool),
    registerMessageRenderer: (_name: string, render: typeof renderers[number]) => renderers.push(render),
  } as unknown as ExtensionAPI;
  const pi = withIntercomCards(api, () => style, "laptop", sessionName);
  for (const name of ["intercom", "contact_supervisor"]) pi.registerTool({ name } as Tool);
  pi.registerMessageRenderer("intercom_message", () => undefined);
  return { tools, incoming: renderers[0]! };
}

it("uses a live roster snapshot for names without querying the broker during rendering", async () => {
  const bus = new EventEmitter();
  const makeSession = (id: string, name?: string, runtimeFallbackAlias?: boolean): SessionInfo => (
    { id, name, cwd: "/project", model: "local/model", pid: 0, lastActivity: 0, startedAt: 0, runtimeFallbackAlias }
  );
  const named = makeSession("0190aa01-abcd", "spiderman");
  const unnamed = makeSession("0190bb02-abcd", "s-0190bb02", true);
  const listSessions = vi.fn(async () => [named, unnamed]);
  let registration!: IntercomExtensionRegistration;
  bus.on(INTERCOM_EXTENSION_REGISTER_EVENT, value => { registration = value; });
  const { lookup, dispose } = registerIntercomSessionNames({
    on(event, handler) { bus.on(event, handler); return () => { bus.off(event, handler); }; },
    emit(event, data) { bus.emit(event, data); },
  });
  bus.emit(INTERCOM_EXTENSION_REGISTRY_READY_EVENT);
  registration.onReady({ listSessions } as unknown as IntercomExtensionChannel);
  registration.onEvent({ type: "connection", connected: true });
  registration.onEvent({ type: "presence_update", session: { ...named, name: "review lead" } });
  await Promise.resolve();
  expect(lookup("0190aa01")).toBe("review lead");
  expect(lookup("0190bb02")).toBeUndefined();
  expect(lookup("0190")).toBeUndefined();
  expect(listSessions).toHaveBeenCalledTimes(1);
  registration.onEvent({ type: "session_left", sessionId: named.id });
  expect(lookup(named.id)).toBeUndefined();
  dispose();
  expect(bus.listenerCount(INTERCOM_EXTENSION_REGISTRY_READY_EVENT)).toBe(0);
});

for (const style of ["text", "nerd"] as const) {
  const execGlyph = style === "nerd" ? "\u{F0BCA}" : "◆";
  const runGlyph = style === "nerd" ? "\u{F167A}" : "◆";
  const intercomGlyph = style === "nerd" ? "\uEFC0" : "◆";
  const success = style === "nerd" ? "\u{F012C}" : "✓";
  const grid = { pill: 1, glyph: 2, text: 5 };

  describe(`${style} card grid`, () => {
    it.each([50, 100])("aligns exec title, prompt, exit status, and output at %i columns", width => {
      for (const padding of [0, 1]) {
        const rows = spiderCard({ action: "exec", code: "echo ready" }, { stdout: "finished", exitCode: 0 }, style, width, padding);
        const title = rows.find(row => row.includes("exec"))!;
        const prompt = rows.find(row => row.includes("echo ready"));
        const exit = rows.find(row => row.includes("exit 0"));
        expect.soft(titleColumns(title, "exec", execGlyph, "success")).toEqual(grid);
        expect.soft([column(prompt, "$"), column(exit, success)]).toEqual([grid.glyph, grid.glyph]);
        expect.soft([column(prompt, "echo ready"), column(exit, "exit 0"), column(rows.find(row => row.includes("finished")), "finished")]).toEqual([grid.text, grid.text, grid.text]);
      }
    });

    it.each([50, 100])("uses one prompt per batch command at %i columns", width => {
      const rows = spiderCard({ action: "batch", commands: [{ code: "echo first" }, { code: "echo second" }] }, [{ exitCode: 0 }, { exitCode: 0 }], style, width);
      for (const command of ["echo first", "echo second"]) {
        const row = rows.find(line => line.includes(command));
        expect.soft([column(row, "$"), column(row, command)]).toEqual([grid.glyph, grid.text]);
      }
    });

    it.each([50, 100])("aligns the running marker and instructions with the title at %i columns", width => {
      const rows = spiderCard({ action: "run" }, { run: { name: "compile", agent: "worker", status: "running", task: "Read the manifest\nCheck the output" } }, style, width);
      expect.soft(titleColumns(rows.find(row => row.includes("run"))!, "run", runGlyph, "dim")).toEqual(grid);
      const header = rows.find(row => row.includes("compile"));
      const task = rows.find(row => row.includes("Read the manifest"));
      expect.soft([column(header, "●"), column(task, "↳"), column(header, "compile"), column(task, "Read the manifest"), column(rows.find(row => row.includes("Check the output")), "Check the output")]).toEqual([2, 2, 5, 5, 5]);
    });

    it.each([50, 100])("aligns both intercom tools and incoming messages at %i columns", width => {
      const { tools, incoming } = intercomCards(style);
      for (const { name, renderCall, renderResult } of tools) {
        const card = new ToolExecutionComponent(name, "id", { action: "send", to: "review", message: "Check the manifest" }, {}, {
          renderCall: (args, _theme, ctx) => renderCall!(args, theme, ctx),
          renderResult: (result, options, _theme, ctx) => renderResult!(result, options, theme, ctx),
        }, tui, "/project");
        card.updateResult({ content: [{ type: "text", text: "Message sent\nAdditional line" }], details: { delivered: true }, isError: false }, false);
        const rows = card.render(width);
        const title = rows.find(row => row.includes(name))!;
        expect.soft(titleColumns(title, name, intercomGlyph, "dim")).toEqual(grid);
        expect.soft(stripTerminalSequences(title)).toContain(`${name}  ${name === "intercom" ? "send →  review " : "contact"}`);
        const status = rows.find(row => row.includes("Message sent"));
        expect.soft([column(status, success), column(status, "Message sent"), column(rows.find(row => row.includes("Additional line")), "Additional line")]).toEqual([2, 5, 5]);
      }
      const rows = incoming({ details: { from: { id: "review", name: "review" }, message: { content: { text: "Manifest ready\nTests passed" } } } } as Parameters<typeof incoming>[0],
        { expanded: true, outputPad: 1, keyText: () => "", keyHint: () => "" }, theme)!.render(width);
      const title = rows.find(row => row.includes("intercom"))!;
      expect.soft(titleColumns(title, "intercom", intercomGlyph, "dim")).toEqual(grid);
      expect.soft(stripTerminalSequences(title)).toContain("intercom  from  review  · laptop");
      expect.soft([column(rows.find(row => row.includes("Manifest ready")), "Manifest ready"), column(rows.find(row => row.includes("Tests passed")), "Tests passed")]).toEqual([5, 5]);
    });

    it.each(["send", "ask"])("shows the name or ID in intercom %s titles and receipts", action => {
      const target = "0190aa01";
      for (const [name, expected] of [["spiderman", "spiderman"], [undefined, target]]) {
        const { tools: [tool] } = intercomCards(style, to => to === target ? name : undefined);
        const args = { action, to: target };
        const card = new ToolExecutionComponent("intercom", "id", args, {}, {
          renderCall: (args, _theme, ctx) => tool!.renderCall!(args, theme, ctx),
          renderResult: (result, options, _theme, ctx) => tool!.renderResult!(result, options, theme, ctx),
        }, tui, "/project");
        const text = action === "send" ? `Message sent to ${target}` : `**Reply from ${target}:**\nI recorded ${target}.`;
        card.updateResult({ content: [{ type: "text", text }], details: { delivered: true }, isError: false }, false);
        const rows = card.render(80).map(stripTerminalSequences).join("\n");
        expect.soft(rows).toContain(`intercom  ${action} →  ${expected} `);
        expect.soft(rows).toContain(action === "send" ? `Message sent to  ${expected} ` : `Reply from  ${expected} :`);
        if (action === "ask") expect.soft(rows).toContain(`I recorded ${target}.`);
      }
    });

    it("separates a Spider title pill from its subject with padding and a space", () => {
      const rows = spiderCard({ action: "exec", on: "buildbox.invalid", code: "true" }, { exitCode: 0 }, style, 50).map(stripTerminalSequences);
      expect(rows.find(row => row.includes("exec"))).toContain("exec  on buildbox.invalid");
    });

    it.each([
      { to: "546bdfe9", details: { runName: "manifest", runId: "546bdfe9" }, target: "manifest" },
      { to: "546bdfe9", details: { runName: "", runId: "546bdfe9" }, target: "546bdfe9" },
      { to: "0190aa01", details: {}, target: "spiderman" },
      { to: "0190bb02", details: {}, target: "0190bb02" },
    ])("displays $target for a Spider message to $to", ({ to, details, target }) => {
      const args = { action: "message", to, message: "Check the manifest" };
      const sessionTargetName = (id: string) => id === "0190aa01" ? "spiderman" : undefined;
      const rows = renderSpiderResult({ details: { ...details, delivered: true } }, {}, theme, { args, iconStyle: style, sessionTargetName }).render(80);
      expect(rows.map(stripTerminalSequences)[0]).toContain(` ${target} · delivered`);
    });

    it("aligns Ledger list rows and receipt markers with the title", () => {
      const page = { rows: [{ id: "work-one", text: "Check the manifest", info: { displayNumber: 1, state: "ongoing", revision: 1, next: "Read the logs" } }] } satisfies ToolReply["details"];
      const rows = spiderCard({ action: "ledger", op: "list", state: "active" }, page, style, 50);
      const title = rows.find(row => row.includes("ledger"))!;
      expect(titleColumns(title, "ledger", style === "nerd" ? "\u{F082E}" : "◆", "dim")).toEqual(grid);
      expect(stripTerminalSequences(title)).toContain("ledger  list · active");
      expect([column(rows.find(row => row.includes("L1")), "●"), column(rows.find(row => row.includes("L1")), "L1")]).toEqual([2, 5]);
      expect(rows.join("\n")).toContain("Check the manifest");
      expect(rows.join("\n")).not.toContain("Read the logs");
      expect(spiderCard({ action: "ledger", op: "list", state: "active" }, page, style, 78).join("\n")).toContain("Read the logs");

      const receipt = { rows: [{ id: "work-one", text: "L1, revision 1", info: { displayNumber: 1, revision: 1, ownerRevision: 1 } }] } satisfies ToolReply["details"];
      const receiptRows = spiderCard({ action: "ledger", op: "add", goal: "Check the manifest", doneWhen: "Manifest verified", next: "Read the logs" }, receipt, style, 50);
      const receiptRow = receiptRows.find(row => row.includes("Check the manifest"));
      expect([column(receiptRow, success), column(receiptRow, "Check the manifest")]).toEqual([2, 5]);
    });

    it("adds the Ledger number to a live title after the result arrives", () => {
      const args = { action: "ledger", op: "add", goal: "Ship the catalog", doneWhen: "Done", next: "Run checks" };
      const card = new ToolExecutionComponent("spider", "id", args, { outputPad: 1 }, {
        renderCall: (params, _theme, ctx) => flushLeft(renderSpiderCall(params, theme, { ...ctx, iconStyle: style })),
        renderResult: (result, options, _theme, ctx) => flushLeft(renderSpiderResult(result, options, theme, { ...ctx, iconStyle: style })),
      }, tui, "/project");
      expect(card.render(78).map(stripTerminalSequences).join("\n")).not.toContain("L1");
      card.updateResult({ content: [{ type: "text", text: "work-one: L1, revision 1" }], details: { rows: [{ id: "work-one", text: "L1, revision 1", info: { displayNumber: 1, revision: 1, goal: "Ship the catalog", next: "Run checks", state: "next", done: 0, total: 2 } }] }, isError: false }, false);
      const rendered = card.render(78).map(stripTerminalSequences).join("\n");
      expect(rendered).toContain("add · L1");
      expect(rendered).toContain("Ship the catalog");
      expect(rendered).not.toContain("revision 1");
      expect(rendered).not.toContain("work-one");
    });

    it("aligns doctor and generic errors with the title text", () => {
      const args = { action: "control", command: "doctor" };
      for (const [details, status] of [[{ ok: false, lines: ["- storage: unavailable"] }, "issues found"], [{ error: "Not available" }, "Not available"]] as const) {
        const rows = renderSpiderResult({ details }, {}, theme, { args, iconStyle: style }).render(50);
        const marker = style === "nerd" ? "\u{F0156}" : "×";
        expect.soft([column(rows[0], marker), column(rows[0], status)]).toEqual([1, 4]);
        if ("lines" in details) expect.soft(column(rows[1], "storage")).toBe(4);
      }
    });

    it("aligns the marker-free import summary with the title text", () => {
      const rows = spiderCard({ action: "import" }, { imported: 1, skipped: 0, staged: 0, committed: 0 }, style, 50);
      for (const label of ["imported:", "skipped:", "staged:", "committed:"]) {
        expect.soft(column(rows.find(row => row.includes(label)), label)).toBe(5);
      }
    });

    it("aligns the organism title, status and text", () => {
      const rows = renderOrganismEntry({ data: { status: "completed", errors: [], memoryStaged: 0, skillsStaged: 0 } }, {}, theme, style).render(50);
      expect.soft(titleColumns(rows.find(row => row.includes("organism"))!, "organism", style === "nerd" ? "\u{F061A}" : "◆", "dim")).toEqual(grid);
      const status = rows.find(row => row.includes("completed"));
      expect.soft([column(status, success), column(status, "completed")]).toEqual([2, 5]);
    });
  });
}
