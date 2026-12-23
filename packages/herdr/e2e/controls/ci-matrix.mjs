// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseOptions } from '../../../../scripts/herdr-e2e.mjs';

import { ciStories as config, storyJobBudget, storyMinutes } from './ci-story-group.mjs';

export function storyMatrix(input) {
  const stories = input.trim() ? input.split(',').map(value => value.trim()) : config.stories;
  if (!Array.isArray(stories) || !stories.length || stories.some(id => typeof id !== 'string' || !id)) {
    throw new Error('Story IDs cannot be empty');
  }
  if (new Set(stories).size !== stories.length) throw new Error('Story IDs must be unique');
  parseOptions(['--tier', 'headless', '--story', stories.join(',')], {});
  const legacyStories = config.legacyIntercom?.stories;
  const deployedStories = config.deployedIntercom?.stories;
  if (![legacyStories, deployedStories].every(list => Array.isArray(list) && list.every(story => typeof story === 'string'))) {
    throw new Error('Invalid compatibility story list');
  }
  const rows = stories.map(story => {
    return { story, minutes: storyMinutes(story), measured: config.measuredSeconds?.[story] };
  });
  const isolated = rows.filter(row => config.isolated.includes(row.story)).map(row => [row.story]);
  const grouped = rows.filter(row => !config.isolated.includes(row.story));
  // Use one unit for all weights. Mixed opt-in lists without measurements
  // use the configured timeouts, which still bound every job.
  const measured = grouped.every(row => Number.isFinite(row.measured) && row.measured > 0);
  const weight = row => measured ? row.measured : row.minutes;
  const groupCount = Math.min(Math.max(1, 2 - isolated.length), grouped.length);
  const groups = Array.from({ length: groupCount }, () => ({ ids: [], weight: 0 }));
  // Longest first, then the lightest group. Stable ties follow request order.
  for (const row of grouped.sort((a, b) => weight(b) - weight(a))) {
    const group = groups[1]?.weight < groups[0].weight ? groups[1] : groups[0];
    group.ids.push(row.story);
    group.weight += weight(row);
  }
  const jobs = [...groups.map(group => group.ids), ...isolated];
  return { include: jobs.map(ids => ({
    stories: ids.join(','), timeout: storyJobBudget(ids).minutes, legacy: ids.some(id => legacyStories.includes(id)),
    ...(ids.some(id => deployedStories.includes(id)) ? { deployed: true } : {}),
  })) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.stdout.write(JSON.stringify(storyMatrix(process.argv[2] ?? '')));
}
