export type Durations = Readonly<Record<string, number>>;

export function medianDuration(durations: Durations): number {
  const values = Object.values(durations).sort((a, b) => a - b);
  if (!values.length) return 1;
  const middle = Math.floor(values.length / 2);
  return values.length % 2 ? values[middle]! : (values[middle - 1]! + values[middle]!) / 2;
}

export function sortByDuration(files: readonly string[], durations: Durations): string[] {
  const fallback = medianDuration(durations);
  return [...files].sort((a, b) => (durations[b] ?? fallback) - (durations[a] ?? fallback)
    || (a < b ? -1 : a > b ? 1 : 0));
}

function placeInShards(files: readonly string[], count: number, weightOf: (file: string) => number): string[][] {
  if (!Number.isInteger(count) || count < 1) throw new Error('shard count must be a positive integer');
  const shards: string[][] = Array.from({ length: count }, () => []);
  const totals = Array<number>(count).fill(0);
  for (const file of files) {
    let lightest = 0;
    for (let index = 1; index < count; index++) {
      if (totals[index]! < totals[lightest]!) lightest = index;
    }
    shards[lightest]!.push(file);
    totals[lightest]! += weightOf(file);
  }
  return shards;
}

export function partitionFiles(files: readonly string[], durations: Durations, count: number): string[][] {
  const fallback = medianDuration(durations);
  return placeInShards(sortByDuration(files, durations), count, file => durations[file] ?? fallback);
}

export function partitionFilesByPhase(files: readonly string[], durations: Durations, count: number,
  serialFiles: ReadonlySet<string>, ordinaryWorkers: number): string[][] {
  const serial = files.filter(file => serialFiles.has(file));
  if (!serial.length) return partitionFiles(files, durations, count);
  const ordinary = files.filter(file => !serialFiles.has(file));
  const ordered = [...sortByDuration(serial, durations), ...sortByDuration(ordinary, durations)];
  const fallback = medianDuration(durations);
  return placeInShards(ordered, count, file => (durations[file] ?? fallback) * (serialFiles.has(file) ? ordinaryWorkers : 1));
}
