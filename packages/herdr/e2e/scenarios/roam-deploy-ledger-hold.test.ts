// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { assertFixtureRefusal, ledgerFixture } from '../fixtures/roam-deploy-ledger.js';
import { registerScenarios, storyId, type ScenarioDefinition } from '../harness/scenario.js';
import type { Suite } from '../harness/suite.js';

async function trialHold(suite: Suite): Promise<void> {
  const refusal = await assertFixtureRefusal(() => ledgerFixture(suite));
  // Refusal is not evidence that the packed trial or restoration completed.
  throw refusal;
}

export const scenarios: readonly ScenarioDefinition[] = [
  { id: storyId('R26-hold'), title: 'the packed trial restores v14 after its first cold plan', tiers: ['headless'], run: trialHold },
];
registerScenarios(scenarios);
