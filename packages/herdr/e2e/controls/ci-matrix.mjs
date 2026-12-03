// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseOptions } from '../../../../scripts/herdr-e2e.mjs';

const config = JSON.parse(readFileSync(new URL('./ci-stories.json', import.meta.url), 'utf8'));

export function storyMatrix(input) {
  const stories = input.trim() ? input.split(',').map(value => value.trim()) : config.stories;
  if (!Array.isArray(stories) || !stories.length || stories.some(id => typeof id !== 'string' || !id)) {
    throw new Error('Story IDs cannot be empty');
  }
  if (new Set(stories).size !== stories.length) throw new Error('Story IDs must be unique');
  parseOptions(['--tier', 'headless', '--story', stories.join(',')], {});
  const legacyStories = config.legacyIntercom?.stories;
  if (!Array.isArray(legacyStories) || legacyStories.some(story => typeof story !== 'string')) {
    throw new Error('Invalid compatibility story list');
  }
  const rows = stories.map(story => {
    const timeout = config.timeouts?.[story] ?? 5;
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 5) throw new Error(`Invalid timeout for ${story}`);
    return { story, timeout, legacy: legacyStories.includes(story), measured: config.measuredSeconds?.[story] };
  });
  // Use one unit for all weights. Mixed opt-in lists without measurements
  // use the configured timeouts, which still bound every job.
  const measured = rows.every(row => Number.isFinite(row.measured) && row.measured > 0);
  const weight = row => measured ? row.measured : row.timeout;
  const groups = Array.from({ length: Math.min(2, rows.length) }, () => ({ ids: [], weight: 0, timeout: 0, legacy: false }));
  // Longest first, then the lightest group. Stable ties follow request order.
  for (const row of rows.sort((a, b) => weight(b) - weight(a))) {
    const group = groups[1]?.weight < groups[0].weight ? groups[1] : groups[0];
    group.ids.push(row.story);
    group.weight += weight(row);
    group.timeout += row.timeout;
    group.legacy ||= row.legacy;
  }
  return { include: groups.map(({ ids, timeout, legacy }) => ({ stories: ids.join(','), timeout, legacy, name: ids.join(', ') })) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.stdout.write(JSON.stringify(storyMatrix(process.argv[2] ?? '')));
}
