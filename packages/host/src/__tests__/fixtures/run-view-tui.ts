import * as pi from '@earendil-works/pi-coding-agent';
import * as pt from '@earendil-works/pi-tui';
import type { PiRunViewComponents } from '@spider/herdr/viewers/pi-app';
import { FakeTerminal, transcriptTestImage } from './agents-tui.js';
import { installKittyRedraw } from '../../input-band/kitty-redraw.js';

type DisposableComponent = pt.Component & { dispose?(): void };
type CustomFactory<T> = (tui: pt.TUI, theme: pi.Theme, keys: pi.KeybindingsManager, done: (value: T) => void) => DisposableComponent | Promise<DisposableComponent>;
type CustomOptions = Parameters<pi.ExtensionUIContext['custom']>[1];

interface TuiFixtureOptions { count?: number; image?: boolean; themeName?: string; columns?: number; rows?: number }
interface RunViewTuiFixture {
  tui: pt.TuiAltScreen | pt.TuiMainScreen;
  terminal: FakeTerminal;
  editor: pt.Editor;
  viewport?: pt.ScrollView;
  extensionOverlays: Map<pt.OverlayHandle, () => void>;
  ui: Pick<pi.ExtensionUIContext, 'custom' | 'setWidget' | 'notify' | 'theme'>;
  completions: string[];
  notices: string[];
  hostClasses: PiRunViewComponents;
  version: string;
  settle(): Promise<void>;
  send(data: string): Promise<void>;
  screen(): string;
  close(): void;
}

export function testRunViewTui(mode: 'regular' | 'fullscreen',
  { count = 40, image = false, themeName = 'dark', columns = 100, rows = 25 }: TuiFixtureOptions = {},
): RunViewTuiFixture {
  pi.initTheme(themeName, false);
  const theme = (globalThis as Record<symbol, pi.Theme>)[Symbol.for('@earendil-works/pi-coding-agent:theme')]!;
  const keys = pt.getKeybindings() as unknown as pi.KeybindingsManager;
  const terminal = new FakeTerminal(columns, rows, { eraseKittyImagesOnFullClear: true });
  const tui = mode === 'fullscreen' ? new pt.TuiAltScreen(terminal, false, undefined, { mouse: true, wheelScrollLines: 3 }) : new pt.TuiMainScreen(terminal);
  const editor = new pt.Editor(tui, { borderColor: t => t, selectList: pi.getSelectListTheme() }, { paddingX: 1 });
  const document = new pt.Container(), widgets = new pt.Container();
  const content = new pt.Container();
  if (image) { document.addChild({ render: () => ['Parent image:'], invalidate() {} }); document.addChild(transcriptTestImage(42, 4)); }
  document.addChild({ render: () => Array.from({ length: count }, (_, n) => `PARENT DOCUMENT ${n}`), invalidate() {} });
  tui.addChild(document); tui.addChild(content); content.addChild(widgets); content.addChild(editor);
  const viewport = tui instanceof pt.TuiAltScreen ? new pt.ScrollView(document, { primary: true, follow: 'end', scrollbar: 'hidden' }) : undefined;
  if (viewport && tui instanceof pt.TuiAltScreen) tui.setLayoutRoot(new pt.VStack([
    { component: viewport, basis: 0, grow: 1, minSize: 1 }, { component: content, basis: 'auto', minSize: 3 },
  ]));
  editor.setText('unsent parent draft');
  tui.setFocus(editor);
  tui.start();
  const offKitty = installKittyRedraw(tui, pi.VERSION);
  terminal.send('\x1b[D'); terminal.send('\x1b[D');
  tui.renderNow(); viewport?.scrollTo(image ? 0 : 5); tui.renderNow();

  const extensionOverlays = new Map<pt.OverlayHandle, () => void>(), completions: string[] = [], notices: string[] = [];
  const host = { ui: tui, editor, keybindings: keys, extensionOverlays };
  const showCustom = Reflect.get(pi.InteractiveMode.prototype, 'showExtensionCustom') as pi.ExtensionUIContext['custom'];
  const widgetMap = new Map<string, DisposableComponent>();
  const ui: Pick<pi.ExtensionUIContext, 'custom' | 'setWidget' | 'notify' | 'theme'> = {
    theme,
    notify(text) { notices.push(text); },
    setWidget(key, factory) {
      const old = widgetMap.get(key);
      if (old) { widgets.removeChild(old); old.dispose?.(); widgetMap.delete(key); }
      if (typeof factory === 'function') { const widget = factory(tui, theme); widgetMap.set(key, widget); widgets.addChild(widget); }
      tui.requestRender();
    },
    custom<T>(factory: CustomFactory<T>, options?: CustomOptions) {
      return showCustom.call(host, (t, theme, keys, done) => factory(t, theme, keys, result => {
        completions.push('cover');
        done(result);
      }), options) as Promise<T>;
    },
  };
  async function settle() { await new Promise<void>(resolve => setImmediate(resolve)); tui.renderNow(); }
  return {
    tui, terminal, editor, viewport, extensionOverlays, ui, completions, notices,
    hostClasses: { ...pi, ...pt }, version: pi.VERSION, settle,
    async send(data: string) { terminal.send(data); await settle(); },
    screen: () => terminal.screen().join('\n'),
    close() { offKitty(); tui.stop(); },
  };
}
