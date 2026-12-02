import type { Component, StackEntry } from "@earendil-works/pi-tui";
import type { InputBandHost } from "./index.js";

const PATCH = Symbol.for("spider.layout.queue-below-status");
type StackShape = { children: Component[]; entries: StackEntry[] };
type Renderer = { mode: "regular" | "fullscreen"; children: Component[]; layoutRoot?: Component;
  fullRedraws: number; invalidate(): void; requestRender(): void };
type Mode = {
  renderer?: Renderer;
  fullscreenLayoutRoot?: Component;
  pendingMessagesContainer?: Component;
  statusContainer?: Component;
  updatePendingMessagesDisplay(): void;
  showStatusIndicator(indicator: unknown): void;
  [PATCH]?: Slot;
};
type Slot = { ordered: Set<Mode>; active?: (mode: Mode) => boolean };

export function queueBelowStatus(mode: object): boolean {
  const slot = (mode as Mode)[PATCH];
  return slot?.ordered.has(mode as Mode) ?? false;
}

function isStack(value: unknown): value is StackShape {
  const stack = value as Partial<StackShape> | undefined;
  return Array.isArray(stack?.children) && Array.isArray(stack.entries) && stack.entries.length === stack.children.length &&
    stack.children.every((child, i) => child === stack.entries?.[i]?.component);
}

function writablePair(list: readonly unknown[], i: number): boolean {
  return i === -1 || (!!Object.getOwnPropertyDescriptor(list, i)?.writable && !!Object.getOwnPropertyDescriptor(list, i + 1)?.writable);
}

// Undefined means an unknown layout. -1 means the requested order is already in place.
function swapIndex(list: Component[], first: Component, second: Component): number | undefined {
  const a = list.indexOf(first), b = list.indexOf(second);
  if (a < 0 || b < 0 || Math.abs(a - b) !== 1 || list.lastIndexOf(first) !== a || list.lastIndexOf(second) !== b) return;
  const index = a < b ? -1 : b;
  if (writablePair(list, index)) return index;
}

function swap<T>(list: T[], i: number): void {
  if (i !== -1) [list[i], list[i + 1]] = [list[i + 1], list[i]];
}

function reorder(mode: Mode, enabled: boolean): boolean {
  const { renderer, fullscreenLayoutRoot: root, pendingMessagesContainer: pending, statusContainer: status } = mode;
  if (!renderer || (renderer.mode !== "regular" && renderer.mode !== "fullscreen") ||
      !Array.isArray(renderer.children) || typeof renderer.invalidate !== "function" || typeof renderer.requestRender !== "function" ||
      !pending || !status) return false;
  const [first, second] = enabled ? [status, pending] : [pending, status];
  const flat = swapIndex(renderer.children, first, second);
  if (flat === undefined) return false;
  if (renderer.mode === "fullscreen" && (!root || renderer.layoutRoot !== root)) return false;
  let inDock = -1;
  if (root !== undefined) {
    if (!isStack(root) || root.children.length !== 2) return false;
    const dock = root.children[1];
    if (!isStack(dock)) return false;
    const index = swapIndex(dock.children, first, second);
    if (index === undefined || !writablePair(dock.entries, index)) return false;
    // Both layouts are known. Keep each stack entry attached to its component.
    inDock = index;
    swap(dock.children, index);
    swap(dock.entries, index);
  }
  swap(renderer.children, flat);
  return flat !== -1 || inDock !== -1;
}

function repaint(mode: Mode): void {
  const renderer = mode.renderer;
  if (renderer && renderer.fullRedraws > 0) {
    renderer.invalidate();
    renderer.requestRender();
  }
}

export function installQueueOrder(host: InputBandHost): () => void {
  const prototype = host.InteractiveMode?.prototype as unknown as Mode | undefined;
  if (!prototype || typeof prototype.updatePendingMessagesDisplay !== "function" || typeof prototype.showStatusIndicator !== "function") return () => {};
  if (!Object.hasOwn(prototype, PATCH)) {
    const slot: Slot = { ordered: new Set() };
    Object.defineProperty(prototype, PATCH, { value: slot });
    const update = prototype.updatePendingMessagesDisplay;
    prototype.updatePendingMessagesDisplay = function () {
      const changed = slot.active?.(this);
      update.call(this);
      if (changed) repaint(this);
    };
    const show = prototype.showStatusIndicator;
    prototype.showStatusIndicator = function (indicator) {
      const changed = slot.active?.(this);
      show.call(this, indicator);
      if (changed) repaint(this);
    };
  }
  const slot = prototype[PATCH]!;
  const active = (mode: Mode) => {
    if (!reorder(mode, true)) return false;
    slot.ordered.add(mode);
    return true;
  };
  slot.active = active;
  return () => {
    if (slot.active !== active) return;
    slot.active = undefined;
    const ordered = [...slot.ordered];
    slot.ordered.clear();
    for (const mode of ordered) if (reorder(mode, false)) repaint(mode);
  };
}
