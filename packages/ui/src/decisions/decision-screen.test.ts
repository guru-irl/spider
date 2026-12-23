import { stripTerminalSequences, visibleWidth, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { afterEach, expect, it } from "vitest";
import { DecisionScreen, type AnswerDraft, type DecisionId, type DecisionView, type ScreenDraft } from "./decision-screen.js";

const identity = (text: string) => text;
const theme = { fg: (_: string, text: string) => text, bg: (_: string, text: string) => text, bold: identity, glyph: "*" };
const cache: DecisionView = {
  id: "D1", title: "Cache strategy", why: "Stock reads are slow and the cache decides how stale counts can be.",
  question: "Which cache strategy should we use?", revision: 1, seenRevision: 0, multiSelect: false,
  options: [
    { label: "Write-through", effect: "Always fresh, more database writes.", preview: "await db.save(stock);" },
    { label: "30-second TTL", effect: "Counts can be up to 30 seconds stale.", preview: "cache.set(stock, ttl);" },
    { label: "No cache", effect: "Keep the current read and write path." },
  ],
  recommended: { label: "Write-through", reason: "Keeps stock counts accurate." },
};
const release: DecisionView = { ...cache, id: "D2", title: "Release timing", revision: 2, seenRevision: 1 };
const other: DecisionView = { ...cache, id: "D3", title: "Extra diagnostics" };
const cleanup: (() => void)[] = [];
afterEach(() => { for (const dispose of cleanup.splice(0)) dispose(); });

function fixture(initial: DecisionView[] = [cache, release], height = 37) {
  let decisions = initial;
  let closed = false;
  let beforeSubmit: (() => void) | undefined;
  const drafts = new Map<DecisionId, ScreenDraft>();
  const submitted: AnswerDraft[] = [];
  const seen: [DecisionId, number][] = [];
  const withdrawals = new Map<DecisionId, string>();
  function open(saved = drafts, initialId?: DecisionId) {
    closed = false;
    const screen = new DecisionScreen({
      drafts: saved, close: () => { closed = true; }, height: () => height, theme,
      projectPath: "~/shop-api", sessionName: "stock", initialId, requestRender() {},
      renderMarkdown: text => text.split("\n"), readOpen: () => decisions,
      markSeen(id, revision) {
        seen.push([id, revision]);
        decisions = decisions.map(row => row.id === id ? { ...row, seenRevision: revision } : row);
      },
      submit(draft) {
        beforeSubmit?.();
        submitted.push(draft);
        decisions = decisions.filter(row => row.id !== draft.id);
        screen.refresh(); // Production notifies subscribers synchronously after a commit.
      },
      takeWithdrawal(id) { const reason = withdrawals.get(id); withdrawals.delete(id); return reason; },
    });
    cleanup.push(() => screen.dispose());
    return screen;
  }
  let screen = open();
  const rows = (width = 120) => screen.render(width).map(stripTerminalSequences);
  function mouse(type: TuiMouseEvent["type"], x: number, y: number, width = 120, wheelDelta?: number) {
    return screen.handleMouse({ type, button: type === "wheel" ? "none" : "left", x, y, width, height,
      screenX: x, screenY: y, shift: false, alt: false, ctrl: false, wheelDelta });
  }
  return {
    rows, text: (width?: number) => rows(width).join("\n"), key: (data: string) => screen.handleInput(data), drafts,
    submitted, seen, isClosed: () => closed, mouse,
    click(label: string, width = 120) {
      const lines = rows(width);
      const y = lines.findIndex(line => line.includes(label));
      expect(y, label).toBeGreaterThanOrEqual(0);
      const x = lines[y]!.indexOf(label);
      expect(mouse("press", x, y, width)?.handled).toBe(true);
      expect(mouse("click", x, y, width)?.handled).toBe(true);
    },
    change(rows: DecisionView[], reason?: [DecisionId, string]) {
      decisions = rows;
      if (reason) withdrawals.set(...reason);
      screen.refresh();
    },
    get screen() { return screen; },
    reopen(saved = drafts, initialId?: DecisionId) { screen.dispose(); screen = open(saved, initialId); },
    race(fn: () => void) { beforeSubmit = fn; },
  };
}

it("shows ordered decisions and previews at the 110-column breakpoint", () => {
  const app = fixture([other, release, cache]);
  for (const width of [80, 109, 110, 120]) {
    const lines = app.rows(width);
    const rowOf = (word: string) => lines.findIndex(row => row.includes(word));
    expect(lines[0]).toContain("Decisions · 3 open");
    expect(rowOf("Release timing")).toBeLessThan(rowOf("Extra diagnostics"));
    expect(lines[rowOf("Release timing")]).toContain("updated");
    expect(lines[rowOf("Extra diagnostics")]).toContain("new");
    if (width < 110) expect(rowOf("Preview")).toBeGreaterThan(rowOf("No cache"));
    else {
      expect(rowOf("Preview")).toBe(rowOf("Write-through"));
      const options = lines[rowOf("Preview")]!;
      expect(options.indexOf("Preview")).toBeGreaterThan(options.indexOf("Write-through"));
    }
    expect(app.screen.render(width).every(row => visibleWidth(row) <= width)).toBe(true);
  }
  expect(app.seen).toEqual([["D1", 1]]);
  app.key("\t");
  expect(app.text()).toMatch(/▸ Release timing/u);
  expect(app.seen).toEqual([["D1", 1], ["D2", 2]]);
  app.key("\x1b[Z");
  expect(app.text()).toMatch(/▸ Cache strategy/u);
  app.click("Extra diagnostics");
  expect(app.text()).toMatch(/▸ Extra diagnostics/u);
  expect(app.seen.at(-1)).toEqual(["D3", 1]);
});

it("keeps drafts and submits only the current revision", () => {
  const app = fixture();
  app.text();
  app.key("\r");
  expect(app.submitted).toEqual([]);
  app.key("1");
  app.key("n");
  app.key("Keep counts fresh.");
  app.key("\x1b");
  expect(app.isClosed()).toBe(true);
  expect(app.drafts.get("D1")?.note).toBe("Keep counts fresh.");
  app.reopen();
  expect(app.text()).toContain("Keep counts fresh.");
  app.key("\r");
  expect(app.submitted).toEqual([{ id: "D1", revision: 1, answer: { kind: "options", labels: ["Write-through"] }, note: "Keep counts fresh." }]);
  expect(app.text()).toMatch(/▸ Release timing/u);
  app.key("2");
  app.race(() => {
    app.change([{ ...release, revision: 3, options: [cache.options[0]!, cache.options[2]!] }]);
    throw new Error("This decision was updated. Review it before answering.");
  });
  app.key("\r");
  expect(app.submitted).toHaveLength(1);
  expect(app.text()).toContain("Review it before answering.");
  app.race(() => {});
  app.key("\r");
  expect(app.submitted).toHaveLength(1);
  expect(app.isClosed()).toBe(false);
  const reloaded = new Map<DecisionId, ScreenDraft>();
  app.reopen(reloaded);
  app.text();
  expect(reloaded.size).toBe(0);
  app.key("\x1b[B");
  app.key("\r");
  expect(app.submitted.at(-1)).toMatchObject({ id: "D2", revision: 3, answer: { labels: ["No cache"] } });
  expect(app.isClosed()).toBe(true);
});

it("keeps typed text as the note when you pick an option", () => {
  const app = fixture();
  app.text();
  app.click("Type something.");
  app.key("Only for stock reads.");
  app.key("\x1b[A");
  app.key("\x1b[A");
  expect(app.text()).toMatch(/Note[\s\S]*Only for stock reads\./u);
  app.key("\r");
  expect(app.submitted).toEqual([{ id: "D1", revision: 1, answer: { kind: "options", labels: ["30-second TTL"] }, note: "Only for stock reads." }]);
});

it("adds typed text to a note that is already there", () => {
  const app = fixture();
  app.text();
  app.key("1"); app.key("n"); app.key("Start Monday.");
  app.click("Type something.");
  app.key("Tell the team.");
  app.click("Write-through");
  app.key("\r");
  expect(app.submitted[0]).toMatchObject({ answer: { labels: ["Write-through"] }, note: "Start Monday. Tell the team." });
});

it("keeps typed text when the decision changes", () => {
  const app = fixture();
  app.text();
  app.click("Type something.");
  app.key("Only for stock reads.");
  app.change([{ ...cache, revision: 2, seenRevision: 1 }, release]);
  expect(app.text()).toContain("Only for stock reads.");
  app.key("1");
  app.key("\r");
  expect(app.submitted[0]).toMatchObject({ revision: 2, answer: { labels: ["Write-through"] }, note: "Only for stock reads." });
});

it("follows live post, update and withdrawal without dropping another draft", () => {
  const app = fixture();
  app.text();
  app.key("1"); app.key("n"); app.key("Keep counts fresh.");
  app.key("\t");
  app.text();
  app.key("2");
  app.change([{ ...cache, revision: 2, seenRevision: 1 }, release, other]);
  expect(app.text()).toMatch(/Cache strategy +updated/u);
  expect(app.text()).toMatch(/Extra diagnostics +new/u);
  app.change([{ ...cache, revision: 2, seenRevision: 1 }, other], ["D2", "No longer needed."]);
  expect(app.text()).toContain("No longer needed.");
  expect(app.drafts.has("D2")).toBe(false);
  app.key("\r");
  expect(app.text()).not.toContain("Release timing");
  expect(app.text()).toMatch(/▸ Extra diagnostics/u);
  app.key("\x1b[Z");
  expect(app.text()).toContain("Review it before answering.");
  expect(app.text()).toContain("Keep counts fresh.");
  app.key("\r");
  expect(app.submitted).toEqual([]);
});

it("uses Space for multiple options, or submits typed text as an alternative", () => {
  const app = fixture([{ ...cache, multiSelect: true }, { ...release, multiSelect: true }]);
  app.text();
  app.key("\r");
  expect(app.submitted).toEqual([]);
  app.key(" ");
  app.key("\x1b[B");
  app.key(" ");
  app.key("\x1b[A");
  expect(app.text()).toMatch(/\[x\] 1\. Write-through/u);
  app.key("\r");
  expect(app.submitted[0]?.answer).toEqual({ kind: "options", labels: ["Write-through", "30-second TTL"] });
  app.key("2");
  app.click("Type something.");
  app.key("Use this instead.");
  expect(app.text()).toContain("Alt+n note");
  app.key("\x1bn");
  app.key("Check Friday too.");
  app.key("\r");
  expect(app.submitted[1]).toMatchObject({ answer: { kind: "custom", text: "Use this instead." }, note: "Check Friday too." });
});

it("scrolls long detail without moving the rail and keeps its offset on unrelated updates", () => {
  const long = { ...cache, why: Array.from({ length: 16 }, (_, i) => `Detail line ${i + 1}`).join("\n"),
    options: [{ ...cache.options[0]!, effect: "A long explanation of the extra writes. ".repeat(12) }, ...cache.options.slice(1)] };
  const app = fixture([long, release], 18);
  const initial = app.text(80);
  expect(initial).toContain("Detail line 1");
  expect(initial).not.toContain("Detail line 16");
  expect(app.mouse("wheel", 40, 8, 80, 4)?.handled).toBe(true);
  const scrolled = app.text(80);
  const firstDetail = () => /Detail line \d+/.exec(app.text(80))?.[0];
  expect(firstDetail()).toBe("Detail line 2");
  expect(scrolled).toContain("Release timing");
  app.change([long, release, other]);
  expect(firstDetail()).toBe("Detail line 2");
  app.key("\x1b[6~");
  expect(firstDetail()).toBe("Detail line 10");
  app.key("\x1b[5~");
  expect(firstDetail()).toBe("Detail line 2");
  app.key("\t"); app.text(80); app.key("\x1b[Z");
  expect(app.text(80)).toContain("Detail line 1");
});
