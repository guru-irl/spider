import { stripTerminalSequences, visibleWidth, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { afterEach, expect, it, vi } from "vitest";
import { writeFileSync } from "node:fs";
import type { ThemeAdapter } from "../agents/types.js";
import { DecisionScreen, type DecisionId, type DecisionView } from "./decision-screen.js";
import { StatusScreen, type StatusSeenSnapshot, type StatusView } from "./status-screen.js";

const now = 72 * 60_000;
const report: StatusView = {
  sessionId: "stock", sessionName: "spiderman", createdAt: now - 12 * 60_000,
  report: {
    headline: "Stock API changes are underway; release is on hold.",
    done: ["Profiled the endpoint."], now: ["Check the release path.", "Compare cache reads."],
    next: ["Finish stock alerts."], risks: ["Counts may be stale."],
  },
};
const peer: StatusView = {
  sessionId: "alerts", sessionName: "stock alerts", createdAt: now - 2 * 60_000,
  report: { headline: "The alert tests are ready.", done: [], now: ["Review alert coverage."], next: ["Send the draft."] },
};
const waiting = [{ id: "D1" as const, title: "Cache strategy" }, { id: "D2" as const, title: "Release timing" }];
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const dispose of cleanups.splice(0)) dispose();
  vi.useRealTimers();
});

function fixture(options: {
  reports?: readonly StatusView[];
  previousView?: StatusSeenSnapshot;
  height?: number;
  sessionName?: string;
  shortcutHint?: string;
  pullRequests?: readonly import("./status-pull-request.js").StatusPullRequest[];
} = {}) {
  let reports = options.reports ?? [report];
  let decisions: readonly { id: DecisionId; title: string }[] = waiting;
  const height = options.height ?? 38;
  const effects: string[] = [];
  const screen = new StatusScreen({
    readStatus: () => reports, readOpen: () => decisions, readPullRequests: () => options.pullRequests ?? [],
    currentSessionId: "stock", previousView: options.previousView,
    openDecision: id => effects.push(id), close: () => effects.push("closed"), height: () => height, now: () => now, requestRender() {},
    theme: { fg: (_, text) => text, bg: (_, text) => text, bold: text => text, glyph: "*" },
    projectPath: "~/code/shop-api", sessionName: options.sessionName ?? "spiderman", shortcutHint: options.shortcutHint,
  });
  cleanups.push(() => screen.dispose());
  const rows = (width = 80) => screen.render(width).map(stripTerminalSequences);
  return {
    rows, rawRows: (width: number) => screen.render(width), effects, key: (data: string) => screen.handleInput(data),
    change(next: readonly StatusView[], open: { id: DecisionId; title: string }[]) {
      reports = next;
      decisions = open;
      screen.refresh();
    },
    mouse(type: TuiMouseEvent["type"], x: number, y: number, wheelDelta?: number) {
      return screen.handleMouse({ type, button: type === "wheel" ? "none" : "left", x, y, width: 80, height,
        screenX: x, screenY: y, shift: false, alt: false, ctrl: false, wheelDelta });
    },
  };
}

it.each([60, 100])("shows one Status header at %i columns, with or without a report", width => {
  const current = fixture().rows(width).map(row => row.trim());
  expect(current.slice(0, 3)).toEqual(["Status · spiderman · updated 12m ago", "", report.report.headline]);
  expect(current.join("\n")).not.toMatch(/~\/code\/shop-api|current session/u);

  const empty = fixture({ reports: [], sessionName: "" }).rows(width).map(row => row.trim());
  expect(empty.slice(0, 3)).toEqual(["Status · Untitled session", "", "No status report yet."]);
  expect(empty.join("\n")).not.toContain("~/code/shop-api");
});

it.each([60, 100])("puts one blank row between the Status body and footer at %i columns", width => {
  for (const reports of [[], [report]]) {
    for (const shortcutHint of [undefined, "Option+Shift+S"]) {
      for (const height of [5, 38]) {
        const app = fixture({ reports, height, shortcutHint });
        app.change(reports, []);
        const rows = app.rows(width).map(row => row.trim());
        const lastBodyLine = height === 5
          ? reports.length ? report.report.headline : "No status report yet."
          : reports.length ? "• Counts may be stale." : "No status report yet.";
        const end = rows.indexOf(lastBodyLine);
        expect(end, rows.join("\n")).toBeGreaterThan(0);
        const footer = shortcutHint ? "Esc close   Option+Shift+S open from chat" : "Esc close";
        expect(rows.slice(end + 1, rows.findLastIndex(Boolean) + 1)).toEqual(["", footer]);
        expect(rows).toHaveLength(height);
      }
    }
  }
});

it.each([
  [100, "Esc close   ↑↓ focus   Enter open decision   Option+Shift+S open from chat"],
  [60, "Esc close   ↑↓ focus   Enter open decision"],
  [24, "Esc close   ↑↓ focus"],
  [12, "Esc close"],
])("fits waiting-decision hints in priority order at %i columns", (width, expected) => {
  const app = fixture({ shortcutHint: "Option+Shift+S" });
  expect(app.rows(width).find(row => row.includes("Esc close"))?.trim()).toBe(expected);
});

it.each([60, 100])("omits decision hints when none are waiting at %i columns", width => {
  const app = fixture({ shortcutHint: "Option+Shift+S" });
  app.change([report], []);
  expect(app.rows(width).find(row => row.includes("Esc close"))?.trim()).toBe("Esc close   Option+Shift+S open from chat");
});

it("escapes legacy format characters in names, reports and waiting titles", () => {
  const legacy: StatusView = { ...report, sessionName: "Café\u2066work", report: {
    headline: "Work\u202eplan", done: ["Résumé\u200bdone"], now: ["測試\u2060now"], next: ["Next\u061cstep"], risks: [],
  } };
  const app = fixture({ reports: [legacy, { ...peer, sessionName: "Peer\u202ename" }] });
  app.change([legacy, { ...peer, sessionName: "Peer\u202ename" }], [{ id: "D1", title: "Choose\u200boption" }]);
  const text = app.rows(120).join("\n");
  for (const value of ["Café\\u2066work", "Work\\u202eplan", "Résumé\\u200bdone", "測試\\u2060now", "Next\\u061cstep", "Choose\\u200boption", "Peer\\u202ename"]) {
    expect(text).toContain(value);
  }
  expect(text).not.toMatch(/\p{Cf}/u);
  expect(legacy.report.headline).toBe("Work\u202eplan");
});

it("shows the current report and new items since the last view", () => {
  const app = fixture({ previousView: {
    reports: [{ sessionId: "stock", report: { ...report.report, done: ["Profiled the endpoint.", "Check the release path."], now: ["Compare cache reads."] } }],
    waiting,
  } });
  for (const width of [80, 120]) {
    const rows = app.rows(width).map(row => row.trim());
    const order = ["Done", "Now", "Next", "Waiting on you", "Risks"].map(label => rows.indexOf(label));
    expect(order[0]).toBeGreaterThan(0);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(rows.filter(row => row.endsWith("new"))).toEqual(["• Check the release path.  new"]);
    expect(rows.every(row => visibleWidth(row) <= width)).toBe(true);
  }
  expect(fixture().rows().join("\n")).not.toMatch(/  new\b/u);
});

it("links PR titles below the headline and truncates by cell width, preserving the draft tag", () => {
  const url = "https://github.com/example/repo/pull/42";
  const app = fixture({ pullRequests: [
    { label: "#42", title: "A title with wide characters 界界界界界".repeat(3), url, draft: true },
    { label: "!17", title: "repo", url: "https://dev.azure.com/example/sample/_git/repo/pullrequest/17", draft: false },
  ] });
  const raw = app.rawRows(60), text = raw.map(stripTerminalSequences).map(row => row.trim());
  const section = text.indexOf("Pull requests");
  expect(section).toBe(text.indexOf(report.report.headline) + 2);
  expect(text[section + 1]).toMatch(/^#42 A title with wide characters .*… draft$/u);
  expect(text[section + 2]).toBe("!17 repo");
  expect(text[section + 4]).toBe("Done");
  const row = raw[section + 1]!;
  expect(visibleWidth(row)).toBeLessThanOrEqual(60);
  const [, target, linkedTitle, tail] = /\x1b\]8;;([^\x1b]+)\x1b\\([^\n]*?)\x1b\]8;;\x1b\\(.*)/u.exec(row) ?? [];
  expect(target).toBe(url);
  expect(stripTerminalSequences(linkedTitle ?? "")).toMatch(/^A title with wide characters .*…$/u);
  expect(stripTerminalSequences(tail ?? "").trim()).toBe("draft");
  expect(fixture().rows().join("\n")).not.toContain("Pull requests");
});

it("keeps peer reports in order without using a peer's name or age in the header", () => {
  const app = fixture({ reports: [peer, report] });
  const text = app.rows().join("\n");
  expect(text.indexOf(peer.report.headline)).toBeLessThan(text.indexOf(report.report.headline));
  expect(app.rows()[0]?.trim()).toBe("Status · spiderman · updated 12m ago");
  expect(text).toContain(peer.sessionName);
  expect(text).not.toContain("current session");
  expect(text.match(/Waiting on you/g)).toHaveLength(1);
  expect(text).toContain("Cache strategy");
  expect(text).toContain("Release timing");
  app.change([peer], [waiting[0]!]);
  const emptyLocal = app.rows().join("\n");
  expect(app.rows()[0]?.trim()).toBe("Status · spiderman");
  expect(emptyLocal).toContain("No status report yet.");
  expect(emptyLocal).toContain(peer.report.headline);
  expect(emptyLocal).not.toContain("Release timing");
});

it("shows only populated sections in the current and peer reports", () => {
  const empty = { ...report, report: { headline: report.report.headline, done: [], now: [], next: [], risks: [] } };
  const app = fixture();
  app.change([peer, empty], []);
  const rows = app.rows(120).map(row => row.trim());
  expect(rows).toContain(peer.report.headline);
  expect(rows).toContain(report.report.headline);
  const headings = new Set(["Done", "Now", "Next", "Waiting on you", "Risks"]);
  expect(rows.filter(row => headings.has(row))).toEqual(["Now", "Next"]);
});

it("does not show an empty waiting section before the first report", () => {
  const app = fixture();
  app.change([], []);
  const rows = app.rows(120).map(row => row.trim());
  expect(rows).toContain("No status report yet.");
  expect(rows).not.toContain("Waiting on you");
});

it("opens the selected waiting decision by key and only clicks the painted label", () => {
  const keyboard = fixture();
  keyboard.rows();
  keyboard.key("\x1b[B");
  expect(keyboard.rows().join("\n")).toContain("▸ Release timing");
  keyboard.key("\r");
  expect(keyboard.effects).toEqual(["closed", "D2"]);

  const mouse = fixture();
  const rows = mouse.rows();
  const y = rows.findIndex(row => row.includes("Release timing"));
  const x = rows[y]!.indexOf("Release timing");
  expect(mouse.mouse("press", x + 24, y)).toBeUndefined();
  expect(mouse.mouse("click", x + 24, y)).toBeUndefined();
  expect(mouse.mouse("press", x, y)?.handled).toBe(true);
  expect(mouse.effects).toEqual([]);
  expect(mouse.mouse("click", x, y)?.handled).toBe(true);
  expect(mouse.effects).toEqual(["closed", "D2"]);
});

it("scrolls long reports without moving the frame, and reveals waiting items by keyboard", () => {
  const long = { ...report, report: { ...report.report, done: Array.from({ length: 28 }, (_, i) => `Done item ${i + 1}.`) } };
  const app = fixture({ reports: [long], height: 18, shortcutHint: "Option+Shift+S" });
  const footer = "Esc close   ↑↓ focus   Enter open decision   Option+Shift+S open from chat";
  const initial = app.rows();
  expect(initial.join("\n")).toContain("Done item 1.");
  expect(initial.join("\n")).not.toContain("Done item 28.");
  expect(app.mouse("wheel", 16, 8, 5)?.handled).toBe(true);
  const wheeled = app.rows();
  expect(wheeled).not.toEqual(initial);
  expect(wheeled.slice(-2).map(row => row.trim())).toEqual(["", footer]);
  app.key("\x1b[6~");
  expect(app.rows()).not.toEqual(wheeled);
  app.key("\x1b[5~");
  expect(app.rows().map(row => row.trim())).toEqual(wheeled.map(row => row.trim()));
  app.key("\x1b[B");
  const focused = app.rows();
  expect(focused[0]).toBe(initial[0]);
  expect(focused.slice(-2).map(row => row.trim())).toEqual(["", footer]);
  expect(focused.join("\n")).toContain("▸ Release timing");
});

it("keeps the footer in place when the scrollbar hides on blank report rows", () => {
  vi.useFakeTimers();
  const first = { ...report, report: { ...report.report, now: [], next: [], risks: [] } };
  const app = fixture({ height: 7 });
  app.change([first, peer], []);
  app.rows(60);
  for (let step = 0; step < 3; step++) app.key("\x1b[B");

  const visible = app.rows(60);
  expect(visible[2]).toContain("Profiled the endpoint.");
  expect(visible[4]).toMatch(/[│┃]$/u);
  expect(visible.slice(-2).map(row => row.trim())).toEqual(["", "Esc close"]);

  vi.advanceTimersByTime(1500);
  const hidden = app.rows(60);
  expect(hidden.findIndex(row => row.includes("Esc close"))).toBe(visible.findIndex(row => row.includes("Esc close")));
  expect(hidden[2]).toContain("Profiled the endpoint.");
  expect(hidden.slice(3, 6).map(row => row.trim())).toEqual(["", "", ""]);
});

it("captures the staged README decisions demo", () => {
  const [cache, release] = waiting;
  const questions: DecisionView[] = [
    {
      ...cache!, why: "Stock reads are slow during inventory refresh. The cache policy determines how fresh the displayed counts stay.",
      question: "Which cache policy should the stock API use?",
      options: [
        { label: "Write-through", effect: "Refresh counts on each write. Reads stay current, but writes do more work." },
        { label: "Short TTL", effect: "Let counts expire after 30 seconds. Writes stay fast, but counts can lag." },
      ],
      recommended: { label: "Write-through", reason: "Stock counts need to stay current during checkout." },
      multiSelect: false, revision: 1, seenRevision: 0,
    },
    {
      ...release!, why: "The alert tests are ready, but the stock tests still need a full pass before release.",
      question: "When should the release go out?",
      options: [{ label: "Wait", effect: "Ship both changes after the stock tests pass." }, { label: "Split", effect: "Ship alerts first and stock changes later." }],
      multiSelect: false, revision: 1, seenRevision: 0,
    },
  ];
  const ink: Record<string, number> = { accent: 81, muted: 250, dim: 244, text: 255, success: 120, error: 203 };
  const theme: ThemeAdapter = {
    fg: (token, text) => `\x1b[38;5;${ink[token] ?? 255}m${text}\x1b[39m`,
    bg: (_, text) => `\x1b[48;5;235m${text}\x1b[49m`, bold: text => `\x1b[1m${text}\x1b[22m`, glyph: "*", iconStyle: "text",
  };
  const frame = { theme, projectPath: "~/code/shop-api", sessionName: "spiderman" };
  const decisions = new DecisionScreen({
    ...frame, height: () => 28, shortcutHint: "Option+Shift+D", readOpen: () => questions, markSeen() {}, submit() {},
    takeWithdrawal: () => undefined, drafts: new Map(), close() {}, requestRender() {}, renderMarkdown: source => [source],
  });
  const status = new StatusScreen({
    ...frame, height: () => 38, shortcutHint: "Option+Shift+S", readStatus: () => [report, { ...peer, createdAt: now - 13 * 60_000 }],
    readOpen: () => waiting, currentSessionId: "stock", openDecision() {}, close() {}, now: () => now, requestRender() {},
  });
  cleanups.push(() => decisions.dispose(), () => status.dispose());
  const rows = { decisions: decisions.render(120), status: status.render(120) };
  const plain = (lines: string[]) => lines.map(stripTerminalSequences).join("\n");
  for (const decision of waiting) {
    expect(plain(rows.decisions)).toContain(decision.title);
    expect(plain(rows.status)).toContain(decision.title);
  }
  expect(plain(rows.status)).toContain("Status · spiderman · updated 12m ago");
  expect(plain(rows.status).match(/^\s*Risks\s*$/gm)).toHaveLength(1);
  const path = process.env.SPIDER_DECISIONS_CAPTURE;
  if (path) writeFileSync(path, JSON.stringify(rows));
});


it("distinguishes dim pending and unavailable linked fallback rows", () => {
  const url = "https://github.com/example/repo/pull/42";
  const adoUrl = "https://dev.azure.com/example/sample/_git/repo/pullrequest/17";
  const colors: string[] = [];
  const app = new StatusScreen({ height: () => 20, now: () => now,
    theme: { fg: (color, text) => { colors.push(`${color}:${text}`); return text; }, bg: (_, text) => text, bold: text => text, glyph: "*" },
    projectPath: "", sessionName: "test", currentSessionId: "stock", close() {}, openDecision() {}, requestRender() {},
    readOpen: () => [], readStatus: () => [report], readPullRequests: () => [
      { label: "#42", title: null, fallback: "example/repo", pending: true, url, draft: false },
      { label: "!17", title: null, fallback: "repo", pending: false, url: adoUrl, draft: false },
    ],
  });
  cleanups.push(() => app.dispose());
  const rows = app.render(80);
  const plain = rows.map(stripTerminalSequences).join("\n");
  expect(plain).toContain("#42 example/repo · title pending");
  expect(plain).toContain("!17 repo · title unavailable");
  expect(rows.join("\n")).toContain(`\x1b]8;;${adoUrl}\x1b\\repo\x1b]8;;\x1b\\`);
  expect(colors).toEqual(expect.arrayContaining(["dim:#42 ", "dim:repo", "dim: · title unavailable"]));
});
