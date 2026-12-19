import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import { coverTranscript, FULLSCREEN_READER_OVERLAY, ledgerScreen, type IconStyle, type LedgerPage, type LedgerView } from "@spider/ui";
import { piTheme } from "../agents/theme-adapter";
import { readLedgerScreen, type LedgerSelection, type Location } from "./screen-read";

export type { LedgerSelection } from "./screen-read";

export interface LedgerScreenPorts {
  /** Resolve from the host's current human session, never a command argument. */
  authorize(): LedgerSelection | undefined;
  /** Notify on data, coverage, selection or permission changes, including shutdown. */
  subscribe(refresh: () => void): () => void;
  iconStyle?: IconStyle;
  initialWork?: string;
  signal?: AbortSignal;
}

type Bookmark = { cursor?: string; selected?: string };
type Frame = Bookmark & { location: Location; previous: Bookmark[]; changed?: boolean };
const active = (): Frame => ({ location: { kind: "active" }, previous: [] });

/** Resolves when Pi closes the overlay. No report publication, tool response or transcript entry. */
export async function mountLedgerScreen(ui: Pick<ExtensionUIContext, "custom">, ports: LedgerScreenPorts): Promise<void> {
  let unsubscribe: (() => void) | undefined;
  let detach: (() => void) | undefined;
  try {
    await ui.custom<void>((tui, theme, _keys, done) => {
      const colors = piTheme(theme, ports.iconStyle);
      const back: Frame[] = [];
      let frame = active();
      let scope: string | undefined;
      let page: LedgerPage | undefined;
      let view: LedgerView | undefined;
      let offset = 0;
      let maxOffset = 0;
      let closed = false;

      function reset() {
        frame = active();
        back.length = 0;
      }
      function show(next: LedgerPage, selected?: string) {
        page = next;
        view = ledgerScreen(next, selected);
        frame.selected = view.selectedId;
        offset = maxOffset = 0;
      }
      function load(refresh = false) {
        if (closed) return;
        try {
          const selection = ports.authorize();
          if (!selection) throw new Error("Selection unavailable");
          const { project, sessionId, readerId } = selection.reader;
          const identity = JSON.stringify([project, sessionId, readerId]);
          if (scope === undefined && ports.initialWork) frame = { location: { kind: "details", id: ports.initialWork }, previous: [] };
          else if (scope !== identity) reset();
          scope = identity;
          if (refresh) for (const parent of back) parent.changed = true;
          const { location, selected } = frame;
          const changed = refresh || frame.changed;
          if (changed) {
            frame.cursor = undefined;
            frame.previous = [];
            frame.changed = false;
          }
          const next = readLedgerScreen(selection, location, frame.cursor, selected);
          show(frame.previous.length ? { ...next, previousCursor: "back" } : next, selected);
        } catch {
          reset();
          page = view = undefined;
        }
        tui.requestRender();
      }
      function close() {
        if (closed) return;
        closed = true;
        done();
      }
      function handleInput(data: string) {
        if (closed) return;
        if (!view || !page) {
          if (matchesKey(data, "escape")) close();
          else if (matchesKey(data, "enter")) load();
          return;
        }
        const action = view.key(data);
        if (!action) return;
        switch (action.type) {
          case "close": return close();
          case "back": frame = back.pop() ?? active(); break;
          case "focus": show(page, action.id); return tui.requestRender();
          case "scroll":
            offset = Math.max(0, Math.min(maxOffset, offset + action.delta));
            return tui.requestRender();
          case "open":
            if ("id" in action) {
              back.push(frame);
              frame = { location: { kind: action.kind, id: action.id }, previous: [] };
            } else {
              reset();
              frame.location = { kind: action.kind };
            }
            break;
          case "page":
            if (page.kind === "active" || page.kind === "paused" || page.kind === "ended") {
              frame.cursor = action.cursor;
              frame.selected = undefined;
            } else if (matchesKey(data, "left")) {
              const last = frame.previous.pop();
              frame.cursor = last?.cursor;
              frame.selected = last?.selected;
            } else {
              frame.previous.push({ cursor: frame.cursor, selected: frame.selected });
              frame.cursor = action.cursor;
              frame.selected = undefined;
            }
            break;
        }
        load();
      }
      if (ports.signal?.aborted) close();
      ports.signal?.addEventListener("abort", close, { once: true });
      detach = () => ports.signal?.removeEventListener("abort", close);
      unsubscribe = ports.subscribe(() => load(true));
      load();
      return coverTranscript(tui, {
        handleInput, invalidate() {},
        render(width: number) {
          if (closed) return [];
          // A repaint can precede the grant-change notification.
          if (view) {
            try {
              const reader = ports.authorize()?.reader;
              if (!reader || JSON.stringify([reader.project, reader.sessionId, reader.readerId]) !== scope) view = page = undefined;
            } catch { view = page = undefined; }
          }
          if (!view) return [truncateToWidth("Ledger unavailable. Enter refresh · Esc close", width)];
          const result = view.render(width, tui.terminal.rows, colors, offset);
          maxOffset = result.maxOffset;
          offset = Math.min(offset, maxOffset);
          return result.lines;
        },
      });
    }, FULLSCREEN_READER_OVERLAY);
  } finally { detach?.(); unsubscribe?.(); }
}
