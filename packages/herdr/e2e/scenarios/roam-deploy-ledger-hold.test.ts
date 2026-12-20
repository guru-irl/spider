// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { ledgerFixture } from '../fixtures/roam-deploy-ledger.js';
import { HarnessError } from '../harness/environment.js';
import { registerScenarios, storyId, type ScenarioDefinition } from '../harness/scenario.js';
import type { Suite } from '../harness/suite.js';

async function trialHold(suite: Suite): Promise<void> {
  const fixture = await ledgerFixture(suite);
  try {
    // An A24 snapshot cannot prove cold plans, delivery, selection or restoration.
    throw new HarnessError('missing-adapter', 'independent trial and restoration observations are not joined');
  } finally { await fixture.close(); }
}

export const scenarios: readonly ScenarioDefinition[] = [
  { id: storyId('R26-hold'), title: 'the packed trial restores v14 after its first cold plan', tiers: ['headless'], run: trialHold },
];
registerScenarios(scenarios);
