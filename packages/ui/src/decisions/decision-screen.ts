import {
  Input, Markdown, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi,
  type Component, type MarkdownTheme, type TuiMouseEvent, type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { ReaderPane } from "../components/reader.js";
import { renderDecisionFrame, type DecisionFramePorts, type FrameBody } from "./screen-frame.js";

export type DecisionId = `D${number}`;
export interface DecisionView {
  id: DecisionId;
  title: string;
  why: string;
  question: string;
  options: readonly { label: string; effect: string; preview?: string }[];
  recommended?: { label: string; reason: string };
  multiSelect: boolean;
  revision: number;
  seenRevision: number;
}
export interface AnswerDraft {
  id: DecisionId;
  revision: number;
  answer: { kind: "options"; labels: string[] } | { kind: "custom"; text: string };
  note?: string;
}
export interface ScreenDraft {
  revision: number;
  labels: string[];
  custom: string;
  note: string;
  review?: boolean;
}
export interface DecisionScreenPorts extends DecisionFramePorts {
  readOpen(): readonly DecisionView[];
  markSeen(id: DecisionId, revision: number): void;
  submit(draft: AnswerDraft): void;
  takeWithdrawal(id: DecisionId): string | undefined;
  drafts: Map<DecisionId, ScreenDraft>;
  close(): void;
  requestRender(): void;
  initialId?: DecisionId;
  renderMarkdown(text: string, width: number): string[];
}

type Editor = "custom" | "note";
type Choice = { kind: "option"; index: number } | { kind: Editor };
type Detail = { kind: "decision"; id: DecisionId } | { kind: "withdrawal"; id: DecisionId; reason: string };
type DetailHit = { x: number; width: number; first: number; end: number; choice: Choice };

const REVIEW = "This decision was updated. Review it before answering.";
const fit = (text: string, width: number) => truncateToWidth(text, width, "…", true);
const wrap = (text: string, width: number) => wrapTextWithAnsi(text.replace(/\r\n?/g, "\n").replaceAll("\t", "    "), Math.max(1, width));
const numberOf = (id: DecisionId): number => Number(id.slice(1));

/** Keep historical text readable without letting invisible controls shape the pane. */
export function escapePaneText(text: string, multiline = false): string {
  return text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, char => {
    if (multiline && (char === "\n" || char === "\r" || char === "\t")) return char;
    const point = char.codePointAt(0)!;
    return point <= 0xffff ? `\\u${point.toString(16).padStart(4, "0")}` : `\\u{${point.toString(16)}}`;
  });
}

export function renderDecisionPreview(text: string, width: number, theme: MarkdownTheme): string[] {
  // Pi emits one line for each codeBlockBorder result. Tag and remove just
  // those lines; a blank line or literal fence in the code is still content.
  const border = "\x01"; // Decision input validation excludes this control character.
  return new Markdown(text, 0, 0, { ...theme, codeBlockBorder: () => border, codeBlockIndent: "" })
    .render(width).filter(line => !line.includes(border));
}

export class DecisionScreen implements Component {
  private readonly pane: ReaderPane;
  private readonly inputs: Record<Editor, Input>;
  private rows: readonly DecisionView[] = [];
  private detail: Detail | undefined;
  private readonly viewed = new Map<DecisionId, number>();
  private option = 0;
  private editor: Editor | undefined;
  private error: string | undefined;
  private reveal: Choice | undefined;
  private detailHits: DetailHit[] = [];
  private listHits: { id: DecisionId; y: number; x: number; width: number }[] = [];
  private viewport: { x: number; y: number; width: number; height: number } | undefined;
  private wide = false;
  private submitting = false;
  private disposed = false;

  constructor(private readonly ports: DecisionScreenPorts) {
    this.inputs = {
      custom: new Input({ prompt: "", placeholder: "Type something.", placeholderStyle: t => ports.theme.fg("muted", t) }),
      note: new Input({ prompt: "", placeholder: "Add a note…", placeholderStyle: t => ports.theme.fg("muted", t) }),
    };
    this.pane = new ReaderPane({ render: width => this.renderDetail(width), invalidate() {} }, ports);
    this.rows = this.readOpen();
    this.select(this.rows.find(row => row.id === ports.initialId)?.id ?? this.rows[0]?.id);
  }

  private readOpen(): DecisionView[] {
    return [...this.ports.readOpen()].sort((a, b) => numberOf(a.id) - numberOf(b.id));
  }

  private get active(): DecisionView | undefined {
    const detail = this.detail;
    return detail?.kind === "decision" ? this.rows.find(row => row.id === detail.id) : undefined;
  }

  private draft(row: DecisionView): ScreenDraft {
    let draft = this.ports.drafts.get(row.id);
    if (!draft) {
      draft = { revision: row.revision, labels: [], custom: "", note: "" };
      this.ports.drafts.set(row.id, draft);
    }
    return draft;
  }

  private nextAfter(id: DecisionId): DecisionId | undefined {
    return (this.rows.find(row => numberOf(row.id) > numberOf(id)) ?? this.rows[0])?.id;
  }

  private reconcileDraft(row: DecisionView): boolean {
    const draft = this.ports.drafts.get(row.id);
    if (!draft || draft.revision === row.revision) return false;
    this.ports.drafts.set(row.id, { revision: row.revision, labels: [], custom: "", note: draft.note, review: true });
    return true;
  }

  refresh(): void {
    if (this.disposed || this.submitting) return;
    const previous = this.active;
    this.rows = this.readOpen();
    for (const id of this.ports.drafts.keys()) {
      if (!this.rows.some(row => row.id === id)) this.ports.drafts.delete(id);
    }
    if (this.detail?.kind === "withdrawal") { this.ports.requestRender(); return; }
    const current = this.active;
    if (current) {
      if (this.reconcileDraft(current) || previous?.revision !== current.revision) this.select(current.id);
      else this.ports.requestRender(); // Keep the detail layout and scroll when only the rail changed.
    } else if (previous) {
      const reason = this.ports.takeWithdrawal(previous.id);
      this.select(this.nextAfter(previous.id));
      if (reason !== undefined) {
        this.detail = { kind: "withdrawal", id: previous.id, reason };
      } else if (!this.detail) this.ports.close();
    } else this.select(this.rows[0]?.id);
  }

  /** Focus an open decision without replacing an already visible overlay. */
  focusDecision(id: DecisionId): void {
    if (this.rows.some(row => row.id === id) && this.active?.id !== id) this.select(id);
  }

  private select(id: DecisionId | undefined): void {
    this.detail = id ? { kind: "decision", id } : undefined;
    const row = this.active;
    if (row) this.reconcileDraft(row);
    const draft = id ? this.ports.drafts.get(id) : undefined;
    this.option = Math.max(0, row?.options.findIndex(option => option.label === draft?.labels[0]) ?? 0);
    if (row && draft?.custom.trim()) this.option = row.options.length;
    this.editor = undefined;
    this.error = undefined;
    this.reveal = undefined;
    this.detailHits = [];
    this.listHits = [];
    this.pane.reset();
    this.ports.requestRender();
  }

  private moveDecision(delta: -1 | 1): void {
    if (!this.rows.length) { if (this.detail?.kind === "withdrawal") this.ports.close(); return; }
    const id = this.detail?.id;
    const index = this.rows.findIndex(row => row.id === id);
    const target = index < 0 && id ? this.nextAfter(id) : this.rows[(index + delta + this.rows.length) % this.rows.length]?.id;
    if (target !== this.active?.id) this.select(target);
  }

  private choose(index: number): void {
    const row = this.active;
    if (!row) return;
    this.option = index;
    const option = row.options[index];
    if (!option) { this.edit("custom"); return; }
    this.editor = undefined;
    const draft = this.draft(row);
    draft.custom = "";
    draft.review = false;
    if (!row.multiSelect) draft.labels = [option.label];
    else {
      draft.labels = draft.labels.includes(option.label) ? draft.labels.filter(label => label !== option.label) : [...draft.labels, option.label];
    }
    this.changed({ kind: "option", index });
  }

  private edit(field: Editor): void {
    const row = this.active;
    if (!row) return;
    if (field === "custom") this.option = row.options.length;
    this.editor = field;
    this.inputs[field].setValue(this.ports.drafts.get(row.id)?.[field] ?? "");
    this.changed({ kind: field });
  }

  private changed(reveal?: Choice): void {
    this.error = undefined;
    this.reveal = reveal;
    this.invalidate();
    this.ports.requestRender();
  }

  private send(): void {
    if (this.detail?.kind === "withdrawal") {
      const next = this.nextAfter(this.detail.id);
      if (next) this.select(next);
      else this.ports.close();
      return;
    }
    const row = this.active;
    if (!row) return;
    const draft = this.ports.drafts.get(row.id);
    const text = draft?.custom.trim();
    const labels = row.options.filter(option => draft?.labels.includes(option.label)).map(option => option.label);
    if (!draft || draft.review || (!text && !labels.length)) {
      this.error = draft?.review ? REVIEW : "Pick an option or type an answer.";
      this.pane.invalidate();
      this.pane.start();
      this.ports.requestRender();
      return;
    }
    const revision = draft.revision;
    let error: unknown;
    this.submitting = true;
    try {
      this.ports.submit({ id: row.id, revision, answer: text ? { kind: "custom", text } : { kind: "options", labels }, note: draft.note.trim() || undefined });
      this.ports.drafts.delete(row.id);
    } catch (failure) { error = failure; }
    finally { this.submitting = false; }
    this.refresh();
    if (error && this.active?.id === row.id) {
      this.error = this.active.revision !== revision ? REVIEW : error instanceof Error ? error.message : "Could not save your answer.";
      this.pane.invalidate();
      this.pane.start();
      this.ports.requestRender();
    }
  }

  handleInput(data: string): void {
    if (matchesKey(data, "escape")) { this.ports.close(); return; }
    if (matchesKey(data, "tab")) { this.moveDecision(1); return; }
    if (matchesKey(data, "shift+tab")) { this.moveDecision(-1); return; }
    if (matchesKey(data, "pageUp")) { this.pane.page(-1); return; }
    if (matchesKey(data, "pageDown")) { this.pane.page(1); return; }
    if (matchesKey(data, "enter")) { this.send(); return; }
    const row = this.active;
    const delta = matchesKey(data, "up") ? -1 : matchesKey(data, "down") ? 1 : 0;
    if (!row) {
      if (delta && this.detail?.kind === "withdrawal") this.send();
      return;
    }
    if (delta) {
      const index = Math.max(0, Math.min(row.options.length, this.option + delta));
      if (index === row.options.length) this.edit("custom");
      else if (row.multiSelect) {
        this.editor = undefined;
        this.option = index;
        this.changed({ kind: "option", index });
      } else this.choose(index);
      return;
    }
    if (this.editor === "custom" && matchesKey(data, "alt+n")) { this.edit("note"); return; }
    if (this.editor) {
      const input = this.inputs[this.editor];
      input.handleInput(data);
      const draft = this.draft(row);
      draft[this.editor] = input.getValue();
      if (this.editor === "custom" && draft.custom.trim()) { draft.labels = []; draft.review = false; }
      this.changed({ kind: this.editor });
      return;
    }
    if (matchesKey(data, "n")) { this.edit("note"); return; }
    const direct = (["1", "2", "3", "4"] as const).findIndex(key => matchesKey(data, key));
    if (direct >= 0 && direct < row.options.length) this.choose(direct);
    if (row.multiSelect && matchesKey(data, "space") && this.option < row.options.length) this.choose(this.option);
  }

  invalidate(): void { this.pane.invalidate(); }
  dispose(): void { this.disposed = true; this.pane.dispose(); }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    const view = this.viewport;
    if (!view) return;
    const local = { ...event, x: event.x - view.x, y: event.y - view.y, width: view.width, height: view.height };
    const contentRow = this.pane.rowAt(local.y);
    if (event.type !== "wheel" || (contentRow !== undefined && local.x >= 0 && local.x < view.width)) {
      const handled = this.pane.handleMouse(local);
      if (handled) return handled;
    }
    if (event.button !== "left" || event.alt || event.ctrl || event.shift || (event.type !== "press" && event.type !== "click")) return;
    const tab = this.listHits.find(hit => hit.y === event.y && event.x >= hit.x && event.x < hit.x + hit.width);
    const hit = contentRow === undefined ? undefined : this.detailHits.find(hit =>
      contentRow >= hit.first && contentRow < hit.end && local.x >= hit.x && local.x < hit.x + hit.width);
    if (!tab && !hit) return;
    if (event.type === "click") {
      if (tab) this.focusDecision(tab.id);
      else if (hit?.choice.kind === "option") this.choose(hit.choice.index);
      else if (hit) {
        const field = hit.choice.kind;
        if (this.editor === field) {
          this.inputs[field].handleMouse({ ...local, x: local.x - hit.x - 2, y: 0, width: Math.max(1, hit.width - 2), height: 1 });
          this.changed({ kind: field });
        } else this.edit(field);
      }
    }
    return { handled: true };
  }

  private renderDetail(width: number): string[] {
    this.detailHits = [];
    const { theme } = this.ports;
    const color = (role: string, text: string) => theme.fg(role, text);
    if (this.detail?.kind === "withdrawal") return [theme.bold("Decision withdrawn"), "", ...wrap(escapePaneText(this.detail.reason, true), width), "", color("muted", "Enter to continue")];
    const row = this.active;
    if (!row) return [color("muted", "No open decisions.")];
    const draft = this.ports.drafts.get(row.id);
    const message = this.error ?? (draft?.review ? REVIEW : undefined);
    const lines = [theme.bold(color("text", escapePaneText(row.title))), "", color("muted", "Why"), ...wrap(color("text", escapePaneText(row.why, true)), width), "", ...wrap(theme.bold(color("text", escapePaneText(row.question, true))), width), ""];
    if (message) lines.unshift(...wrap(color("warning", escapePaneText(message, true)), width), "");
    const start = lines.length;
    const preview = row.options[this.option]?.preview;
    const side = this.wide && preview ? Math.floor(width * 0.62) : width;
    const options: string[] = [];
    row.options.forEach((option, index) => {
      const focused = index === this.option && this.editor !== "note";
      const checked = draft?.labels.includes(option.label) ?? false;
      const recommendation = row.recommended?.label === option.label ? row.recommended : undefined;
      const cursor = focused ? color("accent", "▸ ") : "  ";
      const bullet = row.multiSelect ? `${checked ? "[x]" : "[ ]"} ${index + 1}. ` : `${index + 1}. `;
      const label = color(focused || checked ? "text" : "muted", escapePaneText(option.label));
      const prefix = 2 + visibleWidth(bullet);
      const indent = " ".repeat(Math.min(prefix, Math.max(0, side - 1)));
      const [first, ...rest] = wrap(label + (recommendation ? color("accent", "  recommended") : ""), side - prefix);
      const firstRow = options.length;
      options.push(cursor + color(checked ? "accent" : "dim", bullet) + first, ...rest.map(text => indent + text));
      options.push(...wrap(color("muted", escapePaneText(option.effect, true)), side - prefix).map(text => indent + text));
      if (recommendation) options.push(...wrap(color("dim", escapePaneText(recommendation.reason, true)), side - prefix).map(text => indent + text));
      this.detailHits.push({ x: 0, width: side, first: start + firstRow, end: start + options.length, choice: { kind: "option", index } });
      options.push("");
    });
    const previewRows = (columns: number): string[] => preview && columns >= 4 ? [color("muted", "Preview"), "", ...this.ports.renderMarkdown(escapePaneText(preview, true), columns)] : [];
    if (side < width) {
      const gap = 3;
      const previewWidth = width - side - gap;
      const right = previewRows(previewWidth);
      for (let i = 0; i < Math.max(options.length, right.length); i++) {
        lines.push(fit(options[i] ?? "", side) + " ".repeat(gap) + (right[i] ?? ""));
      }
    } else lines.push(...options);
    const editorRow = (field: Editor, fallback: string): void => {
      const active = this.editor === field;
      const input = this.inputs[field];
      input.focused = active;
      const prefix = (active || (field === "custom" && this.option === row.options.length && this.editor !== "note")) ? color("accent", "▸ ") : "  ";
      const first = lines.length;
      const text = active && width > 2 ? input.render(width - 2) : wrap(color("muted", escapePaneText(fallback, true)), width - 2);
      lines.push(...text.map((line, index) => (index ? "  " : prefix) + line));
      this.detailHits.push({ x: 0, width, first, end: lines.length, choice: { kind: field } });
    };
    editorRow("custom", draft?.custom || "Type something.");
    if (this.editor === "note" || draft?.note) {
      lines.push("", color("muted", "Note"));
      editorRow("note", draft?.note ?? "");
    }
    if (side === width && preview && width >= 4) {
      lines.push("", color("muted", "Preview"), ...this.ports.renderMarkdown(escapePaneText(preview, true), width));
    }
    return lines;
  }

  render(width: number): string[] {
    this.listHits = [];
    this.viewport = undefined;
    const keys: [string, string][] = [["Tab", "decision"], ["↑↓", "option"]];
    if (this.active?.multiSelect) keys.push(["Space", "toggle"]);
    keys.push(["Enter", "answer"], [this.editor === "custom" ? "Alt+n" : "n", "note"]);
    const context = [this.ports.projectPath, this.ports.sessionName].filter(Boolean).map(text => escapePaneText(text)).join(" · ");
    return renderDecisionFrame(width, this.ports, "Decisions", `${this.rows.length} open`, { beforeClose: keys }, rect => this.renderBody(width, rect), context);
  }

  private renderBody(width: number, { top, height: bodyHeight, margin }: FrameBody) {
    const { theme } = this.ports;
    const rows: string[] = [];
    const rail = width >= 72 ? Math.max(28, Math.floor(width * 0.26)) : width >= 50 ? Math.floor(width / 3) : 0;
    if (!rail && bodyHeight >= 3 && this.active) rows.push(fit(theme.fg("accent", `▸ ${escapePaneText(this.active.title)}  ·  Tab decisions`), width));
    const x = rail + margin;
    const paneWidth = width - x;
    this.viewport = { x, y: top + rows.length, width: paneWidth, height: bodyHeight - rows.length };
    if (this.wide !== (width >= 110)) { this.wide = width >= 110; this.pane.invalidate(); }
    let content = this.pane.render(paneWidth, this.viewport.height);
    if (this.reveal) {
      const choice = this.reveal;
      this.reveal = undefined;
      const hit = this.detailHits.find(({ choice: candidate }) => candidate.kind === choice.kind &&
        (candidate.kind !== "option" || (choice.kind === "option" && candidate.index === choice.index)));
      if (hit) {
        this.pane.reveal(choice.kind === "option" ? hit.first : hit.end - 1);
        content = this.pane.render(paneWidth, this.viewport.height);
      }
    }
    const active = this.active;
    const currentIndex = active ? this.rows.indexOf(active) : 0;
    const first = Math.max(0, currentIndex - Math.max(1, Math.ceil(content.length / 2)) + 1);
    for (let i = 0; i < content.length; i++) {
      const item = this.rows[first + Math.floor(i / 2)];
      let left = "";
      if (rail && item && i % 2 === 0) {
        const selected = item.id === active?.id;
        const marker = !selected && item.revision > Math.max(item.seenRevision, this.viewed.get(item.id) ?? 0)
          ? theme.fg("accent", item.revision === 1 ? "  new" : "  updated") : "";
        const labelWidth = Math.max(1, rail - margin - 3 - visibleWidth(marker));
        const label = truncateToWidth(theme.fg(selected ? "text" : "muted", escapePaneText(item.title)), labelWidth, "…");
        left = " ".repeat(margin) + (selected ? theme.fg("accent", "▸ ") + theme.bold(label) : `  ${label}`) + marker;
        this.listHits.push({ id: item.id, y: this.viewport.y + i, x: margin, width: visibleWidth(left) - margin });
      }
      rows.push(fit(left, x) + (content[i] ?? ""));
    }
    if (active && content.length && active.revision > Math.max(active.seenRevision, this.viewed.get(active.id) ?? 0)) {
      this.ports.markSeen(active.id, active.revision);
      this.viewed.set(active.id, active.revision);
    }
    return { rows, canScroll: this.pane.canScroll };
  }
}
