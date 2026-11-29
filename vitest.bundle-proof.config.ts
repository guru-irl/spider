import config from './vitest.config.js';

// The normal duration sequencer overrides file shuffling. Use Vitest's seeded
// sequencer for this proof while keeping the rest of the root configuration.
export default { ...config, test: { ...config.test, sequence: undefined } };
