// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { text } from '../fixtures/child-scripts.js';
import { prepareMultiBoxFixture } from '../fixtures/roam-multi-box.js';
import { registerScenarios, storyId, type ScenarioDefinition } from '../harness/scenario.js';
import type { Suite } from '../harness/suite.js';

async function replaceBox(suite: Suite): Promise<void> {
  const fixture = await prepareMultiBoxFixture(suite);
  try {
    await fixture.retire();
    const replacement = await fixture.enrollReplacement();
    await fixture.assertRoundTrip(replacement);
  } finally { await fixture.close(); }
}

export const scenarios: readonly ScenarioDefinition[] = [
  { id: storyId('R23'), title: 'removes a forgotten box and enrolls its alias on a fresh core', tiers: ['headless'],
    script: { scripts: { birth: [text('roaming fixture reply')] } }, run: replaceBox },
];
registerScenarios(scenarios);
