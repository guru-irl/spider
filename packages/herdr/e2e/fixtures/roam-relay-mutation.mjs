// Disposable control: release an empty held poll when the fixture signals it.
import { existsSync, watch } from 'node:fs';
import { dirname } from 'node:path';
const file = process.env.SPIDER_E2E_EARLY_HOLD_SIGNAL;
if (!file) throw new Error('Missing early hold signal');
const later = globalThis.setTimeout;
let armed = false;
globalThis.setTimeout = (fn, delay, ...args) => {
  const timer = later(fn, delay, ...args);
  if (!armed && delay >= 15000 && delay <= 20000) {
    armed = true;
    const watcher = watch(dirname(file), () => {
      if (!existsSync(file)) return;
      watcher.close(); clearTimeout(timer); fn(...args);
    });
  }
  return timer;
};
