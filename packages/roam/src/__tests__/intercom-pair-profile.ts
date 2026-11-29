type Span = [label: string, start: number, end: number];
type PairProfile = { start: number; cpu: NodeJS.CpuUsage; spans: Span[]; next: number; live: Map<number, [string, number]> };
let active: PairProfile | undefined;
export function start() { active = { start: performance.now(), cpu: process.cpuUsage(), spans: [], next: 0, live: new Map() }; }
export function span(label: string) {
  const state = active;
  if (!state) return () => {};
  const a = performance.now(), id = state.next++;
  state.live.set(id, [label, a]);
  return () => { state.live.delete(id); state.spans.push([label, a, performance.now()]); };
}
export function sync<T>(label: string, fn: () => T): T {
  const end = span(label); try { return fn(); } finally { end(); }
}
export async function asyncSpan<T>(label: string, fn: () => Promise<T>): Promise<T> {
  const end = span(label); try { return await fn(); } finally { end(); }
}
export function finish() {
  const state = active; active = undefined;
  if (!state) return;
  const end = performance.now();
  const spans = [...state.spans, ...Array.from(state.live.values(), ([label, a]): Span => [label, a, end])];
  const intervals = (labels: string[]) => spans.filter(s => labels.includes(s[0])).map(([, a, b]) => [a, b]).sort((a, b) => a[0] - b[0]);
  const unionMs = (labels: string[]) => {
    let last = state.start, sum = 0;
    for (const [a, b] of intervals(labels)) { sum += Math.max(0, b - Math.max(a, last)); last = Math.max(last, b); }
    return Math.round(sum);
  };
  const labels = [...new Set(spans.map(s => s[0]))];
  const record = Object.fromEntries(labels.map(label => [label, { count: spans.filter(s => s[0] === label).length, ms: unionMs([label]) }]));
  const cpu = process.cpuUsage(state.cpu);
  process.stdout.write('PAIR_PROFILE ' + JSON.stringify({ elapsedMs: Math.round(end - state.start), cpuMs: Math.round((cpu.user + cpu.system) / 1000), incomplete: [...state.live.values()].map(([label]) => label), measuredIoMs: unionMs(['lock-enter', 'lock-leave', 'json-write', 'json-read', 'read-dir', 'snapshot-open', 'journal', 'queue-open', 'queue-write', 'file-sync', 'dir-sync', 'fake-command']), record }) + '\n');
}
