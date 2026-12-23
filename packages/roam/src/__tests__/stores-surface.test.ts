import { expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { main } from '../cli';

it('lists store pruning without the retired settle command', async () => {
  vi.stubEnv('SPIDER_GLOBAL_ROOT', join(process.cwd(), '.spider/scratch/stores-surface-unused'));
  try {
    const out: string[] = [];
    expect(await main(['roam', '--help'], { out: s => out.push(s), err() {} })).toBe(0);
    expect(out.join('')).toContain('spider roam stores prune');
    expect(out.join('')).not.toContain('spider roam stores settle');
  } finally { vi.unstubAllEnvs(); }
});
