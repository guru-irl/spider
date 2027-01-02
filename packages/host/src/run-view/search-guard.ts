import type { Component, TUI } from '@earendil-works/pi-tui';

// Pi dispatches the native search binding before it offers keys to the focused
// component, even if the component captures viewport keys. Keep the exception
// to the tested renderer shapes and restore the original when the cover closes.
export const supportsRunView = (version: string | undefined): boolean => version === '1.5.2' || version === '1.6.0' || version === '1.10.0' || version === '1.11.0' || version === '1.12.0';
export function guardParentSearch(tui: TUI, version: string | undefined, focused: () => Component | undefined): (() => void) | null {
  if (!supportsRunView(version)) return null;
  try {
    const raw = tui.valueOf() as TUI & { getFocusedComponent?(): Component | null; toggleSearch?(): void };
    if (raw.mode === 'regular') return () => {};
    const search = raw.toggleSearch;
    if (raw.mode !== 'fullscreen' || typeof search !== 'function' || typeof raw.getFocusedComponent !== 'function') return null;
    const original = Object.getOwnPropertyDescriptor(raw, 'toggleSearch');
    if ((original && !original.configurable) || (!original && !Object.isExtensible(raw))) return null;
    const wrapper = function (this: typeof raw) {
      const cover = focused();
      if (!cover || this.getFocusedComponent?.() !== cover) search.call(this);
    };
    Object.defineProperty(raw, 'toggleSearch', { configurable: true, writable: true, value: wrapper, enumerable: original?.enumerable ?? false });
    return () => {
      if (raw.toggleSearch !== wrapper) return;
      if (original) Object.defineProperty(raw, 'toggleSearch', original);
      else Reflect.deleteProperty(raw, 'toggleSearch');
    };
  } catch { return null; }
}
