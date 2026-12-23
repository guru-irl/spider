import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import { coverTranscript, FULLSCREEN_READER_OVERLAY, ledgerScreen, type IconStyle, type LedgerView } from "@spider/ui";
import { piTheme } from "../agents/theme-adapter";
import { readOwned } from "./owner-read";
import { readLedgerBookmark, type Anchor, type LedgerSelection, type Location, type ScreenBookmark } from "./screen-read";

export type { LedgerSelection } from "./screen-read";

export interface LedgerScreenPorts {
  /** Resolve from the host's current human session, never a command argument. */
  authorize(): LedgerSelection | undefined;
  /** Refresh on data, coverage, selection or permission changes, including shutdown; repaint each minute for ages. */
  subscribe(refresh: () => false | void, repaint: () => void): () => void;
  iconStyle?: IconStyle;
  initialWork?: string;
  signal?: AbortSignal;
}

type Bookmark = ScreenBookmark & { scroll: number };
type Frame = Bookmark & { location: Location; previous: Bookmark[] };
const active = (): Frame => ({ location: { kind: "active" }, previous: [], scroll: 0 });

/** Resolves when Pi closes the overlay. No report publication, tool response or transcript entry. */
export async function mountLedgerScreen(ui: Pick<ExtensionUIContext, "custom">, ports: LedgerScreenPorts): Promise<void> {
  let unsubscribe: (() => void) | undefined;
  let detach: (() => void) | undefined;
  try {
    await ui.custom<void>((tui, theme, _keys, done) => {
      const colors = piTheme(theme, ports.iconStyle);
      let back: Frame[] = [];
      let frame = active();
      let scope: string | undefined;
      let database: LedgerSelection["db"] | undefined;
      let current: { view: LedgerView; next?: Anchor } | undefined;
      let maxOffset = 0;
      let initial = true;
      let closed = false;

      function clear() {
        frame = active(); back = []; scope = undefined; database = undefined;
        current = undefined; maxOffset = 0; initial = false;
      }
      function identity(selection: LedgerSelection) {
        const { project, sessionId, readerId, cursorAuthority, kind } = selection.reader;
        if (kind !== "human" || !project || !sessionId || !readerId) throw new Error("Invalid selection");
        return JSON.stringify([project, sessionId, readerId, cursorAuthority]);
      }
      function verify() {
        try {
          const selection = ports.authorize();
          if (!selection || !scope || selection.db !== database || identity(selection) !== scope) throw new Error("Selection unavailable");
          readOwned(selection.db, { project: selection.reader.project, sessionId: selection.reader.sessionId }, () => {}, selection.assertCurrent);
          return true;
        } catch { clear(); return false; }
      }
      function load(next = frame, parents = back): false | void {
        if (closed) return;
        try {
          const selection = ports.authorize();
          if (!selection) throw new Error("Selection unavailable");
          const binding = identity(selection);
          if (scope !== undefined && (binding !== scope || selection.db !== database)) {
            clear(); next = active(); parents = [];
          }
          if (scope === undefined) {
            if (initial && ports.initialWork) {
              next = { location: { kind: "details", id: ports.initialWork }, previous: [], scroll: 0 };
              frame = next;
            }
            initial = false;
            scope = binding; database = selection.db;
          }
          for (;;) {
            const result = readLedgerBookmark(selection, next.location, next);
            if (result === false) { if (!current) tui.requestRender(); return false; }
            if (!result) {
              current = undefined;
              next = parents.at(-1) ?? active(); parents = parents.slice(0, -1);
              continue;
            }
            const page = next.previous.length ? { ...result.page, hasPrevious: true } : result.page;
            const candidate = ledgerScreen(page, next.selected);
            const rows = page.kind === "details" ? [] : page.rows;
            frame = { ...next, direction: undefined, selected: candidate.selectedId,
              index: Math.max(0, rows.findIndex(row => row.id === candidate.selectedId)),
              anchor: !("id" in next.location) && !page.hasPrevious ? undefined : result.anchor };
            back = parents; current = { view: candidate, next: result.next };
            tui.requestRender();
            return;
          }
        } catch {
          clear();
          tui.requestRender();
        }
      }
      function close() {
        if (closed) return;
        closed = true;
        done();
      }
      function handleInput(data: string) {
        if (closed) return;
        if (!current) {
          if (matchesKey(data, "escape")) close();
          else if (matchesKey(data, "enter")) load();
          return;
        }
        if (!verify()) { tui.requestRender(); return; }
        const action = current!.view.key(data);
        if (!action) return;
        let next = { ...frame, previous: [...frame.previous] };
        let parents = [...back];
        switch (action.type) {
          case "close": return close();
          case "back": next = parents.pop() ?? active(); break;
          case "focus": next.selected = action.id; next.scroll = 0; break;
          case "scroll":
            frame.scroll = Math.max(0, Math.min(maxOffset, frame.scroll + action.delta));
            return tui.requestRender();
          case "open":
            if ("id" in action) {
              parents.push(frame);
              next = { location: { kind: action.kind, id: action.id }, previous: [], scroll: 0 };
            } else {
              parents = [];
              next = { location: { kind: action.kind }, previous: [], scroll: 0 };
            }
            break;
          case "page":
            if ("id" in next.location && action.direction === "previous") {
              const previous = next.previous.pop();
              next = { ...next, ...previous };
            } else {
              if ("id" in next.location) {
                const { anchor, selected, index, scroll } = next;
                next.previous.push({ anchor, selected, index, scroll });
              }
              next.anchor = action.direction === "previous" ? next.anchor : current!.next;
              next.direction = action.direction; next.selected = undefined; next.index = 0; next.scroll = 0;
            }
            break;
        }
        load(next, parents);
      }
      if (ports.signal?.aborted) close();
      ports.signal?.addEventListener("abort", close, { once: true });
      detach = () => ports.signal?.removeEventListener("abort", close);
      unsubscribe = ports.subscribe(() => load(), () => tui.requestRender());
      load();
      return coverTranscript(tui, {
        handleInput, invalidate() {},
        render(width: number) {
          if (closed) return [];
          // A repaint can precede the grant-change notification.
          if (current) verify();
          if (!current) return [truncateToWidth("Ledger unavailable. Enter refresh · Esc close", width)];
          const result = current.view.render(width, tui.terminal.rows, colors, frame.scroll, Date.now());
          maxOffset = result.maxOffset;
          frame.scroll = Math.min(frame.scroll, maxOffset);
          return result.lines;
        },
      });
    }, FULLSCREEN_READER_OVERLAY);
  } finally { detach?.(); unsubscribe?.(); }
}
