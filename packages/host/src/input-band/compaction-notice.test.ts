import { CustomEditor, InteractiveMode, initTheme, type AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { Container, Spacer, Text, stripTerminalSequences } from "@earendil-works/pi-tui";
import { beforeAll, expect, it, onTestFinished } from "vitest";
import { accentFixtureTheme } from "../__tests__/fixtures/accent-theme.js";
import { installTranscriptBands } from "./transcript.js";

const theme = accentFixtureTheme();
const host = { InteractiveMode, CustomEditor, Spacer, Text };
type End = Extract<AgentSessionEvent, { type: "compaction_end" }>;
const ended = (fields: Partial<End>): End => ({ type: "compaction_end", reason: "manual", result: undefined, aborted: false, willRetry: false, ...fields });
const cancelled = ended({ aborted: true });
const failed = ended({ errorMessage: "Compaction failed: Summary service unavailable" });
const failureRow = /^\s*\s+error\s+Compaction failed: Summary service unavailable$/u;

function transcript(chatContainer = new Container()) {
  chatContainer.addChild(new Text("Earlier reply", 3, 0));
  const mode = Object.assign(Object.create(InteractiveMode.prototype) as {
    handleEvent(event: End): Promise<void>;
    showError(message: string): void;
  }, {
    isInitialized: true, ui: { requestRender() {} }, footer: { invalidate() {} }, programStatus: { handleEvent() {} },
    runtimeHost: { session: { settingsManager: { getShowTerminalProgress: () => false } } },
    chatContainer, outputPad: 3, flushCompactionQueue: async () => {},
  });
  return { mode, rows: () => chatContainer.render(80) };
}

const plain = (row: string) => stripTerminalSequences(row).trimEnd();
function activate(style: "nerd" | "text" = "nerd") {
  const off = installTranscriptBands(host, { inputBand: true, theme: () => theme, iconStyle: () => style });
  onTestFinished(() => off());
  return off;
}
beforeAll(() => { initTheme("dark", false); });

// A stop must keep the original position but lose Pi's generic Error prefix.
it("renders a manual cancellation as a red failure cross and message", async () => {
  const stock = transcript();
  await stock.mode.handleEvent(cancelled);
  activate();
  const f = transcript();
  await f.mode.handleEvent(cancelled);
  const rows = f.rows();
  expect(rows.slice(0, -1)).toEqual(stock.rows().slice(0, -1));
  expect(rows.map(plain)).toEqual(["   Earlier reply", "", "   \u{F0156}  Compaction cancelled"]);
  expect(rows.at(-1)).toContain("\x1b[38;2;255;110;110m\u{F0156}");
  expect(rows.at(-1)).toContain("\x1b[38;2;255;110;110mCompaction cancelled");
  expect(rows.at(-1)).not.toContain("\x1b[48;2;");
});

// A failure must use the reply error pill without coloring the detail red.
it("renders a manual failure as a red error pill and normal text", async () => {
  activate();
  const f = transcript();
  await f.mode.handleEvent(failed);
  const row = f.rows().at(-1)!;
  expect(plain(row)).toMatch(failureRow);
  expect(plain(row)).toMatch(/^ {4}/u);
  expect(row).toContain("\x1b[48;2;255;110;110m\x1b[1m\x1b[7m");
  expect(row).toContain(theme.fg("text", "Compaction failed: Summary service unavailable"));
});

it.each([
  ["cancellation", cancelled, "Compaction cancelled"],
  ["failure", failed, "error Compaction failed: Summary service unavailable"],
] as const)("shows the %s label without icons in text mode", async (_label, event, expected) => {
  activate("text");
  const f = transcript();
  await f.mode.handleEvent(event);
  expect(plain(f.rows().at(-1)!).trim().replace(/ +/gu, " ")).toBe(expected);
});

it.each([
  ["threshold", "Auto-compaction failed: Summary service unavailable"],
  ["overflow", "Context overflow recovery failed: Summary service unavailable"],
] as const)("uses the same pill for an automatic %s failure at Pi's indentation", async (reason, errorMessage) => {
  activate();
  const f = transcript();
  await f.mode.handleEvent(ended({ reason, errorMessage }));
  const row = f.rows().at(-1)!;
  expect(plain(row)).toMatch(/^  \s+error\s+/u);
  expect(row).toContain("\x1b[48;2;255;110;110m\x1b[1m\x1b[7m");
  expect(row).toContain(theme.fg("text", errorMessage));
});

it("does not restyle Pi's dim automatic cancellation", async () => {
  const event = ended({ reason: "threshold", aborted: true });
  const stock = transcript();
  await stock.mode.handleEvent(event);
  activate();
  const f = transcript();
  await f.mode.handleEvent(event);
  expect(f.rows()).toEqual(stock.rows());
  expect(plain(f.rows().at(-1)!)).toBe(" Auto-compaction cancelled");
});

it("leaves non-compaction errors and near-miss event text in Pi's style", async () => {
  const event = ended({ errorMessage: "Compaction failed unexpectedly: Summary service unavailable" });
  const stock = transcript();
  await stock.mode.handleEvent(event);
  stock.mode.showError("Compaction cancelled"); // Same text, but not a compaction event.
  activate();
  const f = transcript();
  await f.mode.handleEvent(event);
  f.mode.showError("Compaction cancelled");
  expect(f.rows()).toEqual(stock.rows());
  expect(f.rows().map(plain).slice(-3)).toEqual([
    "   Error: Compaction failed unexpectedly: Summary service unavailable", "", "   Error: Compaction cancelled",
  ]);
});

it("leaves a different spacer from Pi's expected one-row spacer untouched", async () => {
  class ExtraSpace extends Container {
    override addChild(child: Parameters<Container["addChild"]>[0]) {
      super.addChild(child instanceof Spacer ? new Spacer(2) : child);
    }
  }
  const stock = transcript(new ExtraSpace());
  await stock.mode.handleEvent(cancelled);
  activate();
  const f = transcript(new ExtraSpace());
  await f.mode.handleEvent(cancelled);
  expect(f.rows()).toEqual(stock.rows());
  expect(f.rows().map(plain).slice(-3)).toEqual(["", "", "   Error: Compaction cancelled"]);
});

it("returns existing notices to Pi on dispose and uses the new style on reload", async () => {
  const off = activate();
  const f = transcript();
  await f.mode.handleEvent(failed);
  expect(plain(f.rows().at(-1)!)).toMatch(failureRow);
  off();
  expect(plain(f.rows().at(-1)!)).toBe("   Error: Compaction failed: Summary service unavailable");
  activate("text");
  off(); // A retired session's disposer must not deactivate the new session.
  await f.mode.handleEvent(failed);
  expect(plain(f.rows().at(-1)!).trim().replace(/ +/gu, " ")).toBe("error Compaction failed: Summary service unavailable");
});
